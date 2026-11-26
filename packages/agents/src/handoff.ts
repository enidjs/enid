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

function walk(s: unknown, at: string, out: string[], refs: { path: string; types: string[] }[], depth = 0): void {
  if (depth > 32) return void out.push(`${at}: nested too deeply.`);
  if (!s || typeof s !== "object") return void out.push(`${at}: allows anything. Give it a type.`);
  const o = s as Record<string, unknown>;
  if ("const" in o || Array.isArray(o.enum)) return;
  if (Array.isArray(o.anyOf) || Array.isArray(o.oneOf))
    return ((o.anyOf ?? o.oneOf) as unknown[]).forEach((x, i) => walk(x, `${at}|${i}`, out, refs, depth + 1));
  const t = o.type;
  if (t === "boolean" || t === "null") return;
  if (t === "number" || t === "integer") {
    const lo = typeof o.minimum === "number" || typeof o.exclusiveMinimum === "number";
    const hi = typeof o.maximum === "number" || typeof o.exclusiveMaximum === "number";
    if (!lo || !hi) out.push(`${at}: a number needs both bounds, e.g. z.number().min(0).max(100).`);
    return;
  }
  if (t === "string") {
    if (typeof o.format === "string")
      return void out.push(`${at}: ${o.format === "uri" ? "a URL" : `a ${o.format}`} is not allowed in a handoff.`);
    const types = o[META];
    if (Array.isArray(types)) {
      if (!types.length) out.push(`${at}: a node reference names the node types it may point to.`);
      else refs.push({ path: at, types: types.map(String) });
      return;
    }
    if (slugOk(o)) return;
    return void out.push(
      `${at}: free text is not allowed in a handoff. Use an enum, a slug (z.string().regex(/^[a-z0-9-]{1,64}$/)), or nodeRef([...]).`,
    );
  }
  if (t === "array") {
    if (typeof o.maxItems !== "number" || o.maxItems > 100) out.push(`${at}: a list needs at most 100 items: add .max(n).`);
    return walk(o.items, `${at}[]`, out, refs, depth + 1);
  }
  if (t === "object") {
    if (o.additionalProperties !== false) out.push(`${at}: an object must be strict: unknown keys are refused.`);
    for (const [k, v] of Object.entries((o.properties ?? {}) as Record<string, unknown>))
      walk(v, at ? `${at}.${k}` : k, out, refs, depth + 1);
    return;
  }
  out.push(`${at || "(handoff)"}: ${t === undefined ? "allows anything" : `type ${JSON.stringify(t)}`} is not allowed in a handoff.`);
}

/** What makes this schema unfit for a handoff; empty when it can carry no words. */
export function cleanSchemaProblems(schema: z.ZodType): string[] {
  const out: string[] = [];
  let json: unknown;
  try {
    json = z.toJSONSchema(schema, { io: "input", unrepresentable: "throw" });
  } catch {
    return ["(handoff): the schema cannot be checked. Use plain zod objects, enums, booleans, bounded numbers, slugs, and nodeRef."];
  }
  walk(json, "", out, []);
  return out;
}

function refsOf(schema: z.ZodType): { path: string; types: string[] }[] {
  const refs: { path: string; types: string[] }[] = [];
  walk(z.toJSONSchema(schema, { io: "input" }), "", [], refs);
  return refs;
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

const at = (value: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), value);

/**
 * Hands a value over: it must pass the schema, and every node reference must resolve to an
 * existing node of an allowed type. The record names the tainted run and what it read.
 */
export async function handOff<T>(
  def: HandoffDef<T>,
  value: unknown,
  from: { runId: Id; read: readonly string[] },
  readNode: (id: string) => Promise<{ type: string } | null>,
): Promise<HandoffRecord> {
  const parsed = def.schema.safeParse(value);
  if (!parsed.success)
    throw new HandoffError(`The value does not match handoff "${def.id}": ${parsed.error.issues[0]?.message ?? "invalid"}.`);
  for (const ref of refsOf(def.schema)) {
    if (ref.path.includes("[]") || ref.path.includes("|")) continue; // checked one by one below
    const id = at(parsed.data, ref.path);
    if (id === undefined) continue;
    const node = typeof id === "string" ? await readNode(id) : null;
    if (!node || !ref.types.includes(node.type))
      throw new HandoffError(
        `"${ref.path}" is "${String(id)}", which is not a ${ref.types.join(" or ")} of the published site. Hand over an existing one.`,
      );
  }
  if (refsOf(def.schema).some((r) => r.path.includes("[]") || r.path.includes("|")))
    throw new HandoffError(
      `Handoff "${def.id}": node references inside lists or unions are not supported yet. Hand them over one per field.`,
    );
  return HandoffRecord.parse({
    handoff: def.id,
    value: parsed.data,
    grants: [...def.grants],
    provenance: { fromRun: from.runId, read: [...from.read] },
  });
}
