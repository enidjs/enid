/**
 * The two-run handoff (M4-2): how a tainted run passes what it learned to a clean run.
 *
 * A tainted run may hand data to a clean run only as a typed record whose schema cannot carry
 * words. cleanSchemaProblems checks the schema when the handoff is defined; it may hold only
 * enums and booleans, numbers with both bounds, slugs (at most 64 characters of [a-z0-9-]), and
 * ids that must resolve, at handoff, to existing nodes of the types the handoff names. No free
 * text, no URLs, no unbounded numbers. The record keeps its provenance (the tainted run and what
 * it read); the clean run is untainted and holds only the grants the handoff names, so it can do
 * only what the handoff is for. A person reads the original text when free text matters.
 */
import { z } from "zod";
import { Capability, type Id, type NodeType } from "@enidjs/core";

const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const META = "enidNodeTypes";

/** An id field that must resolve, at handoff, to an existing node of one of these types. */
export const nodeRef = (types: readonly NodeType[]) =>
  z
    .string()
    .regex(NODE_ID)
    .meta({ [META]: [...types] });

/** A slug pattern: anchored, only [a-z0-9-], with a length of at most 64 (in the pattern or as maxLength). */
function slugOk(o: Record<string, unknown>): boolean {
  const p = o.pattern;
  if (typeof p !== "string") return false;
  const m = /^\^\[a-z0-9-\](\+|\*|\{(\d+)(?:,(\d+))?\})\$$/.exec(p);
  if (!m) return false;
  const upper = m[1] === "+" || m[1] === "*" ? undefined : Number(m[3] ?? m[2]);
  const max = typeof o.maxLength === "number" ? Math.min(o.maxLength, upper ?? Infinity) : upper;
  return max !== undefined && max <= 64;
}

/** What a handoff may hold in all, so a value cannot spell a sentence out field by field. */
const LIMITS = { slugs: 2, numbers: 8, refs: 8, listItems: 10 };

interface Walk {
  out: string[];
  refs: { path: string[]; types: string[] }[];
  slugs: number;
  numbers: number;
}

function walk(s: unknown, path: string[], w: Walk, depth = 0, inList = false): void {
  const at = path.join(".") || "(handoff)";
  if (depth > 16) return void w.out.push(`${at}: nested too deeply.`);
  if (!s || typeof s !== "object") return void w.out.push(`${at}: allows anything. Give it a type.`);
  const o = s as Record<string, unknown>;
  if ("const" in o || Array.isArray(o.enum)) return;
  if (Array.isArray(o.anyOf) || Array.isArray(o.oneOf)) return void w.out.push(`${at}: a union is not allowed in a handoff. Use an enum.`);
  const t = o.type;
  if (t === "boolean" || t === "null") return;
  if (inList) return void w.out.push(`${at}: a list in a handoff holds only enum values or booleans.`);
  if (t === "number" || t === "integer") {
    const lo = typeof o.minimum === "number" || typeof o.exclusiveMinimum === "number";
    const hi = typeof o.maximum === "number" || typeof o.exclusiveMaximum === "number";
    if (!lo || !hi) w.out.push(`${at}: a number needs both bounds, e.g. z.number().min(0).max(100).`);
    if (++w.numbers > LIMITS.numbers) w.out.push(`${at}: a handoff holds at most ${LIMITS.numbers} numbers.`);
    return;
  }
  if (t === "string") {
    if (typeof o.format === "string")
      return void w.out.push(`${at}: ${o.format === "uri" ? "a URL" : `a ${o.format}`} is not allowed in a handoff.`);
    const types = o[META];
    if (Array.isArray(types)) {
      if (!types.length) w.out.push(`${at}: a node reference names the node types it may point to.`);
      else w.refs.push({ path, types: types.map(String) });
      if (w.refs.length > LIMITS.refs) w.out.push(`${at}: a handoff holds at most ${LIMITS.refs} node references.`);
      return;
    }
    if (slugOk(o)) {
      if (++w.slugs > LIMITS.slugs) w.out.push(`${at}: a handoff holds at most ${LIMITS.slugs} slugs.`);
      return;
    }
    return void w.out.push(
      `${at}: free text is not allowed in a handoff. Use an enum, a slug (z.string().regex(/^[a-z0-9-]{1,64}$/)), or nodeRef([...]).`,
    );
  }
  if (t === "array") {
    if (typeof o.maxItems !== "number" || o.maxItems > LIMITS.listItems)
      w.out.push(`${at}: a list in a handoff holds at most ${LIMITS.listItems} items: add .max(n).`);
    return walk(o.items, [...path, "[]"], w, depth + 1, true);
  }
  if (t === "object") {
    if (inList) return void w.out.push(`${at}: a list in a handoff holds only enum values or booleans.`);
    if (o.additionalProperties !== false) w.out.push(`${at}: an object must be strict: unknown keys are refused.`);
    for (const [k, v] of Object.entries((o.properties ?? {}) as Record<string, unknown>)) walk(v, [...path, k], w, depth + 1);
    return;
  }
  w.out.push(`${at}: ${t === undefined ? "allows anything" : `type ${JSON.stringify(t)}`} is not allowed in a handoff.`);
}

function check(schema: z.ZodType): Walk {
  const w: Walk = { out: [], refs: [], slugs: 0, numbers: 0 };
  let json: unknown;
  try {
    json = z.toJSONSchema(schema, { io: "input", unrepresentable: "throw" });
  } catch {
    w.out.push("(handoff): the schema cannot be checked. Use plain zod objects, enums, booleans, bounded numbers, slugs, and nodeRef.");
    return w;
  }
  walk(json, [], w);
  return w;
}

/** What makes this schema unfit for a handoff; empty when it can carry no words. */
export function cleanSchemaProblems(schema: z.ZodType): string[] {
  return check(schema).out;
}

export interface HandoffDef<T> {
  id: string;
  schema: z.ZodType<T>;
  /** What the clean run may do: at most these grants, whatever its install grants. */
  grants: readonly Capability[];
}

export class HandoffError extends Error {
  override name = "HandoffError";
}

/** Declares a handoff; its schema is checked now, so a mistake fails at build time. */
export function defineHandoff<T>(def: HandoffDef<T>): HandoffDef<T> {
  if (!/^[a-z][a-z0-9.-]{0,63}$/.test(def.id))
    throw new HandoffError(`Handoff id "${def.id}" is lowercase letters, digits, dots, and dashes.`);
  const problems = cleanSchemaProblems(def.schema);
  if (problems.length) throw new HandoffError(`Handoff "${def.id}": ${problems.join(" ")}`);
  for (const g of def.grants)
    if (!Capability.safeParse(g).success) throw new HandoffError(`Handoff "${def.id}": "${g}" is not a capability.`);
  return def;
}

/** The record a tainted run hands over: the clean value, what it is for, and where it came from. */
export const HandoffRecord = z
  .object({
    handoff: z.string().min(1).max(64),
    value: z.unknown(),
    grants: z.array(Capability).max(30),
    provenance: z.object({ fromRun: z.string().min(1).max(128), read: z.array(z.string().max(200)).max(50) }).strict(),
  })
  .strict();
export type HandoffRecord = z.infer<typeof HandoffRecord>;

const at = (value: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), value);

/**
 * The value checked again against its handoff, by id (the runner does this before a clean run
 * starts and before its first turn): a record whose handoff is not registered, whose value does
 * not parse, or whose grants exceed the handoff's is refused.
 */
export function recheckHandoff(record: HandoffRecord, defs: readonly HandoffDef<unknown>[]): HandoffRecord {
  const def = defs.find((d) => d.id === record.handoff);
  if (!def) throw new HandoffError(`There is no handoff "${record.handoff}". A clean run starts only from a registered handoff.`);
  const parsed = def.schema.safeParse(record.value);
  if (!parsed.success)
    throw new HandoffError(`The value does not match handoff "${def.id}": ${parsed.error.issues[0]?.message ?? "invalid"}.`);
  if (record.grants.some((g) => !def.grants.includes(g)))
    throw new HandoffError(`The record asks for more grants than handoff "${def.id}" names.`);
  return { ...record, value: parsed.data };
}

export async function handOff<T>(
  def: HandoffDef<T>,
  value: unknown,
  from: { runId: Id; read: readonly string[] },
  readNode: (id: string) => Promise<{ type: string } | null>,
): Promise<HandoffRecord> {
  const parsed = def.schema.safeParse(value);
  if (!parsed.success)
    throw new HandoffError(`The value does not match handoff "${def.id}": ${parsed.error.issues[0]?.message ?? "invalid"}.`);
  for (const ref of check(def.schema).refs) {
    if (ref.path.includes("[]")) continue; // refused by cleanSchemaProblems: a list holds no references
    const id = at(parsed.data, ref.path);
    if (id === undefined) continue;
    const node = typeof id === "string" ? await readNode(id) : null;
    if (!node || !ref.types.includes(node.type))
      throw new HandoffError(
        `"${ref.path.join(".")}" is "${String(id)}", which is not a ${ref.types.join(" or ")} of the published site. Hand over an existing one.`,
      );
  }
  return HandoffRecord.parse({
    handoff: def.id,
    value: parsed.data,
    grants: [...def.grants],
    provenance: { fromRun: from.runId, read: [...from.read] },
  });
}
