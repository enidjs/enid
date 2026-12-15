/**
 * The OpenAPI importer (connectors proposal §4.1, BUILD_PLAN B1-3): an OpenAPI 3.0 or 3.1 document
 * becomes the text of a connector file, `connectors/<name>.ts`, that passes `defineConnector`.
 *
 * The document is a third party's text, so this is a parser of untrusted input (T-49, T-30):
 * - It reads one JSON document and fetches nothing. A `$ref` to anything but the document itself
 *   skips the operation that uses it.
 * - It uses a `servers` entry only when it is on the host the document came from; any other base
 *   URL must be given as `url`.
 * - Size, nesting, schema and operation counts are capped before and during the walk.
 * - Text from the document (titles, summaries, descriptions) loses control, bidirectional and
 *   zero-width characters, is put on one line and capped, and reaches the file only as a JSON
 *   string literal. Identifiers come from fixed patterns; no comment holds document text.
 * - The kind is never lowered: it comes from the method, and a GET whose name says it changes
 *   something is raised. Spec `pattern`s are not copied (a hostile one could take exponential time);
 *   path parameters get a fixed safe pattern instead, and every input object is strict.
 *
 * The importer also builds the same connector in memory and checks it with `connectorProblems`, so
 * the file it writes is one `defineConnector` accepts. Host-agnostic: no I/O; the CLI reads the
 * document through the egress guard and writes the file.
 */
import { z } from "zod";
import {
  connectorProblems,
  parseCall,
  type ConnectorDef,
  type ConnectorKind,
  type ConnectorMethod,
  type ConnectorSignIn,
} from "./connectors";

/** The importer's limits (T-30). */
export const OPENAPI_LIMITS = Object.freeze({
  /** The document's size, in characters. */
  maxDocumentChars: 4_000_000,
  /** How deeply arrays and objects nest in the document. */
  maxNesting: 64,
  /** Path items read; the rest are not looked at. */
  maxPaths: 2_000,
  /** Operations written; the rest are skipped. Matches defineConnector's limit. */
  maxOperations: 200,
  /** Schema nodes converted across the whole document, `$ref`s counted each time they are used. */
  maxSchemaNodes: 100_000,
  /** How deeply one schema nests, `$ref`s included. */
  maxSchemaDepth: 24,
  /** Properties of one object. */
  maxProperties: 200,
  /** Values of one enum, and members of one oneOf, anyOf or allOf. */
  maxEnumValues: 100,
  maxUnionMembers: 10,
});

export interface ImportOptions {
  /** The connector's name, as "billing". */
  name: string;
  /** The API's base URL. Without it, the document's first server is used only on the host it came from. */
  url?: string;
  /** Where the document was read from, when it came over https. Relative servers resolve against it. */
  from?: string;
}

export interface ImportedOperation {
  /** "<connector>.<operation>", the id grants name. */
  id: string;
  call: string;
  kind: ConnectorKind;
  description: string;
  says?: string;
  /** A GET or HEAD raised to a write or delete because its name says it changes something. */
  raised?: true;
}

export interface ImportReport {
  connector: string;
  host: string;
  openapi: "3.0" | "3.1";
  operations: ImportedOperation[];
  /** Operations not written, each with the reason. */
  skipped: { at: string; reason: string }[];
  /** What a person should check before committing the file. */
  review: string[];
  /** The secret names the file's signIn refers to, for `enid secret set`. */
  secrets: string[];
}

export type ImportResult = { ok: true; source: string; def: ConnectorDef; report: ImportReport } | { ok: false; problems: string[] };

/* ------------------------------------------------------------------------------------------ */
/* Untrusted text                                                                             */
/* ------------------------------------------------------------------------------------------ */

// eslint-disable-next-line no-control-regex -- removing control characters is the point
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** Bidirectional controls and zero-width characters, which can make text read differently from what it is. */
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const UNSAFE = new RegExp(`${CONTROLS.source}|${INVISIBLE.source}|${LONE_SURROGATE.source}`);

/** Text from the document, on one line, without invisible characters, at most `max` characters. */
export function cleanSpecText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  const one = v
    .slice(0, max * 4)
    .replace(LONE_SURROGATE, "")
    .replace(INVISIBLE, "")
    .replace(CONTROLS, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (one.length <= max) return one;
  const cut = one.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** A value from the document, safe to quote in a sentence. */
const quote = (v: unknown) => JSON.stringify(typeof v === "string" ? cleanSpecText(v, 80) : typeof v);

/** A name or enum value from the document that is used exactly as given, so it must already be clean. */
const exactTextOk = (v: string, max: number) => v.length > 0 && v.length <= max && !UNSAFE.test(v);

/* ------------------------------------------------------------------------------------------ */
/* The document                                                                               */
/* ------------------------------------------------------------------------------------------ */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
/** A property read that never reaches the prototype. */
const get = (o: unknown, k: string): unknown => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined);

/** How deeply the JSON text nests, counted before parsing so a hostile document cannot exhaust the stack. */
function nesting(text: string): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92)
        i++; // a backslash: skip the escaped character
      else if (c === 34) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 123 || c === 91) max = Math.max(max, ++depth);
    else if (c === 125 || c === 93) depth--;
  }
  return max;
}

/** Why one operation is skipped; the rest of the import goes on. */
class Skip extends Error {}
/** The document is too large to read at all. */
class TooLarge extends Error {}

interface Ctx {
  doc: Obj;
  nodes: number;
  review: Set<string>;
}

/** Follows local `$ref`s ("#/components/schemas/Invoice"); anything else skips the operation. */
function deref(ctx: Ctx, node: unknown, seen: readonly string[]): { node: unknown; seen: readonly string[] } {
  let n = node;
  let s = seen;
  for (let hops = 0; isObj(n) && Object.hasOwn(n, "$ref"); hops++) {
    const ref = n.$ref;
    if (typeof ref !== "string" || !ref.startsWith("#/"))
      throw new Skip(`it refers to ${quote(ref)}, outside this document; Enid reads one document and fetches nothing`);
    if (s.includes(ref)) throw new Skip(`its schema ${quote(ref)} refers to itself; describe it by hand`);
    if (hops > 32 || s.length > OPENAPI_LIMITS.maxSchemaDepth)
      throw new Skip(`its schema nests more than ${OPENAPI_LIMITS.maxSchemaDepth} levels`);
    let target: unknown = ctx.doc;
    for (const raw of ref.slice(2).split("/")) target = get(target, raw.replace(/~1/g, "/").replace(/~0/g, "~"));
    if (target === undefined) throw new Skip(`it refers to ${quote(ref)}, which the document does not define`);
    s = [...s, ref];
    n = target;
  }
  return { node: n, seen: s };
}

/* ------------------------------------------------------------------------------------------ */
/* Schemas: the document's JSON Schema, read into a small form both renderers share           */
/* ------------------------------------------------------------------------------------------ */

type Format = "uuid" | "date" | "date-time" | "email";
type Prop = { key: string; s: S; required: boolean };
type S =
  | { t: "string"; min?: number; max?: number; format?: Format; segment?: true }
  | { t: "number"; int: boolean; min?: number; max?: number }
  | { t: "boolean" }
  | { t: "null" }
  | { t: "enum"; values: string[] }
  | { t: "literals"; values: (number | boolean)[] }
  | { t: "array"; item: S; max?: number }
  | { t: "object"; props: Prop[] }
  | { t: "union"; of: S[] }
  | { t: "nullable"; of: S };
type Mode = "input" | "output";

const FORMATS = new Set<string>(["uuid", "date", "date-time", "email"]);
/** The pattern a path parameter gets when the document names no enum, format or number: one segment, never "." or "..". */
const SEGMENT = "^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,127}$";
const INPUT_STRING_MAX = 4_000;
const INPUT_ARRAY_MAX = 1_000;

const whole = (v: unknown, lo: number, hi: number): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : undefined;
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const isSingleValue = (x: S): boolean => x.t === "string" || x.t === "number" || x.t === "boolean" || x.t === "enum" || x.t === "literals";

function convert(ctx: Ctx, raw: unknown, mode: Mode, seen: readonly string[], at: string): S {
  if (++ctx.nodes > OPENAPI_LIMITS.maxSchemaNodes) throw new TooLarge();
  if (seen.length > OPENAPI_LIMITS.maxSchemaDepth)
    throw new Skip(`its schema at ${at} nests more than ${OPENAPI_LIMITS.maxSchemaDepth} levels`);
  const { node, seen: s } = deref(ctx, raw, seen);
  if (!isObj(node)) throw new Skip(`its schema at ${at} is not an object`);
  const next = [...s, ""]; // one level deeper, without a ref name

  const typeField = get(node, "type");
  const typeList: unknown[] = Array.isArray(typeField) ? typeField : typeField === undefined ? [] : [typeField];
  const nullable = get(node, "nullable") === true || typeList.includes("null");
  const nonNull = typeList.filter((t) => t !== "null");
  const wrap = (x: S): S => (nullable && x.t !== "null" && x.t !== "nullable" ? { t: "nullable", of: x } : x);

  const values = get(node, "enum") ?? (Object.hasOwn(node, "const") ? [node.const] : undefined);
  if (values !== undefined) {
    if (!Array.isArray(values) || values.length === 0 || values.length > OPENAPI_LIMITS.maxEnumValues)
      throw new Skip(`its enum at ${at} has no values or more than ${OPENAPI_LIMITS.maxEnumValues}`);
    const vs = values.filter((v) => v !== null);
    if (vs.length === 0) return { t: "null" };
    let x: S;
    if (vs.every((v) => typeof v === "string")) {
      if (!vs.every((v) => exactTextOk(v as string, 200)))
        throw new Skip(`an enum value at ${at} is empty, over 200 characters, or holds an invisible character`);
      x = { t: "enum", values: [...new Set(vs as string[])] };
    } else if (vs.every((v) => typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))))
      x = { t: "literals", values: [...new Set(vs as (number | boolean)[])] };
    else throw new Skip(`its enum at ${at} mixes kinds of value`);
    return nullable || vs.length < values.length ? { t: "nullable", of: x } : x;
  }

  for (const k of ["oneOf", "anyOf"] as const) {
    const members = get(node, k);
    if (members === undefined) continue;
    if (!Array.isArray(members) || members.length === 0 || members.length > OPENAPI_LIMITS.maxUnionMembers)
      throw new Skip(`its ${k} at ${at} has no members or more than ${OPENAPI_LIMITS.maxUnionMembers}`);
    const of = members.map((m, i) => convert(ctx, m, mode, next, `${at}.${k}[${i}]`));
    return wrap(of.length === 1 ? (of[0] as S) : { t: "union", of });
  }

  const all = get(node, "allOf");
  if (all !== undefined) {
    if (!Array.isArray(all) || all.length === 0 || all.length > OPENAPI_LIMITS.maxUnionMembers)
      throw new Skip(`its allOf at ${at} has no members or more than ${OPENAPI_LIMITS.maxUnionMembers}`);
    const parts = all.map((m, i) => convert(ctx, m, mode, next, `${at}.allOf[${i}]`));
    if (parts.length === 1) return wrap(parts[0] as S);
    if (!parts.every((p) => p.t === "object")) throw new Skip(`its allOf at ${at} combines things other than objects`);
    const props: Prop[] = [];
    for (const p of parts as Extract<S, { t: "object" }>[])
      for (const prop of p.props) {
        const same = props.find((q) => q.key === prop.key);
        if (same) same.required ||= prop.required;
        else props.push({ ...prop });
      }
    return wrap({ t: "object", props });
  }

  let type: unknown;
  if (nonNull.length === 0) {
    if (Object.hasOwn(node, "properties")) type = "object";
    else if (Object.hasOwn(node, "items")) type = "array";
    else if (nullable) return { t: "null" };
    else throw new Skip(`its schema at ${at} has no type`);
  } else if (nonNull.length > 1) {
    const of = nonNull.map((t, i) => convert(ctx, { ...node, type: t, nullable: false }, mode, next, `${at}.type[${i}]`));
    return wrap({ t: "union", of });
  } else type = nonNull[0];

  switch (type) {
    case "string": {
      const format = get(node, "format");
      if (typeof get(node, "pattern") === "string")
        ctx.review.add(`Patterns in the document are not copied; add the ones you need with .regex(), keeping them simple.`);
      return wrap({
        t: "string",
        min: whole(get(node, "minLength"), 0, 100_000),
        max: whole(get(node, "maxLength"), 1, 100_000),
        format: typeof format === "string" && FORMATS.has(format) ? (format as Format) : undefined,
      });
    }
    case "integer":
    case "number":
      return wrap({ t: "number", int: type === "integer", min: finite(get(node, "minimum")), max: finite(get(node, "maximum")) });
    case "boolean":
      return wrap({ t: "boolean" });
    case "array": {
      if (!Object.hasOwn(node, "items")) throw new Skip(`its list at ${at} does not say what it holds`);
      return wrap({ t: "array", item: convert(ctx, node.items, mode, next, `${at}[]`), max: whole(get(node, "maxItems"), 0, 1_000_000) });
    }
    case "object":
      return wrap(objectOf(ctx, node, mode, next, at));
    default:
      throw new Skip(`its schema at ${at} has the type ${quote(String(type))}`);
  }
}

/** A property name used as given: clean, short, and never one that reaches an object's prototype. */
const keyOk = (k: string) => exactTextOk(k, 128) && k !== "__proto__";

function objectOf(ctx: Ctx, node: Obj, mode: Mode, seen: readonly string[], at: string): Extract<S, { t: "object" }> {
  const properties = get(node, "properties") ?? {};
  if (!isObj(properties)) throw new Skip(`its object at ${at || "(top)"} lists properties that are not an object`);
  const extra = get(node, "additionalProperties");
  const keys = Object.keys(properties);
  if (keys.length === 0 && (extra === true || isObj(extra))) {
    if (mode === "input") throw new Skip(`it takes a free-form map at ${at || "(top)"}; describe its keys by hand`);
    ctx.review.add(`Free-form maps in responses are read as empty objects, so their keys are dropped; describe the keys you need.`);
  }
  if (keys.length > OPENAPI_LIMITS.maxProperties)
    throw new Skip(`its object at ${at || "(top)"} has more than ${OPENAPI_LIMITS.maxProperties} properties`);
  const required = new Set((Array.isArray(get(node, "required")) ? (node.required as unknown[]) : []).filter((r) => typeof r === "string"));
  const props: Prop[] = [];
  for (const key of keys) {
    const where = at ? `${at}.${cleanSpecText(key, 40)}` : cleanSpecText(key, 40);
    const isRequired = required.has(key);
    try {
      if (!keyOk(key)) throw new Skip(`the property ${quote(key)} at ${at || "(top)"} has a name Enid cannot use as given`);
      const { node: p } = deref(ctx, properties[key], seen);
      // A field the server sets is not sent; a field only sent is not read back.
      if (mode === "input" && get(p, "readOnly") === true) continue;
      if (mode === "output" && get(p, "writeOnly") === true) continue;
      props.push({ key, s: convert(ctx, properties[key], mode, seen, where), required: isRequired });
    } catch (e) {
      if (!(e instanceof Skip)) throw e;
      // An optional input field, or any response field, can be left out; a required input cannot.
      if (mode === "input" && isRequired) throw e;
      ctx.review.add(
        mode === "input"
          ? `Some optional input fields were left out (${e.message}); add them by hand if agents need them.`
          : `Some response fields were left out, so they are dropped from every response (${e.message}).`,
      );
    }
  }
  return { t: "object", props };
}

/* ------------------------------------------------------------------------------------------ */
/* Rendering: the same form as source text and as zod schemas                                 */
/* ------------------------------------------------------------------------------------------ */

const lit = (v: string | number | boolean) => JSON.stringify(v);

function code(s: S, mode: Mode, indent: string): string {
  switch (s.t) {
    case "string": {
      if (s.segment) return `z.string().regex(/${SEGMENT}/)`;
      if (s.format === "uuid") return "z.uuid()";
      if (s.format === "date") return "z.iso.date()";
      if (s.format === "date-time") return "z.iso.datetime({ offset: true })";
      if (s.format === "email") return "z.email()";
      const max = s.max ?? (mode === "input" ? INPUT_STRING_MAX : undefined);
      return `z.string()${s.min ? `.min(${s.min})` : ""}${max !== undefined ? `.max(${max})` : ""}`;
    }
    case "number":
      return `z.number()${s.int ? ".int()" : ""}${s.min !== undefined ? `.min(${lit(s.min)})` : ""}${s.max !== undefined ? `.max(${lit(s.max)})` : ""}`;
    case "boolean":
      return "z.boolean()";
    case "null":
      return "z.null()";
    case "enum":
      return `z.enum([${s.values.map(lit).join(", ")}])`;
    case "literals":
      return s.values.length === 1
        ? `z.literal(${lit(s.values[0] as number | boolean)})`
        : `z.union([${s.values.map((v) => `z.literal(${lit(v)})`).join(", ")}])`;
    case "array": {
      const max = s.max ?? (mode === "input" ? INPUT_ARRAY_MAX : undefined);
      return `z.array(${code(s.item, mode, indent)})${max !== undefined ? `.max(${max})` : ""}`;
    }
    case "object": {
      const end = mode === "input" ? ".strict()" : "";
      if (s.props.length === 0) return `z.object({})${end}`;
      const inner = `${indent}  `;
      const lines = s.props.map((p) => `${inner}${lit(p.key)}: ${code(p.s, mode, inner)}${p.required ? "" : ".optional()"},`);
      return `z.object({\n${lines.join("\n")}\n${indent}})${end}`;
    }
    case "union":
      return `z.union([${s.of.map((x) => code(x, mode, indent)).join(", ")}])`;
    case "nullable":
      return `${code(s.of, mode, indent)}.nullable()`;
  }
}

type Union = [z.ZodType, z.ZodType, ...z.ZodType[]];

function zod(s: S, mode: Mode): z.ZodType {
  switch (s.t) {
    case "string": {
      if (s.segment) return z.string().regex(new RegExp(SEGMENT));
      if (s.format === "uuid") return z.uuid();
      if (s.format === "date") return z.iso.date();
      if (s.format === "date-time") return z.iso.datetime({ offset: true });
      if (s.format === "email") return z.email();
      let x = z.string();
      if (s.min) x = x.min(s.min);
      const max = s.max ?? (mode === "input" ? INPUT_STRING_MAX : undefined);
      return max !== undefined ? x.max(max) : x;
    }
    case "number": {
      let x = z.number();
      if (s.int) x = x.int();
      if (s.min !== undefined) x = x.min(s.min);
      return s.max !== undefined ? x.max(s.max) : x;
    }
    case "boolean":
      return z.boolean();
    case "null":
      return z.null();
    case "enum":
      return z.enum(s.values as [string, ...string[]]);
    case "literals":
      return s.values.length === 1
        ? z.literal(s.values[0] as number | boolean)
        : z.union(s.values.map((v) => z.literal(v)) as unknown as Union);
    case "array": {
      const x = z.array(zod(s.item, mode));
      const max = s.max ?? (mode === "input" ? INPUT_ARRAY_MAX : undefined);
      return max !== undefined ? x.max(max) : x;
    }
    case "object": {
      const shape: Record<string, z.ZodType> = {};
      for (const p of s.props) {
        const v = zod(p.s, mode);
        Object.defineProperty(shape, p.key, { value: p.required ? v : v.optional(), enumerable: true, configurable: true, writable: true });
      }
      return mode === "input" ? z.object(shape).strict() : z.object(shape);
    }
    case "union":
      return z.union(s.of.map((x) => zod(x, mode)) as unknown as Union);
    case "nullable":
      return zod(s.of, mode).nullable();
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Operations                                                                                 */
/* ------------------------------------------------------------------------------------------ */

const METHODS = ["get", "head", "post", "put", "patch", "delete"] as const;
const PARAM = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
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
/** First words that say a GET changes something. A GET named so is raised; the kind is never lowered. */
const DELETE_WORDS = new Set(["delete", "remove", "destroy", "purge", "erase"]);
// prettier-ignore
const WRITE_WORDS = new Set([
  "create", "add", "update", "set", "send", "cancel", "charge", "pay", "refund", "approve", "reject", "archive", "publish",
  "unpublish", "reset", "revoke", "start", "stop", "trigger", "run", "execute", "sync", "post", "put", "patch", "enable",
  "disable", "activate", "deactivate", "close", "open", "merge", "move", "rename", "assign", "invite", "subscribe", "unsubscribe",
]);

const words = (text: string) =>
  text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);

/** camelCase letters and digits, starting lowercase, at most 64: an operation's name. */
function camel(text: string): string {
  const joined = words(text)
    .map((w, i) => (i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join("");
  const name = /^[a-z]/.test(joined) ? joined : joined ? `op${joined.charAt(0).toUpperCase()}${joined.slice(1)}` : "";
  return name.slice(0, 64);
}

/** "sendReminder" read as "Send reminder". */
const humanize = (name: string) => {
  const s = words(name).join(" ").toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

interface Param {
  name: string;
  in: string;
  required: boolean;
  schema: unknown;
}

function parametersOf(ctx: Ctx, pathItem: Obj, op: Obj): Param[] {
  const byKey = new Map<string, Param>();
  for (const list of [get(pathItem, "parameters"), get(op, "parameters")]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Skip("its parameters are not a list");
    for (const raw of list) {
      const { node: p } = deref(ctx, raw, []);
      const name = get(p, "name");
      const where = get(p, "in");
      if (typeof name !== "string" || typeof where !== "string") throw new Skip("a parameter has no name or no place");
      if (get(p, "schema") === undefined) throw new Skip(`its parameter ${quote(name)} has no schema`);
      byKey.set(`${where}:${name}`, {
        name,
        in: where,
        required: get(p, "required") === true || where === "path",
        schema: get(p, "schema"),
      });
    }
  }
  return [...byKey.values()];
}

const isJsonType = (t: string) => {
  const base = (t.split(";")[0] as string).trim().toLowerCase();
  return base === "application/json" || /^application\/[a-z0-9.+-]*\+json$/.test(base);
};

function jsonContent(content: unknown): { schema: unknown } | "none" | "other" {
  if (!isObj(content) || Object.keys(content).length === 0) return "none";
  const key = Object.keys(content).find(isJsonType);
  return key === undefined ? "other" : { schema: get(content[key], "schema") ?? {} };
}

const SUCCESS = ["200", "201", "202", "203", "204", "206", "2XX", "2xx"];

function outputOf(ctx: Ctx, op: Obj): S {
  const responses = get(op, "responses");
  const status = SUCCESS.find((c) => get(responses, c) !== undefined);
  if (status === undefined) throw new Skip("it describes no success response (200 to 206)");
  const { node: res } = deref(ctx, get(responses, status), []);
  // An empty response is read as {} (callConnector, B1-4).
  if (status === "204") return { t: "object", props: [] };
  const c = jsonContent(get(res, "content"));
  if (c === "none") return { t: "object", props: [] };
  if (c === "other") throw new Skip("it answers with something other than JSON");
  return convert(ctx, c.schema, "output", [], "response");
}

interface Built {
  name: string;
  call: string;
  method: ConnectorMethod;
  kind: ConnectorKind;
  description: string;
  says?: string;
  treatAs?: ConnectorKind;
  input: Extract<S, { t: "object" }>;
  output: S;
}

function buildOperation(ctx: Ctx, path: string, method: (typeof METHODS)[number], pathItem: Obj, op: Obj, taken: Set<string>): Built {
  if (get(op, "servers") !== undefined || get(pathItem, "servers") !== undefined)
    throw new Skip("it names its own server; add it by hand with that server's URL");
  const M = method.toUpperCase() as ConnectorMethod;
  if (!exactTextOk(path, 300)) throw new Skip("its path is empty, over 300 characters, or holds a control or invisible character");
  const call = `${M} ${path}`;
  const parsed = parseCall(call);
  if ("problem" in parsed) throw new Skip(parsed.problem.replace(/\.$/, ""));
  const noBody = M === "GET" || M === "HEAD" || M === "DELETE";

  // Its input: path parameters, query parameters on a call without a body, and the JSON body's fields.
  const props: Prop[] = [];
  const add = (key: string, s: S, required: boolean) => {
    if (props.some((p) => p.key === key)) throw new Skip(`two of its inputs are both called ${quote(key)}`);
    props.push({ key, s, required });
  };
  for (const p of parametersOf(ctx, pathItem, op)) {
    if (p.in === "path") {
      if (!PARAM.test(p.name) || !parsed.params.includes(p.name))
        throw new Skip(`its path parameter ${quote(p.name)} is not in the path, or not a plain name`);
      let s = convert(ctx, p.schema, "input", [], p.name);
      if (s.t === "string" && !s.format) {
        s = { t: "string", segment: true };
        ctx.review.add(
          `Path parameters the document leaves as free text accept letters, digits, "_", "~", "-" and "." (never first); narrow them to your ids with .regex().`,
        );
      }
      if (!isSingleValue(s)) throw new Skip(`its path parameter ${quote(p.name)} is not a single value`);
      add(p.name, s, true);
      continue;
    }
    if (!(p.in === "query" && noBody && keyOk(p.name))) {
      if (p.required) throw new Skip(`it needs the ${cleanSpecText(p.in, 20)} parameter ${quote(p.name)}, which Enid does not send`);
      ctx.review.add(
        `Optional header, cookie and write-side query parameters were left out; Enid sends path, query (on reads) and JSON body fields.`,
      );
      continue;
    }
    try {
      const s = convert(ctx, p.schema, "input", [], p.name);
      if (!(isSingleValue(s) || (s.t === "nullable" && isSingleValue(s.of))))
        throw new Skip(`its query parameter ${quote(p.name)} is not a single value`);
      add(p.name, s, p.required);
    } catch (e) {
      if (!(e instanceof Skip) || p.required) throw e;
      ctx.review.add(`Some optional query parameters were left out (${e.message}).`);
    }
  }
  for (const want of parsed.params)
    if (!props.some((p) => p.key === want)) throw new Skip(`its path names {${cleanSpecText(want, 64)}}, which no parameter describes`);

  const bodyRaw = get(op, "requestBody");
  if (bodyRaw !== undefined) {
    const { node: body } = deref(ctx, bodyRaw, []);
    const required = get(body, "required") === true;
    const c = jsonContent(get(body, "content"));
    if (noBody || c === "none" || c === "other") {
      if (required) throw new Skip(noBody ? `it sends a body with ${M}, which Enid does not do` : "its body is not JSON");
      ctx.review.add(`Optional request bodies that are not JSON, or on a GET, HEAD or DELETE, were left out.`);
    } else {
      const s = convert(ctx, c.schema, "input", [], "body");
      if (s.t !== "object") throw new Skip("its body is a list or a single value, not an object; wrap it by hand");
      for (const p of s.props) add(p.key, p.s, p.required && required);
    }
  }

  const output = outputOf(ctx, op);

  // Its name: the operationId, or the method and path.
  const opId = get(op, "operationId");
  const fromId = typeof opId === "string" ? camel(opId) : "";
  const base = fromId.length > 2 ? fromId : camel(`${method} ${path.replace(/\{([^}]*)\}/g, " by $1 ")}`) || "operation";
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base.slice(0, 60)}${i}`;
  taken.add(name);

  const description = cleanSpecText(get(op, "summary"), 300) || cleanSpecText(get(op, "description"), 300) || humanize(name);
  // A GET or HEAD whose name says it changes something is raised. Nothing here lowers a kind.
  let treatAs: ConnectorKind | undefined;
  if (M === "GET" || M === "HEAD") {
    const first = (words(fromId.length > 2 ? fromId : description)[0] ?? "").toLowerCase();
    if (DELETE_WORDS.has(first)) treatAs = "delete";
    else if (WRITE_WORDS.has(first)) treatAs = "write";
  }
  const kind: ConnectorKind = treatAs ?? (M === "DELETE" ? "delete" : M === "GET" || M === "HEAD" ? "read" : "write");

  // The sentence a person approves: the summary, then up to three required single-value inputs.
  let says: string | undefined;
  if (kind !== "read") {
    const sentence = cleanSpecText(description.replace(/[{}]/g, ""), 200) || humanize(name);
    const facts = props
      .filter((p) => p.required && PARAM.test(p.key) && isSingleValue(p.s))
      .slice(0, 3)
      .map((p) => `${p.key} {${p.key}}`);
    says = facts.length ? `${sentence} (${facts.join(", ")})` : sentence;
  }
  return { name, call, method: M, kind, description, says, treatAs, input: { t: "object", props }, output };
}

/* ------------------------------------------------------------------------------------------ */
/* The base URL and sign-in                                                                   */
/* ------------------------------------------------------------------------------------------ */

const Url = (globalThis as unknown as { URL: new (url: string, base?: string) => { href: string; host: string; protocol: string } }).URL;
const parseUrl = (u: string, base?: string) => {
  try {
    return new Url(u, base);
  } catch {
    return null;
  }
};

function baseUrl(doc: Obj, options: ImportOptions): { url: string } | { problem: string } {
  if (options.url !== undefined) return { url: options.url };
  const servers = get(doc, "servers");
  const first = Array.isArray(servers) && servers.length > 0 ? servers[0] : { url: "/" };
  const raw = get(first, "url");
  if (typeof raw !== "string" || raw.length > 2000)
    return { problem: `The document's first server has no URL; give the API's base URL as url.` };
  const vars = get(first, "variables");
  let plain = true;
  const url = raw.replace(/\{([^}]*)\}/g, (_, v: string) => {
    const d = get(get(vars, v), "default");
    if (typeof d === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(d)) return d;
    plain = false;
    return "";
  });
  if (!plain) return { problem: `The document's first server has a variable without a plain default; give the API's base URL as url.` };
  const from = options.from === undefined ? null : parseUrl(options.from);
  const resolved = parseUrl(url, from?.href);
  if (!resolved)
    return {
      problem: `The document's server ${quote(url)} is relative, and the document came from a file; give the API's base URL as url.`,
    };
  if (!from || resolved.host !== from.host)
    return {
      problem: `The document names its server as ${quote(resolved.href)}, not on the host the document came from; Enid does not follow a server it was not told to use. If that is the API, give it as url.`,
    };
  return { url: resolved.href.replace(/\/+$/, "") };
}

function signInOf(ctx: Ctx, doc: Obj, name: string, url: string): ConnectorSignIn | undefined {
  const schemes = get(get(doc, "components"), "securitySchemes");
  if (!isObj(schemes) || Object.keys(schemes).length === 0) {
    ctx.review.add(`The document names no way to sign in; if the API needs one, add signIn by hand.`);
    return undefined;
  }
  const security = get(doc, "security");
  const wanted = Array.isArray(security) && isObj(security[0]) ? Object.keys(security[0])[0] : undefined;
  const key = wanted !== undefined && Object.hasOwn(schemes, wanted) ? wanted : (Object.keys(schemes)[0] as string);
  let scheme: unknown;
  try {
    scheme = deref(ctx, schemes[key], []).node;
  } catch {
    scheme = undefined;
  }
  const type = get(scheme, "type");
  const httpScheme = String(get(scheme, "scheme") ?? "").toLowerCase();
  if (type === "http" && httpScheme === "bearer") return { bearer: `${name}.token` };
  if (type === "http" && httpScheme === "basic") return { basic: { username: `${name}.username`, password: `${name}.password` } };
  if (type === "apiKey" && get(scheme, "in") === "header") {
    const header = get(scheme, "name");
    const h = typeof header === "string" ? header.toLowerCase() : "";
    if (typeof header === "string" && HEADER.test(header) && !RESERVED_HEADERS.has(h) && !h.startsWith("proxy-"))
      return { header: { name: header, secret: `${name}.key` } };
  }
  if (type === "oauth2") {
    const tokenUrl = get(get(get(scheme, "flows"), "clientCredentials"), "tokenUrl");
    const t = typeof tokenUrl === "string" ? parseUrl(tokenUrl, url) : null;
    const api = parseUrl(url);
    if (t && api && t.protocol === "https:" && t.host === api.host)
      return { clientCredentials: { clientId: `${name}.client-id`, clientSecret: `${name}.client-secret`, tokenUrl: t.href } };
  }
  ctx.review.add(
    `The document signs in a way Enid cannot set up from it (${quote(typeof type === "string" ? type : "unknown")}); add signIn by hand.`,
  );
  return undefined;
}

const secretsOf = (s: ConnectorSignIn | undefined): string[] =>
  !s
    ? []
    : "bearer" in s
      ? [s.bearer]
      : "header" in s
        ? [s.header.secret]
        : "basic" in s
          ? [s.basic.username, s.basic.password]
          : [s.clientCredentials.clientId, s.clientCredentials.clientSecret];

/* ------------------------------------------------------------------------------------------ */
/* importOpenApi                                                                              */
/* ------------------------------------------------------------------------------------------ */

/** Reads an OpenAPI 3.0 or 3.1 document (JSON text) into a connector file. Nothing in it is enabled. */
export function importOpenApi(text: string, options: ImportOptions): ImportResult {
  if (typeof text !== "string" || text.length === 0) return { ok: false, problems: ["Give the OpenAPI document as JSON text."] };
  if (text.length > OPENAPI_LIMITS.maxDocumentChars)
    return {
      ok: false,
      problems: [
        `The document is over ${OPENAPI_LIMITS.maxDocumentChars} characters; import a smaller one, or only the paths agents need.`,
      ],
    };
  if (nesting(text) > OPENAPI_LIMITS.maxNesting)
    return { ok: false, problems: [`The document nests more than ${OPENAPI_LIMITS.maxNesting} levels deep; Enid does not read it.`] };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, problems: [`The document is not JSON. Enid reads OpenAPI as JSON; if it is YAML, convert it to JSON first.`] };
  }
  if (!isObj(doc)) return { ok: false, problems: ["The document is not an OpenAPI object."] };
  const version = get(doc, "openapi");
  const openapi =
    typeof version === "string" && /^3\.0\.\d+$/.test(version)
      ? "3.0"
      : typeof version === "string" && /^3\.1\.\d+$/.test(version)
        ? "3.1"
        : null;
  if (!openapi)
    return {
      ok: false,
      problems: [
        get(doc, "swagger") !== undefined
          ? "The document is Swagger 2.0; convert it to OpenAPI 3.0 or 3.1 first."
          : `The document's openapi version is ${quote(version)}; Enid reads 3.0 and 3.1.`,
      ],
    };

  const name = options.name;
  const base = baseUrl(doc, options);
  if ("problem" in base) return { ok: false, problems: [base.problem] };
  const ctx: Ctx = { doc, nodes: 0, review: new Set() };
  const info = get(doc, "info");
  const description = cleanSpecText(get(info, "description"), 300) || cleanSpecText(get(info, "title"), 300) || `The ${name} backend.`;
  const signIn = signInOf(ctx, doc, name, base.url);

  const paths = get(doc, "paths");
  if (!isObj(paths) || Object.keys(paths).length === 0)
    return { ok: false, problems: ["The document has no paths, so there is nothing to call."] };
  let built: Built[] = [];
  const skipped: { at: string; reason: string }[] = [];
  const taken = new Set<string>();
  const pathKeys = Object.keys(paths);
  if (pathKeys.length > OPENAPI_LIMITS.maxPaths)
    skipped.push({
      at: `${pathKeys.length - OPENAPI_LIMITS.maxPaths} paths`,
      reason: `the document has more than ${OPENAPI_LIMITS.maxPaths} paths, and the rest were not read`,
    });
  try {
    for (const path of pathKeys.slice(0, OPENAPI_LIMITS.maxPaths)) {
      const where = cleanSpecText(path, 120);
      let item: unknown;
      try {
        item = deref(ctx, paths[path], []).node;
      } catch (e) {
        if (!(e instanceof Skip)) throw e;
        skipped.push({ at: where, reason: e.message });
        continue;
      }
      if (!isObj(item)) continue;
      for (const method of METHODS) {
        const op = get(item, method);
        if (!isObj(op)) continue;
        const at = `${method.toUpperCase()} ${where}`;
        if (built.length >= OPENAPI_LIMITS.maxOperations) {
          skipped.push({ at, reason: `a connector has at most ${OPENAPI_LIMITS.maxOperations} operations; keep the ones agents need` });
          continue;
        }
        try {
          built.push(buildOperation(ctx, path, method, item, op, taken));
        } catch (e) {
          if (!(e instanceof Skip)) throw e;
          skipped.push({ at, reason: e.message });
        }
      }
    }
  } catch (e) {
    if (e instanceof TooLarge)
      return { ok: false, problems: [`The document's schemas expand past ${OPENAPI_LIMITS.maxSchemaNodes} parts; import a smaller one.`] };
    throw e;
  }

  // Check what would be written with defineConnector's own rules. A connector-level problem (the
  // name, the URL) stops the import; an operation they refuse is skipped with their sentence.
  const toDef = (ops: Built[]): ConnectorDef => ({
    name,
    description,
    url: base.url,
    ...(signIn ? { signIn } : {}),
    operations: Object.fromEntries(
      ops.map((b) => [
        b.name,
        {
          call: b.call,
          description: b.description,
          ...(b.says !== undefined ? { says: b.says } : {}),
          ...(b.treatAs ? { treatAs: b.treatAs } : {}),
          input: zod(b.input, "input"),
          output: zod(b.output, "output"),
          extraKeys: "drop" as const,
          dataClasses: ["personal" as const],
        },
      ]),
    ),
  });
  const prefix = (b: Built) => `Operation "${name}.${b.name}"`;
  const problems = connectorProblems(toDef(built));
  // With nothing built, "names at least one operation" is answered below with what was skipped and why.
  const connectorLevel = problems.filter((p) => !p.startsWith("Operation ") && !p.includes(": operations names at least one operation"));
  if (connectorLevel.length) return { ok: false, problems: connectorLevel };
  for (const b of built) {
    const mine = problems.filter((p) => p.startsWith(`${prefix(b)}:`) || p.startsWith(`${prefix(b)} `));
    if (mine.length)
      skipped.push({ at: b.call, reason: mine.map((p) => p.slice(prefix(b).length).replace(/^:? */, "").replace(/\.$/, "")).join("; ") });
  }
  built = built.filter((b) => !problems.some((p) => p.startsWith(`${prefix(b)}:`) || p.startsWith(`${prefix(b)} `)));
  if (built.length === 0)
    return {
      ok: false,
      problems: ["No operation in the document could be imported.", ...skipped.slice(0, 20).map((s) => `${s.at}: ${s.reason}.`)],
    };
  const def = toDef(built);
  const left = connectorProblems(def);
  if (left.length) return { ok: false, problems: left };

  ctx.review.add(`Every operation is marked as handling "personal" data until you set dataClasses to what it really handles.`);
  if (built.some((b) => b.says))
    ctx.review.add(`Each write's says sentence is what a person approves; it starts from the document's summary, so read it.`);
  const raised = built.filter((b) => b.treatAs);
  if (raised.length)
    ctx.review.add(
      `${raised.map((b) => b.name).join(", ")}: a GET whose name says it changes something is treated as a write; remove treatAs only if a person checked that it changes nothing.`,
    );

  const report: ImportReport = {
    connector: name,
    host: (parseUrl(base.url) as { host: string }).host,
    openapi,
    operations: built.map((b) => ({
      id: `${name}.${b.name}`,
      call: b.call,
      kind: b.kind,
      description: b.description,
      ...(b.says !== undefined ? { says: b.says } : {}),
      ...(b.treatAs ? { raised: true as const } : {}),
    })),
    skipped,
    review: [...ctx.review],
    secrets: secretsOf(signIn),
  };
  return { ok: true, source: render(name, description, base.url, signIn, built), def, report };
}

function render(name: string, description: string, url: string, signIn: ConnectorSignIn | undefined, ops: Built[]): string {
  const signInCode = !signIn
    ? []
    : "bearer" in signIn
      ? [`  signIn: { bearer: ${lit(signIn.bearer)} }, // the name of a secret; the value stays in the secret broker`]
      : "header" in signIn
        ? [
            `  signIn: { header: { name: ${lit(signIn.header.name)}, secret: ${lit(signIn.header.secret)} } }, // a secret's name, never its value`,
          ]
        : "basic" in signIn
          ? [`  signIn: { basic: { username: ${lit(signIn.basic.username)}, password: ${lit(signIn.basic.password)} } }, // secrets' names`]
          : [
              `  signIn: {`,
              `    clientCredentials: {`,
              `      clientId: ${lit(signIn.clientCredentials.clientId)},`,
              `      clientSecret: ${lit(signIn.clientCredentials.clientSecret)},`,
              `      tokenUrl: ${lit(signIn.clientCredentials.tokenUrl)},`,
              `    },`,
              `  }, // secrets' names, never their values`,
            ];
  const opsCode = ops.flatMap((b) => [
    `    ${b.name}: {`,
    `      call: ${lit(b.call)},`,
    `      description: ${lit(b.description)},`,
    ...(b.says !== undefined ? [`      says: ${lit(b.says)},`] : []),
    ...(b.treatAs ? [`      treatAs: ${lit(b.treatAs)}, // its name says it changes something`] : []),
    `      input: ${code(b.input, "input", "      ")},`,
    `      output: ${code(b.output, "output", "      ")},`,
    `      extraKeys: "drop", // keys the backend adds later are removed before anything reads them`,
    `      dataClasses: ["personal"],`,
    `    },`,
  ]);
  return [
    `// connectors/${name}.ts: written by enid connect from the backend's OpenAPI document. Yours to edit.`,
    `// The descriptions and says sentences come from that document, which Enid does not trust: read`,
    `// them before you commit this file. Nothing here can be used until an owner allows it.`,
    `import { defineConnector } from "@enidjs/core";`,
    `import { z } from "zod";`,
    ``,
    `export default defineConnector({`,
    `  name: ${lit(name)},`,
    `  description: ${lit(description)},`,
    `  url: ${lit(url)},`,
    ...signInCode,
    `  operations: {`,
    ...opsCode,
    `  },`,
    `});`,
    ``,
  ].join("\n");
}

/* ------------------------------------------------------------------------------------------ */
/* The report, as sentences                                                                   */
/* ------------------------------------------------------------------------------------------ */

const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);

/** What `enid connect` prints: what the connector can do, what was skipped, what to check, and what to run next. */
export function importReportText(report: ImportReport): string {
  const rows: string[] = [`Connected ${report.connector} (${report.host}, OpenAPI ${report.openapi}). It can:`];
  for (const [kind, verb] of [
    ["read", "read"],
    ["write", "change"],
    ["delete", "delete"],
  ] as const) {
    const ops = report.operations.filter((o) => o.kind === kind);
    if (ops.length === 0) continue;
    const names = ops.slice(0, 3).map((o) => lowerFirst(cleanSpecText(o.description, 40)));
    const count = `${ops.length} ${ops.length === 1 ? "thing" : "things"}`;
    rows.push(
      `  ${verb.padEnd(8)}${count.padStart(10)}   ${names.join(", ")}${ops.length > 3 ? ", ..." : ""}${kind === "delete" ? "   (always asks you first)" : ""}`,
    );
  }
  if (report.skipped.length) {
    rows.push("", `Skipped ${report.skipped.length} ${report.skipped.length === 1 ? "operation" : "operations"}:`);
    for (const s of report.skipped.slice(0, 10)) rows.push(`  ${s.at}: ${s.reason}.`);
    if (report.skipped.length > 10) rows.push(`  and ${report.skipped.length - 10} more.`);
  }
  if (report.review.length) {
    rows.push("", "Check before you commit the file:");
    for (const r of report.review) rows.push(`  - ${r}`);
  }
  const first = report.operations.find((o) => o.kind === "read") ?? report.operations[0];
  rows.push("", "Next:");
  let step = 1;
  for (const s of report.secrets) rows.push(`  ${step++}. Give it its key:     npx enid secret set ${s}`);
  if (first) rows.push(`  ${step}. Let an agent use it: npx enid allow site-manager to use ${first.id}`);
  rows.push(`Nothing can use ${report.connector} until you allow it.`);
  return rows.join("\n");
}
