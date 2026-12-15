/**
 * The egress guard and the secret broker (BUILD_PLAN M3-9; SECURITY-MODEL R-EGRESS and R-SECRET,
 * threats T-10 and T-11; SPEC §19.6). Security-critical: change only with tests.
 *
 * Every outbound request from app code (delivery handlers, scheduled tasks; agents' tools in M4)
 * goes through `fetch` from this guard:
 *
 *   createEnidApp({
 *     egress: { allow: ["hooks.slack.com", "*.example-crm.com"] },
 *     secrets: { crm: { env: "CRM_API_KEY", hosts: ["api.example-crm.com"] } },
 *   })
 *   // in a handler:  await fetch({ url, method: "POST", headers: { authorization: secretHeader("crm", "Bearer {secret}") }, body })
 *
 * On every request, and again on every redirect:
 * 1. The caller's capability is decided by decide(): "net.fetch", and "secrets.use" for each
 *    secret. A tainted run has neither. Decisions are not cached.
 * 2. The URL is https, has no user name or password, and its host and port are on the allowlist
 *    (exactly, or as a subdomain of a "*." entry). IP literals are never destinations.
 * 3. The host is resolved, every address it resolves to must be public (core/egress.ts), and the
 *    connection goes to that checked address (pinned), so a second lookup cannot rebind it.
 * 4. At most 3 redirects, each checked as above. A redirect to another origin drops the secret
 *    headers, the signature, and any authorization or cookie header.
 * 5. One time limit covers the whole request (default 10 s, at most 60 s); the response body is
 *    capped (default 1 MiB, at most 10 MiB).
 * 6. Per destination, a circuit breaker opens after 5 failures in a row (a network error, a time
 *    out, or a 5xx answer) and refuses calls for 30 s; then one trial call decides.
 *
 * Secrets are declared by id, with the environment variable that holds the value and the hosts it
 * may be sent to. Code names the id; the value is read only inside the broker, put into a header
 * or a signature, and replaced by [secret:<id>] wherever it comes back (a response body, a header,
 * an error message). Every use is audited ("secret.use"), and so is every refused request: a
 * request that is refused before it leaves (a bad option or URL, a destination off the allowlist,
 * an IP address, a model provider, a blocked or unresolvable address, an open circuit, a stopped
 * budget, a secret it cannot have, a redirect it may not follow) writes one "net.fetch" deny entry
 * with the caller, the origin it was for (never the path, query, or credentials), and a reason
 * code. A refusal by decide() or of a secret's host is audited once, by that check.
 */
import {
  NAMES,
  allowlistEntryProblem,
  blockedAddress,
  decide,
  destinationAllowed,
  entryCovered,
  hostListed,
  localAddressProblem,
  localEndpointProblem,
  normalHost,
  parseIpv4,
  parseIpv6,
  type Actor,
  type AuditEvent,
  type Capability,
  type Id,
  type SecretBroker,
} from "@enidjs/core";
import type { Meter } from "./meter";
import type { DeliveryHandler } from "./outbox";

/* ------------------------------------------------------------------------------------------ */
/* Ports: the host supplies name resolution and a transport that connects to a given address  */
/* ------------------------------------------------------------------------------------------ */

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Every address a host name resolves to. */
export type Resolve = (host: string) => Promise<ResolvedAddress[]>;

export interface PinnedRequest {
  /** The address to connect to, already resolved and checked. Never look the host up again. */
  address: string;
  family: 4 | 6;
  /** The host name for TLS (server name and certificate check) and the Host header. */
  host: string;
  port: number;
  method: string;
  /** Path and query. */
  path: string;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array | null;
  signal: AbortSignal;
  /** Stop reading and throw EgressError("too_large") once the response body passes this. */
  maxBytes: number;
}

export interface TransportResponse {
  status: number;
  headers: readonly (readonly [string, string])[];
  body: Uint8Array;
}

/** One https request to a pinned address. It does not follow redirects. */
export type Transport = (request: PinnedRequest) => Promise<TransportResponse>;

/* ------------------------------------------------------------------------------------------ */
/* Requests and responses                                                                     */
/* ------------------------------------------------------------------------------------------ */

/** A header whose value holds a secret, e.g. secretHeader("crm", "Bearer {secret}"). */
export interface SecretHeader {
  readonly secret: string;
  readonly format: string;
}

export const secretHeader = (secret: string, format = "{secret}"): SecretHeader => Object.freeze({ secret, format });

export type EgressMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface EgressRequest {
  url: string;
  method?: EgressMethod;
  headers?: Readonly<Record<string, string | SecretHeader>>;
  body?: string | Uint8Array;
  /**
   * Sign the body with HMAC-SHA256 under a secret. The header (default X-Enid-Signature) is
   * "t=<unix seconds>,v1=<hex>", computed over "<t>.<body>".
   */
  sign?: { secret: string; header?: string };
  /** For the whole request, redirects included. Default 10 000; 100 to 60 000. */
  timeoutMs?: number;
  /** Response body limit. Default 1 MiB; at most 10 MiB. */
  maxBytes?: number;
  /** Redirects to follow. Default 3; 0 to 3. */
  redirects?: number;
  signal?: AbortSignal;
}

export interface EgressResponse {
  status: number;
  ok: boolean;
  /** The URL that answered, after redirects. */
  url: string;
  /** Lowercase names; repeated headers joined with ", ". */
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
  text(): string;
  json(): unknown;
}

export type EgressFetch = (request: EgressRequest) => Promise<EgressResponse>;

export type EgressErrorCode =
  | "denied"
  | "invalid_request"
  | "destination_not_allowed"
  | "address_blocked"
  | "dns_failed"
  | "circuit_open"
  | "timeout"
  | "too_large"
  | "too_many_redirects"
  | "network"
  | "secret"
  | "budget_stopped";

export class EgressError extends Error {
  constructor(
    readonly code: EgressErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "EgressError";
  }
}

/** The reason an audit entry gives for a refusal, when it is finer than the error's code. */
const REASONS = new WeakMap<EgressError, string>();
const refusal = (code: EgressErrorCode, reason: string, message: string): EgressError => {
  const e = new EgressError(code, message);
  REASONS.set(e, reason);
  return e;
};

export const EGRESS_LIMITS = {
  timeoutMs: { default: 10_000, min: 100, max: 60_000 },
  maxBytes: { default: 1024 * 1024, max: 10 * 1024 * 1024 },
  requestBytes: 1024 * 1024,
  redirects: 3,
  urlLength: 4096,
  headerValue: 8192,
  minSecretLength: 8,
} as const;

/* ------------------------------------------------------------------------------------------ */
/* Secrets                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export interface SecretDeclaration {
  /** The environment variable that holds the value, e.g. "CRM_API_KEY". */
  env: string;
  /** The hosts the secret may be sent to, e.g. ["api.example-crm.com"] or ["*.example-crm.com"]. */
  hosts: readonly string[];
}

export interface EnvSecretBroker extends SecretBroker {
  /** The hosts a secret may be sent to, or null when no secret has this id. */
  hostsOf(id: string): readonly string[] | null;
  /** Replaces the value of every declared secret in text with [secret:<id>], for stored errors and logs. */
  redact(text: string): string;
}

// "crm", or a connector's "billing.token": the same shape as a connector's secret names (core).
const SECRET_ID = /^[a-z][a-z0-9_-]{0,63}(\.[a-z0-9_-]{1,64}){0,4}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

/** Problems with the egress allowlist, each a sentence that says what to change. */
export function egressProblems(allow: unknown): string[] {
  if (!Array.isArray(allow)) return ['egress.allow is a list of host names, e.g. ["hooks.slack.com", "*.example.com"].'];
  return allow.flatMap((e: unknown) => {
    const p = allowlistEntryProblem(e as string);
    return p ? [`egress.allow: ${p}`] : [];
  });
}

/**
 * Problems with declared secrets, each a sentence that says what to change. modelHosts are the
 * hosted model providers the site configured, which no app secret may cover (they are the
 * gateway's), and modelKeyEnvs the variables that hold its model keys, which no app secret may name.
 */
export function secretProblems(
  declared: Readonly<Record<string, SecretDeclaration>>,
  allow: readonly string[],
  models: { hosts?: readonly string[]; keyEnvs?: readonly string[] } = {},
): string[] {
  const out: string[] = [];
  const own = `${NAMES.cli.toUpperCase()}_`;
  for (const [id, d] of Object.entries(declared)) {
    const at = `Secret "${id}"`;
    if (!SECRET_ID.test(id))
      out.push(
        `${at}: an id is lowercase letters, digits, "_" and "-", starting with a letter, with dots between parts ("billing.token").`,
      );
    if (!d || typeof d !== "object" || Object.keys(d).some((k) => k !== "env" && k !== "hosts")) {
      out.push(`${at}: declare it as { env: "NAME_OF_VARIABLE", hosts: ["api.example.com"] }.`);
      continue;
    }
    if (typeof d.env !== "string" || !ENV_NAME.test(d.env))
      out.push(`${at}: env is the name of an environment variable, such as CRM_API_KEY.`);
    else if (d.env.startsWith("NEXT_PUBLIC_")) out.push(`${at}: ${d.env} would be sent to browsers. Use a name without NEXT_PUBLIC_.`);
    else if (d.env.startsWith(own)) out.push(`${at}: ${own} variables are the framework's own. Use another name.`);
    else if (models.keyEnvs?.includes(d.env))
      out.push(`${at}: ${d.env} holds a model key, which only the ModelGateway uses. Give the app's secret its own variable.`);
    if (!Array.isArray(d.hosts) || d.hosts.length === 0) {
      out.push(`${at}: list the hosts it may be sent to, e.g. hosts: ["api.example.com"].`);
      continue;
    }
    for (const h of d.hosts) {
      const p = allowlistEntryProblem(h);
      if (p) out.push(`${at}: ${p}`);
      else if ([...MODEL_PROVIDER_HOSTS, ...(models.hosts ?? []).map(hostOnly)].some((m) => hostListed(m, [h])))
        out.push(
          `${at}: "${h}" covers a model provider. Model calls go through the ModelGateway, which holds the provider's key itself (${own}ANTHROPIC_API_KEY, or the key: { env } in enid/models.ts); remove this secret.`,
        );
      else if (!entryCovered(h, allow)) out.push(`${at}: "${h}" is not on the egress allowlist. Add it to egress.allow as well.`);
    }
  }
  return out;
}

/** A broker over environment variables. `read` is the host's environment lookup. */
export function envSecretBroker(
  declared: Readonly<Record<string, SecretDeclaration>>,
  read: (name: string) => string | undefined,
): EnvSecretBroker {
  const value = (id: string): string | null => {
    const d = Object.hasOwn(declared, id) ? declared[id] : undefined;
    if (!d) return null;
    const v = read(d.env);
    return typeof v === "string" && v.length >= EGRESS_LIMITS.minSecretLength ? v : null;
  };
  return {
    hostsOf: (id) => (Object.hasOwn(declared, id) ? (declared[id] as SecretDeclaration).hosts : null),
    async use<T>(id: string, fn: (v: string) => Promise<T>): Promise<T> {
      const d = Object.hasOwn(declared, id) ? declared[id] : undefined;
      if (!d)
        throw new EgressError("secret", `Secret "${id}" is not declared. Add it to createEnidApp({ secrets: { ${id}: { env, hosts } } }).`);
      const v = value(id);
      if (v === null)
        throw new EgressError(
          "secret",
          `Secret "${id}" has no value: set ${d.env} in the server's environment (at least ${EGRESS_LIMITS.minSecretLength} characters).`,
        );
      return fn(v);
    },
    redact(text: string): string {
      let out = text;
      for (const id of Object.keys(declared)) {
        const v = value(id);
        if (v !== null) out = out.split(v).join(`[secret:${id}]`);
      }
      return out;
    },
  };
}

/** An allowlist entry's host, without its port. */
const hostOnly = (entry: string) => entry.replace(/:\d+$/, "");

/* ------------------------------------------------------------------------------------------ */
/* Circuit breakers                                                                           */
/* ------------------------------------------------------------------------------------------ */

interface Circuit {
  failures: number;
  openUntil: number | null;
  trial: boolean;
}

export interface CircuitState {
  destination: string;
  state: "closed" | "open" | "half_open";
  failures: number;
  openUntil: string | null;
}

/* ------------------------------------------------------------------------------------------ */
/* The guard                                                                                  */
/* ------------------------------------------------------------------------------------------ */

/** Who is calling out: decide() judges each request for this caller. */
export interface EgressCaller {
  actor: Actor;
  granted: readonly Capability[];
  /** A run that has read untrusted content: it may not call out at all. */
  tainted?: boolean;
}

/** App code (delivery handlers and scheduled tasks), which the app's owner wrote. */
export const APP_CALLER: EgressCaller = Object.freeze({ actor: Object.freeze({ type: "system", id: "system:app" }) as Actor, granted: [] });

export interface EgressGuardDeps {
  projectId: Id;
  /** Host names requests may go to: "api.example.com", "*.example.com", "api.example.com:8443". */
  allow: readonly string[];
  resolve: Resolve;
  transport: Transport;
  secrets?: EnvSecretBroker;
  audit?: (event: AuditEvent) => Promise<void>;
  /**
   * The hosted model providers the site configured (enid/models.ts): refused like the built-in
   * provider, whatever the allowlist says, so app code cannot call a model around the gateway.
   */
  refuseHosts?: readonly string[];
  /** Failures in a row before a destination's circuit opens. Default 5. */
  breakerThreshold?: number;
  /** How long an open circuit refuses calls before one trial call. Default 30 000. */
  breakerOpenMs?: number;
  now?: () => Date;
}

/**
 * The model provider's hosts (M4-1). Only the ModelGateway reaches them, through its own guard
 * (providerEgress) with its own key and budget. The app's guard refuses them, so a delivery
 * handler or a scheduled task cannot call a model around the gateway (AGENTS.md rule 11).
 */
export const MODEL_PROVIDER_HOSTS: readonly string[] = Object.freeze(["api.anthropic.com"]);

/** The declared local model endpoint: the one request a local guard sends. */
interface LocalEndpoint {
  /** The exact URL, as declared (normalized by URL). */
  href: string;
  protocol: "http:" | "https:";
  /** Lowercase, without brackets for IPv6. */
  host: string;
  port: number;
  path: string;
  /** The host is an IP address: connect to it, with no name resolution at all. */
  literal: 4 | 6 | null;
  /** The secret id of its key, or null. */
  secret: string | null;
}

/** What a guard allows per request, and which hosts it refuses whatever its allowlist says. */
interface Profile {
  maxTimeoutMs: number;
  maxRedirects: number;
  refuseHosts: readonly string[];
  /** Set only for the local model endpoint's guard: then it is the only destination. */
  local?: LocalEndpoint;
}
const APP_PROFILE: Profile = {
  maxTimeoutMs: EGRESS_LIMITS.timeoutMs.max,
  maxRedirects: EGRESS_LIMITS.redirects,
  refuseHosts: MODEL_PROVIDER_HOSTS,
};
// A tier-4 call can take minutes; the response is buffered up to the usual 10 MiB; no redirects.
const MODEL_PROFILE: Profile = { maxTimeoutMs: 600_000, maxRedirects: 0, refuseHosts: [] };

const REQUEST_KEYS = new Set(["url", "method", "headers", "body", "sign", "timeoutMs", "maxBytes", "redirects", "signal"]);
const METHODS = new Set<string>(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "expect",
  "proxy-authorization",
  "proxy-connection",
]);
/** Dropped when a redirect leaves the origin, as browsers do. */
const CREDENTIAL_HEADERS = new Set(["authorization", "cookie"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

interface Parsed {
  url: string;
  method: EgressMethod;
  plain: Record<string, string>;
  secretHeaders: Record<string, SecretHeader>;
  body: Uint8Array | null;
  sign: { secret: string; header: string } | null;
  timeoutMs: number;
  maxBytes: number;
  redirects: number;
  signal: AbortSignal | undefined;
}

interface Target {
  url: URL;
  host: string;
  port: number;
  origin: string;
}

const invalid = (message: string, reason = "invalid_request") => refusal("invalid_request", reason, message);
const isInt = (n: unknown, min: number, max: number): n is number => typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
const encoder = new TextEncoder();

function parseRequest(req: EgressRequest, profile: Profile = APP_PROFILE): Parsed {
  if (!req || typeof req !== "object") throw invalid('Pass a request such as { url: "https://api.example.com/x" }.');
  for (const [k, v] of Object.entries(req))
    if (v !== undefined && !REQUEST_KEYS.has(k))
      throw invalid(`"${k}" is not a request option. Use url, method, headers, body, sign, timeoutMs, maxBytes, redirects, or signal.`);
  if (typeof req.url !== "string" || req.url.length > EGRESS_LIMITS.urlLength)
    throw invalid(`url is a string of at most ${EGRESS_LIMITS.urlLength} characters.`);
  const method = (req.method ?? "GET") as EgressMethod;
  if (!METHODS.has(method)) throw invalid("method is one of GET, HEAD, POST, PUT, PATCH, DELETE.");

  const plain: Record<string, string> = {};
  const secretHeaders: Record<string, SecretHeader> = {};
  const seen = new Set<string>();
  for (const [rawName, value] of Object.entries(req.headers ?? {})) {
    const name = rawName.toLowerCase();
    if (!TOKEN.test(rawName)) throw invalid(`Header name "${rawName.slice(0, 64)}" is not valid.`);
    if (FORBIDDEN_HEADERS.has(name) || name.startsWith("proxy-")) throw invalid(`The ${name} header is set by the guard; remove it.`);
    if (seen.has(name)) throw invalid(`The ${name} header is given twice; give it once.`);
    seen.add(name);
    if (typeof value === "string") {
      if (/[\r\n\0]/.test(value) || value.length > EGRESS_LIMITS.headerValue)
        throw invalid(`The ${name} header has a line break or is longer than ${EGRESS_LIMITS.headerValue} characters.`);
      plain[name] = value;
    } else if (
      value &&
      typeof value === "object" &&
      Object.keys(value).every((k) => k === "secret" || k === "format") &&
      typeof value.secret === "string" &&
      typeof value.format === "string" &&
      value.format.split("{secret}").length === 2 &&
      !/[\r\n\0]/.test(value.format)
    ) {
      secretHeaders[name] = { secret: value.secret, format: value.format };
    } else {
      throw invalid(`The ${name} header is a string, or secretHeader("id", "Bearer {secret}") with {secret} once.`);
    }
  }

  let body: Uint8Array | null = null;
  if (req.body !== undefined) {
    if (method === "GET" || method === "HEAD") throw invalid(`A ${method} request has no body.`);
    body = typeof req.body === "string" ? encoder.encode(req.body) : req.body instanceof Uint8Array ? req.body : null;
    if (!body) throw invalid("body is a string or a Uint8Array.");
    if (body.length > EGRESS_LIMITS.requestBytes)
      throw invalid(`body is ${body.length} bytes; at most ${EGRESS_LIMITS.requestBytes} are sent.`);
  }

  let sign: Parsed["sign"] = null;
  if (req.sign !== undefined) {
    const s = req.sign;
    if (!s || typeof s !== "object" || typeof s.secret !== "string" || Object.keys(s).some((k) => k !== "secret" && k !== "header"))
      throw invalid('sign is { secret: "id" } or { secret: "id", header: "X-Signature" }.');
    const header = (s.header ?? `X-${NAMES.product}-Signature`).toLowerCase();
    if (!TOKEN.test(header) || FORBIDDEN_HEADERS.has(header) || seen.has(header))
      throw invalid(`sign.header "${s.header}" is not a header the guard can set.`);
    if (body === null) throw invalid("sign needs a body to sign.");
    sign = { secret: s.secret, header };
  }

  const t = EGRESS_LIMITS.timeoutMs;
  const timeoutMs = req.timeoutMs ?? t.default;
  if (!isInt(timeoutMs, t.min, profile.maxTimeoutMs))
    throw invalid(`timeoutMs is a whole number from ${t.min} to ${profile.maxTimeoutMs}.`);
  const maxBytes = req.maxBytes ?? EGRESS_LIMITS.maxBytes.default;
  if (!isInt(maxBytes, 0, EGRESS_LIMITS.maxBytes.max)) throw invalid(`maxBytes is a whole number up to ${EGRESS_LIMITS.maxBytes.max}.`);
  const redirects = req.redirects ?? Math.min(EGRESS_LIMITS.redirects, profile.maxRedirects);
  if (!isInt(redirects, 0, profile.maxRedirects)) throw invalid(`redirects is a whole number from 0 to ${profile.maxRedirects}.`);
  return { url: req.url, method, plain, secretHeaders, body, sign, timeoutMs, maxBytes, redirects, signal: req.signal };
}

/** Replaces every occurrence of needle in hay. Returns hay itself when there is none. */
function replaceBytes(hay: Uint8Array, needle: Uint8Array, replacement: Uint8Array): Uint8Array {
  if (needle.length === 0 || hay.length < needle.length) return hay;
  const parts: Uint8Array[] = [];
  let start = 0;
  let i = 0;
  const first = needle[0];
  while (i <= hay.length - needle.length) {
    if (hay[i] === first) {
      let j = 1;
      while (j < needle.length && hay[i + j] === needle[j]) j++;
      if (j === needle.length) {
        parts.push(hay.subarray(start, i), replacement);
        i += needle.length;
        start = i;
        continue;
      }
    }
    i++;
  }
  if (parts.length === 0) return hay;
  parts.push(hay.subarray(start));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * Where a request was going, for the audit log: the host and port (and the scheme when it is not
 * https). Never the path, the query, or a user name or password.
 */
function auditOrigin(raw: unknown): string {
  if (typeof raw !== "string") return "(no url)";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "(not a url)";
  }
  const host = normalHost(url.hostname);
  if (url.protocol === "https:") return `${host}:${url.port === "" ? 443 : url.port}`;
  return host ? `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}` : url.protocol;
}

/** Where a run's request is, for its refusal's audit entry: the origin of the hop, and whether that hop left. */
interface Leg {
  origin: string;
  left: boolean;
}

async function hmacHex(key: string, message: Uint8Array<ArrayBuffer>): Promise<string> {
  const subtle = globalThis.crypto.subtle;
  const k = await subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await subtle.sign("HMAC", k, message));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The app's guard: its allowlist, the usual limits, and never a model provider. */
export function egressGuard(deps: EgressGuardDeps) {
  const refuse = (deps.refuseHosts ?? []).map((h) => normalHost(hostOnly(h)));
  return makeGuard(deps, { ...APP_PROFILE, refuseHosts: [...MODEL_PROVIDER_HOSTS, ...refuse] });
}

/**
 * The ModelGateway's own guard (M4-1): only the model provider's hosts, a timeout of up to 10
 * minutes, no redirects, and every other check of the app's guard (private ranges, pinned
 * resolution, secrets only to their declared hosts). Its secrets are the gateway's own, never the
 * app's. Not for app code: the gateway is the only caller.
 */
export function providerEgress(deps: Omit<EgressGuardDeps, "allow" | "refuseHosts"> & { hosts?: readonly string[] }) {
  const { hosts, ...rest } = deps;
  return makeGuard({ ...rest, allow: [...(hosts ?? MODEL_PROVIDER_HOSTS)] }, MODEL_PROFILE);
}

/** The gateway's caller: the system, with no grant of its own (decide() allows the system's own requests). */
const GATEWAY_CALLER: EgressCaller = Object.freeze({
  actor: Object.freeze({ type: "system", id: "system:model-gateway" }) as Actor,
  granted: [],
});

/**
 * The declared local model endpoint (the AI options design, A4): the egress guard's one exception
 * to "public addresses only", and nothing else. Security-critical: change only with tests.
 *
 * - The site names one endpoint (enid/models.ts, a provider with local: true). Its guard sends one
 *   request shape only: POST to exactly that URL (scheme, host, port, path; no query), no redirects.
 * - Its addresses must be local (core/egress.ts localAddressProblem): loopback, private,
 *   carrier-grade NAT, or unique local, never link-local, metadata, unspecified, multicast, or
 *   public. An IP address in the URL is connected to as it is, with no lookup. A host name is
 *   resolved, every address checked, and the connection pinned to a checked one; the addresses it
 *   resolved to at the first call are kept, and a later answer with any other address is refused,
 *   so a rebinding cannot move it to another private address. Whoever answers that first lookup
 *   picks among the local addresses: write the IP address in the URL to leave DNS out entirely.
 * - Plain http is allowed here only, since a model server on the site's own network rarely has a
 *   certificate. Everything else is the guard's usual work: decide() for the gateway's caller,
 *   its secret only to this endpoint, redaction, one time limit, the body cap, the circuit breaker,
 *   and an audit entry for every refusal.
 * - It is never in the app's reach: no fetchFor(caller). Only the gateway's wiring builds one, and
 *   the fetch it returns is bound to the gateway's caller. The app's guard is unchanged: it still
 *   refuses every private address, so an agent's tool, a webhook, a form's delivery, or a link
 *   cannot reach the endpoint.
 */
export function localModelEgress(
  deps: Omit<EgressGuardDeps, "allow" | "refuseHosts"> & {
    /** The exact URL the gateway posts to, such as http://10.0.0.5:11434/v1/chat/completions. */
    url: string;
    /** The secret id of the endpoint's key (declared in deps.secrets), when it takes one. */
    secret?: string;
  },
) {
  const { url, secret, ...rest } = deps;
  const problem = localEndpointProblem(url);
  if (problem) throw new Error(`The local model endpoint: ${problem}.`);
  const u = new URL(url);
  if (u.pathname.length < 2) throw new Error("The local model endpoint needs its path, such as /v1/chat/completions.");
  const host = u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : normalHost(u.hostname);
  const endpoint: LocalEndpoint = {
    href: u.href,
    protocol: u.protocol as "http:" | "https:",
    host,
    port: u.port === "" ? (u.protocol === "https:" ? 443 : 80) : Number(u.port),
    path: u.pathname,
    literal: parseIpv4(host) ? 4 : parseIpv6(host) ? 6 : null,
    secret: secret ?? null,
  };
  if (secret !== undefined && rest.secrets?.hostsOf(secret) == null)
    throw new Error(`The local model endpoint's key "${secret}" is not declared in its secret broker.`);
  const guard = makeGuard({ ...rest, allow: [] }, { ...MODEL_PROFILE, local: endpoint });
  return {
    /** The gateway's fetch: the one request shape above, decided for the gateway's caller. */
    fetch: guard.fetchFor(GATEWAY_CALLER),
    circuits: guard.circuits,
  };
}

function makeGuard(deps: EgressGuardDeps, profile: Profile) {
  const problems = egressProblems(deps.allow);
  if (problems.length) throw new Error(problems.join(" "));
  const allow = [...deps.allow];
  const now = deps.now ?? (() => new Date());
  const threshold = deps.breakerThreshold ?? 5;
  const openMs = deps.breakerOpenMs ?? 30_000;
  const circuits = new Map<string, Circuit>();
  /** The local endpoint's addresses as its name first resolved; any other later is refused. */
  let learned: ReadonlySet<string> | null = null;
  /** Refusals already audited by the check that made them (decide(), a secret's host), so none is audited twice. */
  const audited = new WeakSet<EgressError>();

  async function audit(caller: EgressCaller, action: string, target: string, decision: AuditEvent["decision"], reason: string) {
    if (!deps.audit) return;
    await deps.audit({
      at: now().toISOString(),
      projectId: deps.projectId,
      actor: caller.actor,
      action,
      // A host name could carry a secret's value (one way to smuggle it out); the log never does.
      target: (deps.secrets ? deps.secrets.redact(target) : target).slice(0, 500),
      decision,
      reason,
      ...(caller.actor.runId ? { runId: caller.actor.runId } : {}),
    });
  }

  /** decide() for this caller, every time; anything but allow refuses the request. */
  async function authorize(caller: EgressCaller, capability: Capability, action: string, target: string, auditAllow: boolean) {
    const d = decide({ actor: caller.actor, granted: caller.granted, capability, tainted: caller.tainted === true });
    if (d.decision !== "allow" || auditAllow) await audit(caller, action, target, d.decision, d.reason);
    if (d.decision !== "allow") {
      const e = new EgressError(
        "denied",
        d.reason === "tainted_run"
          ? `This run has read untrusted content, so it may not use ${capability}. Do the call in a step that has not read it.`
          : `${capability} is not allowed for this caller (${d.reason}).`,
      );
      audited.add(e);
      throw e;
    }
  }

  function target(raw: string): Target {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw invalid(`"${raw.slice(0, 200)}" is not an absolute URL.`, "not_a_url");
    }
    const local = profile.local;
    if (local) {
      // The one destination: the declared URL exactly. Nothing else, on any scheme, port, or path.
      const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : normalHost(url.hostname);
      const port = url.port === "" ? (url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : -1) : Number(url.port);
      if (
        url.protocol !== local.protocol ||
        host !== local.host ||
        port !== local.port ||
        url.pathname !== local.path ||
        url.search !== "" ||
        url.hash !== "" ||
        raw.includes("?") ||
        raw.includes("#") ||
        url.username !== "" ||
        url.password !== ""
      )
        throw refusal(
          "destination_not_allowed",
          "not_the_local_endpoint",
          `This guard sends only POST ${local.href}, the declared local model endpoint.`,
        );
      return { url, host, port, origin: `${local.protocol === "http:" ? "http://" : ""}${host}:${port}` };
    }
    if (url.protocol !== "https:") throw invalid(`Only https:// URLs are fetched; this one is ${url.protocol}//.`, "not_https");
    if (url.username || url.password)
      throw invalid(
        "The URL has a user name or password. Send credentials in a header with secretHeader(), not in the URL.",
        "credentials_in_url",
      );
    const host = normalHost(url.hostname);
    const port = url.port === "" ? 443 : Number(url.port);
    if (profile.refuseHosts.includes(host))
      throw refusal(
        "destination_not_allowed",
        "model_provider",
        `${host} is a model provider. Model calls go through the ModelGateway, which has its own key and budget; app code cannot reach it.`,
      );
    if (!destinationAllowed(host, port, allow)) {
      if (/^[\d.]+$/.test(host) || host.startsWith("["))
        throw refusal(
          "destination_not_allowed",
          "ip_address",
          `${host} is an IP address. Requests go only to host names on the egress allowlist.`,
        );
      const entry = port === 443 ? host : `${host}:${port}`;
      throw refusal(
        "destination_not_allowed",
        "not_on_allowlist",
        `${entry} is not on the egress allowlist. Add "${entry}" to createEnidApp({ egress: { allow: [...] } }).`,
      );
    }
    return { url, host, port, origin: `${host}:${port}` };
  }

  function circuitCheck(destination: string) {
    const c = circuits.get(destination);
    if (!c || c.openUntil === null) return;
    const t = now().getTime();
    if (t < c.openUntil || c.trial)
      throw new EgressError(
        "circuit_open",
        `${destination} failed ${c.failures} times in a row, so calls to it are paused until ${new Date(c.openUntil).toISOString()}. They resume on their own.`,
      );
    c.trial = true; // half-open: this call is the trial
  }

  function circuitRecord(destination: string, ok: boolean) {
    const c = circuits.get(destination) ?? { failures: 0, openUntil: null, trial: false };
    if (ok) {
      circuits.delete(destination);
      return;
    }
    c.failures++;
    if (c.trial || c.failures >= threshold) c.openUntil = now().getTime() + openMs;
    c.trial = false;
    circuits.set(destination, c);
  }

  async function pin(t: Target, signal: AbortSignal): Promise<ResolvedAddress> {
    if (profile.local) return pinLocal(profile.local, t, signal);
    let addresses: ResolvedAddress[];
    try {
      addresses = await Promise.race([
        deps.resolve(t.host),
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
    } catch (e) {
      if (signal.aborted) throw e;
      throw new EgressError("dns_failed", `${t.host} could not be resolved. Check the host name.`);
    }
    if (!Array.isArray(addresses) || addresses.length === 0) throw new EgressError("dns_failed", `${t.host} resolved to no address.`);
    for (const a of addresses) {
      const why = blockedAddress(a.address);
      if (why)
        throw new EgressError(
          "address_blocked",
          `${t.host} resolves to ${a.address}, which is blocked: ${why}. Requests go only to public addresses.`,
        );
    }
    return addresses[0] as ResolvedAddress;
  }

  /** The local endpoint's address: the literal as written, or a checked answer for its name that it first resolved to. */
  async function pinLocal(local: LocalEndpoint, t: Target, signal: AbortSignal): Promise<ResolvedAddress> {
    if (local.literal) {
      const why = localAddressProblem(local.host);
      if (why) throw new EgressError("address_blocked", `${why}.`);
      return { address: local.host, family: local.literal };
    }
    let addresses: ResolvedAddress[];
    try {
      addresses = await Promise.race([
        deps.resolve(t.host),
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
    } catch (e) {
      if (signal.aborted) throw e;
      throw new EgressError("dns_failed", `${t.host} could not be resolved. Check the local model endpoint's host name.`);
    }
    if (!Array.isArray(addresses) || addresses.length === 0) throw new EgressError("dns_failed", `${t.host} resolved to no address.`);
    for (const a of addresses) {
      const why = localAddressProblem(a.address);
      if (why) throw refusal("address_blocked", "not_local", `${t.host} resolves to ${a.address}, which is refused: ${why}.`);
    }
    const now = addresses.map((a) => a.address.toLowerCase());
    if (learned === null) learned = new Set(now);
    else {
      const moved = now.find((a) => !(learned as ReadonlySet<string>).has(a));
      if (moved !== undefined)
        throw refusal(
          "address_blocked",
          "local_endpoint_moved",
          `${t.host} now resolves to ${moved}, not to the address it had at the site's first model call (${[...learned].join(", ")}). ` +
            "If the model server moved, restart the site; to fix its address for good, write the IP address in the endpoint's URL.",
        );
    }
    return addresses[0] as ResolvedAddress;
  }

  async function withSecrets<T>(ids: readonly string[], fn: (values: ReadonlyMap<string, string>) => Promise<T>): Promise<T> {
    const values = new Map<string, string>();
    const broker = deps.secrets;
    const step = async (i: number): Promise<T> => {
      if (i === ids.length) return fn(values);
      if (!broker) throw new EgressError("secret", "This app declares no secrets. Add them to createEnidApp({ secrets }).");
      const id = ids[i] as string;
      return broker.use(id, async (v) => {
        values.set(id, v);
        return step(i + 1);
      });
    };
    try {
      return await step(0);
    } catch (e) {
      // An error may quote what the far end sent back; it never carries a secret out.
      if (e instanceof Error) {
        for (const [id, v] of values) {
          e.message = e.message.split(v).join(`[secret:${id}]`);
          if (e.stack) e.stack = e.stack.split(v).join(`[secret:${id}]`);
        }
      }
      throw e;
    } finally {
      values.clear();
    }
  }

  function respond(res: TransportResponse, url: string, values: ReadonlyMap<string, string>): EgressResponse {
    let body = res.body;
    const headers: Record<string, string> = {};
    for (const [k, v] of res.headers) {
      const name = k.toLowerCase();
      headers[name] = name in headers ? `${headers[name]}, ${v}` : v;
    }
    for (const [id, v] of values) {
      const mark = `[secret:${id}]`;
      body = replaceBytes(body, encoder.encode(v), encoder.encode(mark));
      for (const k of Object.keys(headers)) headers[k] = (headers[k] as string).split(v).join(mark);
    }
    const final = body;
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      url,
      headers,
      body: final,
      text: () => new TextDecoder().decode(final),
      json: () => JSON.parse(new TextDecoder().decode(final)) as unknown,
    };
  }

  /**
   * One request. Any EgressError that ends it before its current hop reached the transport is a
   * refusal, and is audited once: as "net.fetch" deny, for that hop's origin, with its reason. So
   * is a blocked address the transport itself refuses to connect to. If the audit sink fails, the
   * caller still gets the refusal (callers branch on its code), with the sink's error as its cause.
   */
  async function run(caller: EgressCaller, req: EgressRequest, meter: Meter | undefined): Promise<EgressResponse> {
    const leg: Leg = { origin: auditOrigin(req && typeof req === "object" ? req.url : undefined), left: false };
    try {
      return await attempt(caller, req, meter, leg);
    } catch (e) {
      if (e instanceof EgressError && (!leg.left || e.code === "address_blocked") && !audited.has(e)) {
        audited.add(e);
        try {
          await audit(caller, "net.fetch", leg.origin, "deny", REASONS.get(e) ?? e.code);
        } catch (sinkError) {
          if (e.cause === undefined) e.cause = sinkError;
        }
      }
      throw e;
    }
  }

  async function attempt(caller: EgressCaller, req: EgressRequest, meter: Meter | undefined, leg: Leg): Promise<EgressResponse> {
    const p = parseRequest(req, profile);
    leg.origin = auditOrigin(p.url);
    if (profile.local && (p.method !== "POST" || p.sign))
      throw invalid(
        `The local model endpoint takes only a POST of the gateway's request (this was ${p.method}${p.sign ? ", signed" : ""}).`,
        "not_the_local_endpoint",
      );
    const first = target(p.url);
    leg.origin = first.origin;
    await authorize(caller, "net.fetch", "net.fetch", first.origin, false);

    const ids = [...new Set([...Object.values(p.secretHeaders).map((s) => s.secret), ...(p.sign ? [p.sign.secret] : [])])];
    for (const id of ids) {
      const hosts = deps.secrets?.hostsOf(id) ?? null;
      const what = `secret:${id} ${first.origin}`;
      if (hosts === null) {
        await audit(caller, "secret.use", what, "deny", "secret_not_declared");
        const e = new EgressError(
          "secret",
          `Secret "${id}" is not declared. Add it to createEnidApp({ secrets: { ${id}: { env, hosts } } }).`,
        );
        audited.add(e);
        throw e;
      }
      // The local endpoint's key goes to that endpoint only; there, host lists (names only) do not apply.
      const listed = profile.local ? id === profile.local.secret : hostListed(first.host, hosts);
      if (!listed) {
        await audit(caller, "secret.use", what, "deny", "host_not_listed");
        const e = new EgressError(
          "secret",
          `Secret "${id}" may be sent only to ${hosts.join(", ")}, not to ${first.host}. Add the host to its hosts if it belongs there.`,
        );
        audited.add(e);
        throw e;
      }
      await authorize(caller, "secrets.use", "secret.use", what, true);
    }

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new EgressError("timeout", `The request took longer than ${p.timeoutMs} ms.`)),
      p.timeoutMs,
    );
    const onCallerAbort = () => controller.abort(new EgressError("timeout", "The request was cancelled by its caller."));
    if (p.signal?.aborted) onCallerAbort();
    // A run stopped by its budget (M3-10) cannot call out, and a request under way stops with it.
    const onStop = () => controller.abort(new EgressError("budget_stopped", meter?.stopped()?.message ?? "budget_stopped"));
    if (meter?.signal.aborted) onStop();
    meter?.signal.addEventListener("abort", onStop, { once: true });
    p.signal?.addEventListener("abort", onCallerAbort, { once: true });
    const signal = controller.signal;

    try {
      return await withSecrets(ids, async (values) => {
        let t = first;
        let method: EgressMethod = p.method;
        let body = p.body;
        let carry = true; // still on the first origin: secrets and credentials go along
        for (let hop = 0; ; hop++) {
          leg.origin = t.origin;
          leg.left = false;
          const stoppedBy = meter?.stopped();
          if (stoppedBy) throw new EgressError("budget_stopped", stoppedBy.message);
          circuitCheck(t.origin);
          const headers: Record<string, string> = { "user-agent": NAMES.product };
          for (const [k, v] of Object.entries(p.plain)) if (carry || !CREDENTIAL_HEADERS.has(k)) headers[k] = v;
          if (!body) delete headers["content-type"];
          if (carry) {
            for (const [k, s] of Object.entries(p.secretHeaders))
              headers[k] = s.format.replace("{secret}", () => values.get(s.secret) as string);
            if (p.sign && body) {
              const ts = Math.floor(now().getTime() / 1000);
              const prefix = encoder.encode(`${ts}.`);
              const signed = new Uint8Array(prefix.length + body.length);
              signed.set(prefix);
              signed.set(body, prefix.length);
              headers[p.sign.header] = `t=${ts},v1=${await hmacHex(values.get(p.sign.secret) as string, signed)}`;
            }
          }

          let res: TransportResponse;
          try {
            if (signal.aborted) throw signal.reason;
            const address = await pin(t, signal);
            if (signal.aborted) throw signal.reason; // a resolver that answered at once still loses to a cancel
            leg.left = true; // from here the request may have reached the far end: no longer a refusal
            res = await deps.transport({
              address: address.address,
              family: address.family,
              host: t.host,
              port: t.port,
              method,
              path: `${t.url.pathname}${t.url.search}`,
              headers,
              body,
              signal,
              maxBytes: p.maxBytes,
            });
          } catch (e) {
            if (e instanceof EgressError && (e.code === "too_large" || e.code === "address_blocked")) {
              if (e.code === "too_large") circuitRecord(t.origin, true);
              throw e;
            }
            const ownStop = signal.aborted && signal.reason instanceof EgressError && signal.reason.code === "budget_stopped";
            if (!ownStop) circuitRecord(t.origin, false); // a budget stop is not the destination failing
            if (signal.aborted)
              throw signal.reason instanceof EgressError
                ? signal.reason
                : new EgressError("timeout", `The request took longer than ${p.timeoutMs} ms.`);
            if (e instanceof EgressError) throw e;
            throw new EgressError(
              "network",
              `The request to ${t.host} failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500),
            );
          }
          circuitRecord(t.origin, res.status < 500);
          // Bytes both ways, recorded whether or not the budget allows them: they were sent.
          await meter?.record("egress", (body?.length ?? 0) + res.body.length);
          if (res.body.length > p.maxBytes)
            throw new EgressError("too_large", `The response from ${t.host} is larger than ${p.maxBytes} bytes.`);

          const location = res.headers.find(([k]) => k.toLowerCase() === "location")?.[1];
          if (REDIRECTS.has(res.status) && location !== undefined) {
            // The next hop is a new request: refusing it is audited for where it would have gone.
            let href: string;
            try {
              href = new URL(location, t.url).href;
            } catch {
              leg.origin = "(not a url)";
              leg.left = false;
              throw invalid(`A redirect from ${t.host} was refused: its Location is not a URL.`, "not_a_url");
            }
            leg.origin = auditOrigin(href);
            leg.left = false;
            if (hop >= p.redirects)
              throw new EgressError("too_many_redirects", `${p.url.slice(0, 200)} redirected more than ${p.redirects} times.`);
            let next: Target;
            try {
              next = target(href);
            } catch (e) {
              if (!(e instanceof EgressError)) throw e;
              const wrapped = new EgressError(e.code, `A redirect from ${t.host} was refused: ${e.message}`);
              const reason = REASONS.get(e);
              if (reason) REASONS.set(wrapped, reason);
              throw wrapped;
            }
            if (next.origin !== t.origin) carry = false;
            if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
              method = method === "HEAD" ? "HEAD" : "GET";
              body = null;
            }
            t = next;
            continue;
          }
          return respond(res, t.url.href, values);
        }
      });
    } finally {
      clearTimeout(timer);
      p.signal?.removeEventListener("abort", onCallerAbort);
      meter?.signal.removeEventListener("abort", onStop);
    }
  }

  return {
    /** A fetch for one caller. Each call is decided, checked, and capped as described above. */
    fetchFor(caller: EgressCaller, options: { meter?: Meter } = {}): EgressFetch {
      return (req) => run(caller, req, options.meter);
    },
    /** Destinations with failures or an open circuit, for operators and tests. */
    circuits(): CircuitState[] {
      const t = now().getTime();
      return [...circuits].map(([destination, c]) => ({
        destination,
        state: c.openUntil === null ? "closed" : c.trial || t >= c.openUntil ? "half_open" : "open",
        failures: c.failures,
        openUntil: c.openUntil === null ? null : new Date(c.openUntil).toISOString(),
      }));
    },
  };
}

export type EgressGuard = ReturnType<typeof egressGuard>;

/** The fetch app code gets when the app has no egress guard: every request is refused with what to set. */
export const noEgress: EgressFetch = async () => {
  throw new EgressError("denied", "Outbound requests go through the egress guard. Add egress: { allow: [...] } to createEnidApp.");
};

/* ------------------------------------------------------------------------------------------ */
/* Webhook deliveries                                                                         */
/* ------------------------------------------------------------------------------------------ */

export interface WebhookOptions {
  /** A secret to sign the body with (HMAC-SHA256); its hosts must include the webhook's host. */
  sign?: string;
  /** The signature header. Default X-Enid-Signature. */
  signatureHeader?: string;
  headers?: Readonly<Record<string, string | SecretHeader>>;
  timeoutMs?: number;
}

/**
 * A delivery handler that POSTs each delivery as JSON, { id, kind, record }, through the egress
 * guard, with the job id as Idempotency-Key. A job with no record (the daily digest, an urgent
 * notice) sends { id, kind, record: null, payload } instead: its payload is what it delivers. A 2xx
 * answer delivers it; anything else is retried.
 */
export function webhook(url: string, options: WebhookOptions = {}): DeliveryHandler {
  return async (d) => {
    const body = JSON.stringify(
      d.record
        ? { id: d.idempotencyKey, kind: d.job.kind, record: d.record }
        : { id: d.idempotencyKey, kind: d.job.kind, record: null, payload: d.job.payload },
    );
    const request: EgressRequest = {
      url,
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": d.idempotencyKey, ...options.headers },
      body,
      signal: d.signal,
      ...(options.sign ? { sign: { secret: options.sign, ...(options.signatureHeader ? { header: options.signatureHeader } : {}) } } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    };
    const res = await d.fetch(request);
    if (!res.ok) throw new Error(`The webhook answered ${res.status}; the delivery will be retried.`);
  };
}
