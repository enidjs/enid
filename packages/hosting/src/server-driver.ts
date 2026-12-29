/**
 * The server driver (hosting design, amendment of November 29): one Linux server, reached over
 * SSH, running each site as Docker containers from the one Enid image, behind Caddy.
 * Security-critical: provisioning, secrets, and the Caddy ask endpoint all go through here.
 *
 * Each site has, on the server:
 * - its own Linux user and group (enid-<id>, id UID_BASE + slot), which its containers run as, so
 *   no site's process can read another's environment through /proc, even outside its container;
 * - /srv/enid/sites/<id>/ (0700, root): site.json (no secrets, only references), env (0600, its
 *   settings and resolved secrets, read by Docker), and tick.env (0600, the tick's one secret);
 * - a network of its own, a web container (port PORT_BASE + slot on 127.0.0.1 only) and, when it
 *   has ENID_TICK_SECRET, a tick container: every capability dropped, no new privileges, a
 *   read-only root filesystem, and memory, CPU, and process limits;
 * - its hostnames in the Caddyfile, which the driver writes whole from every site's state.
 *
 * Every remote command is an argument list built from checked values; the shell scripts are the
 * constants in SCRIPTS and take their values as arguments ("$1"), never spliced in. Secrets are
 * resolved through the broker only to write the environment files (on standard input) and to
 * redact logs. One driver serializes its operations; one control plane per server.
 */
import type { SecretBroker } from "@enidjs/core";
import { approvedHostnames, caddyfile, checkAppsDomain, PER_HOST_METRICS_CADDY, type CaddyOptions } from "./caddy";
import type { ComputeDriver, FrontDoor } from "./drivers";
import { envFile, redact, resolveSecrets } from "./env";
import { check, type Remote } from "./remote";
import {
  APPS_DIR,
  checkPlatformDomain,
  freeSlot,
  LABEL,
  mayAddHostname,
  mayRemoveHostname,
  names,
  platformHostname,
  portOf,
  SiteRecord,
  SITES_DIR,
  uidOf,
} from "./rules";
import {
  AppRoute,
  ContainerState,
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
  Upstream,
  type ContainerStatus,
} from "./schemas";

export interface ServerDriverOptions {
  remote: Remote;
  /** Resolves the sites' secret references. */
  secrets: SecretBroker;
  /** Site hostnames are <id>.<platformDomain>. */
  platformDomain: string;
  /** The server's public addresses, for domainStatus's DNS check. Without them, dns is "unknown". */
  publicAddresses?: readonly string[];
  /** Accept image tags as well as digests. For tests: production images are pinned by digest. */
  allowImageTags?: boolean;
  /** Caddy's settings (the certificate email; Caddy's own CA in tests). */
  caddy?: CaddyOptions;
  /** The Caddyfile Caddy runs. Default /etc/caddy/Caddyfile. */
  caddyfilePath?: string;
  /** Caddy's data directory, where certificates are kept. Default /var/lib/caddy/.local/share/caddy (the Debian package). */
  caddyDataPath?: string;
  /** The port the image's web server listens on. Default 3000. */
  containerPort?: number;
  /** The path status asks for. Default /. */
  healthPath?: string;
  /** Paths the image writes to, mounted as small tmpfs. Default /tmp and Next's cache. */
  writablePaths?: readonly string[];
  /**
   * Domains no site may add as a custom hostname, nor any name under them: the operator's own
   * (the control plane, the marketing site, the server's name). The platform domain always is.
   */
  reservedDomains?: readonly string[];
  /**
   * Serve apps that run on a private network this server is joined to (frontDoor), with their own
   * hostnames under this domain. Never one the platform or its sites share a registered domain with.
   */
  appsDomain?: string;
}

/** The server driver, and the server's front door for apps that run elsewhere. */
export interface ServerDriver extends ComputeDriver {
  readonly frontDoor: FrontDoor;
}

/** Every command takes this lock on the server, so no two run at once, even from two drivers. */
export const SERVER_LOCK = "/run/enid-hosting.lock";
/** A command still running on the server after this many seconds is stopped there. */
export const SERVER_TIMEOUT_SECONDS = 540;

/** The scripts the driver runs, each with its values as arguments. Exported for the tests. */
export const SCRIPTS = {
  /** $1: the path. Standard input: the content. Writes atomically, mode $2, directories 0700. */
  write: 'set -e; umask 077; mkdir -p -- "$(dirname -- "$1")"; cat > "$1.tmp"; chmod "$2" "$1.tmp"; mv -f -- "$1.tmp" "$1"',
  /** $1: the sites directory. Prints each site.json on its own line. */
  readAll: 'for f in "$1"/*/site.json; do if [ -f "$f" ]; then cat -- "$f"; echo; fi; done',
  /** $1: the apps directory. Prints each app's route on its own line. */
  readApps: 'for f in "$1"/*.json; do if [ -f "$f" ]; then cat -- "$f"; echo; fi; done',
  /** $1: the user, $2: its uid and gid. Creates both if missing, then checks they are what was asked. */
  user: 'set -e; getent group "$1" >/dev/null || groupadd --system --gid "$2" "$1"; getent passwd "$1" >/dev/null || useradd --system --uid "$2" --gid "$2" --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$1"; [ "$(id -u "$1")" = "$2" ] && [ "$(id -g "$1")" = "$2" ] || { echo "the user $1 exists with another id" >&2; exit 3; }',
  /** $1: the network, $2: the site id, $3: the label's name. */
  network: 'docker network inspect "$1" >/dev/null 2>&1 || docker network create --driver bridge --label "$3=$2" "$1" >/dev/null',
  /** $@: container names. Removes each that exists. */
  remove: 'for c in "$@"; do if docker container inspect "$c" >/dev/null 2>&1; then docker rm -f "$c" >/dev/null; fi; done',
  /** $@: container names. Stops each that exists. */
  stop: 'for c in "$@"; do if docker container inspect "$c" >/dev/null 2>&1; then docker stop -t 20 "$c" >/dev/null; fi; done',
  /** $@: container names. One line each: "<status json> <restarts> <started json>", or "missing". */
  inspect:
    'docker version >/dev/null 2>&1 || { echo "Docker is not answering" >&2; exit 1; }; for c in "$@"; do docker container inspect --format "{{json .State.Status}} {{.RestartCount}} {{json .State.StartedAt}}" "$c" 2>/dev/null || echo missing; done',
  /** $1: the URL. Prints the HTTP status, or 000. */
  answer: 'curl -s -o /dev/null -w "%{http_code}" --max-time 5 -- "$1" || true',
  /** $1: the container, $2: lines. Standard output and error together. */
  logs: 'docker logs --timestamps --tail "$2" "$1" 2>&1',
  /** $1: network, $2: site directory, $3: user. Removes each that exists. */
  purge:
    'set -e; if docker network inspect "$1" >/dev/null 2>&1; then docker network rm "$1" >/dev/null; fi; rm -rf -- "$2"; if getent passwd "$3" >/dev/null; then userdel "$3"; fi; if getent group "$3" >/dev/null; then groupdel "$3"; fi',
  /** $1: the Caddyfile. Standard input: the new file. Validates, swaps, reloads; restores the old file if the reload fails. */
  caddy:
    'f="$1"; umask 022; cat > "$f.new" || exit 2; if ! caddy validate --config "$f.new" --adapter caddyfile >/dev/null 2>"$f.err"; then cat "$f.err" >&2; rm -f "$f.new" "$f.err"; exit 3; fi; if [ -f "$f" ]; then cp -p "$f" "$f.prev"; fi; mv -f "$f.new" "$f"; if ! caddy reload --config "$f" --adapter caddyfile --force >/dev/null 2>"$f.err"; then cat "$f.err" >&2; if [ -f "$f.prev" ]; then mv -f "$f.prev" "$f"; caddy reload --config "$f" --adapter caddyfile --force >/dev/null 2>&1; fi; rm -f "$f.err"; exit 4; fi; rm -f "$f.err" "$f.prev"',
  /** Caddy's version line, e.g. "v2.11.9 h1:…". */
  caddyVersion: "caddy version",
  /** $1: a file. Removes it if it is there. */
  removeFile: 'rm -f -- "$1"',
  /** $1: hostname. The addresses it resolves to, one per line; nothing when it does not resolve. */
  resolve: 'getent ahosts "$1" | while read -r a _; do echo "$a"; done | sort -u',
  /** $1: Caddy's certificates directory, $2: hostname. Prints the hostname if Caddy holds a certificate for it. */
  certificate: 'if [ -d "$1" ]; then find "$1" -mindepth 2 -maxdepth 2 -type d -name "$2" -print -quit; fi',
} as const;

/** Whether `caddy version`'s line names a release (not a pre-release) of a Caddy whose per-host metrics are bounded (PER_HOST_METRICS_CADDY). */
export function caddySupportsPerHostMetrics(versionLine: string): boolean {
  // Caddy's own builds print "v2.11.2 h1:…"; Debian's package prints "2.11.2". A pre-release is refused.
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(versionLine.trim());
  if (!m) return false;
  const have = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) if (have[i] !== PER_HOST_METRICS_CADDY[i]) return (have[i] ?? 0) > (PER_HOST_METRICS_CADDY[i] ?? 0);
  return true;
}

const PATH = /^\/[A-Za-z0-9._/-]{0,255}$/;
const checkPath = (p: string, what: string): string => {
  if (!PATH.test(p) || p.split("/").includes(".."))
    throw new HostingError(
      "invalid_input",
      `The ${what} "${p}" is not an absolute path of letters, digits, and . _ / -. Give one such as /etc/caddy/Caddyfile.`,
    );
  return p;
};

export function serverDriver(options: ServerDriverOptions): ServerDriver {
  const remote = options.remote;
  const platformDomain = checkPlatformDomain(options.platformDomain);
  const caddyfilePath = checkPath(options.caddyfilePath ?? "/etc/caddy/Caddyfile", "Caddyfile path");
  const caddyData = checkPath(options.caddyDataPath ?? "/var/lib/caddy/.local/share/caddy", "Caddy data path");
  const containerPort = options.containerPort ?? 3000;
  if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535)
    throw new HostingError(
      "invalid_input",
      `The container port ${containerPort} is not a port. Use the port the image listens on, e.g. 3000.`,
    );
  const healthPath = options.healthPath ?? "/";
  if (!/^\/[A-Za-z0-9._~/-]{0,200}$/.test(healthPath))
    throw new HostingError("invalid_input", `The health path "${healthPath}" is not a plain path. Use e.g. / or /health.`);
  const writable = (options.writablePaths ?? ["/tmp", "/app/.next/cache"]).map((p) => checkPath(p, "writable path"));
  const publicAddresses = [...(options.publicAddresses ?? [])];
  // Caddy is configured once here, so a bad email fails when the driver is made, not mid-operation.
  caddyfile([], options.caddy);

  const appsDomain = options.appsDomain === undefined ? undefined : checkAppsDomain(options.appsDomain, platformDomain);
  const reserved = [...(options.reservedDomains ?? []).map((d) => checkPlatformDomain(d)), ...(appsDomain ? [appsDomain] : [])];
  /** Every command runs under the server's lock, and is stopped on the server if it runs too long. */
  const exec = (argv: readonly string[], stdin?: string) =>
    remote.run({ argv: ["flock", SERVER_LOCK, "timeout", String(SERVER_TIMEOUT_SECONDS), ...argv], stdin });
  const sh = (script: string, args: readonly string[], stdin?: string) => exec(["sh", "-c", script, "sh", ...args], stdin);
  const run = async (what: string, script: string, args: readonly string[], stdin?: string) => check(await sh(script, args, stdin), what);

  /* ---------- one operation at a time ---------- */
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  /* ---------- state on the server ---------- */
  async function readAll(): Promise<SiteRecord[]> {
    const out = (await run("Reading the sites' state", SCRIPTS.readAll, [SITES_DIR])).stdout;
    const records: SiteRecord[] = [];
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw new HostingError(
          "conflict",
          `A site's state file in ${SITES_DIR} is not JSON. Inspect it on the server, then fix or remove it.`,
        );
      }
      records.push(parse(SiteRecord, value, "site state read from the server"));
    }
    const ids = new Set<string>();
    for (const r of records) {
      if (ids.has(r.id)) throw new HostingError("conflict", `Two state files on the server name site ${r.id}. Remove the stray one.`);
      ids.add(r.id);
    }
    return records;
  }

  async function find(id: string): Promise<{ records: SiteRecord[]; site: SiteRecord }> {
    const records = await readAll();
    const site = records.find((r) => r.id === id);
    if (!site) throw new HostingError("not_found", `There is no site ${id} on this server. Check the id, or create the site.`);
    return { records, site };
  }

  const writeFile = (path: string, content: string, mode: string) => run(`Writing ${path}`, SCRIPTS.write, [path, mode], content);
  const writeRecord = (r: SiteRecord) =>
    writeFile(`${names(r.id).dir}/site.json`, `${JSON.stringify(parse(SiteRecord, r, "site state"))}\n`, "600");

  /** The environment files, with the secrets resolved only while they are written. */
  async function writeEnv(r: SiteRecord): Promise<void> {
    const n = names(r.id);
    await resolveSecrets(options.secrets, r.secrets, async (values) => {
      await writeFile(`${n.dir}/env`, envFile({ ...r.settings, ...values }), "600");
      if (values.ENID_TICK_SECRET !== undefined)
        await writeFile(
          `${n.dir}/tick.env`,
          envFile({ ENID_TICK_SECRET: values.ENID_TICK_SECRET, ENID_TICK_URL: `http://${n.web}:${containerPort}/_enid/tick` }),
          "600",
        );
      // A site whose tick secret was taken away keeps no copy of it.
      else await run(`Removing the tick's environment of ${r.id}`, SCRIPTS.removeFile, [`${n.dir}/tick.env`]);
    });
  }

  const hasTick = (r: SiteRecord) => "ENID_TICK_SECRET" in r.secrets;

  function containerArgs(r: SiteRecord, role: "web" | "tick"): string[] {
    const n = names(r.id);
    const uid = uidOf(r);
    const memory = role === "web" ? r.resources.memoryMb : Math.min(r.resources.memoryMb, 256);
    return [
      "docker",
      "run",
      "--detach",
      "--name",
      n[role],
      "--hostname",
      n[role],
      "--restart",
      "unless-stopped",
      "--user",
      `${uid}:${uid}`,
      "--read-only",
      ...writable.flatMap((p) => ["--tmpfs", `${p}:rw,noexec,nosuid,nodev,size=128m,mode=0700,uid=${uid},gid=${uid}`]),
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges=true",
      "--memory",
      `${memory}m`,
      "--memory-swap",
      `${memory}m`,
      "--cpus",
      String(role === "web" ? r.resources.cpus : Math.min(r.resources.cpus, 0.5)),
      "--pids-limit",
      String(role === "web" ? r.resources.pids : 64),
      "--network",
      n.network,
      // The server's PostgreSQL, by the name the starter image uses for it. The tick needs no database.
      ...(role === "web" ? ["--add-host", "db:host-gateway"] : []),
      ...(role === "web" ? ["--publish", `127.0.0.1:${portOf(r)}:${containerPort}`] : []),
      "--env-file",
      `${n.dir}/${role === "web" ? "env" : "tick.env"}`,
      "--label",
      `${LABEL}=${r.id}`,
      "--log-opt",
      "max-size=10m",
      "--log-opt",
      "max-file=3",
      "--",
      r.image,
      role === "web" ? "start" : "tick",
    ];
  }

  /** Recreates the site's containers from its state, so they pick up its image and environment. */
  async function startContainers(r: SiteRecord): Promise<void> {
    const n = names(r.id);
    await run(`Removing the old containers of ${r.id}`, SCRIPTS.remove, [n.web, n.tick]);
    check(await exec(containerArgs(r, "web")), `Starting the web container of ${r.id}`);
    if (hasTick(r) && !r.agentsStopped) check(await exec(containerArgs(r, "tick")), `Starting the tick container of ${r.id}`);
  }

  /* ---------- apps that run elsewhere: only their routes are here ---------- */
  async function readApps(): Promise<AppRoute[]> {
    if (!appsDomain) return [];
    const out = (await run("Reading the apps' routes", SCRIPTS.readApps, [APPS_DIR])).stdout;
    return out
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          throw new HostingError("conflict", `An app's route in ${APPS_DIR} is not JSON. Inspect it on the server, then fix or remove it.`);
        }
        return parse(AppRoute, value, "app route read from the server");
      });
  }

  async function writeCaddy(records: readonly SiteRecord[], routes?: readonly AppRoute[]): Promise<void> {
    const apps = appsDomain ? { domain: appsDomain, routes: routes ?? (await readApps()) } : undefined;
    // Per-host metrics on a Caddy older than PER_HOST_METRICS_CADDY would give every Host header a
    // client sends its own series. On such a Caddy, or one whose version cannot be read, the file is
    // written without them, as when the option is off: a suspend or a delete is never held up by
    // metrics, and the reader sees no per-host series (bandwidth not measured).
    let perHostMetrics = false;
    if (options.caddy?.perHostMetrics) {
      const version = await sh(SCRIPTS.caddyVersion, []);
      perHostMetrics = version.code === 0 && caddySupportsPerHostMetrics(version.stdout);
    }
    const text = caddyfile(
      records.map((r) => ({ id: r.id, port: portOf(r), hostnames: r.hostnames, suspended: r.suspended })),
      { ...options.caddy, perHostMetrics, platformDomain, ...(apps ? { apps } : {}) },
    );
    await run("Updating Caddy's configuration", SCRIPTS.caddy, [caddyfilePath], text);
  }

  const checkImage = (image: string) => {
    if (!options.allowImageTags && !pinnedImage(image))
      throw new HostingError(
        "invalid_input",
        `The image ${image} is not pinned by digest. Use <name>@sha256:<digest>, so every site runs exactly the release that was tested.`,
      );
  };

  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  async function provision(r: SiteRecord, records: SiteRecord[]): Promise<void> {
    const n = names(r.id);
    await run(`Creating the Linux user of ${r.id}`, SCRIPTS.user, [n.user, String(uidOf(r))]);
    await writeRecord(r);
    await writeEnv(r);
    await run(`Creating the network of ${r.id}`, SCRIPTS.network, [n.network, r.id, LABEL]);
    if (r.suspended) await run(`Stopping ${r.id}`, SCRIPTS.stop, [n.web, n.tick]);
    else await startContainers(r);
    await writeCaddy(records.filter((x) => x.id !== r.id).concat(r));
  }

  async function containerStatus(r: SiteRecord): Promise<[ContainerStatus, ContainerStatus]> {
    const n = names(r.id);
    const lines = (await run(`Reading the containers of ${r.id}`, SCRIPTS.inspect, [n.web, n.tick])).stdout.trim().split("\n");
    const one = (line: string | undefined): ContainerStatus => {
      if (!line || line.trim() === "missing") return { state: "missing", restarts: 0, startedAt: null };
      const m = /^"([a-z]+)" (\d+) "([^"]{0,64})"$/.exec(line.trim());
      if (!m) throw new HostingError("server", `docker inspect printed something unexpected for ${r.id}. Check Docker on the server.`);
      return { state: ContainerState.parse(m[1]), restarts: Number(m[2]), startedAt: m[3] || null };
    };
    return [one(lines[0]), one(lines[1])];
  }

  /** Whether the hostname's DNS leads to this server, and whether Caddy holds a certificate for it. */
  async function reached(id: string, hostname: string): Promise<DomainStatus> {
    const resolved = await sh(SCRIPTS.resolve, [hostname]);
    const addresses = resolved.stdout
      .split("\n")
      .map((a) => a.trim())
      .filter(Boolean);
    const dns = !addresses.length
      ? "missing"
      : !publicAddresses.length
        ? "unknown"
        : addresses.some((a) => publicAddresses.includes(a))
          ? "points_here"
          : "elsewhere";
    const cert = (
      await run(`Looking for the certificate of ${hostname}`, SCRIPTS.certificate, [`${caddyData}/certificates`, hostname])
    ).stdout.trim();
    return parse(DomainStatus, { hostname, site: id, approved: true, dns, certificate: cert !== "" }, "domain status");
  }

  const needsApps = () => {
    if (!appsDomain) throw new HostingError("unsupported", "This server serves no apps. Give the driver an appsDomain first.");
  };
  const routePath = (id: string) => `${APPS_DIR}/${id}.json`;
  const frontDoor: FrontDoor = {
    route: (input) =>
      serial(async () => {
        needsApps();
        const route = parse(AppRoute, input, "app route");
        const [records, routes] = [await readAll(), await readApps()];
        const had = routes.find((r) => r.id === route.id);
        const next = routes.filter((r) => r.id !== route.id).concat(route);
        // Two holders of one id or hostname are refused before anything is written.
        if (records.some((r) => r.id === route.id))
          throw new HostingError("conflict", `${route.id} is a site on this server, so no app can have its name. Choose another.`);
        approvedHostnames([...records, ...next]);
        // The route first, so a site's change right after writes the same Caddyfile; put back if Caddy refuses it.
        await writeFile(routePath(route.id), `${JSON.stringify(route)}\n`, "600");
        try {
          await writeCaddy(records, next);
        } catch (e) {
          if (had) await writeFile(routePath(route.id), `${JSON.stringify(had)}\n`, "600");
          else await run(`Removing the route of ${route.id}`, SCRIPTS.removeFile, [routePath(route.id)]);
          throw e;
        }
      }),
    unroute: (id) =>
      serial(async () => {
        needsApps();
        parse(SiteId, id, "app id");
        const routes = await readApps();
        if (!routes.some((r) => r.id === id)) return;
        await writeCaddy(
          await readAll(),
          routes.filter((r) => r.id !== id),
        );
        await run(`Removing the route of ${id}`, SCRIPTS.removeFile, [routePath(id)]);
      }),
    // Not in the queue: it changes nothing, and a new version is asked for many times while it starts.
    probe: async (input, path) => {
      needsApps();
      const u = parse(Upstream, input, "app address");
      if (!/^\/[A-Za-z0-9._~/-]{0,200}$/.test(path))
        throw new HostingError("invalid_input", `The health path "${path}" is not a plain path. Use e.g. / or /health.`);
      const out = check(
        await remote.run({ argv: ["timeout", "20", "sh", "-c", SCRIPTS.answer, "sh", `http://[${u.address}]:${u.port}${path}`] }),
        "Asking an app whether it answers",
      ).stdout.trim();
      return /^[1-5]\d\d$/.test(out) ? Number(out) : null;
    },
    domainStatus: (id, input) =>
      serial(async () => {
        needsApps();
        parse(SiteId, id, "app id");
        const hostname = parse(Hostname, input, "hostname");
        if (!(await readApps()).find((r) => r.id === id)?.hostnames.includes(hostname))
          throw new HostingError("not_found", `App ${id} does not hold ${hostname}. Add it with addDomain first.`);
        return reached(id, hostname);
      }),
  };

  return {
    frontDoor,

    createSite: (input) =>
      serial(async () => {
        const spec = parse(SiteSpec, input, "site");
        checkImage(spec.image);
        const records = await readAll();
        const existing = records.find((r) => r.id === spec.id);
        if (
          existing &&
          !same(
            [existing.image, existing.settings, existing.secrets, existing.resources],
            [spec.image, spec.settings, spec.secrets, spec.resources],
          )
        )
          throw new HostingError(
            "conflict",
            `Site ${spec.id} already exists with another image, settings, secrets, or resources. Change it with updateSite.`,
          );
        const record: SiteRecord = existing ?? {
          id: spec.id,
          slot: freeSlot(records),
          image: spec.image,
          settings: spec.settings,
          secrets: spec.secrets,
          resources: spec.resources,
          hostnames: [platformHostname(spec.id, platformDomain)],
          suspended: false,
          agentsStopped: false,
        };
        await provision(record, records);
        return parse(SiteHandle, { id: record.id, hostname: record.hostnames[0], uid: uidOf(record), port: portOf(record) }, "site handle");
      }),

    updateSite: (id, input) =>
      serial(async () => {
        parse(SiteId, id, "site id");
        const change = parse(SiteChange, input, "site change");
        if (change.image) checkImage(change.image);
        const { records, site } = await find(id);
        const next: SiteRecord = {
          ...site,
          ...(change.image ? { image: change.image } : {}),
          ...(change.settings ? { settings: change.settings } : {}),
          ...(change.secrets ? { secrets: change.secrets } : {}),
          ...(change.resources ? { resources: change.resources } : {}),
        };
        if (Object.keys(next.settings).some((k) => k in next.secrets))
          throw new HostingError("invalid_input", "After the change a name would be both a setting and a secret. Give it once.");
        await provision(next, records);
      }),

    suspendSite: (id) =>
      serial(async () => {
        parse(SiteId, id, "site id");
        const { records, site } = await find(id);
        const next = { ...site, suspended: true };
        // Stopped first: a suspended site must not keep running even if Caddy cannot be updated.
        await writeRecord(next);
        await run(`Stopping ${id}`, SCRIPTS.stop, [names(id).web, names(id).tick]);
        await writeCaddy(records.map((r) => (r.id === id ? next : r)));
      }),

    resumeSite: (id) =>
      serial(async () => {
        parse(SiteId, id, "site id");
        const { records, site } = await find(id);
        await provision({ ...site, suspended: false }, records);
      }),

    deleteSite: (id) =>
      serial(async () => {
        parse(SiteId, id, "site id");
        const n = names(id);
        const records = await readAll();
        // Routing first, so nothing reaches a half-removed site; then its machine, secrets, and user.
        // If Caddy cannot be updated, the site is still removed, and the error reported after.
        const routing = await writeCaddy(records.filter((r) => r.id !== id)).then(
          () => undefined,
          (e: unknown) => e,
        );
        await run(`Removing the containers of ${id}`, SCRIPTS.remove, [n.web, n.tick]);
        await run(`Removing the network, secrets, and user of ${id}`, SCRIPTS.purge, [n.network, n.dir, n.user]);
        if (routing) throw routing;
      }),

    addDomain: (id, input) =>
      serial(async () => {
        parse(SiteId, id, "site id");
        const hostname = parse(Hostname, input, "hostname");
        const records = await readAll();
        const added = mayAddHostname(records, id, hostname, platformDomain, reserved);
        const site = records.filter((r) => r.id === id).map((r) => (added ? { ...r, hostnames: [...r.hostnames, hostname] } : r));
        // Caddy first, then the state: a failed reload leaves nothing half-added, and adding again
        // after any failure writes the Caddyfile again.
        await writeCaddy(records.filter((r) => r.id !== id).concat(site));
        if (added) for (const r of site) await writeRecord(r);
        return domainStatus(id, hostname);
      }),

    removeDomain: (id, input) =>
      serial(async () => {
        parse(SiteId, id, "site id");
        const hostname = parse(Hostname, input, "hostname");
        const records = await readAll();
        const removed = mayRemoveHostname(records, id, hostname, platformDomain);
        const site = records
          .filter((r) => r.id === id)
          .map((r) => (removed ? { ...r, hostnames: r.hostnames.filter((h) => h !== hostname) } : r));
        // Caddy first, then the state, as addDomain does: a failed reload leaves the hostname held,
        // and removing again after any failure writes the Caddyfile again.
        await writeCaddy(records.filter((r) => r.id !== id).concat(site));
        if (removed) for (const r of site) await writeRecord(r);
      }),

    domainStatus: (id, input) => serial(() => domainStatus(id, input)),

    status: (id) =>
      serial(async () => {
        parse(SiteId, id, "site id");
        const { site } = await find(id);
        const [web, tick] = await containerStatus(site);
        const code = (
          await run(`Asking ${id} for ${healthPath}`, SCRIPTS.answer, [`http://127.0.0.1:${portOf(site)}${healthPath}`])
        ).stdout.trim();
        const answered = /^[1-5]\d\d$/.test(code) ? Number(code) : null;
        const down = web.state !== "running" || (hasTick(site) && !site.agentsStopped && tick.state !== "running");
        return parse(
          SiteStatus,
          {
            id,
            state: site.suspended ? "suspended" : down ? "failing" : "running",
            image: site.image,
            hostnames: site.hostnames,
            web,
            tick,
            answered,
            agentsStopped: site.agentsStopped,
          },
          "site status",
        );
      }),

    stopAgents: (id) =>
      serial(async () => {
        parse(SiteId, id, "site id");
        const { site } = await find(id);
        // The state first, so nothing that recreates the containers starts the tick again.
        await writeRecord({ ...site, agentsStopped: true });
        await run(`Stopping the agents of ${id}`, SCRIPTS.remove, [names(id).tick]);
      }),

    startAgents: (id) =>
      serial(async () => {
        parse(SiteId, id, "site id");
        const { site } = await find(id);
        const next = { ...site, agentsStopped: false };
        await writeRecord(next);
        if (next.suspended || !hasTick(next)) return;
        await run(`Removing the old tick of ${id}`, SCRIPTS.remove, [names(id).tick]);
        check(await exec(containerArgs(next, "tick")), `Starting the tick container of ${id}`);
      }),

    logs: (id, input) =>
      serial(async () => {
        parse(SiteId, id, "site id");
        const o = parse(LogsOptions, input ?? {}, "logs options");
        const { site } = await find(id);
        const out = await sh(SCRIPTS.logs, [names(id)[o.container], String(o.lines)]);
        if (out.code !== 0)
          throw new HostingError(
            "not_found",
            `The ${o.container} container of ${id} has no logs: it does not exist. Check status, then resume or update the site.`,
          );
        const lines = out.stdout.replace(/\n$/, "").split("\n");
        return resolveSecrets(options.secrets, site.secrets, async (values) => redact(lines, Object.values(values)));
      }),
  };

  async function domainStatus(id: string, input: string) {
    parse(SiteId, id, "site id");
    const hostname = parse(Hostname, input, "hostname");
    const { site } = await find(id);
    if (!site.hostnames.includes(hostname))
      throw new HostingError("not_found", `Site ${id} does not hold ${hostname}. Add it with addDomain first.`);
    return reached(id, hostname);
  }
}
