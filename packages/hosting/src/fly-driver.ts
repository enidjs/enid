/**
 * The Fly driver: sites whose code is their owner's own, each in virtual machines of its own on
 * Fly.io. Security-critical: provisioning,
 * secrets, and what a hostile app can reach all go through here.
 *
 * The process in a site is its owner's code, so it is treated as hostile: every rule is kept from
 * outside the machine. Each site has, on Fly:
 * - an app of its own (<appPrefix>-<id>) on a private network of its own, so no site's machine
 *   can reach another's;
 * - a network policy, in place before any machine is, that lets its machines open connections to
 *   the web (80 and 443) and the ports in egressPorts, and nothing else: no mail, no scanning;
 * - a web machine and, when it has ENID_TICK_SECRET, a tick machine, which is given that one secret;
 * - its secrets as the app's Fly secrets, never in a machine's configuration, which Fly shows to
 *   anyone who can read the app;
 * - its hostnames as the app's certificates.
 *
 * What the driver knows about a site is in the SiteStore the caller gives (the control plane's
 * database), never on Fly: a site could otherwise be the one to say what it may hold. The store is
 * written first and Fly made to match it, and every step looks before it changes anything, so a
 * step that failed part way is simply run again.
 *
 * Not the same as on a server: a suspended site's hostnames answer with Fly's own error page, not a
 * "paused" page, and resources.pids has no meaning (each site has its own kernel).
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ComputeDriver } from "./drivers";
import { envFile, redact, resolveSecrets } from "./env";
import { Anything, FlyCertificate, flyApi, FlyMachine, FlySecrets, LOGS_API, type Fetch, type FlyApiOptions } from "./fly-api";
import {
  checkAppPrefix,
  checkEgressPorts,
  checkOrg,
  checkRegion,
  ensureAddresses,
  ensureDatabaseAddress,
  removeDatabaseAddress,
  ensureApp,
  ensurePolicy,
  flyNames,
  guestFor,
  removeApp,
} from "./fly-app";
import { checkPlatformDomain, mayAddHostname, mayRemoveHostname, platformHostname, SiteRecord } from "./rules";
import {
  DomainStatus,
  HostingError,
  Hostname,
  LogsOptions,
  parse,
  pinnedImage,
  SiteChange,
  SiteHandle,
  SiteId,
  SiteSpec,
  SiteStatus,
  type ContainerStatus,
} from "./schemas";

/** What is kept about a site on Fly: no secret, only references. */
export const FlySiteRecord = SiteRecord.omit({ slot: true })
  .extend({
    /** Each machine's id and what it was last made from. Kept here, not on the machine: a site that became root could change it there. */
    made: z.object({ web: z.string(), tick: z.string() }).partial().strict().optional(),
  })
  .strict();
export type FlySiteRecord = z.infer<typeof FlySiteRecord>;

/** Where the driver keeps its sites: a table in the control plane's database. What it gives back is parsed. */
export interface SiteStore {
  all(): Promise<unknown[]>;
  put(record: FlySiteRecord): Promise<void>;
  remove(id: SiteId): Promise<void>;
}

/** A store in memory, for tests and trials. */
export function memorySiteStore(): SiteStore {
  const kept = new Map<string, string>();
  return {
    all: async () => [...kept.values()].map((v) => JSON.parse(v) as unknown),
    put: async (r) => void kept.set(r.id, JSON.stringify(r)),
    remove: async (id) => void kept.delete(id),
  };
}

export interface FlyDriverOptions extends FlyApiOptions {
  store: SiteStore;
  /** The Fly organization's slug. One that holds nothing but sites. */
  org: string;
  /**
   * The first part of every app's name: 2 to 16 lowercase letters and digits. App names are shared
   * by all of Fly, and a deleted site's app is found by its name, so choose one nobody else uses.
   */
  appPrefix: string;
  /** Site hostnames are <id>.<platformDomain>. Never a domain the platform's own pages are on. */
  platformDomain: string;
  /** Where machines run. Default iad (Ashburn, Virginia). */
  region?: string;
  /** Ports the sites may reach besides 80 and 443: their database's. */
  egressPorts?: readonly number[];
  /**
   * The Fly app, in the same organization, that serves the sites' databases on a port in
   * egressPorts. Each site is given a private address for it in its own network, and reaches it as
   * <databaseApp>.flycast. Keep it off the internet: give it no public address.
   */
  databaseApp?: string;
  /** Accept image tags as well as digests. For tests: production images are pinned by digest. */
  allowImageTags?: boolean;
  /** The port the image's web server listens on. Default 3000. */
  containerPort?: number;
  /** The path status asks for. Default /. */
  healthPath?: string;
  /** Domains no site may add as a custom hostname, nor any name under them: the operator's own. */
  reservedDomains?: readonly string[];
}

/** Two entries are added to X-Forwarded-For on Fly: the visitor's address, then the app's own. */
const TRUSTED_PROXIES = "2";

const STATES: Record<string, ContainerStatus["state"]> = {
  created: "created",
  pending: "created",
  starting: "restarting",
  started: "running",
  stopping: "running",
  restarting: "restarting",
  updating: "restarting",
  replacing: "restarting",
  migrating: "restarting",
  suspending: "paused",
  suspended: "paused",
  stopped: "exited",
  archived: "exited",
  failed: "dead",
  launch_failed: "dead",
  destroying: "removing",
};

const FlyLogs = z.object({
  data: z.array(z.object({ attributes: z.object({ timestamp: z.string().nullish(), message: z.string().nullish() }) })).nullish(),
});

const DOWN = new Set(["stopped", "destroying", "destroyed"]);

/** JSON with every object's keys in order: a database may give a record back with them in another. */
const inOrder = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );

type Digests = { version: number | undefined; of: Record<string, string> };

export function flyDriver(options: FlyDriverOptions): ComputeDriver {
  const api = flyApi(options);
  const send: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const prefix = checkAppPrefix(options.appPrefix);
  const org = checkOrg(options.org);
  const region = checkRegion(options.region ?? "iad");
  const platformDomain = checkPlatformDomain(options.platformDomain);
  const reserved = [...(options.reservedDomains ?? []).map((d) => checkPlatformDomain(d)), "fly.dev", "flycast"];
  const ports = checkEgressPorts(options.egressPorts);
  const databaseApp = options.databaseApp;
  if (databaseApp !== undefined && (!/^[a-z][a-z0-9-]{1,62}$/.test(databaseApp) || databaseApp.startsWith(`${prefix}-`)))
    throw new HostingError(
      "invalid_input",
      `The database app "${databaseApp}" is not a Fly app name, or is one a site could have. Use a name that does not start with ${prefix}-.`,
    );
  const port = options.containerPort ?? 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new HostingError("invalid_input", `The container port ${port} is not a port. Use the port the image listens on, e.g. 3000.`);
  const healthPath = options.healthPath ?? "/";
  if (!/^\/[A-Za-z0-9._~/-]{0,200}$/.test(healthPath))
    throw new HostingError("invalid_input", `The health path "${healthPath}" is not a plain path. Use e.g. / or /health.`);
  const namesOf = (id: string) => flyNames(prefix, id);
  const place = (id: string) => ({ api, org, app: namesOf(id).app, of: id });

  /* ---------- one change at a time for each site, and one at a time for who holds a hostname ---------- */
  const queues = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const next = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const settled = next.catch(() => undefined);
    queues.set(key, settled);
    void settled.then(() => queues.get(key) === settled && queues.delete(key));
    return next;
  };
  const change = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    parse(SiteId, id, "site id");
    return serial(`site ${id}`, fn);
  };

  /* ---------- the store ---------- */
  const all = async () => (await options.store.all()).map((r) => parse(FlySiteRecord, r, "site state read from the store"));
  const find = async (id: string): Promise<FlySiteRecord> => {
    const site = (await all()).find((r) => r.id === id);
    if (!site) throw new HostingError("not_found", `There is no site ${id} on Fly. Check the id, or create the site.`);
    return site;
  };
  const put = (r: FlySiteRecord) => options.store.put(parse(FlySiteRecord, r, "site state"));
  /** Reads a site and writes it changed, with no other site's hostnames changing meanwhile. */
  const edit = (id: string, fn: (site: FlySiteRecord, records: FlySiteRecord[]) => FlySiteRecord): Promise<FlySiteRecord> =>
    serial("store", async () => {
      const records = await all();
      const site = records.find((r) => r.id === id);
      if (!site) throw new HostingError("not_found", `There is no site ${id} on Fly. Check the id, or create the site.`);
      const next = fn(site, records);
      if (next !== site) await put(next);
      return next;
    });

  const check = (r: Pick<FlySiteRecord, "image" | "settings" | "secrets" | "resources">) => {
    if (!options.allowImageTags && !pinnedImage(r.image))
      throw new HostingError(
        "invalid_input",
        `The image ${r.image} is not pinned by digest. Use <name>@sha256:<digest>, so every site runs exactly the release that was tested.`,
      );
    if (Object.keys(r.settings).some((k) => k in r.secrets))
      throw new HostingError("invalid_input", "After the change a name would be both a setting and a secret. Give it once.");
    if ("ENID_TRUSTED_PROXIES" in r.secrets)
      throw new HostingError("invalid_input", "ENID_TRUSTED_PROXIES is set by the driver, to the proxies Fly puts in front. Leave it out.");
    guestFor(r.resources);
  };

  /* ---------- Fly, made to match a record ---------- */
  /** Puts the site's secrets on Fly and takes away the ones it no longer has. */
  async function ensureSecrets(r: FlySiteRecord): Promise<Digests> {
    const path = `/apps/${namesOf(r.id).app}/secrets`;
    const listed = await api.request({ path, what: `Reading the secret names of ${r.id}`, schema: FlySecrets });
    const old = (listed.secrets ?? []).map((s) => s.name).filter((name) => !(name in r.secrets));
    if (!old.length && !Object.keys(r.secrets).length) return { version: undefined, of: {} };
    const set = await resolveSecrets(options.secrets, r.secrets, async (values) => {
      envFile({ ...r.settings, ...values }); // The same checks as a server's environment file.
      return api.request({
        method: "POST",
        path,
        body: { values: { ...Object.fromEntries(old.map((name) => [name, null])), ...values } },
        what: `Storing the secrets of ${r.id}`,
        schema: FlySecrets,
        secret: true,
      });
    });
    const version = set.version ?? set.Version;
    const of = Object.fromEntries(
      Object.keys(r.secrets).map((name) => [name, set.secrets?.find((s) => s.name === name)?.digest ?? `version ${version}`]),
    );
    return { version, of };
  }

  function machineConfig(r: FlySiteRecord, role: "web" | "tick", digests: Digests): { config: Record<string, unknown>; hash: string } {
    const n = namesOf(r.id);
    const common = {
      image: r.image,
      restart: { policy: "always" },
      auto_destroy: false,
      stop_config: { signal: "SIGTERM", timeout: "20s" },
    };
    const config =
      role === "web"
        ? {
            ...common,
            guest: guestFor(r.resources),
            init: { cmd: ["start"] },
            env: { ...r.settings, PORT: String(port), ENID_TRUSTED_PROXIES: TRUSTED_PROXIES },
            services: [
              {
                protocol: "tcp",
                internal_port: port,
                // Off, both ways: a request must never wake a site the platform suspended.
                autostart: false,
                autostop: "off",
                ports: [
                  { port: 80, handlers: ["http"], force_https: true },
                  {
                    port: 443,
                    handlers: ["tls", "http"],
                    http_options: { response: { headers: { "Strict-Transport-Security": "max-age=31536000" } } },
                  },
                ],
              },
            ],
          }
        : {
            ...common,
            guest: guestFor({ memoryMb: 256, cpus: 1 }),
            env: { ENID_TICK_URL: `https://${n.host}/_enid/tick` },
            processes: [{ cmd: ["tick"], ignore_app_secrets: true, secrets: [{ env_var: "ENID_TICK_SECRET", name: "ENID_TICK_SECRET" }] }],
          };
    // What the machine was made from. When it is the same, the machine is left alone: any update restarts it.
    const secrets = role === "web" ? digests.of : { ENID_TICK_SECRET: digests.of.ENID_TICK_SECRET };
    const hash = createHash("sha256")
      .update(inOrder([config, secrets, ports]))
      .digest("hex");
    return { config: { ...config, metadata: { enid_site: r.id } }, hash };
  }

  const machines = async (id: string) =>
    (await api.request({
      path: `/apps/${namesOf(id).app}/machines`,
      what: `Reading the machines of ${id}`,
      schema: z.array(FlyMachine),
      missing: true,
    })) ?? [];
  const settle = (id: string, machine: string) =>
    api.request({
      path: `/apps/${namesOf(id).app}/machines/${machine}/wait?state=settled&timeout=60`,
      what: `Waiting for a machine of ${id}`,
      schema: Anything,
    });
  const act = (id: string, machine: string, action: "start" | "stop") =>
    api.request({
      method: "POST",
      path: `/apps/${namesOf(id).app}/machines/${machine}/${action}`,
      what: `${action === "start" ? "Starting" : "Stopping"} a machine of ${id}`,
      schema: Anything,
    });
  const destroy = (id: string, machine: string) =>
    api.request({
      method: "DELETE",
      path: `/apps/${namesOf(id).app}/machines/${machine}?force=true`,
      what: `Removing a machine of ${id}`,
      schema: Anything,
      missing: true,
    });
  const running = (m: FlyMachine) => m.state === "started" || m.state === "starting" || m.state === "restarting";

  /** The machine of this name as the record says it: made, updated only when it differs, and started. */
  async function ensureMachine(r: FlySiteRecord, role: "web" | "tick", digests: Digests, found: FlyMachine[]): Promise<void> {
    const n = namesOf(r.id);
    const path = `/apps/${n.app}/machines`;
    const { config, hash } = machineConfig(r, role, digests);
    const keep = (value: string | undefined) => edit(r.id, (site) => ({ ...site, made: { ...site.made, [role]: value } }));
    const version = digests.version === undefined ? {} : { min_secrets_version: digests.version };
    const [kept, ...extra] = found.filter((m) => m.name === n[role]);
    for (const m of extra) await destroy(r.id, m.id);
    if (!kept) {
      const made = await api.request({
        method: "POST",
        path,
        body: { name: n[role], region, config, ...version },
        what: `Creating the ${role} machine of ${r.id}`,
        schema: FlyMachine,
      });
      await keep(`${made.id} ${hash}`);
      await settle(r.id, made.id);
      return;
    }
    const same = r.made?.[role] === `${kept.id} ${hash}` && kept.config?.image === r.image;
    if (same && running(kept)) return;
    if (!same) {
      // Forgotten first: if the answer is lost, the machine is not known to be either the old or the new.
      await keep(undefined);
      await api.request({
        method: "POST",
        path: `${path}/${kept.id}`,
        body: { config, ...version },
        what: `Updating the ${role} machine of ${r.id}`,
        schema: FlyMachine,
      });
      await keep(`${kept.id} ${hash}`);
    }
    // Starting a machine that is still changing is refused; and an update leaves a stopped one stopped.
    await settle(r.id, kept.id);
    const now = (await machines(r.id)).find((m) => m.id === kept.id);
    if (now && !running(now)) await act(r.id, kept.id, "start");
  }

  async function stopAll(id: string): Promise<void> {
    // Every machine is told, whatever came of telling the others, and looked at until it is down: a
    // hostile site must not stay up because one of its machines keeps crashing or a stop was lost.
    let why = "";
    for (let n = 0; ; n++) {
      const up = (await machines(id)).filter((m) => (n ? running(m) || m.state === "stopping" : !DOWN.has(m.state)));
      if (!up.length) return;
      if (n === 10)
        throw new HostingError(
          "server",
          `${id} is still running on Fly after it was told to stop. Run the step again, or stop its machines on Fly.${why}`,
        );
      if (n) await sleep(3000);
      const told = await Promise.allSettled(up.filter((m) => m.state !== "stopping").map((m) => act(id, m.id, "stop")));
      const failed = told.find((t) => t.status === "rejected");
      if (failed) why = ` ${failed.reason instanceof Error ? failed.reason.message : "Fly did not answer."}`;
    }
  }

  const certificate = (id: string, hostname: string) =>
    api.request({
      path: `/apps/${namesOf(id).app}/certificates/${hostname}`,
      what: `Reading the certificate of ${hostname}`,
      schema: FlyCertificate,
      missing: true,
    });
  async function ensureHostname(id: string, hostname: string): Promise<void> {
    if (await certificate(id, hostname)) return;
    await api.request({
      method: "POST",
      path: `/apps/${namesOf(id).app}/certificates/acme`,
      body: { hostname },
      what: `Adding ${hostname} to ${id}`,
      schema: FlyCertificate,
    });
  }

  async function apply(r: FlySiteRecord): Promise<void> {
    await ensureApp(place(r.id));
    // Stopped before anything else is asked of Fly, so no later failure leaves a suspended site running.
    if (r.suspended) await stopAll(r.id);
    await ensurePolicy(place(r.id), ports, () => stopAll(r.id), sleep);
    await ensureAddresses(place(r.id));
    if (databaseApp) await ensureDatabaseAddress(place(r.id), databaseApp);
    for (const hostname of r.hostnames) await ensureHostname(r.id, hostname);
    // The rest is applied by resumeSite: updating a machine could start it.
    if (r.suspended) return;
    const digests = await ensureSecrets(r);
    const found = await machines(r.id);
    await ensureMachine(r, "web", digests, found);
    if ("ENID_TICK_SECRET" in r.secrets && !r.agentsStopped) await ensureMachine(r, "tick", digests, found);
    else await removeTick(r.id, found);
  }

  async function removeTick(id: string, found: FlyMachine[]): Promise<void> {
    for (const m of found) if (m.name === namesOf(id).tick) await destroy(id, m.id);
  }

  async function domainStatus(id: string, input: string) {
    parse(SiteId, id, "site id");
    const hostname = parse(Hostname, input, "hostname");
    const site = await find(id);
    if (!site.hostnames.includes(hostname))
      throw new HostingError("not_found", `Site ${id} does not hold ${hostname}. Add it with addDomain first.`);
    const c = await api.request({
      method: "POST",
      path: `/apps/${namesOf(id).app}/certificates/${hostname}/check`,
      what: `Checking the DNS of ${hostname}`,
      schema: FlyCertificate,
      missing: true,
    });
    if (!c)
      throw new HostingError("conflict", `${hostname} is not on the site's app at Fly. Add it with addDomain again, which puts it back.`);
    const dns =
      c.validation?.alpn_configured || c.validation?.http_configured
        ? "points_here"
        : !c.dns_records
          ? "unknown"
          : c.dns_records.resolved_addresses?.length
            ? "elsewhere"
            : "missing";
    const need = c.dns_requirements;
    const own = need?.ownership;
    const records = [
      ...(need?.a ?? []).map((value) => ({ type: "A", name: hostname, value })),
      ...(need?.aaaa ?? []).map((value) => ({ type: "AAAA", name: hostname, value })),
      ...(own?.name && own.app_value ? [{ type: "TXT", name: own.name, value: own.app_value }] : []),
    ];
    const issued = (c.certificates ?? []).some((x) => x.source === "fly" && (x.issued?.length ?? 0) > 0);
    return parse(DomainStatus, { hostname, site: id, approved: true, dns, certificate: issued, records }, "domain status");
  }

  /** The status the site answers its health path with, from the internet as a visitor would. */
  async function answered(id: string): Promise<number | null> {
    try {
      const r = await send(`https://${namesOf(id).host}${healthPath}`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      await r.body?.cancel();
      return r.status >= 100 && r.status <= 599 ? r.status : null;
    } catch {
      return null;
    }
  }

  return {
    async createSite(input) {
      const spec = parse(SiteSpec, input, "site");
      return change(spec.id, async () => {
        check(spec);
        const record = await serial("store", async (): Promise<FlySiteRecord> => {
          const existing = (await all()).find((r) => r.id === spec.id);
          const of = (r: Pick<FlySiteRecord, "image" | "settings" | "secrets" | "resources">) =>
            inOrder([r.image, r.settings, r.secrets, r.resources]);
          if (existing && of(existing) !== of(spec))
            throw new HostingError(
              "conflict",
              `Site ${spec.id} already exists with another image, settings, secrets, or resources. Change it with updateSite.`,
            );
          if (existing) return existing;
          const made = { ...spec, hostnames: [platformHostname(spec.id, platformDomain)], suspended: false, agentsStopped: false };
          await put(made);
          return made;
        });
        await apply(record);
        return parse(SiteHandle, { id: record.id, hostname: record.hostnames[0] }, "site handle");
      });
    },

    updateSite: (id, input) =>
      change(id, async () => {
        const c = parse(SiteChange, input, "site change");
        const next = await edit(id, (site) => {
          const changed = {
            ...site,
            ...(c.image ? { image: c.image } : {}),
            ...(c.settings ? { settings: c.settings } : {}),
            ...(c.secrets ? { secrets: c.secrets } : {}),
            ...(c.resources ? { resources: c.resources } : {}),
          };
          check(changed);
          return changed;
        });
        await apply(next);
      }),

    suspendSite: (id) =>
      change(id, async () => {
        await edit(id, (site) => ({ ...site, suspended: true }));
        await stopAll(id);
      }),

    resumeSite: (id) => change(id, async () => apply(await edit(id, (site) => ({ ...site, suspended: false })))),

    deleteSite: (id) =>
      change(id, async () => {
        // The record stays until the app and its secrets are really gone.
        await removeApp(place(id), sleep);
        if (databaseApp) await removeDatabaseAddress(place(id), databaseApp);
        await serial("store", () => options.store.remove(id));
      }),

    addDomain: (id, input) =>
      change(id, async () => {
        const hostname = parse(Hostname, input, "hostname");
        // Held in the store first, so two sites cannot take one hostname; a failure at Fly is retried by adding again.
        await edit(id, (site, records) =>
          mayAddHostname(records, id, hostname, platformDomain, reserved) ? { ...site, hostnames: [...site.hostnames, hostname] } : site,
        );
        await ensureHostname(id, hostname);
        return domainStatus(id, hostname);
      }),

    removeDomain: (id, input) =>
      change(id, async () => {
        const hostname = parse(Hostname, input, "hostname");
        if (!mayRemoveHostname(await all(), id, hostname, platformDomain)) return;
        // Fly first, then the store: until it is gone there, no other site can take it.
        await api.request({
          method: "DELETE",
          path: `/apps/${namesOf(id).app}/certificates/${hostname}`,
          what: `Removing ${hostname} from ${id}`,
          schema: Anything,
          missing: true,
        });
        await edit(id, (site) => ({ ...site, hostnames: site.hostnames.filter((h) => h !== hostname) }));
      }),

    domainStatus,

    async status(id) {
      parse(SiteId, id, "site id");
      const site = await find(id);
      const n = namesOf(id);
      const found = await machines(id);
      const one = (name: string): ContainerStatus => {
        const m = found.find((x) => x.name === name);
        const state = m ? STATES[m.state] : "missing";
        if (!m || !state) return { state: m ? "dead" : "missing", restarts: 0, startedAt: null };
        const events = m.events ?? [];
        const started = events.find((e) => e.status === "started")?.timestamp;
        return {
          state,
          // Fly keeps the last few events of a machine's version, so this counts recent ones, not all.
          restarts: events.filter((e) => e.type === "exit" && e.source === "flyd").length,
          startedAt: started === undefined ? null : new Date(started).toISOString(),
        };
      };
      const [web, tick] = [one(n.web), one(n.tick)];
      const down = web.state !== "running" || ("ENID_TICK_SECRET" in site.secrets && !site.agentsStopped && tick.state !== "running");
      return parse(
        SiteStatus,
        {
          id,
          state: site.suspended ? "suspended" : down ? "failing" : "running",
          image: site.image,
          hostnames: site.hostnames,
          web,
          tick,
          answered: web.state === "running" ? await answered(id) : null,
          agentsStopped: site.agentsStopped,
        },
        "site status",
      );
    },

    stopAgents: (id) =>
      change(id, async () => {
        // The store first, so nothing that runs apply starts the tick again.
        await edit(id, (site) => ({ ...site, agentsStopped: true }));
        await removeTick(id, await machines(id));
      }),

    startAgents: (id) => change(id, async () => apply(await edit(id, (site) => ({ ...site, agentsStopped: false })))),

    /** The newest lines Fly still has: at most 100, from the last day. */
    async logs(id, input) {
      parse(SiteId, id, "site id");
      const o = parse(LogsOptions, input ?? {}, "logs options");
      const site = await find(id);
      const n = namesOf(id);
      const machine = (await machines(id)).find((m) => m.name === n[o.container]);
      if (!machine)
        throw new HostingError(
          "not_found",
          `The ${o.container} machine of ${id} has no logs: it does not exist. Check status, then resume or update the site.`,
        );
      const { data } = await api.request({
        path: `/apps/${n.app}/logs?instance=${machine.id}`,
        what: `Reading the logs of ${id}`,
        schema: FlyLogs,
        base: LOGS_API,
      });
      const lines = (data ?? []).map(({ attributes: a }) => `${a.timestamp ?? ""} ${a.message ?? ""}`.trim()).slice(-o.lines);
      return resolveSecrets(options.secrets, site.secrets, async (values) => redact(lines, Object.values(values)));
    },
  };
}
