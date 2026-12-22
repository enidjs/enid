/**
 * Tests for the graph operations engine (BUILD_PLAN M1-1, T-30).
 * Run: npx tsx src/graph.test.ts
 */
import assert from "node:assert/strict";
import type { Instance, NodeType, Operation } from "./contracts";
import {
  applyOperations,
  GRAPH_LIMITS,
  graphFrom,
  jsonEqual,
  rebaseOperations,
  type ApplyResult,
  type Graph,
  type Json,
  type JsonObject,
} from "./graph";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

/* ---------------- helpers ---------------- */

const inst = (id: string, slots?: Record<string, Instance[]>, props: Record<string, unknown> = {}): Instance =>
  slots ? { id, component: "core.box@1", props, slots } : { id, component: "core.box@1", props };
const j = (v: unknown) => v as Json;

const build = (nodes: Record<string, { type: NodeType; data: JsonObject }>): Graph => {
  const r = graphFrom(nodes);
  assert.ok(r.ok, r.ok ? "" : r.finding.message);
  return r.graph;
};
const fixture = () =>
  build({
    home: {
      type: "page",
      data: {
        title: "Home",
        seo: { description: "Welcome", keywords: ["a", "b"] },
        slots: { main: [j(inst("hero", { content: [inst("headline", undefined, { text: "Hi" })] }, { tone: "warm" })), j(inst("cta"))] },
      },
    },
    theme: { type: "theme", data: { colors: { accent: "#0a7" } } },
  });

const ok = (r: ApplyResult) => {
  assert.ok(r.ok, r.ok ? "" : `${r.finding.code}: ${r.finding.message}`);
  return r;
};
const failsWith = (r: ApplyResult, code: string, message?: RegExp) => {
  assert.equal(r.ok, false, `expected ${code}`);
  if (r.ok) return;
  assert.equal(r.finding.code, code, r.finding.message);
  assert.equal(r.finding.level, "error");
  assert.equal(r.finding.step, "structural");
  if (message) assert.match(r.finding.message, message);
};
const snapshot = (g: Graph) => JSON.stringify([...g].map(([id, n]) => [id, n.type, n.data]));
const sameGraph = (a: Graph, b: Graph) =>
  a.size === b.size && [...a].every(([id, n]) => b.has(id) && b.get(id)?.type === n.type && jsonEqual(n.data, b.get(id)?.data));
const data = (g: Graph, id: string) => g.get(id)?.data as JsonObject;
const slotsOf = (g: Graph, id: string) => data(g, id).slots as unknown as Record<string, Instance[]>;

/** Applies ops, then the inverse, and checks the original comes back. */
const roundTrip = (g: Graph, ops: Operation[]) => {
  const before = snapshot(g);
  const fwd = ok(applyOperations(g, ops));
  assert.equal(snapshot(g), before, "the input graph must not change");
  if (!fwd.ok) throw new Error("unreachable");
  const back = ok(applyOperations(fwd.graph, fwd.inverse));
  assert.ok(back.ok && sameGraph(back.graph, g), `inverse did not restore the graph for ${JSON.stringify(ops)}`);
  return fwd;
};

/* ---------------- nodes ---------------- */

test("createNode and deleteNode, with exact inverses", () => {
  const g = fixture();
  const r = roundTrip(g, [{ op: "createNode", nodeId: "about", type: "page", data: { title: "About" } }]);
  assert.deepEqual(r.inverse, [{ op: "deleteNode", nodeId: "about" }]);
  const d = roundTrip(g, [{ op: "deleteNode", nodeId: "home" }]);
  assert.equal(d.graph.has("home"), false);
  assert.equal(d.inverse[0]?.op, "createNode");
  failsWith(applyOperations(g, [{ op: "createNode", nodeId: "home", type: "page", data: {} }]), "node.exists", /Use a new id/);
  failsWith(applyOperations(g, [{ op: "deleteNode", nodeId: "nope" }]), "node.missing", /Create it first/);
});

/* ---------------- setField ---------------- */

test("setField replaces, adds, and appends, with exact inverses", () => {
  const g = fixture();
  assert.deepEqual(roundTrip(g, [{ op: "setField", nodeId: "home", path: ["title"], value: "Start" }]).inverse, [
    { op: "setField", nodeId: "home", path: ["title"], value: "Home" },
  ]);
  // A new top-level field: the inverse restores the whole data object.
  const added = roundTrip(g, [{ op: "setField", nodeId: "theme", path: ["fonts"], value: { body: "Inter" } }]);
  assert.deepEqual(added.inverse, [{ op: "setField", nodeId: "theme", path: [], value: { colors: { accent: "#0a7" } } }]);
  // A new nested field: the inverse restores only its parent.
  assert.deepEqual(roundTrip(g, [{ op: "setField", nodeId: "home", path: ["seo", "robots"], value: "index" }]).inverse, [
    { op: "setField", nodeId: "home", path: ["seo"], value: { description: "Welcome", keywords: ["a", "b"] } },
  ]);
  roundTrip(g, [{ op: "setField", nodeId: "home", path: ["seo", "keywords", 1], value: "c" }]);
  const appended = roundTrip(g, [{ op: "setField", nodeId: "home", path: ["seo", "keywords", 2], value: "c" }]);
  assert.deepEqual((data(appended.graph, "home").seo as JsonObject).keywords, ["a", "b", "c"]);
  assert.ok(jsonEqual(data(added.graph, "home").slots, data(g, "home").slots));
});

test("setField refuses bad paths and non-JSON values", () => {
  const g = fixture();
  const set = (path: (string | number)[], value: unknown) => applyOperations(g, [{ op: "setField", nodeId: "home", path, value }]);
  failsWith(set(["seo", "keywords", 5], "x"), "index.out_of_range", /Use 0 to 2/);
  failsWith(set(["missing", "child"], 1), "path.invalid", /Create it first/);
  failsWith(set(["seo", "keywords", "first"], 1), "path.invalid", /Use an index/);
  failsWith(set(["seo", 0], 1), "path.invalid", /Use a field name/);
  failsWith(set(["seo", "__proto__"], 1), "json.invalid");
  failsWith(set(["n"], Number.NaN), "json.invalid", /finite number/);
  failsWith(
    set(["n"], () => 1),
    "json.invalid",
    /Use only JSON values/,
  );
  failsWith(set(["n"], new Date()), "json.invalid");
  failsWith(set(["n"], { a: undefined }), "json.invalid");
  failsWith(set(["n"], JSON.parse('{"__proto__": {"polluted": true}}')), "json.invalid", /not allowed/);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("setField cannot change a page's tree; the instance operations must be used", () => {
  const g = fixture();
  failsWith(applyOperations(g, [{ op: "setField", nodeId: "home", path: ["slots"], value: {} }]), "field.tree", /Use addInstance/);
  failsWith(
    applyOperations(g, [{ op: "setField", nodeId: "home", path: ["slots", "main", 0, "props", "tone"], value: "cold" }]),
    "field.tree",
  );
  failsWith(
    applyOperations(g, [{ op: "setField", nodeId: "home", path: [], value: { title: "x" } }]),
    "field.tree",
    /leave "slots" unchanged/,
  );
  // Replacing the rest of the data while keeping the tree is allowed, and reversible.
  roundTrip(g, [{ op: "setField", nodeId: "home", path: [], value: { title: "New", slots: data(g, "home").slots as Json } }]);
  // Other node types may use any field name, including "slots".
  roundTrip(g, [{ op: "setField", nodeId: "theme", path: ["slots"], value: 3 }]);
});

/* ---------------- instances ---------------- */

test("addInstance places an instance by parent, slot, and index", () => {
  const g = fixture();
  const r = roundTrip(g, [
    { op: "addInstance", nodeId: "home", parentId: null, slot: "main", index: 1, instance: inst("features") },
    { op: "addInstance", nodeId: "home", parentId: "hero", slot: "content", index: 0, instance: inst("eyebrow") },
    { op: "addInstance", nodeId: "home", parentId: "cta", slot: "icon", index: 0, instance: inst("arrow") },
    { op: "addInstance", nodeId: "home", parentId: null, slot: "footer", index: 0, instance: inst("legal", { links: [inst("privacy")] }) },
  ]);
  const slots = slotsOf(r.graph, "home");
  assert.deepEqual(
    slots.main?.map((i) => i.id),
    ["hero", "features", "cta"],
  );
  assert.deepEqual(
    slots.main?.[0]?.slots?.content?.map((i) => i.id),
    ["eyebrow", "headline"],
  );
  assert.equal(slots.main?.[2]?.slots?.icon?.[0]?.id, "arrow");
  assert.equal(slots.footer?.[0]?.slots?.links?.[0]?.id, "privacy");
  assert.deepEqual(
    r.inverse.map((o) => o.op),
    ["removeInstance", "removeInstance", "removeInstance", "removeInstance"],
  );
});

test("addInstance refuses duplicates, bad targets, and non-tree nodes", () => {
  const g = fixture();
  const add = (parentId: string | null, slot: string, index: number, instance: Instance, nodeId = "home") =>
    applyOperations(g, [{ op: "addInstance", nodeId, parentId, slot, index, instance }]);
  failsWith(add(null, "main", 0, inst("cta")), "instance.duplicate", /Use a new id/);
  failsWith(add(null, "main", 0, inst("box", { inner: [inst("headline")] })), "instance.duplicate");
  failsWith(add(null, "main", 0, inst("box", { inner: [inst("twin"), inst("twin")] })), "instance.duplicate");
  failsWith(add("ghost", "main", 0, inst("x")), "instance.missing", /null for the root/);
  failsWith(add(null, "main", 3, inst("x")), "index.out_of_range", /Use 0 to 2/);
  failsWith(add(null, "main", 0, inst("x"), "theme"), "tree.not_a_tree", /Use setField/);
  failsWith(add(null, "main", 0, inst("x", { empty: [] })), "tree.noncanonical");
  failsWith(add(null, "main", 0, { id: "x", component: "Hero", props: {} }), "op.invalid");
  failsWith(add(null, "main", 0, { id: "x", component: "core.box@1", props: { bad: Number.POSITIVE_INFINITY } }), "json.invalid");
  failsWith(add(null, "main", 0, inst("../x")), "op.invalid");
});

test("removeInstance takes the whole subtree, and its inverse puts it back in place", () => {
  const g = fixture();
  const r = roundTrip(g, [{ op: "removeInstance", nodeId: "home", instanceId: "hero" }]);
  assert.deepEqual(r.inverse, [
    { op: "addInstance", nodeId: "home", parentId: null, slot: "main", index: 0, instance: slotsOf(g, "home").main?.[0] },
  ]);
  // Removing the last instance drops the empty slot, and the empty tree.
  const emptied = roundTrip(g, [
    { op: "removeInstance", nodeId: "home", instanceId: "headline" },
    { op: "removeInstance", nodeId: "home", instanceId: "hero" },
    { op: "removeInstance", nodeId: "home", instanceId: "cta" },
  ]);
  assert.equal("slots" in data(emptied.graph, "home"), false);
  const noChild = roundTrip(g, [{ op: "removeInstance", nodeId: "home", instanceId: "headline" }]);
  assert.equal("slots" in (slotsOf(noChild.graph, "home").main?.[0] ?? {}), false);
  failsWith(applyOperations(g, [{ op: "removeInstance", nodeId: "home", instanceId: "ghost" }]), "instance.missing");
});

test("moveInstance moves within a list and across parents, never into itself", () => {
  const g = fixture();
  const moved = roundTrip(g, [{ op: "moveInstance", nodeId: "home", instanceId: "hero", parentId: null, slot: "main", index: 1 }]);
  assert.deepEqual(
    slotsOf(moved.graph, "home").main?.map((i) => i.id),
    ["cta", "hero"],
  );
  const across = roundTrip(g, [{ op: "moveInstance", nodeId: "home", instanceId: "headline", parentId: "cta", slot: "label", index: 0 }]);
  assert.deepEqual(across.inverse, [
    { op: "moveInstance", nodeId: "home", instanceId: "headline", parentId: "hero", slot: "content", index: 0 },
  ]);
  roundTrip(g, [{ op: "moveInstance", nodeId: "home", instanceId: "cta", parentId: null, slot: "aside", index: 0 }]);
  const move = (instanceId: string, parentId: string | null, slot: string, index: number) =>
    applyOperations(g, [{ op: "moveInstance", nodeId: "home", instanceId, parentId, slot, index }]);
  failsWith(move("hero", "headline", "x", 0), "instance.cycle", /outside it/);
  failsWith(move("hero", "hero", "x", 0), "instance.cycle");
  failsWith(move("hero", null, "main", 2), "index.out_of_range");
});

test("setProp changes one prop; a new prop's inverse puts back the whole instance", () => {
  const g = fixture();
  assert.deepEqual(roundTrip(g, [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "tone", value: "bold" }]).inverse, [
    { op: "setProp", nodeId: "home", instanceId: "hero", prop: "tone", value: "warm" },
  ]);
  const added = roundTrip(g, [{ op: "setProp", nodeId: "home", instanceId: "headline", prop: "level", value: 1 }]);
  assert.deepEqual(
    added.inverse.map((o) => o.op),
    ["removeInstance", "addInstance"],
  );
  roundTrip(g, [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "image", value: { src: "/a.jpg", alt: "A" } }]);
  const setProp = (nodeId: string, instanceId: string, prop: string) =>
    applyOperations(g, [{ op: "setProp", nodeId, instanceId, prop, value: 1 }]);
  failsWith(setProp("home", "hero", "__proto__"), "json.invalid");
  failsWith(setProp("home", "ghost", "x"), "instance.missing");
  failsWith(setProp("theme", "hero", "x"), "tree.not_a_tree");
});

/* ---------------- atomicity and immutability ---------------- */

test("a failing operation applies nothing and names the operation and node", () => {
  const g = fixture();
  const before = snapshot(g);
  const r = applyOperations(g, [
    { op: "setField", nodeId: "home", path: ["title"], value: "Changed" },
    { op: "addInstance", nodeId: "home", parentId: null, slot: "main", index: 0, instance: inst("new") },
    { op: "removeInstance", nodeId: "home", instanceId: "ghost" },
  ]);
  failsWith(r, "instance.missing", /^Operation 3 \(removeInstance\): Instance "ghost" is not in node "home"/);
  assert.equal(!r.ok && r.finding.nodeId, "home");
  assert.equal(!r.ok && r.finding.instanceId, "ghost");
  assert.equal(snapshot(g), before);
});

test("input is never mutated; changed nodes are frozen; untouched nodes are shared", () => {
  const g = fixture();
  const r = roundTrip(g, [{ op: "setProp", nodeId: "home", instanceId: "headline", prop: "text", value: "Hello" }]);
  assert.equal(r.graph.get("theme"), g.get("theme"), "an untouched node is the same object");
  assert.notEqual(r.graph.get("home"), g.get("home"));
  const home = r.graph.get("home");
  assert.ok(home && Object.isFrozen(home) && Object.isFrozen(home.data) && Object.isFrozen(slotsOf(r.graph, "home").main));
  assert.ok(Object.isFrozen(r.inverse) && Object.isFrozen(r.inverse[0]));
  // Values are copied in: changing the caller's object afterwards changes nothing.
  const value = { src: "/a.jpg" };
  const r2 = ok(applyOperations(g, [{ op: "setField", nodeId: "theme", path: ["logo"], value }]));
  value.src = "/evil.jpg";
  assert.deepEqual(r2.ok && data(r2.graph, "theme").logo, { src: "/a.jpg" });
});

test("operations are parsed strictly", () => {
  const g = fixture();
  failsWith(
    applyOperations(g, [{ op: "setField", nodeId: "home", path: ["title"], value: "x", risk: "content" }]),
    "op.invalid",
    /unknown keys are rejected/,
  );
  failsWith(applyOperations(g, [{ op: "eval", nodeId: "home" }]), "op.invalid");
  failsWith(applyOperations(g, [{ op: "setField", nodeId: "home", path: Array(17).fill("a"), value: 1 }]), "op.invalid");
  failsWith(applyOperations(g, [null]), "op.invalid");
});

/* ---------------- limits (T-30) ---------------- */

test("size and depth limits are enforced with fix instructions", () => {
  const g = fixture();
  const many = Array.from({ length: GRAPH_LIMITS.maxOps + 1 }, () => ({ op: "setField", nodeId: "home", path: ["title"], value: "x" }));
  failsWith(applyOperations(g, many), "limit.ops", /Split the change/);

  failsWith(
    applyOperations(g, [{ op: "setField", nodeId: "theme", path: ["blob"], value: "x".repeat(GRAPH_LIMITS.maxNodeBytes) }]),
    "limit.node_size",
    /Move large content/,
  );
  const almost = "é".repeat(GRAPH_LIMITS.maxNodeBytes / 2 - 100); // 2 bytes each in UTF-8
  ok(applyOperations(g, [{ op: "setField", nodeId: "theme", path: ["blob"], value: almost }]));
  failsWith(applyOperations(g, [{ op: "setField", nodeId: "theme", path: ["blob"], value: almost + "é".repeat(200) }]), "limit.node_size");

  let deep: Json = 1;
  for (let i = 0; i <= GRAPH_LIMITS.maxJsonDepth; i++) deep = { d: deep };
  failsWith(applyOperations(g, [{ op: "setField", nodeId: "theme", path: ["deep"], value: deep }]), "limit.json_depth", /Flatten it/);

  let chain = inst(`n${GRAPH_LIMITS.maxTreeDepth}`);
  for (let i = GRAPH_LIMITS.maxTreeDepth - 1; i >= 1; i--) chain = inst(`n${i}`, { c: [chain] });
  const page = (root: Instance) =>
    applyOperations(g, [{ op: "createNode", nodeId: "tall", type: "page", data: { slots: { main: [j(root)] } } }]);
  ok(page(chain));
  failsWith(page(inst("n0", { c: [chain] })), "limit.tree_depth", /Flatten the tree/);

  const wide = Array.from({ length: GRAPH_LIMITS.maxInstancesPerNode + 1 }, (_, i) => j(inst(`i${i}`)));
  failsWith(applyOperations(g, [{ op: "createNode", nodeId: "wide", type: "page", data: { slots: { main: wide } } }]), "limit.instances");

  const nodes: Record<string, { type: NodeType; data: JsonObject }> = {};
  for (let i = 0; i < GRAPH_LIMITS.maxNodes; i++) nodes[`f${i}`] = { type: "fact", data: {} };
  const full = graphFrom(nodes);
  assert.ok(full.ok);
  failsWith(
    applyOperations(full.graph, [{ op: "createNode", nodeId: "one-more", type: "fact", data: {} }]),
    "limit.nodes",
    /Remove unused nodes/,
  );
});

test("trees are canonical on creation", () => {
  const g = fixture();
  const page = (slots: unknown) => applyOperations(g, [{ op: "createNode", nodeId: "p", type: "page", data: { slots } }]);
  failsWith(page({}), "tree.noncanonical", /Leave it out/);
  failsWith(page({ main: [] }), "tree.noncanonical", /Leave the slot out/);
  failsWith(page({ main: [inst("a", {})] }), "tree.noncanonical");
  failsWith(page({ main: [inst("a"), inst("a")] }), "instance.duplicate");
  failsWith(page([inst("a")]), "tree.invalid");
  failsWith(page({ main: "nope" }), "tree.invalid");
});

/* ---------------- property test ---------------- */

/** Mulberry32: a small seeded PRNG so a failure reproduces. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test("property: random batches apply atomically, match one-at-a-time application, and invert exactly", () => {
  const SEED = 20261122;
  const ROUNDS = 1200;
  const rand = rng(SEED);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const int = (n: number) => Math.floor(rand() * n);
  let fresh = 0;
  const newId = () => `x${fresh++}`;
  const SLOTS = ["main", "aside", "content"];
  const PROPS = ["text", "href", "size", "tone"];
  const value = (): Json =>
    pick<() => Json>([() => int(100), () => `s${int(9)}`, () => rand() < 0.5, () => null, () => ({ k: int(5) }), () => [int(3), "x"]])();

  const instancesOf = (g: Graph, nodeId: string): Instance[] => {
    const out: Instance[] = [];
    const visit = (slots?: Record<string, Instance[]>) =>
      Object.values(slots ?? {}).forEach((list) =>
        list.forEach((i) => {
          out.push(i);
          visit(i.slots);
        }),
      );
    visit(slotsOf(g, nodeId));
    return out;
  };
  const randomOp = (g: Graph): Operation => {
    const ids = [...g.keys()];
    const pages = ids.filter((id) => g.get(id)?.type === "page");
    const node = pages.length ? pick(pages) : "home";
    const insts = g.has(node) ? instancesOf(g, node) : [];
    const someInst = () => (insts.length && rand() < 0.9 ? pick(insts).id : "ghost");
    const target = () => (insts.length && rand() < 0.6 ? pick(insts).id : null);
    switch (int(10)) {
      case 0:
        return {
          op: "createNode",
          nodeId: rand() < 0.9 ? newId() : pick(ids),
          type: pick<NodeType>(["page", "fact", "theme"]),
          data: { title: `t${int(9)}` },
        };
      case 1:
        return { op: "deleteNode", nodeId: rand() < 0.9 && ids.length ? pick(ids) : "ghost" };
      case 2:
      case 3: {
        const path = pick<(string | number)[]>([
          ["title"],
          ["meta"],
          ["meta", "k"],
          ["list"],
          ["list", int(3)],
          ["seo", "description"],
          [],
        ]);
        return {
          op: "setField",
          nodeId: ids.length ? pick(ids) : "home",
          path,
          value: path.length === 0 ? { title: "replaced" } : value(),
        };
      }
      case 4:
      case 5:
        return {
          op: "addInstance",
          nodeId: node,
          parentId: target(),
          slot: pick(SLOTS),
          index: int(3),
          instance: inst(rand() < 0.95 ? newId() : someInst()),
        };
      case 6:
        return { op: "removeInstance", nodeId: node, instanceId: someInst() };
      case 7:
      case 8:
        return { op: "moveInstance", nodeId: node, instanceId: someInst(), parentId: target(), slot: pick(SLOTS), index: int(3) };
      default:
        return { op: "setProp", nodeId: node, instanceId: someInst(), prop: pick(PROPS), value: value() };
    }
  };

  const appliedByKind = new Map<string, number>();
  for (let round = 0; round < ROUNDS; round++) {
    const where = `seed ${SEED} round ${round}`;
    const start = fixture();
    const startSnapshot = snapshot(start);
    // Build a batch one operation at a time, keeping the ones that apply.
    let current: Graph = start;
    const batch: Operation[] = [];
    for (let k = 0; k < 1 + int(15); k++) {
      const op = randomOp(current);
      const step = applyOperations(current, [op]);
      if (step.ok) {
        current = step.graph;
        batch.push(op);
      }
    }
    for (const op of batch) appliedByKind.set(op.op, (appliedByKind.get(op.op) ?? 0) + 1);
    const whole = applyOperations(start, batch);
    assert.ok(whole.ok, `${where}: a batch of individually valid ops failed: ${whole.ok ? "" : whole.finding.message}`);
    assert.ok(sameGraph(whole.graph, current), `${where}: the batch differs from applying its ops one at a time`);
    const back = applyOperations(whole.graph, whole.inverse);
    assert.ok(back.ok && sameGraph(back.graph, start), `${where}: the inverse did not restore the start: ${JSON.stringify(batch)}`);
    assert.equal(snapshot(start), startSnapshot, `${where}: the input was mutated`);

    // An invalid operation anywhere makes the whole batch apply nothing.
    const poisoned = [...batch];
    poisoned.splice(int(poisoned.length + 1), 0, { op: "removeInstance", nodeId: "home", instanceId: "never-there" });
    assert.equal(applyOperations(start, poisoned).ok, false, `${where}: a poisoned batch applied`);
    assert.equal(snapshot(start), startSnapshot);
  }
  // Every kind of operation must be exercised, or the property says little.
  for (const kind of ["createNode", "deleteNode", "setField", "addInstance", "removeInstance", "moveInstance", "setProp"]) {
    assert.ok(
      (appliedByKind.get(kind) ?? 0) >= 50,
      `only ${appliedByKind.get(kind) ?? 0} ${kind} operations applied; improve the generator`,
    );
  }
  console.log(`    applied: ${[...appliedByKind].map(([k, n]) => `${k} ${n}`).join(", ")}`);
});

/* ---------------- rebaseOperations ---------------- */

const page = (...ids: string[]) =>
  build({ home: { type: "page", data: ids.length ? { slots: { main: ids.map((id) => j(inst(id))) } } : {} } });
const at = (id: string, index: number): Operation => ({
  op: "addInstance",
  nodeId: "home",
  parentId: null,
  slot: "main",
  index,
  instance: inst(id),
});
const rebased = (base: Graph, current: Graph, ops: Operation[]) => {
  const r = rebaseOperations(base, current, ops);
  return r.ok ? r.ops : `${r.finding.code} ${r.finding.instanceId}`;
};

test("rebaseOperations keeps an index beside the neighbours it was chosen between", () => {
  const abc = page("a", "b", "c");
  assert.deepEqual(rebased(abc, abc, [at("n", 1)]), [at("n", 1)], "nothing changed");
  assert.deepEqual(rebased(abc, page("b", "c"), [at("n", 2)]), [at("n", 1)], "something before it is gone");
  assert.deepEqual(rebased(abc, page("x", "a", "b", "c"), [at("n", 1)]), [at("n", 2)], "something was added before it");
  assert.deepEqual(rebased(abc, page("a", "c"), [at("n", 1)]), [at("n", 1)], "one neighbour is gone, the next one stands in");
  assert.deepEqual(rebased(abc, page("a", "b", "c", "x"), [at("n", 0)]), [at("n", 0)]);
  assert.deepEqual(rebased(abc, page(), [at("n", 3)]), [at("n", 0)], "an empty list has one place");
});

test("rebaseOperations refuses a place that is no longer clear", () => {
  const abc = page("a", "b", "c");
  assert.equal(rebased(abc, page("a", "x", "b", "c"), [at("n", 1)]), "conflict n", "something else is there now");
  assert.equal(rebased(abc, page("a", "b", "c", "x"), [at("n", 3)]), "conflict n", "the end moved");
  assert.equal(rebased(abc, page("c", "b", "a"), [at("n", 1)]), "conflict n", "the neighbours changed places");
  assert.equal(rebased(abc, page("x"), [at("n", 1)]), "conflict n", "no neighbour is left");
});

test("rebaseOperations follows a change's own earlier operations", () => {
  const abc = page("a", "b", "c");
  assert.deepEqual(rebased(abc, page("b", "c"), [at("n", 3), at("m", 4)]), [at("n", 2), at("m", 3)]);
  const move: Operation = { op: "moveInstance", nodeId: "home", instanceId: "c", parentId: null, slot: "main", index: 1 };
  assert.deepEqual(rebased(abc, page("b", "c"), [move]), [{ ...move, index: 0 }], "a move's own old place does not count");
});

test("rebaseOperations refuses a removal when anything inside changed, and passes on what no longer applies", () => {
  const remove = (instanceId: string): Operation => ({ op: "removeInstance", nodeId: "home", instanceId });
  const base = fixture();
  const after = (...ops: Operation[]) => ok(applyOperations(base, ops)).graph;
  const text: Operation = { op: "setProp", nodeId: "home", instanceId: "headline", prop: "text", value: "New" };
  assert.equal(rebased(base, after(text), [remove("hero")]), "conflict hero");
  assert.deepEqual(rebased(base, after(remove("cta")), [remove("hero")]), [remove("hero")]);
  assert.deepEqual(
    rebased(base, after(remove("hero")), [remove("hero"), at("n", 0)]),
    [remove("hero"), at("n", 0)],
    "validation refuses it",
  );
  assert.deepEqual(rebased(base, after({ op: "deleteNode", nodeId: "home" }), [text]), [text]);
});

test("rebaseOperations lets a removal through when all that happened inside was another removal", () => {
  const remove = (instanceId: string): Operation => ({ op: "removeInstance", nodeId: "home", instanceId });
  const move = (instanceId: string, parentId: string | null, index: number): Operation => ({
    op: "moveInstance",
    nodeId: "home",
    instanceId,
    parentId,
    slot: parentId ? "children" : "main",
    index,
  });
  const box = (id: string, ...children: Instance[]) => inst(id, children.length ? { children } : undefined);
  const main = [box("s", box("a", box("deep")), box("b"), box("c")), box("t")];
  const base = build({ home: { type: "page", data: { slots: { main: j(main) } } } });
  const after = (...ops: Operation[]) => ok(applyOperations(base, ops)).graph;
  const s = [remove("s")];
  assert.deepEqual(rebased(base, after(remove("b")), s), s, "one of several");
  assert.deepEqual(rebased(base, after(remove("a")), s), s, "with what was nested in it");
  assert.deepEqual(rebased(base, after(remove("a"), remove("b"), remove("c")), s), s, "all of it");
  assert.equal(rebased(base, after(remove("b"), move("c", "s", 0)), s), "conflict s", "the rest was reordered");
  assert.equal(rebased(base, after(remove("b"), { ...at("n", 0), parentId: "s", slot: "children" } as Operation), s), "conflict s");
  assert.equal(rebased(base, after(move("b", null, 0)), s), "conflict s", "moved out, not removed");
  assert.equal(rebased(base, after(move("deep", null, 0), remove("a")), s), "conflict s", "moved out of what was then removed");
});

console.log(`\n${passed} tests passed`);
