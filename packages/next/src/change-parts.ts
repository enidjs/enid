/**
 * What a change set changes, value by value, for a person to read before approving it.
 *
 * changedParts(base, ops) applies the operations to the nodes they name, as they are in the change
 * set's base version, and compares the result with the base: the old and new value of every field
 * and prop, and what is added, removed, or moved. It is the net effect, so an edit undone later in
 * the same change set is not listed. Nodes and sections are matched by their stable ids, and lists
 * of named things (a calculator's outputs, a collection's fields) by those names; only a list whose
 * items have no name of their own is compared item by item.
 *
 * It computes; change-values.ts renders. Everything in the result is untrusted text.
 */
import {
  applyOperations,
  jsonEqual,
  normalizeData,
  RichText,
  TREE_FIELD,
  TREE_TYPES,
  type Graph,
  type GraphNode,
  type Instance,
  type Json,
  type JsonObject,
  type NodeType,
  type Operation,
} from "@enidjs/core";

export interface ValueChange {
  /** Where the value is, from the outside in, by name: ["outputs", "total", "formula"]. */
  at: string[];
  /** "set": the new value is known and the old one is not (the base could not be read). */
  what: "added" | "removed" | "changed" | "set";
  before?: Json;
  after?: Json;
  /** For an item added to a list of named things: the one it comes after, or null when it is first. */
  follows?: string | null;
}

/** Where a section sits: its slot, the section holding it, and the one before it. */
export interface Place {
  slot: string;
  parent: { id: string; component: string } | null;
  after: string | null;
}

/** The node's own fields (section is null), or one section of its tree. */
export interface PartChange {
  section: { id: string; component: string } | null;
  what: "added" | "removed" | "changed";
  from?: Place;
  to?: Place;
  values: ValueChange[];
}

export interface NodeChange {
  id: string;
  /** Null when the base could not be read. */
  type: NodeType | null;
  what: "added" | "removed" | "changed";
  parts: PartChange[];
}

export interface ChangedParts {
  nodes: NodeChange[];
  /** False when the operations do not apply to the base given, so only new values are known. */
  compared: boolean;
}

const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
export const isRichText = (v: Json | undefined): boolean => isObject(v) && v.type === "doc" && RichText.safeParse(v).success;

/** The property that names each item of both lists, uniquely, or null. */
function nameKey(a: readonly Json[], b: readonly Json[]): string | null {
  const names = (list: readonly Json[], key: string) => {
    const out = list.map((x) => (isObject(x) ? x[key] : undefined));
    return out.every((n) => typeof n === "string" && n !== "") && new Set(out).size === out.length;
  };
  return ["id", "name", "key", "value", "site"].find((key) => names(a, key) && names(b, key)) ?? null;
}

function diffValue(at: string[], a: Json | undefined, b: Json | undefined, out: ValueChange[]): void {
  if (jsonEqual(a, b)) return;
  if (a === undefined) return void out.push({ at, what: "added", after: b as Json });
  if (b === undefined) return void out.push({ at, what: "removed", before: a });
  if (isObject(a) && isObject(b) && !isRichText(a) && !isRichText(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
      diffValue([...at, k], Object.hasOwn(a, k) ? a[k] : undefined, Object.hasOwn(b, k) ? b[k] : undefined, out);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length && b.length) {
    const key = nameKey(a, b);
    if (key) {
      const name = (x: Json) => (x as JsonObject)[key] as string;
      const [was, now] = [new Map(a.map((x) => [name(x), x])), new Map(b.map((x) => [name(x), x]))];
      let follows: string | null = null;
      for (const [n, x] of now) {
        if (was.has(n)) diffValue([...at, n], was.get(n), x, out);
        else out.push({ at: [...at, n], what: "added", after: x, follows });
        follows = n;
      }
      for (const [n, x] of was) if (!now.has(n)) out.push({ at: [...at, n], what: "removed", before: x });
      const [oldOrder, newOrder] = [[...was.keys()].filter((n) => now.has(n)), [...now.keys()].filter((n) => was.has(n))];
      if (!jsonEqual(oldOrder, newOrder)) out.push({ at: [...at, "(order)"], what: "changed", before: oldOrder, after: newOrder });
      return;
    }
    if (a.length === b.length && [...a, ...b].some((x) => typeof x === "object" && x !== null)) {
      a.forEach((x, i) => diffValue([...at, `item ${i + 1}`], x, b[i], out));
      return;
    }
  }
  out.push({ at, what: "changed", before: a, after: b });
}

type Slots = Record<string, Instance[]>;
interface Placed {
  inst: Instance;
  place: Place;
}
/** Every section by id, parents before children, with where it sits. */
function sections(slots: Slots | undefined, parent: Place["parent"] = null, out = new Map<string, Placed>()): Map<string, Placed> {
  for (const [slot, list] of Object.entries(slots ?? {}))
    list.forEach((inst, i) => {
      out.set(inst.id, { inst, place: { slot, parent, after: list[i - 1]?.id ?? null } });
      sections(inst.slots, { id: inst.id, component: inst.component }, out);
    });
  return out;
}

/** One node's parts: its own fields first, then its sections in the order the page has them. */
function diffNode(before: GraphNode | undefined, after: GraphNode | undefined, placed: ReadonlySet<string>): PartChange[] {
  const what = !before ? "added" : !after ? "removed" : "changed";
  const split = (n: GraphNode | undefined) => {
    if (!n) return { fields: {} as JsonObject, slots: undefined };
    const tree = TREE_TYPES.has(n.type);
    const { [TREE_FIELD]: slots, ...rest } = normalizeData(n.data, tree);
    return tree ? { fields: rest, slots: slots as unknown as Slots | undefined } : { fields: n.data, slots: undefined };
  };
  const [a, b] = [split(before), split(after)];
  const parts: PartChange[] = [];
  const values: ValueChange[] = [];
  diffValue([], a.fields, b.fields, values);
  if (values.length) parts.push({ section: null, what, values });

  const [was, now] = [sections(a.slots), sections(b.slots)];
  for (const id of new Set([...now.keys(), ...was.keys()])) {
    const [old, next] = [was.get(id), now.get(id)];
    const inst = (next ?? old)?.inst as Instance;
    const changes: ValueChange[] = [];
    if (old && next && old.inst.component !== next.inst.component)
      changes.push({ at: ["component"], what: "changed", before: old.inst.component, after: next.inst.component });
    diffValue([], (old?.inst.props ?? {}) as JsonObject, (next?.inst.props ?? {}) as JsonObject, changes);
    // The sections around a moved one shift too; only the one an operation placed has moved.
    const moved =
      old !== undefined &&
      next !== undefined &&
      !jsonEqual(old.place as unknown as Json, next.place as unknown as Json) &&
      (placed.has(id) || old.place.slot !== next.place.slot || old.place.parent?.id !== next.place.parent?.id);
    if (old && next && !changes.length && !moved) continue;
    parts.push({
      section: { id, component: inst.component },
      what: !old ? "added" : !next ? "removed" : "changed",
      ...(old && (moved || !next) ? { from: old.place } : {}),
      ...(next && (moved || !old) ? { to: next.place } : {}),
      values: changes,
    });
  }
  return parts;
}

/** Each operation's new value on its own, for when there is no base to compare with. */
function opByOp(ops: readonly Operation[]): NodeChange[] {
  return ops.map((op): NodeChange => {
    const change = (part: Omit<PartChange, "what">, type: NodeType | null = null): NodeChange => ({
      id: op.nodeId,
      type,
      what: "changed",
      parts: [{ what: "changed", ...part }],
    });
    const place = (o: { slot: string; index: number; parentId: string | null }): ValueChange => ({
      at: ["place"],
      what: "set",
      after: `${o.slot}, place ${o.index + 1}${o.parentId === null ? "" : `, in ${o.parentId}`}`,
    });
    const own = (values: ValueChange[]) => ({ section: null, values });
    const inside = (id: string, component: string, values: ValueChange[]) => ({ section: { id, component }, values });
    switch (op.op) {
      case "createNode":
        return { ...change(own([{ at: [], what: "added", after: op.data as Json }]), op.type), what: "added" };
      case "deleteNode":
        return { id: op.nodeId, type: null, what: "removed", parts: [] };
      case "setField":
        return change(own([{ at: op.path.map(String), what: "set", after: op.value as Json }]));
      case "setProp":
        return change(inside(op.instanceId, "", [{ at: [op.prop], what: "set", after: op.value as Json }]));
      case "addInstance":
        return change(
          inside(op.instance.id, op.instance.component, [place(op), { at: [], what: "added", after: op.instance as unknown as Json }]),
        );
      case "removeInstance":
        return { id: op.nodeId, type: null, what: "changed", parts: [{ ...inside(op.instanceId, "", []), what: "removed" }] };
      case "moveInstance":
        return change(inside(op.instanceId, "", [place(op)]));
    }
  });
}

/** What `ops` change, compared with `base`: the nodes they name, as the base version has them. */
export function changedParts(base: Graph, ops: Operation[]): ChangedParts {
  const result = applyOperations(base, ops);
  if (!result.ok) return { nodes: opByOp(ops), compared: false };
  const placed = new Set(
    ops.flatMap((op) => (op.op === "moveInstance" ? [op.instanceId] : op.op === "addInstance" ? [op.instance.id] : [])),
  );
  const nodes: NodeChange[] = [];
  for (const id of new Set(ops.map((op) => op.nodeId))) {
    const [before, after] = [base.get(id), result.graph.get(id)];
    if (before && after && before.type !== after.type) {
      nodes.push({ id, type: before.type, what: "removed", parts: diffNode(before, undefined, placed) });
      nodes.push({ id, type: after.type, what: "added", parts: diffNode(undefined, after, placed) });
      continue;
    }
    if (!before && !after) continue;
    const parts = diffNode(before, after, placed);
    if (before && after && !parts.length) continue;
    nodes.push({ id, type: (after ?? before)?.type ?? null, what: !before ? "added" : !after ? "removed" : "changed", parts });
  }
  return { nodes, compared: true };
}
