/**
 * Connectors (BUILD_PLAN B1-2; docs/proposals/2026-12-14-connectors.md §4.1). Pure code, host-agnostic.
 *
 * A connector describes an app the owner already runs, in code reviewed like any action: what it
 * is, where it is, how to sign in, and what each operation does, in its own words. defineConnector
 * checks all of it at once and throws one error listing every problem, each a fix instruction.
 *
 * - The kind of each operation (read, write, delete) is computed from the method in `call`, never
 *   accepted (rule 5): GET and HEAD read, DELETE deletes, everything else writes. `treatAs` may
 *   raise it; lowering it needs `confirmedSafe: true`, which the import report lists for review.
 * - The capability follows from the kind: backend.read for a read, backend.write otherwise.
 * - Input schemas are strict everywhere (rule 6). Output schemas are too, unless the operation
 *   declares `extraKeys: "drop"` (decision D3): then every object must strip unknown keys, never
 *   keep them, and parseConnectorOutput reports which keys it dropped.
 * - A write's `says` sentence is a template over its input, filled only from validated input, so
 *   what a person approves is never written by a model.
 * - Path parameters must be values that cannot carry free text (a pattern, an enum, a uuid, or a
 *   number), so a path is never steered by text.
 *
 * Calling an operation (the egress guard, the secret broker, idempotency keys) is callConnector's
 * job (B1-4); turning operations into actions is `enid generate`'s.
 */
import { z } from "zod";
import { DataClass, type Capability } from "./contracts";
import { ConventionError } from "./conventions";
import { allowlistEntryProblem, normalHost } from "./egress";

/* ------------------------------------------------------------------------------------------ */
/* Types                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export const CONNECTOR_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type ConnectorMethod = (typeof CONNECTOR_METHODS)[number];

/** What an operation does to the backend, in rising order of consequence. */
export const CONNECTOR_KINDS = ["read", "write", "delete"] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

/** How a connector signs in. The strings are names of secrets in the secret broker, never values. */
export type ConnectorSignIn =
  | { bearer: string }
  | { header: { name: string; secret: string } }
  | { basic: { username: string; password: string } }
  | { clientCredentials: { clientId: string; clientSecret: string; tokenUrl: string; scope?: string } };

export interface ConnectorOperationDef<I = unknown, O = unknown> {
  /** The method and path template, as "POST /invoices/{id}/reminders". */
  call: string;
  /** What it does, for people and agents. */
  description: string;
  /** For a write or a delete: the sentence a person approves, filled from the input, as "Send a {template} reminder for invoice {id}". */
  says?: string;
  input: z.ZodType<I>;
  output: z.ZodType<O>;
  dataClasses: DataClass[];
  /** "header": the backend honours Idempotency-Key. "natural": a PUT or DELETE that is safe to repeat. */
  idempotent?: "header" | "natural";
  /** Raise the kind the method gives (a GET that changes something is a write). Lowering needs confirmedSafe. */
  treatAs?: ConnectorKind;
  /** Confirms a lowered kind was checked by a person: the import report lists it. */
  confirmedSafe?: true;
  /** "refuse" (default): an unknown key in the response fails the call. "drop": unknown keys are removed and reported. */
  extraKeys?: "refuse" | "drop";
  objectives?: { p95Ms: number; errorRate: number };
  /** For a read only: the API Monitor calls it with this input. */
  monitor?: { input: I };
  /** Its output is text the owner's own staff wrote, although it holds free text. Needs review. */
  trusted?: true;
}

export interface ConnectorDef {
  /** Lowercase, as "billing": operation ids are "billing.listInvoices". */
  name: string;
  description: string;
  /** The API's base, https only, as "https://billing.example.com/api/v2". */
  url: string;
  /** Other host names the API uses (a redirect, a second host). */
  hosts?: string[];
  signIn?: ConnectorSignIn;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each operation has its own types
  operations: Record<string, ConnectorOperationDef<any, any>>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each operation has its own types
export interface ConnectorOperation<I = any, O = any> extends ConnectorOperationDef<I, O> {
  /** "<connector>.<operation>", the action id and the grant's scope. */
  readonly id: string;
  readonly connector: string;
  readonly operation: string;
  readonly method: ConnectorMethod;
  /** The path template, as "/invoices/{id}/reminders". */
  readonly path: string;
  /** The path parameters, in order. */
  readonly params: readonly string[];
  /** Computed from the method and treatAs, never accepted. */
  readonly kind: ConnectorKind;
  readonly capability: Capability;
  readonly extraKeys: "refuse" | "drop";
  /**
   * The input can carry free text: a string without an enum, a pattern, or a uuid or date format. A tainted run may not call such a read (proposal §4.3, T-48). Computed, never accepted.
   */
  readonly freeTextInput: boolean;
  /**
   * The response can carry free text (a string without an enum, a pattern, or a uuid or date format), so reading it
   * taints the run unless the operation is `trusted`. Computed, never accepted.
   */
  readonly freeTextOutput: boolean;
}

const CONNECTOR = Symbol.for("enid.connector");

export interface Connector {
  readonly name: string;
  readonly description: string;
  /** The base URL, without a trailing slash. */
  readonly url: string;
  /** Every host the connector may reach: the URL's, then `hosts`. The egress allowlist for its calls. */
  readonly hosts: readonly string[];
  readonly signIn?: ConnectorSignIn;
  readonly operations: Readonly<Record<string, ConnectorOperation>>;
  readonly [CONNECTOR]: true;
}

export const isConnector = (v: unknown): v is Connector =>
  typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[CONNECTOR] === true;

/* ------------------------------------------------------------------------------------------ */
/* Kinds                                                                                      */
/* ------------------------------------------------------------------------------------------ */

const rank = (k: ConnectorKind) => CONNECTOR_KINDS.indexOf(k);

/** The kind a method gives: GET and HEAD read, DELETE deletes, the rest write. */
export const methodKind = (method: ConnectorMethod): ConnectorKind =>
  method === "GET" || method === "HEAD" ? "read" : method === "DELETE" ? "delete" : "write";

/**
 * The kind of an operation: the method's, raised by treatAs, or lowered only with confirmedSafe.
 * A lowering without it keeps the method's kind (defineConnector also reports it).
 */
export function operationKind(method: ConnectorMethod, treatAs?: ConnectorKind, confirmedSafe?: true): ConnectorKind {
  const base = methodKind(method);
  if (treatAs === undefined || !CONNECTOR_KINDS.includes(treatAs)) return base;
  if (rank(treatAs) >= rank(base)) return treatAs;
  return confirmedSafe === true ? treatAs : base;
}

/** The capability an operation of this kind requires. */
export const kindCapability = (kind: ConnectorKind): Capability => (kind === "read" ? "backend.read" : "backend.write");

/* ------------------------------------------------------------------------------------------ */
/* Checks                                                                                     */
/* ------------------------------------------------------------------------------------------ */

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const OPERATION = /^[a-z][A-Za-z0-9]{0,63}$/;
const SECRET_REF = /^[a-z][a-z0-9_-]{0,63}(\.[a-z0-9_-]{1,64}){0,4}$/;
const PARAM = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
// eslint-disable-next-line no-control-regex -- matching control characters is the point: they are refused or replaced
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const CONTROLS = new RegExp(CONTROL.source, "g");
/** Headers the transport or Enid sets, which a sign-in header may not replace. */
const RESERVED_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "cookie",
  "idempotency-key",
]);
const MAX_OPERATIONS = 200;
const MAX_HOSTS = 10;
const SAFE_FORMATS = new Set(["uuid", "date", "date-time", "email"]);

const CONNECTOR_KEYS = new Set(["name", "description", "url", "hosts", "signIn", "operations"]);
const OPERATION_KEYS = new Set([
  "call",
  "description",
  "says",
  "input",
  "output",
  "dataClasses",
  "idempotent",
  "treatAs",
  "confirmedSafe",
  "extraKeys",
  "objectives",
  "monitor",
  "trusted",
]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A value from the definition, safe to quote in a message. */
const quote = (v: unknown) =>
  JSON.stringify(typeof v === "string" ? v.replace(CONTROLS, "?").slice(0, 120) : typeof v === "object" ? "(an object)" : String(v));

function textProblem(at: string, field: string, v: unknown, max: number): string | null {
  if (typeof v !== "string" || v.trim().length === 0) return `${at}: ${field} is a sentence of 1 to ${max} characters.`;
  if (v.length > max) return `${at}: ${field} is at most ${max} characters; shorten it.`;
  if (CONTROL.test(v)) return `${at}: ${field} holds a control character or a line break; write it on one line.`;
  return null;
}

type Json = Record<string, unknown>;

function jsonSchema(schema: z.ZodType, io: "input" | "output"): Json | null {
  try {
    return z.toJSONSchema(schema, { unrepresentable: "any", io }) as Json;
  } catch {
    return null;
  }
}

/**
 * The paths of objects that do not refuse unknown keys (additionalProperties is not false). For
 * io "input", only strict objects pass; for io "output", stripping ones pass too, loose ones and
 * records never.
 */
function openObjects(s: unknown, path: string, out: string[], depth = 0): void {
  if (depth > 64) {
    out.push(`${path || "(top)"} (nested too deep)`);
    return;
  }
  if (!isObj(s)) return;
  const types = Array.isArray(s.type) ? s.type : s.type === undefined ? [] : [s.type];
  if (types.includes("object") || s.properties !== undefined) {
    if (s.additionalProperties !== false || s.patternProperties !== undefined) out.push(path || "(top)");
    for (const [k, v] of Object.entries(isObj(s.properties) ? s.properties : {})) openObjects(v, path ? `${path}.${k}` : k, out, depth + 1);
  }
  if (s.items !== undefined) openObjects(s.items, `${path}[]`, out, depth + 1);
  if (Array.isArray(s.prefixItems)) s.prefixItems.forEach((v, i) => openObjects(v, `${path}[${i}]`, out, depth + 1));
  for (const k of ["anyOf", "oneOf", "allOf"])
    if (Array.isArray(s[k])) (s[k] as unknown[]).forEach((v) => openObjects(v, path, out, depth + 1));
  for (const [k, v] of Object.entries(isObj(s.$defs) ? s.$defs : {})) openObjects(v, `$defs.${k}`, out, depth + 1);
}

const typesOf = (s: Record<string, unknown>): unknown[] => (Array.isArray(s.type) ? s.type : s.type === undefined ? [] : [s.type]);

/** Whether a property's JSON Schema can carry only values that are not free text. */
function notFreeText(s: unknown): boolean {
  if (!isObj(s)) return false;
  if ("const" in s || Array.isArray(s.enum)) return true;
  const types = typesOf(s);
  return (
    types.length > 0 &&
    types.every(
      (t) =>
        t === "number" ||
        t === "integer" ||
        t === "boolean" ||
        (t === "string" && ((typeof s.format === "string" && SAFE_FORMATS.has(s.format)) || typeof s.pattern === "string")),
    )
  );
}

const isScalar = (s: unknown) => {
  if (!isObj(s)) return false;
  if ("const" in s || Array.isArray(s.enum)) return true;
  const types = typesOf(s);
  return types.length > 0 && types.every((t) => t === "string" || t === "number" || t === "integer" || t === "boolean");
};

/** Splits "POST /invoices/{id}/reminders" into its method, path and parameters, or says what is wrong. */
export function parseCall(call: unknown): { method: ConnectorMethod; path: string; params: string[] } | { problem: string } {
  if (typeof call !== "string") return { problem: `call is a method and a path, as "POST /invoices/{id}/reminders".` };
  const m = /^([A-Z]+) (\/\S*)$/.exec(call);
  if (!m) return { problem: `call ${quote(call)} is not a method, one space, and a path starting with "/", as "GET /invoices".` };
  const method = m[1] as ConnectorMethod;
  if (!CONNECTOR_METHODS.includes(method))
    return { problem: `call ${quote(call)} uses ${method}; use one of ${CONNECTOR_METHODS.join(", ")}.` };
  const path = m[2] as string;
  if (path.length > 300) return { problem: `call ${quote(call)} has a path over 300 characters.` };
  if (/[?#%\\]/.test(path))
    return {
      problem: `call ${quote(call)} has a query, a fragment, a "%" or a "\\" in its path; give the path only, and query values as input.`,
    };
  const params: string[] = [];
  for (const seg of path.split("/").slice(1)) {
    if (seg === "." || seg === "..") return { problem: `call ${quote(call)} has a "${seg}" segment; write the path out in full.` };
    if (seg.includes("{") || seg.includes("}")) {
      const p = /^\{([^{}]+)\}$/.exec(seg);
      if (!p || !PARAM.test(p[1] as string))
        return { problem: `call ${quote(call)}: a parameter fills a whole segment and is a plain name, as "/invoices/{id}".` };
      if (params.includes(p[1] as string)) return { problem: `call ${quote(call)} names {${p[1]}} twice.` };
      params.push(p[1] as string);
    } else if (!/^[A-Za-z0-9._~!$&'()*+,;=:@-]*$/.test(seg))
      return { problem: `call ${quote(call)} has a character a URL path cannot hold as it is; spell the path as the API documents it.` };
  }
  return { method, path, params };
}

const PLACEHOLDER = /\{([^{}]*)\}/g;

interface WhatwgUrl {
  protocol: string;
  username: string;
  password: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  hash: string;
}
const Url = (globalThis as unknown as { URL: new (url: string) => WhatwgUrl }).URL;

/** An https URL's host (with its port when it names one) and base, or what is wrong with it. */
function urlParts(url: unknown): { host: string; base: string } | { problem: string } {
  if (typeof url !== "string" || url.length > 2000) return { problem: `give an https URL, as "https://billing.example.com/api/v2".` };
  let u: WhatwgUrl;
  try {
    u = new Url(url);
  } catch {
    return { problem: `${quote(url)} is not an absolute URL, as "https://billing.example.com/api/v2".` };
  }
  if (u.protocol !== "https:") return { problem: `${quote(url)} is not https; a connector only calls https URLs.` };
  if (u.username || u.password)
    return { problem: `${quote(url)} holds a user name or password; give credentials as signIn, by secret name.` };
  if (u.search || u.hash || url.includes("?") || url.includes("#"))
    return { problem: `${quote(url)} has a query or a fragment; give the API's base only.` };
  const host = normalHost(u.hostname) + (u.port ? `:${u.port}` : "");
  const hostProblem = allowlistEntryProblem(host);
  if (hostProblem) return { problem: hostProblem };
  return { host, base: `https://${host}${u.pathname.replace(/\/+$/, "")}` };
}

function signInProblems(at: string, signIn: unknown, hosts: readonly string[]): string[] {
  const out: string[] = [];
  const ref = (field: string, v: unknown) => {
    if (typeof v !== "string" || !SECRET_REF.test(v))
      out.push(`${at}: signIn ${field} is the name of a secret, as "billing.token" (lowercase, dots between parts), never its value.`);
  };
  const exactly = (o: unknown, keys: string[], what: string): o is Record<string, unknown> => {
    if (!isObj(o) || Object.keys(o).some((k) => !keys.includes(k))) {
      out.push(`${at}: signIn.${what} is { ${keys.join(", ")} }; remove any other key.`);
      return false;
    }
    return true;
  };
  if (!isObj(signIn) || Object.keys(signIn).length !== 1) {
    out.push(`${at}: signIn is one of { bearer }, { header }, { basic }, or { clientCredentials }; leave it out when the API needs none.`);
    return out;
  }
  const [kind, v] = Object.entries(signIn)[0] as [string, unknown];
  if (kind === "bearer") ref("bearer", v);
  else if (kind === "header") {
    if (exactly(v, ["name", "secret"], "header")) {
      if (typeof v.name !== "string" || !HEADER.test(v.name)) out.push(`${at}: signIn.header.name is a header name, as "X-Api-Key".`);
      else if (RESERVED_HEADERS.has(v.name.toLowerCase()) || v.name.toLowerCase().startsWith("proxy-"))
        out.push(
          `${at}: signIn.header.name ${quote(v.name)} is set by the transport or by Enid; use the header the API reads its key from.`,
        );
      ref("header.secret", v.secret);
    }
  } else if (kind === "basic") {
    if (exactly(v, ["username", "password"], "basic")) {
      ref("basic.username", v.username);
      ref("basic.password", v.password);
    }
  } else if (kind === "clientCredentials") {
    if (exactly(v, ["clientId", "clientSecret", "tokenUrl", "scope"], "clientCredentials")) {
      ref("clientCredentials.clientId", v.clientId);
      ref("clientCredentials.clientSecret", v.clientSecret);
      const t = urlParts(v.tokenUrl);
      if ("problem" in t) out.push(`${at}: signIn.clientCredentials.tokenUrl: ${t.problem}`);
      else if (!hosts.includes(t.host))
        out.push(`${at}: signIn.clientCredentials.tokenUrl is on ${t.host}, which the connector does not reach; add it to hosts.`);
      if (v.scope !== undefined && (typeof v.scope !== "string" || v.scope.length > 500 || CONTROL.test(v.scope)))
        out.push(`${at}: signIn.clientCredentials.scope is the scopes to ask for, as "invoices:read invoices:write".`);
    }
  } else out.push(`${at}: signIn ${quote(kind)} is not a way to sign in; use bearer, header, basic, or clientCredentials.`);
  return out;
}

/** Every problem with a connector definition, each a sentence that says what to change. Empty when it is sound. */
export function connectorProblems(def: unknown): string[] {
  const out: string[] = [];
  if (!isObj(def)) return ["defineConnector takes { name, description, url, signIn?, hosts?, operations }."];
  const named = typeof def.name === "string" && NAME.test(def.name);
  const at = `Connector ${named ? `"${def.name as string}"` : "(unnamed)"}`;
  for (const k of Object.keys(def)) if (!CONNECTOR_KEYS.has(k)) out.push(`${at}: ${quote(k)} is not a connector field; remove it.`);

  if (!named) out.push(`${at}: name is lowercase letters, digits and dashes, starting with a letter, as "billing".`);
  else if (def.name === "enid") out.push(`${at}: the name "enid" is the framework's; choose the backend's own name.`);
  const d = textProblem(at, "description", def.description, 500);
  if (d) out.push(d);

  const hosts: string[] = [];
  const base = urlParts(def.url);
  if ("problem" in base) out.push(`${at}: url: ${base.problem}`);
  else hosts.push(base.host);
  if (def.hosts !== undefined) {
    if (!Array.isArray(def.hosts) || def.hosts.length > MAX_HOSTS)
      out.push(`${at}: hosts is a list of up to ${MAX_HOSTS} host names, as ["files.billing.example.com"].`);
    else
      for (const h of def.hosts as unknown[]) {
        if (typeof h !== "string") {
          out.push(`${at}: hosts: each host is a string, as "files.billing.example.com".`);
          continue;
        }
        const p = allowlistEntryProblem(h);
        if (p) out.push(`${at}: hosts: ${p}`);
        else if (h.trim().startsWith("*.")) out.push(`${at}: hosts: ${quote(h)} is a wildcard; name each host.`);
        else if (!hosts.includes(normalHost(h.trim()))) hosts.push(normalHost(h.trim()));
      }
  }
  if (def.signIn !== undefined) out.push(...signInProblems(at, def.signIn, hosts));

  if (!isObj(def.operations) || Object.keys(def.operations).length === 0) {
    out.push(`${at}: operations names at least one operation, as { listInvoices: { call: "GET /invoices", ... } }.`);
    return out;
  }
  const names = Object.keys(def.operations);
  if (names.length > MAX_OPERATIONS)
    out.push(`${at}: it has ${names.length} operations; a connector has at most ${MAX_OPERATIONS}. Keep the ones agents need.`);
  for (const name of names) out.push(...operationProblems(named ? (def.name as string) : "?", name, def.operations[name]));
  return out;
}

function operationProblems(connector: string, name: string, op: unknown): string[] {
  const out: string[] = [];
  const at = `Operation "${connector}.${name.replace(CONTROLS, "?").slice(0, 64)}"`;
  if (!OPERATION.test(name)) out.push(`${at}: an operation's name is camelCase letters and digits, starting lowercase, as "sendReminder".`);
  if (!isObj(op)) return [...out, `${at} is { call, description, input, output, dataClasses, ... }.`];
  for (const k of Object.keys(op)) if (!OPERATION_KEYS.has(k)) out.push(`${at}: ${quote(k)} is not an operation field; remove it.`);

  const call = parseCall(op.call);
  if ("problem" in call) out.push(`${at}: ${call.problem}`);
  const d = textProblem(at, "description", op.description, 500);
  if (d) out.push(d);

  // The kind: from the method, raised freely, lowered only when confirmed.
  const treatAsOk = op.treatAs === undefined || CONNECTOR_KINDS.includes(op.treatAs as ConnectorKind);
  if (!treatAsOk) out.push(`${at}: treatAs is "read", "write", or "delete".`);
  if (op.confirmedSafe !== undefined && op.confirmedSafe !== true) out.push(`${at}: confirmedSafe is true, or left out.`);
  let kind: ConnectorKind | null = null;
  if (!("problem" in call)) {
    const base = methodKind(call.method);
    const treatAs = treatAsOk ? (op.treatAs as ConnectorKind | undefined) : undefined;
    const lowers = treatAs !== undefined && rank(treatAs) < rank(base);
    if (lowers && op.confirmedSafe !== true)
      out.push(
        `${at}: ${call.method} is a ${base}, and treatAs: "${treatAs}" would lower it. If a person checked that it changes nothing, add confirmedSafe: true; otherwise remove treatAs.`,
      );
    if (op.confirmedSafe === true && !lowers) out.push(`${at}: confirmedSafe only confirms a treatAs that lowers the kind; remove it.`);
    kind = operationKind(call.method, treatAs, op.confirmedSafe === true ? true : undefined);
  }

  // Schemas: strict input; strict output, or stripping with extraKeys "drop".
  if (op.extraKeys !== undefined && op.extraKeys !== "refuse" && op.extraKeys !== "drop")
    out.push(`${at}: extraKeys is "refuse" (the default) or "drop".`);
  let input: Json | null = null;
  if (!(op.input instanceof z.ZodType)) out.push(`${at}: input is a zod schema, as z.object({ ... }).strict().`);
  else {
    input = jsonSchema(op.input, "input");
    if (!input || input.type !== "object" || !isObj(input.properties)) {
      out.push(`${at}: input is an object schema, as z.object({ id: z.string() }).strict(); use z.object({}).strict() for none.`);
      input = null;
    } else {
      const open: string[] = [];
      openObjects(input, "", open);
      if (open.length)
        out.push(
          `${at}: input accepts unknown keys at ${open.slice(0, 5).join(", ")}; make each object .strict() and list its fields (rule 6).`,
        );
    }
  }
  if (!(op.output instanceof z.ZodType)) out.push(`${at}: output is a zod schema of the response, as z.object({ ... }).strict().`);
  else {
    const drop = op.extraKeys === "drop";
    const output = jsonSchema(op.output, drop ? "output" : "input");
    const open: string[] = [];
    if (!output) out.push(`${at}: output cannot be described as JSON; use plain objects, arrays, strings, numbers and booleans.`);
    else openObjects(output, "", open);
    if (open.length)
      out.push(
        drop
          ? `${at}: output keeps unknown keys at ${open.slice(0, 5).join(", ")}; with extraKeys: "drop", use z.object (not looseObject, catchall or record) so they are removed.`
          : `${at}: output accepts unknown keys at ${open.slice(0, 5).join(", ")}; make each object .strict(), or add extraKeys: "drop" to remove the keys the backend adds.`,
      );
  }

  if (!Array.isArray(op.dataClasses) || op.dataClasses.length === 0 || op.dataClasses.some((c) => !DataClass.safeParse(c).success))
    out.push(`${at}: dataClasses lists what it reads or sends: "public", "business", or "personal".`);

  const props = input && isObj(input.properties) ? input.properties : null;
  const required = new Set(input && Array.isArray(input.required) ? (input.required as string[]) : []);
  // Path parameters: required input fields that cannot carry free text.
  if (!("problem" in call) && props)
    for (const p of call.params) {
      if (!Object.hasOwn(props, p) || !required.has(p)) out.push(`${at}: {${p}} in the path is a required field of input; add it.`);
      else if (!notFreeText(props[p]))
        out.push(
          `${at}: {${p}} fills the path, so it cannot be free text: give it a pattern (z.string().regex(/^inv_[a-z0-9]{8,32}$/)), an enum, a uuid, or a number.`,
        );
    }

  // The sentence a person approves: required for a write or a delete, from required scalar fields only.
  if (op.says !== undefined) {
    const s = textProblem(at, "says", op.says, 300);
    if (s) out.push(s);
    else if (props) {
      const says = op.says as string;
      if (/[{}]/.test(says.replace(PLACEHOLDER, "")))
        out.push(`${at}: says has a lone "{" or "}"; a placeholder is a field name in braces, as {id}.`);
      for (const m of says.matchAll(PLACEHOLDER)) {
        const f = m[1] as string;
        if (!Object.hasOwn(props, f) || !required.has(f) || !isScalar(props[f]))
          out.push(`${at}: says names {${f.slice(0, 64)}}, which is not a required text, number or yes-no field of input.`);
      }
    }
  } else if (kind !== null && kind !== "read")
    out.push(
      `${at} is a ${kind}, so it needs says: the sentence a person approves, filled from the input, as "Send a {template} reminder for invoice {id}".`,
    );

  if (op.idempotent !== undefined) {
    if (op.idempotent !== "header" && op.idempotent !== "natural") out.push(`${at}: idempotent is "header" or "natural".`);
    else if (kind === "read") out.push(`${at}: a read is safe to repeat already; remove idempotent.`);
    else if (op.idempotent === "natural" && !("problem" in call) && call.method !== "PUT" && call.method !== "DELETE")
      out.push(`${at}: only a PUT or a DELETE is naturally safe to repeat; use "header" if the backend honours Idempotency-Key.`);
  }

  if (op.objectives !== undefined) {
    const o = op.objectives;
    if (!isObj(o) || Object.keys(o).some((k) => k !== "p95Ms" && k !== "errorRate")) out.push(`${at}: objectives is { p95Ms, errorRate }.`);
    else {
      if (!(Number.isInteger(o.p95Ms) && (o.p95Ms as number) >= 1 && (o.p95Ms as number) <= 600_000))
        out.push(`${at}: objectives.p95Ms is a whole number of milliseconds from 1 to 600000.`);
      if (!(typeof o.errorRate === "number" && o.errorRate >= 0 && o.errorRate <= 1))
        out.push(`${at}: objectives.errorRate is a share from 0 to 1, e.g. 0.01 for 1%.`);
    }
  }
  if (op.monitor !== undefined) {
    if (kind !== null && kind !== "read") out.push(`${at}: the API Monitor repeats its call, so only a read may have monitor; remove it.`);
    else if (!isObj(op.monitor) || Object.keys(op.monitor).some((k) => k !== "input"))
      out.push(`${at}: monitor is { input }, an input the monitor sends on every run.`);
    else if (op.input instanceof z.ZodType && !op.input.safeParse(op.monitor.input).success)
      out.push(`${at}: monitor.input does not pass the operation's input schema; give an input it accepts.`);
  }
  if (op.trusted !== undefined && op.trusted !== true) out.push(`${at}: trusted is true, or left out.`);
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* defineConnector                                                                            */
/* ------------------------------------------------------------------------------------------ */

/**
 * What does not count as free text, in input and in a response alike: enums, numbers, booleans,
 * uuids, dates, and strings with a pattern, which the owner declares as identifiers and which every
 * value is checked against (proposal §4.3). An email address or a URL can carry a short message, so
 * it counts as text.
 */
const NOT_TEXT = { pattern: true, formats: new Set(["uuid", "date", "date-time"]) };

/**
 * Whether a JSON Schema admits free text anywhere. Anything it cannot read (a $ref, an
 * unconstrained value, a schema too deep) counts as free text, so the answer errs toward taint.
 */
function holdsFreeText(s: unknown, rules: { pattern: boolean; formats: ReadonlySet<string> }, depth = 0): boolean {
  if (depth > 64 || !isObj(s)) return true;
  if ("const" in s || Array.isArray(s.enum)) return false;
  if (s.$ref !== undefined) return true;
  let combined = false;
  for (const k of ["anyOf", "oneOf", "allOf"]) {
    if (!Array.isArray(s[k])) continue;
    combined = true;
    if ((s[k] as unknown[]).some((m) => holdsFreeText(m, rules, depth + 1))) return true;
  }
  const types = typesOf(s);
  if (types.length === 0) return combined ? false : s.properties === undefined || holdsObject(s, rules, depth);
  return types.some((t) => {
    // A format's own pattern (an email's, a URL's) bounds nothing: only the safe formats do.
    if (t === "string")
      return typeof s.format === "string" ? !rules.formats.has(s.format) : !(rules.pattern && typeof s.pattern === "string");
    if (t === "number" || t === "integer" || t === "boolean" || t === "null") return false;
    if (t === "array")
      return (
        (s.items !== undefined && holdsFreeText(s.items, rules, depth + 1)) ||
        (Array.isArray(s.prefixItems) && s.prefixItems.some((m) => holdsFreeText(m, rules, depth + 1)))
      );
    if (t === "object") return holdsObject(s, rules, depth);
    return true;
  });
}

function holdsObject(s: Record<string, unknown>, rules: { pattern: boolean; formats: ReadonlySet<string> }, depth: number): boolean {
  if (s.additionalProperties !== false && s.additionalProperties !== undefined && holdsFreeText(s.additionalProperties, rules, depth + 1))
    return true;
  if (s.additionalProperties === undefined && s.properties === undefined) return true;
  return Object.values(isObj(s.properties) ? s.properties : {}).some((p) => holdsFreeText(p, rules, depth + 1));
}

/** Declares a connector. Everything is checked now, so a mistake fails the build, not a call. */
export function defineConnector(def: ConnectorDef): Connector {
  const problems = connectorProblems(def);
  if (problems.length) throw new ConventionError(problems);
  const base = urlParts(def.url) as { host: string; base: string };
  const hosts = [base.host];
  for (const h of def.hosts ?? []) if (!hosts.includes(normalHost(h.trim()))) hosts.push(normalHost(h.trim()));
  const operations = Object.create(null) as Record<string, ConnectorOperation>;
  for (const [name, op] of Object.entries(def.operations)) {
    const call = parseCall(op.call) as { method: ConnectorMethod; path: string; params: string[] };
    const kind = operationKind(call.method, op.treatAs, op.confirmedSafe);
    operations[name] = Object.freeze({
      ...op,
      id: `${def.name}.${name}`,
      connector: def.name,
      operation: name,
      method: call.method,
      path: call.path,
      params: Object.freeze([...call.params]),
      kind,
      capability: kindCapability(kind),
      extraKeys: op.extraKeys ?? "refuse",
      freeTextInput: holdsFreeText(jsonSchema(op.input, "input"), NOT_TEXT),
      freeTextOutput: holdsFreeText(jsonSchema(op.output, op.extraKeys === "drop" ? "output" : "input"), NOT_TEXT),
    });
  }
  const connector = {
    name: def.name,
    description: def.description,
    url: base.base,
    hosts: Object.freeze(hosts),
    ...(def.signIn ? { signIn: Object.freeze(JSON.parse(JSON.stringify(def.signIn)) as ConnectorSignIn) } : {}),
    operations: Object.freeze(operations),
  };
  // Not enumerable, so a spread copy (which could swap in other operations) is not a connector.
  Object.defineProperty(connector, CONNECTOR, { value: true, enumerable: false });
  return Object.freeze(connector as Connector);
}

/* ------------------------------------------------------------------------------------------ */
/* At call time                                                                               */
/* ------------------------------------------------------------------------------------------ */

export class ConnectorInputError extends Error {
  override name = "ConnectorInputError";
}

const MAX_FILLED = 200;
const oneLine = (v: unknown) => String(v).replace(CONTROLS, " ").replace(/\s+/g, " ").trim().slice(0, MAX_FILLED);

/**
 * The sentence a person approves for this call: the operation's `says`, filled from the input after
 * it passes the input schema. Each value is put on one line and cut at 200 characters. Throws if
 * the input does not pass, or the operation has no sentence.
 */
export function fillSays(op: ConnectorOperation, input: unknown): string {
  if (op.says === undefined) throw new ConnectorInputError(`Operation "${op.id}" has no says sentence.`);
  const parsed = op.input.safeParse(input);
  if (!parsed.success)
    throw new ConnectorInputError(`The input for "${op.id}" does not pass its schema: ${parsed.error.issues[0]?.message ?? "invalid"}.`);
  const values = parsed.data as Record<string, unknown>;
  return op.says.replace(PLACEHOLDER, (_m, f: string) => oneLine(values[f]));
}

export type ConnectorOutput<O> = { ok: true; value: O; dropped: string[] } | { ok: false; problem: string };

const MAX_DROPPED = 50;
const pathPart = (p: unknown) => String(p).replace(CONTROLS, "?").slice(0, 64);

/** The keys in raw that parsing removed, as paths ("items[].note"), at most 50. */
function droppedKeys(raw: unknown, parsed: unknown, path: string, out: Set<string>, depth = 0): void {
  if (out.size >= MAX_DROPPED || depth > 64) return;
  if (Array.isArray(raw) && Array.isArray(parsed)) {
    for (let i = 0; i < Math.min(raw.length, parsed.length); i++) droppedKeys(raw[i], parsed[i], `${path}[]`, out, depth + 1);
    return;
  }
  if (!isObj(raw) || !isObj(parsed)) return;
  for (const k of Object.keys(raw)) {
    const p = `${path ? `${path}.` : ""}${pathPart(k)}`.slice(0, 200);
    if (!Object.hasOwn(parsed, k)) {
      out.add(p);
      if (out.size >= MAX_DROPPED) return;
    } else droppedKeys(raw[k], parsed[k], p, out, depth + 1);
  }
}

/**
 * Parses a backend's response against the operation's output schema (rule 6). With extraKeys
 * "drop", unknown keys are removed before anything reads them, and their paths are returned for
 * the API Monitor; otherwise an unknown key fails the parse. A failure's message names the path
 * and the keys, never a value from the response.
 */
export function parseConnectorOutput<O>(op: ConnectorOperation<unknown, O>, raw: unknown): ConnectorOutput<O> {
  const r = op.output.safeParse(raw);
  if (!r.success) {
    const issue = r.error.issues[0];
    const where = (issue?.path ?? []).map(pathPart).join(".") || "(top)";
    const why =
      issue?.code === "unrecognized_keys"
        ? `${issue.keys.length} key(s) the schema does not list (${issue.keys.slice(0, 5).map(pathPart).join(", ")})`
        : `expected ${issue && "expected" in issue ? String(issue.expected) : "something else"} (${issue?.code ?? "invalid"})`;
    return {
      ok: false,
      problem: `The response to "${op.id}" does not match its output schema at ${where}: ${why}. Update the operation's output schema, or add extraKeys: "drop" for keys the backend adds.`,
    };
  }
  const dropped = new Set<string>();
  if (op.extraKeys === "drop") droppedKeys(raw, r.data, "", dropped);
  return { ok: true, value: r.data, dropped: [...dropped] };
}

/** One call, built from validated input: what the egress guard sends, before the credential is added. */
export interface ConnectorRequest {
  method: ConnectorMethod;
  /** The connector's base URL, the filled path, and the query, each value percent-encoded. */
  url: string;
  /** The JSON body of a POST, PUT or PATCH; null otherwise. */
  body: string | null;
  /** Sent as Idempotency-Key when the operation declares idempotent: "header". */
  idempotencyKey?: string;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const issueWhere = (path: readonly PropertyKey[]) => path.map(pathPart).join(".") || "(top)";

/**
 * Builds one call from the operation and its input (BUILD_PLAN B1-4). The input is parsed against
 * the operation's strict schema first, and only the parsed value is used: each path parameter fills
 * its whole segment, percent-encoded, and can never be empty, "." or ".."; the other fields go in
 * the query for GET, HEAD and DELETE and in a JSON body otherwise. Throws ConnectorInputError,
 * naming the field and never quoting its value, when the input does not pass.
 */
export function connectorRequest(
  connector: Connector,
  op: ConnectorOperation,
  input: unknown,
  options: { idempotencyKey?: string } = {},
): ConnectorRequest {
  if (connector.operations[op.operation] !== op)
    throw new ConnectorInputError(`Operation "${op.id}" is not one of connector "${connector.name}"'s operations.`);
  const parsed = op.input.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ConnectorInputError(
      `The input for "${op.id}" does not pass its schema at ${issueWhere(issue?.path ?? [])} (${issue?.code ?? "invalid"}). Give the fields its input schema lists.`,
    );
  }
  const values = parsed.data as Record<string, unknown>;
  const path = op.path.replace(/\{([^{}]+)\}/g, (_m, p: string) => {
    const v = values[p];
    const segment = typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? encodeURIComponent(String(v)) : "";
    if (segment === "" || segment === "." || segment === "..")
      throw new ConnectorInputError(`{${p}} in "${op.id}"'s path would be empty, "." or ".."; give a value that names one item.`);
    return segment;
  });
  const rest = Object.entries(values).filter(([k, v]) => !op.params.includes(k) && v !== undefined);
  const hasBody = op.method === "POST" || op.method === "PUT" || op.method === "PATCH";
  const query: string[] = [];
  if (!hasBody)
    for (const [k, v] of rest) {
      if (v === null) continue;
      for (const item of Array.isArray(v) ? v : [v]) {
        if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean")
          throw new ConnectorInputError(
            `"${pathPart(k)}" in "${op.id}" is not a single value or a list of them; a ${op.method} sends its input in the query.`,
          );
        query.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(item))}`);
      }
    }
  const search = query.join("&");
  let idempotencyKey: string | undefined;
  if (op.idempotent === "header") {
    idempotencyKey = options.idempotencyKey ?? (globalThis as unknown as { crypto: { randomUUID(): string } }).crypto.randomUUID();
    if (!IDEMPOTENCY_KEY.test(idempotencyKey))
      throw new ConnectorInputError(`An idempotency key is 8 to 128 letters, digits, ".", "_", ":" or "-".`);
  }
  return {
    method: op.method,
    url: `${connector.url}${path}${search ? `?${search}` : ""}`,
    body: hasBody ? JSON.stringify(Object.fromEntries(rest)) : null,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}
