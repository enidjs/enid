/**
 * Graph diff (BUILD_PLAN M2-1: `enid push`, `enid graph diff`; SPEC §4 "Git and the graph").
 *
 * diffGraphs(base, next) returns operations that turn base into next, using only the operation
 * contract, so a file edit becomes an ordinary change set that is classified, validated, and
 * authorized like any other. Trees change through instance operations with stable ids, so the
 * change set names exactly the instances it touches (and conflicts are detected per instance).
 *
 * The contract has no "remove field" and no "remove prop", so:
 * - removing a field replaces the node's data (setField with an empty path), leaving its tree;
 * - removing a prop, or changing an instance's component, re-adds the instance.
 *
 * Every result is checked by replaying it with applyOperations; a diff that does not reproduce
 * next is an error, never a silent partial change. Empty slots and empty slot maps count as
 * absent, as the renderer treats them.
 */
import type { Id, Instance, NodeType, Operation } from "./contracts";
import { applyOperations, jsonEqual, TREE_FIELD, TREE_TYPES, type Graph, type GraphNode, type Json, type JsonObject } from "./graph";

export class DiffError extends Error {
  override name = "DiffError";
}

type Slots = Record<string, Instance[]>;
interface Place {
  inst: Instance;
  parentId: Id | null;
  slot: string;
  index: number;
}

/** Drops empty slot lists and empty slot maps, recursively, so equal trees compare equal. */
export function normalizeData(data: JsonObject, tree: boolean): JsonObject {
  if (!tree) return data;
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(data)) if (k !== TREE_FIELD) out[k] = v;
  const slots = normalizeSlots(data[TREE_FIELD] as unknown as Slots | undefined);
  if (slots) out[TREE_FIELD] = slots as unknown as Json;
  return out;
}

function normalizeSlots(slots: Slots | undefined): Slots | undefined {
  if (!slots) return undefined;
  const out: Slots = {};
  for (const [name, list] of Object.entries(slots)) {
    if (!list.length) continue;
    out[name] = list.map((i) => {
      const { slots: inner, ...rest } = i;
      const norm = normalizeSlots(inner);
      return (norm ? { ...rest, slots: norm } : rest) as Instance;
    });
  }
  return Object.keys(out).length ? out : undefined;
}

/** Every instance with its position, parents before children, slots and siblings in order. */
function flatten(slots: Slots | undefined, parentId: Id | null = null, out: Place[] = []): Place[] {
  for (const [slot, list] of Object.entries(slots ?? {})) {
    list.forEach((inst, index) => {
      out.push({ inst, parentId, slot, index });
      flatten(inst.slots, inst.id, out);
    });
  }
  return out;
}

const shallow = (i: Instance): Instance => ({ id: i.id, component: i.component, props: i.props });

/** Instance operations that turn one node's tree into another's. */
function diffTree(nodeId: Id, type: NodeType, data: JsonObject, nextSlots: Slots | undefined): Operation[] {
  const ops: Operation[] = [];
  let node: GraphNode = { type, data };
  const apply = (op: Operation) => {
    const r = applyOperations(new Map([[nodeId, node]]), [op]);
    if (!r.ok) throw new DiffError(`Could not express the change to node "${nodeId}": ${r.finding.message}`);
    node = r.graph.get(nodeId) as GraphNode;
    ops.push(op);
  };
  const current = () => flatten(node.data[TREE_FIELD] as unknown as Slots | undefined);
  const where = (id: Id) => current().find((q) => q.inst.id === id);

  const before = new Map(current().map((p) => [p.inst.id, p]));
  const target = flatten(nextSlots);
  const targetById = new Map(target.map((p) => [p.inst.id, p]));
  // An instance is kept when it survives with the same component and no prop removed.
  const kept = new Set(
    [...before.values()]
      .filter((b) => {
        const t = targetById.get(b.inst.id);
        return t !== undefined && t.inst.component === b.inst.component && Object.keys(b.inst.props).every((k) => k in t.inst.props);
      })
      .map((b) => b.inst.id),
  );

  // 1. Move kept instances out from under anything that goes, then remove what goes.
  const parking = Object.keys((node.data[TREE_FIELD] as unknown as Slots | undefined) ?? {})[0];
  for (const id of kept) {
    let up = where(id)?.parentId ?? null;
    let underGoing = false;
    while (up !== null) {
      if (!kept.has(up)) underGoing = true;
      up = where(up)?.parentId ?? null;
    }
    if (underGoing && parking !== undefined) {
      const length = ((node.data[TREE_FIELD] as unknown as Slots)[parking] ?? []).length;
      apply({ op: "moveInstance", nodeId, instanceId: id, parentId: null, slot: parking, index: length });
    }
  }
  for (const p of current()) {
    // Topmost first; a removed parent takes its children (none of them kept, by now) with it.
    if (!kept.has(p.inst.id) && where(p.inst.id)) apply({ op: "removeInstance", nodeId, instanceId: p.inst.id });
  }

  // 2. Changed props on kept instances.
  for (const id of kept) {
    const b = before.get(id)?.inst as Instance;
    const t = targetById.get(id)?.inst as Instance;
    for (const [prop, value] of Object.entries(t.props)) {
      if (!jsonEqual(b.props[prop] as Json, value as Json)) apply({ op: "setProp", nodeId, instanceId: id, prop, value });
    }
  }

  // 3. Place every target instance, parents first, siblings in order. Placed siblings form a
  //    prefix of their slot, so the target index is also the insertion index.
  for (const t of target) {
    if (kept.has(t.inst.id)) {
      const now = where(t.inst.id) as Place;
      if (now.parentId !== t.parentId || now.slot !== t.slot || now.index !== t.index) {
        apply({ op: "moveInstance", nodeId, instanceId: t.inst.id, parentId: t.parentId, slot: t.slot, index: t.index });
      }
    } else {
      apply({ op: "addInstance", nodeId, parentId: t.parentId, slot: t.slot, index: t.index, instance: shallow(t.inst) });
    }
  }
  return ops;
}

/** Operations that turn base into next: creates, then changes, then deletes. */
export function diffGraphs(base: Graph, next: Graph): Operation[] {
  const creates: Operation[] = [];
  const changes: Operation[] = [];
  const deletes: Operation[] = [];
  const ids = [...new Set([...base.keys(), ...next.keys()])].sort();

  for (const id of ids) {
    const b = base.get(id);
    const n = next.get(id);
    if (b && !n) {
      deletes.push({ op: "deleteNode", nodeId: id });
      continue;
    }
    if (!n) continue;
    const tree = TREE_TYPES.has(n.type);
    if (!b || b.type !== n.type) {
      if (b) creates.push({ op: "deleteNode", nodeId: id });
      creates.push({ op: "createNode", nodeId: id, type: n.type, data: normalizeData(n.data, tree) as Record<string, unknown> });
      continue;
    }
    const bd = normalizeData(b.data, tree);
    const nd = normalizeData(n.data, tree);
    if (jsonEqual(bd, nd)) continue;

    // Fields other than the tree.
    const fields = (d: JsonObject) => Object.keys(d).filter((k) => !(tree && k === TREE_FIELD));
    const removed = fields(bd).filter((k) => !(k in nd));
    if (removed.length) {
      const value: JsonObject = {};
      for (const k of fields(nd)) value[k] = nd[k] as Json;
      if (tree && b.data[TREE_FIELD] !== undefined) value[TREE_FIELD] = b.data[TREE_FIELD] as Json;
      changes.push({ op: "setField", nodeId: id, path: [], value });
    } else {
      for (const k of fields(nd)) {
        if (!jsonEqual(bd[k] as Json | undefined, nd[k] as Json)) changes.push({ op: "setField", nodeId: id, path: [k], value: nd[k] });
      }
    }
    if (tree && !jsonEqual(bd[TREE_FIELD] as Json | undefined, nd[TREE_FIELD] as Json | undefined)) {
      changes.push(...diffTree(id, n.type, b.data, nd[TREE_FIELD] as unknown as Slots | undefined));
    }
  }

  const ops = [...creates, ...changes, ...deletes];
  const replayed = applyOperations(base, ops);
  if (!replayed.ok) throw new DiffError(`The diff does not apply: ${replayed.finding.message}`);
  for (const id of ids) {
    const got = replayed.graph.get(id);
    const want = next.get(id);
    const tree = want ? TREE_TYPES.has(want.type) : false;
    const same =
      got === undefined || want === undefined
        ? got === want
        : got.type === want.type && jsonEqual(normalizeData(got.data, tree), normalizeData(want.data, tree));
    if (!same) throw new DiffError(`The diff does not reproduce node "${id}". Report this with both versions of the node.`);
  }
  return ops;
}
