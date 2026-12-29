/**
 * The drivers' inputs and outputs (hosting design, Part 1). Every driver method parses its input
 * with one of these strict schemas, and parses what it reads back from a server the same way
 * (AGENTS.md rule 6): unknown keys are refused everywhere.
 *
 * The checks here are also what keeps the server safe. A site id becomes a Linux user, container,
 * network, database, and login name; a hostname becomes a line in the Caddyfile; an environment
 * value becomes a line in a file Docker reads. So each is held to a small alphabet that cannot
 * change the structure of any of those: no whitespace, quotes, braces, slashes, or newlines.
 */
import { z } from "zod";

export type HostingErrorCode =
  /** The input was refused by a schema or a rule: change the input. */
  | "invalid_input"
  /** The site, database, or domain does not exist. */
  | "not_found"
  /** It is held by another site, or the state on the server disagrees. */
  | "conflict"
  /** A command on the server, or the database, failed. */
  | "server"
  /** The server or database is not one the driver supports. */
  | "unsupported"
  /** A new version did not start or answer. The version before it still serves. */
  | "unhealthy";

/** Every driver error. The message says what was expected and what to change; it never holds a secret. */
export class HostingError extends Error {
  override name = "HostingError";
  constructor(
    readonly code: HostingErrorCode,
    message: string,
    /** For "unhealthy": the last lines the new version printed, with secret values taken out. Untrusted text. */
    readonly lines: readonly string[] = [],
  ) {
    super(message);
  }
}

/** Parses with a strict schema, turning a failure into a HostingError that names the field. */
export function parse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const issues = r.error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? i.path.join(".") : what}: ${i.message}`)
    .join("; ");
  throw new HostingError("invalid_input", `The ${what} was refused: ${issues}.`);
}

/**
 * A site's id: 3 to 24 lowercase letters, digits, and single hyphens, starting with a letter. It
 * names the site's Linux user (enid-<id>, at most 32 characters), its containers, its network, its
 * database, and its platform hostname (<id>.<platform domain>). Chosen once; never reused.
 */
export const SiteId = z
  .string()
  .regex(
    /^[a-z](?:[a-z0-9]|-(?!-)){1,22}[a-z0-9]$/,
    "use 3 to 24 lowercase letters, digits, and single hyphens, starting with a letter and not ending with a hyphen",
  );
export type SiteId = z.infer<typeof SiteId>;

/** Where an app is on the platform's private network: an address the internet has no route to. */
export const Upstream = z
  .object({
    address: z.string().regex(/^fdaa:[0-9a-f:]{1,40}$/, "use a private address of the apps' network (fdaa:...)"),
    port: z.number().int().min(1).max(65535),
  })
  .strict();
export type Upstream = z.infer<typeof Upstream>;

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
/**
 * A hostname a site answers on: lowercase letters, digits, and hyphens in two or more labels, at
 * most 253 characters, with a top-level label that is letters (or an IDN's xn-- form). No IP
 * address, trailing dot, wildcard, port, or uppercase: Caddy and the ask endpoint compare exactly.
 */
export const Hostname = z
  .string()
  .max(253)
  .refine((h) => {
    const labels = h.split(".");
    if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return false;
    const tld = labels[labels.length - 1] ?? "";
    return /^[a-z]{2,63}$/.test(tld) || /^xn--[a-z0-9-]{1,59}$/.test(tld);
  }, "use a lowercase hostname such as www.example.com: letters, digits, and hyphens in two or more labels, no IP address, port, or trailing dot");
export type Hostname = z.infer<typeof Hostname>;

/** What the front door serves for one app: its hostnames, and where it runs. No upstream: it has no version live yet. */
export const AppRoute = z
  .object({ id: SiteId, hostnames: z.array(Hostname).min(1).max(20), upstream: Upstream.nullable(), suspended: z.boolean() })
  .strict();
export type AppRoute = z.infer<typeof AppRoute>;

/** Environment names the driver sets itself, or that change how a process loads code. */
const RESERVED_ENV = new Set(["PATH", "HOME", "PORT", "NODE_OPTIONS", "ENID_TICK_URL"]);
export const EnvName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/, "use 1 to 64 uppercase letters, digits, and _, starting with a letter")
  .refine(
    (n) => !RESERVED_ENV.has(n) && !n.startsWith("LD_") && !n.startsWith("DYLD_"),
    "this name is set by the driver or changes how code is loaded (PATH, HOME, PORT, NODE_OPTIONS, ENID_TICK_URL, LD_*, DYLD_*); use another",
  );
export type EnvName = z.infer<typeof EnvName>;

/** A setting's value: not secret, one line. Docker's environment file has no quoting, so a newline would start a new variable. */
export const SettingValue = z
  .string()
  .max(4096)
  .refine((v) => !/[\r\n\0]/.test(v), "a setting must be one line: remove newlines, carriage returns, and NUL");

/** A reference to a secret, resolved through the SecretBroker. Never the secret itself (AGENTS.md rule 10). */
export const SecretRef = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/, "use a secret reference (letters, digits, and . _ : / -), never the secret's value");

/**
 * A container image: [registry[:port]/]name[:tag][@sha256:digest]. Starts with a letter or digit,
 * so it can never be read as a command-line option. The server driver also requires the digest,
 * unless it was built with allowImageTags (for tests).
 */
export const Image = z
  .string()
  .max(512)
  .regex(
    /^(?:[a-z0-9][a-z0-9.-]*(?::\d{1,5})?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/,
    "use an image reference such as registry.example.com/enid/site@sha256:<64 hex digits>",
  );
export const pinnedImage = (image: string): boolean => /@sha256:[0-9a-f]{64}$/.test(image);

const RESOURCE_DEFAULTS = { memoryMb: 512, cpus: 1, pids: 512 };
export const Resources = z
  .object({
    memoryMb: z.number().int().min(128).max(16384).default(RESOURCE_DEFAULTS.memoryMb),
    cpus: z.number().min(0.1).max(16).default(RESOURCE_DEFAULTS.cpus),
    pids: z.number().int().min(64).max(8192).default(RESOURCE_DEFAULTS.pids),
  })
  .strict();
export type Resources = z.output<typeof Resources>;

const Settings = z.record(EnvName, SettingValue).refine((s) => Object.keys(s).length <= 64, "at most 64 settings");
const Secrets = z.record(EnvName, SecretRef).refine((s) => Object.keys(s).length <= 64, "at most 64 secrets");
const disjoint = (s: { settings?: Record<string, string> | undefined; secrets?: Record<string, string> | undefined }) => {
  const { settings, secrets } = s;
  return !settings || !secrets || !Object.keys(settings).some((n) => n in secrets);
};
const DISJOINT = { message: "a name is both a setting and a secret; give it once, as a secret if it is one" };

/** What a site runs: the one Enid image, its settings (plain), and its secrets (references). */
export const SiteSpec = z
  .object({
    id: SiteId,
    image: Image,
    settings: Settings.default({}),
    secrets: Secrets.default({}),
    resources: Resources.default(RESOURCE_DEFAULTS),
  })
  .strict()
  .refine(disjoint, DISJOINT);
export type SiteSpec = z.input<typeof SiteSpec>;

/** A new release or new settings. Each map given replaces the site's whole map; what is not given is kept. */
export const SiteChange = z
  .object({ image: Image.optional(), settings: Settings.optional(), secrets: Secrets.optional(), resources: Resources.optional() })
  .strict()
  .refine((c) => Object.values(c).some((v) => v !== undefined), "give at least one of image, settings, secrets, or resources")
  .refine(disjoint, DISJOINT);
export type SiteChange = z.input<typeof SiteChange>;

export const SiteHandle = z
  .object({
    id: SiteId,
    /** The site's platform hostname, <id>.<platform domain>. */
    hostname: Hostname,
    /** The site's Linux user and group id on the server. Only from a driver that has a server. */
    uid: z.number().int().positive().optional(),
    /** The web container's port on the server's loopback interface. Only from a driver that has a server. */
    port: z.number().int().min(1024).max(65535).optional(),
  })
  .strict();
export type SiteHandle = z.infer<typeof SiteHandle>;

export const ContainerState = z.enum(["running", "restarting", "created", "exited", "paused", "dead", "removing", "missing"]);
export const ContainerStatus = z
  .object({ state: ContainerState, restarts: z.number().int().min(0), startedAt: z.string().max(64).nullable() })
  .strict();
export type ContainerStatus = z.infer<typeof ContainerStatus>;

export const SiteStatus = z
  .object({
    id: SiteId,
    /** running: both containers up; suspended: stopped on purpose; failing: a container is down or restarting. */
    state: z.enum(["running", "suspended", "failing"]),
    image: Image,
    hostnames: z.array(Hostname),
    web: ContainerStatus,
    tick: ContainerStatus,
    /** The HTTP status the site answered with on the server, or null if it did not answer. */
    answered: z.number().int().min(100).max(599).nullable(),
    /** Whether its agents are stopped by the platform (stopAgents): the tick does not run. */
    agentsStopped: z.boolean(),
  })
  .strict();
export type SiteStatus = z.infer<typeof SiteStatus>;

export const DomainStatus = z
  .object({
    hostname: Hostname,
    site: SiteId,
    /** Whether a certificate may be requested for it: true while the site holds it. */
    approved: z.boolean(),
    /** Whether the hostname resolves to where the site is served. */
    dns: z.enum(["points_here", "elsewhere", "missing", "unknown"]),
    /** Whether a certificate has been issued for it. */
    certificate: z.boolean(),
    /** The DNS records its owner sets, where they differ from site to site (the Fly driver). */
    records: z
      .array(z.object({ type: z.enum(["A", "AAAA", "CNAME", "TXT"]), name: z.string().max(253), value: z.string().max(1024) }).strict())
      .max(16)
      .optional(),
  })
  .strict();
export type DomainStatus = z.infer<typeof DomainStatus>;

export const LogsOptions = z
  .object({ container: z.enum(["web", "tick"]).default("web"), lines: z.number().int().min(1).max(5000).default(200) })
  .strict();
export type LogsOptions = z.input<typeof LogsOptions>;

const Uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "use a UUID (uuidgen), chosen once");

/** A site's database: the ids provisionDatabase is given, and a reference to the site login's password. */
export const DatabaseSpec = z
  .object({
    id: SiteId,
    orgId: Uuid,
    projectId: Uuid,
    /** The site login's password, through the SecretBroker: 24 to 128 printable ASCII characters. */
    passwordRef: SecretRef,
    orgName: z.string().min(1).max(200).optional(),
    projectName: z.string().min(1).max(200).optional(),
    projectSlug: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
  })
  .strict();
export type DatabaseSpec = z.input<typeof DatabaseSpec>;

/** What the caller gets back: names, never a credential. */
export const SiteDatabase = z
  .object({
    id: SiteId,
    database: z.string().min(1).max(63),
    login: z.string().min(1).max(63),
    /** Migrations this provisioning applied (none when the database was already current). */
    migrated: z.array(z.string().max(200)),
  })
  .strict();
export type SiteDatabase = z.infer<typeof SiteDatabase>;

/** A site's database lock, as the catalog shows it, from outside the site. */
export const DatabaseLock = z
  .object({
    id: SiteId,
    /** The login is frozen: it keeps no write rights and cannot SET ROLE to get them. */
    frozen: z.boolean(),
    /** The login could write to some table in its database (insert, update, or delete). */
    writable: z.boolean(),
  })
  .strict();
export type DatabaseLock = z.infer<typeof DatabaseLock>;

export const Backup = z.object({ id: z.string().min(1).max(256), takenAt: z.date() }).strict();
export type Backup = z.infer<typeof Backup>;

export const RestoreResult = z
  .object({
    id: SiteId,
    /** The backup that was loaded: the newest at or before the time asked for. */
    backup: Backup,
    /** The name the database before the restore was kept under, until the site is deleted. */
    keptAs: z.string().min(1).max(63),
  })
  .strict();
export type RestoreResult = z.infer<typeof RestoreResult>;
