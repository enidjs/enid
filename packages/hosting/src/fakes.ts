/**
 * Fakes of both drivers, for the control plane's tests (and this package's contract tests). They
 * keep the real drivers' rules, from the same modules: the schemas, the hostname rules, the slots,
 * secret resolution, and the environment file's checks. What they skip is the server.
 */
import type { SecretBroker } from "@enidjs/core";
import { approvedHostnames } from "./caddy";
import type { ComputeDriver, DatabaseDriver } from "./drivers";
import { envFile, redact, resolveSecrets } from "./env";
import { databaseNames } from "./postgres-driver";
import { freeSlot, mayAddHostname, mayRemoveHostname, platformHostname, portOf, SiteRecord, uidOf } from "./rules";
import {
  Backup,
  DatabaseLock,
  DatabaseSpec,
  DomainStatus,
  HostingError,
  Hostname,
  LogsOptions,
  parse,
  pinnedImage,
  RestoreResult,
  SiteChange,
  SiteDatabase,
  SiteHandle,
  SiteId,
  SiteSpec,
  SiteStatus,
} from "./schemas";

export interface FakeComputeDriver extends ComputeDriver {
  /** What the ask endpoint would approve now. */
  approved(): string[];
  /** The fake's state, for assertions. */
  readonly sites: ReadonlyMap<string, SiteRecord>;
  /** Log lines the site's web container "printed" (redacted when read back through logs). */
  print(id: string, line: string): void;
}

export function fakeComputeDriver(options: {
  secrets: SecretBroker;
  platformDomain: string;
  allowImageTags?: boolean;
  reservedDomains?: readonly string[];
}): FakeComputeDriver {
  const sites = new Map<string, SiteRecord>();
  const printed = new Map<string, string[]>();
  const records = () => [...sites.values()];
  const find = (id: string) => {
    parse(SiteId, id, "site id");
    const site = sites.get(id);
    if (!site) throw new HostingError("not_found", `There is no site ${id} on this server. Check the id, or create the site.`);
    return site;
  };
  const checkImage = (image: string) => {
    if (!options.allowImageTags && !pinnedImage(image))
      throw new HostingError(
        "invalid_input",
        `The image ${image} is not pinned by digest. Use <name>@sha256:<digest>, so every site runs exactly the release that was tested.`,
      );
  };
  /** What the real driver does when it writes the environment: every secret resolved and every value checked. */
  const writeEnv = (r: SiteRecord) =>
    resolveSecrets(options.secrets, r.secrets, async (values) => void envFile({ ...r.settings, ...values }));
  const commit = (r: SiteRecord, all = records().filter((x) => x.id !== r.id)) => {
    approvedHostnames([...all, r].map((x) => ({ id: x.id, port: portOf(x), hostnames: x.hostnames, suspended: x.suspended })));
    sites.set(r.id, parse(SiteRecord, r, "site state"));
  };
  const status = (r: SiteRecord) => {
    const up = { state: "running" as const, restarts: 0, startedAt: "2026-01-01T00:00:00Z" };
    const down = { state: "exited" as const, restarts: 0, startedAt: null };
    const tick =
      "ENID_TICK_SECRET" in r.secrets && !r.agentsStopped
        ? r.suspended
          ? down
          : up
        : { state: "missing" as const, restarts: 0, startedAt: null };
    return { web: r.suspended ? down : up, tick };
  };
  const domain = (id: string, input: string) => {
    const hostname = parse(Hostname, input, "hostname");
    const site = find(id);
    if (!site.hostnames.includes(hostname))
      throw new HostingError("not_found", `Site ${id} does not hold ${hostname}. Add it with addDomain first.`);
    return parse(DomainStatus, { hostname, site: id, approved: true, dns: "unknown", certificate: false }, "domain status");
  };

  return {
    sites,
    approved: () =>
      approvedHostnames(records().map((x) => ({ id: x.id, port: portOf(x), hostnames: x.hostnames, suspended: x.suspended }))),
    print: (id, line) => printed.set(id, [...(printed.get(id) ?? []), line]),

    async createSite(input) {
      const spec = parse(SiteSpec, input, "site");
      checkImage(spec.image);
      const existing = sites.get(spec.id);
      const same = (r: SiteRecord) =>
        JSON.stringify([r.image, r.settings, r.secrets, r.resources]) ===
        JSON.stringify([spec.image, spec.settings, spec.secrets, spec.resources]);
      if (existing && !same(existing))
        throw new HostingError(
          "conflict",
          `Site ${spec.id} already exists with another image, settings, secrets, or resources. Change it with updateSite.`,
        );
      const record: SiteRecord = existing ?? {
        id: spec.id,
        slot: freeSlot(records()),
        image: spec.image,
        settings: spec.settings,
        secrets: spec.secrets,
        resources: spec.resources,
        hostnames: [platformHostname(spec.id, options.platformDomain)],
        suspended: false,
        agentsStopped: false,
      };
      await writeEnv(record);
      commit(record);
      return parse(SiteHandle, { id: record.id, hostname: record.hostnames[0], uid: uidOf(record), port: portOf(record) }, "site handle");
    },
    async updateSite(id, input) {
      const change = parse(SiteChange, input, "site change");
      if (change.image) checkImage(change.image);
      const site = find(id);
      const next: SiteRecord = {
        ...site,
        ...(change.image ? { image: change.image } : {}),
        ...(change.settings ? { settings: change.settings } : {}),
        ...(change.secrets ? { secrets: change.secrets } : {}),
        ...(change.resources ? { resources: change.resources } : {}),
      };
      if (Object.keys(next.settings).some((k) => k in next.secrets))
        throw new HostingError("invalid_input", "After the change a name would be both a setting and a secret. Give it once.");
      await writeEnv(next);
      commit(next);
    },
    async suspendSite(id) {
      commit({ ...find(id), suspended: true });
    },
    async resumeSite(id) {
      const next = { ...find(id), suspended: false };
      await writeEnv(next);
      commit(next);
    },
    async deleteSite(id) {
      parse(SiteId, id, "site id");
      sites.delete(id);
      printed.delete(id);
    },
    async addDomain(id, input) {
      const hostname = parse(Hostname, input, "hostname");
      if (mayAddHostname(records(), id, hostname, options.platformDomain, options.reservedDomains)) {
        const site = find(id);
        commit({ ...site, hostnames: [...site.hostnames, hostname] });
      }
      return domain(id, hostname);
    },
    async removeDomain(id, input) {
      parse(SiteId, id, "site id");
      const hostname = parse(Hostname, input, "hostname");
      if (mayRemoveHostname(records(), id, hostname, options.platformDomain)) {
        const site = find(id);
        commit({ ...site, hostnames: site.hostnames.filter((h) => h !== hostname) });
      }
    },
    async domainStatus(id, input) {
      return domain(id, input);
    },
    async status(id) {
      const site = find(id);
      const { web, tick } = status(site);
      return parse(
        SiteStatus,
        {
          id,
          state: site.suspended ? "suspended" : "running",
          image: site.image,
          hostnames: site.hostnames,
          web,
          tick,
          answered: site.suspended ? null : 200,
          agentsStopped: site.agentsStopped,
        },
        "site status",
      );
    },
    async stopAgents(id) {
      commit({ ...find(id), agentsStopped: true });
    },
    async startAgents(id) {
      commit({ ...find(id), agentsStopped: false });
    },
    async logs(id, input) {
      const o = parse(LogsOptions, input ?? {}, "logs options");
      const site = find(id);
      const lines = o.container === "web" ? (printed.get(id) ?? []).slice(-o.lines) : [];
      return resolveSecrets(options.secrets, site.secrets, async (values) => redact(lines, Object.values(values)));
    },
  };
}

export interface FakeDatabaseDriver extends DatabaseDriver {
  /** Each site's database, for assertions: its name, login, and the password it was last given. */
  readonly databases: ReadonlyMap<string, { database: string; login: string; orgId: string; projectId: string; kept: string[] }>;
  /** Adds a backup restore can find. */
  addBackup(id: string, backup: Backup): void;
  /** The sites whose databases are frozen. */
  readonly frozen: ReadonlySet<string>;
}

export function fakeDatabaseDriver(options: { secrets: SecretBroker }): FakeDatabaseDriver {
  const databases = new Map<string, { database: string; login: string; orgId: string; projectId: string; kept: string[] }>();
  const backups = new Map<string, Backup[]>();
  const frozen = new Set<string>();
  const lock = (id: string) => {
    parse(SiteId, id, "site id");
    if (!databases.has(id))
      throw new HostingError("not_found", `Site ${id} has no database on this server. Create it with createDatabase first.`);
    return parse(DatabaseLock, { id, frozen: frozen.has(id), writable: !frozen.has(id) }, "database lock");
  };
  return {
    databases,
    frozen,
    async freezeDatabase(id) {
      lock(id);
      frozen.add(id);
      return lock(id);
    },
    async unfreezeDatabase(id) {
      lock(id);
      frozen.delete(id);
      return lock(id);
    },
    async databaseLock(id) {
      return lock(id);
    },
    addBackup: (id, backup) => backups.set(parse(SiteId, id, "site id"), [...(backups.get(id) ?? []), parse(Backup, backup, "backup")]),
    async createDatabase(input) {
      const spec = parse(DatabaseSpec, input, "database");
      const n = databaseNames(spec.id);
      const existing = databases.get(spec.id);
      if (existing && existing.projectId.toLowerCase() !== spec.projectId.toLowerCase())
        throw new HostingError(
          "server",
          `Provisioning ${spec.id}'s database failed: it already holds another project. Use that project's id.`,
        );
      await options.secrets.use(spec.passwordRef, async (password) => {
        if (!/^[\x21-\x7e]{24,128}$/.test(password))
          throw new HostingError(
            "server",
            `Provisioning ${spec.id}'s database failed: the login's password must be 24 to 128 printable ASCII characters, no spaces.`,
          );
      });
      databases.set(spec.id, {
        database: n.database,
        login: n.login,
        orgId: spec.orgId,
        projectId: spec.projectId,
        kept: existing?.kept ?? [],
      });
      return parse(
        SiteDatabase,
        { id: spec.id, database: n.database, login: n.login, migrated: existing ? [] : ["0001_core"] },
        "database",
      );
    },
    async deleteDatabase(id) {
      parse(SiteId, id, "site id");
      databases.delete(id);
      frozen.delete(id);
    },
    async restore(id, at) {
      parse(SiteId, id, "site id");
      const db = databases.get(id);
      if (!db) throw new HostingError("not_found", `Site ${id} has no database on this server. Create it with createDatabase first.`);
      const backup = (backups.get(id) ?? [])
        .filter((b) => b.takenAt.getTime() <= at.getTime())
        .sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime())[0];
      if (!backup)
        throw new HostingError("not_found", `There is no backup of ${id} taken at or before ${at.toISOString()}. Pick a later time.`);
      const keptAs = databaseNames(id).kept(String(db.kept.length));
      db.kept.push(keptAs);
      return parse(RestoreResult, { id, backup, keptAs }, "restore result");
    },
  };
}
