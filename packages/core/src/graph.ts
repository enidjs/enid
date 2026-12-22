/**
 * Graph operations engine (BUILD_PLAN M1-1, threat T-30).
 *
 * applyOperations(graph, ops) applies a change set's operations to a graph and returns a new
 * graph plus the operations that undo them. It is atomic (any error applies nothing), never
 * mutates its input, and freezes the nodes it returns. Errors come back as a structural Finding
 * whose message is a fix instruction.
 *
 * Model
 *   - A graph maps node ids to { type, data }. data is plain JSON.
 *   - page and component nodes hold a component tree at data.slots: { [slot]: Instance[] }.
 *     Instances nest through their own slots. The tree changes only through addInstance,
 *     removeInstance, moveInstance, and setProp, which address instances by their stable id.
 *     setField may not change it, so tree edits always carry instance conflict keys (classify).
 *   - Trees are canonical: no empty slot lists and no empty slots objects. Removing the last
 *     instance from a slot removes the slot. This keeps inverse operations exact.
 *
 * Inverses use only the operations in the contract. The contract has no "remove field" or
 * "remove prop", so the inverse of adding a new field restores its parent object, and the
 * inverse of adding a new prop replaces the whole instance.
 */
import { Instance, Operation, type Finding, type Id, type NodeType } from "./contracts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface GraphNode {
  readonly type: NodeType;
  readonly data: JsonObject;
}
export type Graph = ReadonlyMap<Id, GraphNode>;

/** Size and depth caps (T-30). Every limit error names the cap it hit. */
export const GRAPH_LIMITS = {
  /** Operations in one call; matches the ChangeSet schema. */
  maxOps: 500,
  maxNodes: 10_000,
  /** UTF-8 bytes of one node's data as JSON. */
  maxNodeBytes: 256 * 1024,
  /** Nesting of any JSON value. */
  maxJsonDepth: 32,
  /** Nesting of component instances in one tree. The root slots are depth 1. */
  maxTreeDepth: 24,
  maxInstancesPerNode: 2_000,
} as const;

/** Node types that hold a component tree. */
export const TREE_TYPES: ReadonlySet<NodeType> = new Set<NodeType>(["page", "component"]);
export const TREE_FIELD = "slots";

export type ApplyResult = { ok: true; graph: Graph; inverse: Operation[] } | { ok: false; finding: Finding };
export type GraphResult = { ok: true; graph: Graph } | { ok: false; finding: Finding };

/* ------------------------------------------------------------------------------------------ */
/* JSON helpers                                                                               */
/* ------------------------------------------------------------------------------------------ */

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

class GraphError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly nodeId?: string,
    readonly instanceId?: string,
  ) {
    super(message);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Throws unless value is plain JSON within the depth cap. */
function checkJson(value: unknown, where: string, depth = 0): asserts value is Json {
  if (depth > GRAPH_LIMITS.maxJsonDepth) {
    throw new GraphError("limit.json_depth", `${where} is nested deeper than ${GRAPH_LIMITS.maxJsonDepth} levels. Flatten it.`);
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new GraphError("json.invalid", `${where} is ${value}. Use a finite number.`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => checkJson(v, `${where}[${i}]`, depth + 1));
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) throw new GraphError("json.invalid", `${where} has the key "${k}", which is not allowed. Rename it.`);
      checkJson(v, `${where}.${k}`, depth + 1);
    }
    return;
  }
  throw new GraphError(
    "json.invalid",
    `${where} is a ${typeof value}. Use only JSON values: objects, arrays, strings, finite numbers, booleans, null.`,
  );
}

function cloneJson<T extends Json>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => cloneJson(x)) as T;
  const out: JsonObject = {};
  for (const [k, x] of Object.entries(v)) out[k] = cloneJson(x);
  return out as T;
}

/** Deep equality of JSON values; object key order does not matter. */
export function jsonEqual(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => jsonEqual(x, b[i]));
  }
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && jsonEqual(a[k], b[k]));
}

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

/** A string's length in UTF-8 bytes. */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/* ------------------------------------------------------------------------------------------ */
/* Trees                                                                                      */
/* ------------------------------------------------------------------------------------------ */

interface Inst {
  id: string;
  component: string;
  props: JsonObject;
  slots?: Slots;
}
type Slots = { [slot: string]: Inst[] };

interface Location {
  /** The slots object holding the instance: the root data.slots, or the parent's slots. */
  owner: Slots;
  /** The parent instance, or null at the root. */
  parent: Inst | null;
  slot: string;
  index: number;
  inst: Inst;
  /** Root slots are depth 1. */
  depth: number;
}

function* walk(slots: Slots | undefined, parent: Inst | null = null, depth = 1): Generator<Location> {
  if (!slots) return;
  for (const [slot, list] of Object.entries(slots)) {
    for (let index = 0; index < list.length; index++) {
      const inst = list[index] as Inst;
      yield { owner: slots, parent, slot, index, inst, depth };
      yield* walk(inst.slots, inst, depth + 1);
    }
  }
}

function locate(slots: Slots | undefined, id: string): Location | undefined {
  for (const loc of walk(slots)) if (loc.inst.id === id) return loc;
  return undefined;
}

function checkSlotName(slot: string, where: string, nodeId: string): void {
  if (slot.length < 1 || slot.length > 64 || FORBIDDEN_KEYS.has(slot)) {
    throw new GraphError("tree.invalid", `${where} has an invalid slot name "${slot}". Use 1 to 64 characters.`, nodeId);
  }
}

/**
 * Checks a node's data before it is copied in. The tree of a page or component is checked by
 * checkTree, so the JSON depth cap applies to field values and props, not to tree nesting
 * (which has its own cap).
 */
function checkData(type: NodeType, data: unknown, where: string, nodeId: string): asserts data is JsonObject {
  if (!isPlainObject(data)) throw new GraphError("json.invalid", `${where} must be an object.`, nodeId);
  const isTree = TREE_TYPES.has(type);
  for (const [k, v] of Object.entries(data)) {
    if (FORBIDDEN_KEYS.has(k))
      throw new GraphError("json.invalid", `${where} has the key "${k}", which is not allowed. Rename it.`, nodeId);
    if (isTree && k === TREE_FIELD) continue;
    checkJson(v, `${where}.${k}`, 1);
  }
  if (isTree) checkTree(nodeId, data as JsonObject);
}

/** Validates one subtree's shape: schema, JSON props, canonical slots. Returns its ids. */
function checkSubtree(value: unknown, where: string, nodeId: string): string[] {
  if (!isPlainObject(value)) throw new GraphError("instance.invalid", `${where} must be a plain object.`, nodeId);
  const parsed = Instance.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail = issue ? `${issue.path.join(".") || "(instance)"}: ${issue.message}` : "invalid";
    throw new GraphError(
      "instance.invalid",
      `${where} is not a valid instance (${detail}). Each instance is { id, component: "name@version", props, slots? }.`,
      nodeId,
    );
  }
  const inst = value as unknown as Inst;
  checkJson(inst.props, `${where}.props`);
  const ids = [inst.id];
  if (inst.slots !== undefined) ids.push(...checkSlots(inst.slots, `${where}.slots`, nodeId));
  return ids;
}

function checkSlots(slots: unknown, where: string, nodeId: string): string[] {
  if (!isPlainObject(slots)) throw new GraphError("tree.invalid", `${where} must be an object of slot name to instance list.`, nodeId);
  const entries = Object.entries(slots);
  if (entries.length === 0) throw new GraphError("tree.noncanonical", `${where} is empty. Leave it out instead.`, nodeId);
  const ids: string[] = [];
  for (const [slot, list] of entries) {
    checkSlotName(slot, where, nodeId);
    if (!Array.isArray(list)) throw new GraphError("tree.invalid", `${where}.${slot} must be a list of instances.`, nodeId);
    if (list.length === 0) throw new GraphError("tree.noncanonical", `${where}.${slot} is empty. Leave the slot out instead.`, nodeId);
    list.forEach((inst, i) => ids.push(...checkSubtree(inst, `${where}.${slot}[${i}]`, nodeId)));
  }
  return ids;
}

/** Full check of a node's tree: shape, unique ids, depth and size caps. */
function checkTree(nodeId: string, data: JsonObject): void {
  const slots = data[TREE_FIELD];
  if (slots === undefined) return;
  const ids = checkSlots(slots, `node "${nodeId}" ${TREE_FIELD}`, nodeId);
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) {
      throw new GraphError(
        "instance.duplicate",
        `Instance id "${id}" appears twice in node "${nodeId}". Give each instance its own id.`,
        nodeId,
        id,
      );
    }
    seen.add(id);
  }
  if (ids.length > GRAPH_LIMITS.maxInstancesPerNode) {
    throw new GraphError(
      "limit.instances",
      `Node "${nodeId}" has ${ids.length} instances; the limit is ${GRAPH_LIMITS.maxInstancesPerNode}. Split the page or move repeated parts into a component.`,
      nodeId,
    );
  }
  for (const loc of walk(slots as unknown as Slots)) {
    if (loc.depth > GRAPH_LIMITS.maxTreeDepth) {
      throw new GraphError(
        "limit.tree_depth",
        `Instance "${loc.inst.id}" in node "${nodeId}" is nested ${loc.depth} levels deep; the limit is ${GRAPH_LIMITS.maxTreeDepth}. Flatten the tree.`,
        nodeId,
        loc.inst.id,
      );
    }
  }
}

/** Removes the instance at loc and drops slots left empty. */
function detach(data: JsonObject, loc: Location): void {
  const list = loc.owner[loc.slot] as Inst[];
  list.splice(loc.index, 1);
  if (list.length > 0) return;
  Reflect.deleteProperty(loc.owner, loc.slot); // slot names are checked against __proto__ and friends
  if (Object.keys(loc.owner).length > 0) return;
  if (loc.parent) delete loc.parent.slots;
  else Reflect.deleteProperty(data, TREE_FIELD);
}

/** Inserts inst under parentId's slot at index, creating the slot if needed. */
function attach(data: JsonObject, nodeId: string, parentId: string | null, slot: string, index: number, inst: Inst): void {
  checkSlotName(slot, "The target", nodeId);
  let owner: Slots;
  if (parentId === null) {
    owner = (data[TREE_FIELD] ?? (data[TREE_FIELD] = {})) as unknown as Slots;
  } else {
    const parent = locate(data[TREE_FIELD] as unknown as Slots | undefined, parentId)?.inst;
    if (!parent) {
      throw new GraphError(
        "instance.missing",
        `Parent instance "${parentId}" is not in node "${nodeId}". Use an existing instance id, or null for the root.`,
        nodeId,
        parentId,
      );
    }
    owner = parent.slots ?? (parent.slots = {});
  }
  const list = owner[slot] ?? [];
  if (index > list.length) {
    throw new GraphError(
      "index.out_of_range",
      `Index ${index} is past the end of slot "${slot}" (${list.length} instance(s)) in node "${nodeId}". Use 0 to ${list.length}.`,
      nodeId,
    );
  }
  list.splice(index, 0, inst);
  owner[slot] = list;
}

/* ------------------------------------------------------------------------------------------ */
/* Apply                                                                                      */
/* ------------------------------------------------------------------------------------------ */

interface Working {
  type: NodeType;
  data: JsonObject;
}
type Get = (id: Id) => Working | null;

export function applyOperations(graph: Graph, ops: readonly unknown[]): ApplyResult {
  if (ops.length > GRAPH_LIMITS.maxOps) {
    return fail("limit.ops", `${ops.length} operations; the limit is ${GRAPH_LIMITS.maxOps}. Split the change into smaller change sets.`);
  }
  // Nodes touched by this call: a private copy, or null once deleted. Untouched nodes are shared.
  const working = new Map<Id, Working | null>();
  const get: Get = (id) => {
    if (working.has(id)) return working.get(id) ?? null;
    const n = graph.get(id);
    if (!n) return null;
    const copy = { type: n.type, data: cloneJson(n.data) };
    working.set(id, copy);
    return copy;
  };
  const inverses: Operation[][] = [];

  for (let i = 0; i < ops.length; i++) {
    const parsed = Operation.safeParse(ops[i]);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const detail = issue ? `${issue.path.join(".") || "(operation)"}: ${issue.message}` : "invalid";
      return fail("op.invalid", `Operation ${i + 1} does not match the Operation contract (${detail}). Fix it; unknown keys are rejected.`);
    }
    try {
      inverses.push(applyOne(parsed.data, get, working));
    } catch (e) {
      if (e instanceof GraphError) return fail(e.code, `Operation ${i + 1} (${parsed.data.op}): ${e.message}`, e.nodeId, e.instanceId);
      throw e;
    }
  }

  const out = new Map(graph);
  try {
    for (const [id, node] of working) {
      if (node === null) {
        out.delete(id);
        continue;
      }
      const bytes = utf8Length(JSON.stringify(node.data));
      if (bytes > GRAPH_LIMITS.maxNodeBytes) {
        throw new GraphError(
          "limit.node_size",
          `Node "${id}" would be ${bytes} bytes; the limit is ${GRAPH_LIMITS.maxNodeBytes}. Move large content into assets or split the node.`,
          id,
        );
      }
      if (TREE_TYPES.has(node.type)) checkTree(id, node.data);
      out.set(id, deepFreeze({ type: node.type, data: node.data }));
    }
    if (out.size > GRAPH_LIMITS.maxNodes) {
      throw new GraphError(
        "limit.nodes",
        `The graph would have ${out.size} nodes; the limit is ${GRAPH_LIMITS.maxNodes}. Remove unused nodes first.`,
      );
    }
  } catch (e) {
    if (e instanceof GraphError) return fail(e.code, e.message, e.nodeId, e.instanceId);
    throw e;
  }
  return { ok: true, graph: out, inverse: deepFreeze(inverses.reverse().flat()) };
}

export type RebaseResult = { ok: true; ops: Operation[] } | { ok: false; finding: Finding };

/**
 * Carries operations made on `base` over to `current`, the version now live, for publish (SPEC
 * §5.4 step 3). It decides what classify()'s conflict keys cannot see, because it depends on the
 * two trees:
 *
 * - A removal applies only if it loses no newer work: a component edited, added, moved in, moved
 *   out, or reordered inside it since `base` is a conflict. One removed inside it since is not.
 * - An index was chosen between two neighbours. If the slot has changed, the operation goes between
 *   the nearest of those neighbours that are still there; when something else now stands between
 *   them, or none is left in a slot that is not empty, it is a conflict.
 *
 * The same operations are followed on both trees, so neighbours the change itself adds, moves, or
 * removes are found too. Only nodes whose tree differs are read. An operation that no longer
 * applies at all is returned as it is: validation refuses it and says why.
 */
export function rebaseOperations(base: Graph, current: Graph, ops: readonly Operation[]): RebaseResult {
  const differs = new Set<Id>();
  for (const { nodeId } of ops) {
    const [b, c] = [base.get(nodeId), current.get(nodeId)];
    if (b && c && TREE_TYPES.has(b.type) && b.type === c.type && !jsonEqual(b.data[TREE_FIELD], c.data[TREE_FIELD])) differs.add(nodeId);
  }
  if (!differs.size) return { ok: true, ops: [...ops] };

  const side = (graph: Graph) => {
    const working = new Map<Id, Working | null>();
    for (const id of differs) {
      const n = graph.get(id) as GraphNode;
      working.set(id, { type: n.type, data: cloneJson(n.data) });
    }
    const get: Get = (id) => working.get(id) ?? null;
    return {
      apply: (op: Operation) => applyOne(op, get, working),
      tree: (id: Id) => get(id)?.data[TREE_FIELD] as unknown as Slots | undefined,
    };
  };
  const [was, now] = [side(base), side(current)];
  const own = new Map<Id, { base: Map<string, Contents>; current: Map<string, Contents> }>();
  const contents = (id: Id) => {
    const known = own.get(id);
    if (known) return known;
    const made = { base: ownContents(base.get(id)), current: ownContents(current.get(id)) };
    own.set(id, made);
    return made;
  };
  const conflict = (nodeId: Id, instanceId: string, message: string): RebaseResult => ({
    ok: false,
    finding: { level: "error", step: "structural", code: "conflict", nodeId, instanceId, message },
  });

  const out: Operation[] = [];
  for (const [i, op] of ops.entries()) {
    if (!differs.has(op.nodeId)) {
      out.push(op);
      continue;
    }
    let next = op;
    if (op.op === "removeInstance") {
      const removed = locate(was.tree(op.nodeId), op.instanceId)?.inst;
      const here = locate(now.tree(op.nodeId), op.instanceId)?.inst;
      const inside = new Set([...walk(here && { here: [here] })].map(({ inst }) => inst.id));
      const { base: before, current: after } = contents(op.nodeId);
      // Removed by someone else already: validation says so.
      const gone = before.has(op.instanceId) && !after.has(op.instanceId);
      for (const { inst } of walk(removed && !gone ? { removed: [removed] } : undefined)) {
        const [had, has] = [before.get(inst.id), after.get(inst.id)];
        // Added by this change itself, removed since, or still in there with nothing new in it.
        if (!had || !has || (inside.has(inst.id) && jsonEqual(withoutRemoved(had, after), has))) continue;
        return conflict(
          op.nodeId,
          op.instanceId,
          `This removes "${op.instanceId}" from "${op.nodeId}", but "${inst.id}" in it was changed, moved, or given new content after this change was made, and removing it would lose that. Look at "${op.nodeId}" as it is now, then propose the removal again if it is still wanted.`,
        );
      }
    } else if (op.op === "addInstance" || op.op === "moveInstance") {
      const moving = op.op === "moveInstance" ? op.instanceId : undefined;
      const chosen = childIds(was.tree(op.nodeId), op.parentId, op.slot, moving);
      const live = childIds(now.tree(op.nodeId), op.parentId, op.slot, moving);
      const index = chosen && live ? sameGap(chosen, op.index, live) : op.index;
      if (index === null) {
        const id = moving ?? (op as { instance: Instance }).instance.id;
        return conflict(
          op.nodeId,
          id,
          `This puts "${id}" at position ${op.index} of "${op.slot}" on "${op.nodeId}", but the list around that position has changed since, so where it belongs is no longer clear. Look at "${op.nodeId}" as it is now, then propose it again at the right position.`,
        );
      }
      if (index !== op.index) next = { ...op, index };
    }
    try {
      was.apply(op);
      now.apply(next);
    } catch (e) {
      if (!(e instanceof GraphError)) throw e;
      return { ok: true, ops: [...out, ...ops.slice(i)] };
    }
    out.push(next);
  }
  return { ok: true, ops: out };
}

/** An instance without what is nested in it: its children are their ids, by slot. Empty slots are left out. */
type Contents = { component: string; props: JsonObject; slots: Record<string, string[]> };

/** The own contents of every instance of a node. */
function ownContents(node: GraphNode | undefined): Map<string, Contents> {
  const out = new Map<string, Contents>();
  for (const { inst } of walk(node?.data[TREE_FIELD] as unknown as Slots | undefined)) {
    const slots: Contents["slots"] = {};
    for (const [slot, list] of Object.entries(inst.slots ?? {})) if (list.length) slots[slot] = list.map((c) => c.id);
    out.set(inst.id, { component: inst.component, props: inst.props as JsonObject, slots });
  }
  return out;
}

/** What an instance held, less the children that are no longer on the node at all. */
function withoutRemoved(had: Contents, after: ReadonlyMap<string, Contents>): Contents {
  const left = Object.entries(had.slots).map(([slot, list]) => [slot, list.filter((id) => after.has(id))] as const);
  return { ...had, slots: Object.fromEntries(left.filter(([, list]) => list.length)) };
}

/** The ids in one slot, without `except`; undefined when the parent is not in the tree. */
function childIds(slots: Slots | undefined, parentId: string | null, slot: string, except: string | undefined): string[] | undefined {
  const parent = parentId === null ? { slots } : locate(slots, parentId)?.inst;
  return parent && (parent.slots?.[slot] ?? []).map((i) => i.id).filter((id) => id !== except);
}

/**
 * Where `index` of `chosen` is in `live`: between the nearest neighbours on each side that are still
 * there (the end of the list stands in for a side with none), or null when they no longer touch.
 */
function sameGap(chosen: readonly string[], index: number, live: readonly string[]): number | null {
  const left = chosen
    .slice(0, index)
    .reverse()
    .find((id) => live.includes(id));
  const right = chosen.slice(index).find((id) => live.includes(id));
  const after = left === undefined ? 0 : live.indexOf(left) + 1;
  const before = right === undefined ? live.length : live.indexOf(right);
  return after === before ? after : null;
}

/** Builds a graph from plain nodes, checking each one the way createNode would. */
export function graphFrom(nodes: Readonly<Record<Id, { type: NodeType; data: JsonObject }>>): GraphResult {
  const ops = Object.entries(nodes).map(([nodeId, n]) => ({ op: "createNode", nodeId, type: n.type, data: n.data }));
  let graph: Graph = new Map();
  for (let i = 0; i < ops.length; i += GRAPH_LIMITS.maxOps) {
    const r = applyOperations(graph, ops.slice(i, i + GRAPH_LIMITS.maxOps));
    if (!r.ok) return r;
    graph = r.graph;
  }
  return { ok: true, graph };
}

function fail(code: string, message: string, nodeId?: string, instanceId?: string): { ok: false; finding: Finding } {
  const finding: Finding = { level: "error", step: "structural", code, message };
  if (nodeId !== undefined) finding.nodeId = nodeId;
  if (instanceId !== undefined) finding.instanceId = instanceId;
  return { ok: false, finding };
}

function needNode(get: Get, id: Id): Working {
  const n = get(id);
  if (!n) throw new GraphError("node.missing", `Node "${id}" does not exist. Create it first, or fix the id.`, id);
  return n;
}

function needTree(n: Working, id: Id): Slots | undefined {
  if (!TREE_TYPES.has(n.type)) {
    throw new GraphError(
      "tree.not_a_tree",
      `Node "${id}" is a ${n.type}; only page and component nodes hold instances. Use setField for its data.`,
      id,
    );
  }
  return n.data[TREE_FIELD] as unknown as Slots | undefined;
}

function needInstance(slots: Slots | undefined, nodeId: Id, instanceId: Id): Location {
  const loc = locate(slots, instanceId);
  if (!loc)
    throw new GraphError(
      "instance.missing",
      `Instance "${instanceId}" is not in node "${nodeId}". Use an existing instance id.`,
      nodeId,
      instanceId,
    );
  return loc;
}

function stepInto(container: Json, step: string | number): Json | undefined {
  if (Array.isArray(container)) return typeof step === "number" ? container[step] : undefined;
  if (
    container !== null &&
    typeof container === "object" &&
    typeof step === "string" &&
    Object.prototype.hasOwnProperty.call(container, step)
  ) {
    return container[step];
  }
  return undefined;
}

/** Applies one operation to the working copies and returns the operations that undo it. */
function applyOne(op: Operation, get: Get, working: Map<Id, Working | null>): Operation[] {
  switch (op.op) {
    case "createNode": {
      if (get(op.nodeId)) {
        throw new GraphError("node.exists", `Node "${op.nodeId}" already exists. Use a new id, or setField to change it.`, op.nodeId);
      }
      checkData(op.type, op.data, `node "${op.nodeId}" data`, op.nodeId);
      working.set(op.nodeId, { type: op.type, data: cloneJson(op.data) });
      return [{ op: "deleteNode", nodeId: op.nodeId }];
    }

    case "deleteNode": {
      const n = needNode(get, op.nodeId);
      working.set(op.nodeId, null);
      return [{ op: "createNode", nodeId: op.nodeId, type: n.type, data: n.data }];
    }

    case "setField": {
      const n = needNode(get, op.nodeId);
      const isTree = TREE_TYPES.has(n.type);
      if (isTree && op.path[0] === TREE_FIELD) {
        throw new GraphError(
          "field.tree",
          `setField cannot change "${TREE_FIELD}" on a ${n.type}. Use addInstance, removeInstance, moveInstance, or setProp.`,
          op.nodeId,
        );
      }
      if (op.path.length === 0) {
        if (!isPlainObject(op.value)) {
          throw new GraphError(
            "path.invalid",
            "setField with an empty path replaces the node's data, so the value must be an object.",
            op.nodeId,
          );
        }
        if (isTree && !jsonEqual(op.value[TREE_FIELD] as Json | undefined, n.data[TREE_FIELD])) {
          throw new GraphError(
            "field.tree",
            `Replacing the data of a ${n.type} must leave "${TREE_FIELD}" unchanged. Change instances with the instance operations.`,
            op.nodeId,
          );
        }
        checkData(n.type, op.value, `setField value for node "${op.nodeId}"`, op.nodeId);
        const before = n.data;
        n.data = cloneJson(op.value);
        return [{ op: "setField", nodeId: op.nodeId, path: [], value: before }];
      }

      checkJson(op.value, `setField value for node "${op.nodeId}"`);
      const value = cloneJson(op.value as Json);

      const parentPath = op.path.slice(0, -1);
      const key = op.path[op.path.length - 1] as string | number;
      let parent: Json = n.data;
      for (const [depth, step] of parentPath.entries()) {
        const next = stepInto(parent, step);
        if (next === undefined || next === null || typeof next !== "object") {
          const at = op.path.slice(0, depth + 1).join(".");
          throw new GraphError(
            "path.invalid",
            `Path "${at}" does not lead to an object or array in node "${op.nodeId}". Create it first with setField.`,
            op.nodeId,
          );
        }
        parent = next;
      }

      if (Array.isArray(parent)) {
        if (typeof key !== "number")
          throw new GraphError("path.invalid", `"${op.path.join(".")}" uses a name inside an array. Use an index.`, op.nodeId);
        if (key > parent.length) {
          throw new GraphError(
            "index.out_of_range",
            `Index ${key} is past the end of an array of ${parent.length} at "${parentPath.join(".")}". Use 0 to ${parent.length}.`,
            op.nodeId,
          );
        }
        if (key < parent.length) {
          const old = parent[key] as Json;
          parent[key] = value;
          return [{ op: "setField", nodeId: op.nodeId, path: op.path, value: old }];
        }
        const before = cloneJson(parent);
        parent.push(value);
        return [{ op: "setField", nodeId: op.nodeId, path: parentPath, value: before }];
      }

      if (typeof key !== "string")
        throw new GraphError("path.invalid", `"${op.path.join(".")}" uses an index inside an object. Use a field name.`, op.nodeId);
      if (FORBIDDEN_KEYS.has(key)) throw new GraphError("json.invalid", `The field name "${key}" is not allowed. Rename it.`, op.nodeId);
      const obj = parent as JsonObject;
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const old = obj[key] as Json;
        obj[key] = value;
        return [{ op: "setField", nodeId: op.nodeId, path: op.path, value: old }];
      }
      // A new field: the contract has no "remove field", so the inverse restores the parent object.
      const before = cloneJson(obj);
      obj[key] = value;
      return [{ op: "setField", nodeId: op.nodeId, path: parentPath, value: before }];
    }

    case "addInstance": {
      const n = needNode(get, op.nodeId);
      const slots = needTree(n, op.nodeId);
      checkSubtree(op.instance, `instance "${op.instance.id}"`, op.nodeId);
      const inst = cloneJson(op.instance as unknown as Json) as unknown as Inst;
      const existing = new Set([...walk(slots)].map((l) => l.inst.id));
      for (const l of walk({ new: [inst] })) {
        if (existing.has(l.inst.id)) {
          throw new GraphError(
            "instance.duplicate",
            `Instance id "${l.inst.id}" is already in node "${op.nodeId}". Use a new id.`,
            op.nodeId,
            l.inst.id,
          );
        }
        existing.add(l.inst.id);
      }
      attach(n.data, op.nodeId, op.parentId, op.slot, op.index, inst);
      return [{ op: "removeInstance", nodeId: op.nodeId, instanceId: inst.id }];
    }

    case "removeInstance": {
      const n = needNode(get, op.nodeId);
      const loc = needInstance(needTree(n, op.nodeId), op.nodeId, op.instanceId);
      detach(n.data, loc);
      return [
        {
          op: "addInstance",
          nodeId: op.nodeId,
          parentId: loc.parent?.id ?? null,
          slot: loc.slot,
          index: loc.index,
          instance: loc.inst as Instance,
        },
      ];
    }

    case "moveInstance": {
      const n = needNode(get, op.nodeId);
      const loc = needInstance(needTree(n, op.nodeId), op.nodeId, op.instanceId);
      if (op.parentId !== null && (op.parentId === op.instanceId || locate(loc.inst.slots, op.parentId))) {
        throw new GraphError(
          "instance.cycle",
          `Instance "${op.instanceId}" cannot move inside itself. Choose a parent outside it.`,
          op.nodeId,
          op.instanceId,
        );
      }
      detach(n.data, loc);
      attach(n.data, op.nodeId, op.parentId, op.slot, op.index, loc.inst);
      return [
        {
          op: "moveInstance",
          nodeId: op.nodeId,
          instanceId: op.instanceId,
          parentId: loc.parent?.id ?? null,
          slot: loc.slot,
          index: loc.index,
        },
      ];
    }

    case "setProp": {
      const n = needNode(get, op.nodeId);
      const loc = needInstance(needTree(n, op.nodeId), op.nodeId, op.instanceId);
      if (FORBIDDEN_KEYS.has(op.prop)) {
        throw new GraphError("json.invalid", `The prop name "${op.prop}" is not allowed. Rename it.`, op.nodeId, op.instanceId);
      }
      checkJson(op.value, `prop "${op.prop}" of instance "${op.instanceId}"`);
      const value = cloneJson(op.value as Json);
      const props = loc.inst.props;
      if (Object.prototype.hasOwnProperty.call(props, op.prop)) {
        const old = props[op.prop] as Json;
        props[op.prop] = value;
        return [{ op: "setProp", nodeId: op.nodeId, instanceId: op.instanceId, prop: op.prop, value: old }];
      }
      // A new prop: the contract has no "remove prop", so the inverse puts back the whole instance.
      const before = cloneJson(loc.inst as unknown as Json) as unknown as Instance;
      props[op.prop] = value;
      return [
        { op: "removeInstance", nodeId: op.nodeId, instanceId: op.instanceId },
        { op: "addInstance", nodeId: op.nodeId, parentId: loc.parent?.id ?? null, slot: loc.slot, index: loc.index, instance: before },
      ];
    }
  }
}
