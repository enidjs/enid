/**
 * Tests for the graph diff (BUILD_PLAN M2-1: enid push, enid graph diff).
 * Run: npx tsx src/diff.test.ts
 */
import assert from "node:assert/strict";
import type { Instance, Operation } from "./contracts";
import { diffGraphs, normalizeData } from "./diff";
import { applyOperations, graphFrom, jsonEqual, type Graph, type JsonObject } from "./graph";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const g = (nodes: Record<string, { type: "page" | "route" | "fact" | "component"; data: JsonObject }>): Graph => {
  const r = graphFrom(nodes);
  if (!r.ok) throw new Error(r.finding.message);
  return r.graph;
};
const inst = (id: string, props: Record<string, unknown> = {}, slots?: Record<string, Instance[]>, component = "box@1"): Instance =>
  slots ? { id, component, props, slots } : { id, component, props };
const page = (main: Instance[], extra: JsonObject = {}) => ({
  type: "page" as const,
  data: { ...extra, slots: { main } } as unknown as JsonObject,
});
/** The diff, checked independently: applying it to base gives next. */
const roundTrip = (base: Graph, next: Graph): Operation[] => {
  const ops = diffGraphs(base, next);
  const r = applyOperations(base, ops);
  assert.ok(r.ok, r.ok ? "" : r.finding.message);
  for (const id of new Set([...base.keys(), ...next.keys()])) {
    const got = r.graph.get(id);
    const want = next.get(id);
    assert.equal(got?.type, want?.type, id);
    if (got && want) assert.ok(jsonEqual(normalizeData(got.data, true), normalizeData(want.data, true)), `node ${id} differs`);
  }
  return ops;
};
const kinds = (ops: Operation[]) => ops.map((o) => o.op);

test("no change, no operations", () => {
  const a = g({ home: page([inst("a", { t: 1 })]), "route:/": { type: "route", data: { page: "home" } } });
  assert.deepEqual(diffGraphs(a, a), []);
});

test("created, deleted, and retyped nodes", () => {
  const base = g({ old: { type: "fact", data: { v: 1 } }, flip: { type: "fact", data: {} } });
  const next = g({ fresh: { type: "fact", data: { v: 2 } }, flip: page([inst("a")]) });
  const ops = roundTrip(base, next);
  assert.deepEqual(kinds(ops), ["deleteNode", "createNode", "createNode", "deleteNode"]);
  assert.deepEqual(ops[3], { op: "deleteNode", nodeId: "old" }, "deletes come last");
});

test("fields: changed and added fields use setField per field; a removed field replaces the data but not the tree", () => {
  const base = g({ home: page([inst("a")], { title: "Old", description: "x" }), f: { type: "fact", data: { a: 1, b: 2 } } });
  const changed = g({
    home: page([inst("a")], { title: "New", description: "x", robots: "noindex" }),
    f: { type: "fact", data: { a: 1, b: 3 } },
  });
  assert.deepEqual(roundTrip(base, changed), [
    { op: "setField", nodeId: "f", path: ["b"], value: 3 },
    { op: "setField", nodeId: "home", path: ["title"], value: "New" },
    { op: "setField", nodeId: "home", path: ["robots"], value: "noindex" },
  ]);
  const removed = g({ home: page([inst("a", { x: 1 })], { title: "Old" }), f: { type: "fact", data: { a: 1 } } });
  const ops = roundTrip(base, removed);
  assert.deepEqual(kinds(ops), ["setField", "setField", "setProp"]);
  assert.deepEqual((ops[1] as { path: unknown }).path, [], "the page's data is replaced, its tree left alone");
});

test("instances: setProp, add, remove, move, reorder, reparent, and changes that need a re-add", () => {
  const base = g({
    home: page([
      inst("hero", { title: "Hi" }, { children: [inst("h1", { t: "a" }), inst("img", { src: "/a" })] }),
      inst("cta", { label: "Go" }),
      inst("old"),
    ]),
  });
  const next = g({
    home: page([
      inst("cta", { label: "Start" }),
      inst("hero", { title: "Hi" }, { children: [inst("img", { src: "/a" }), inst("new", { t: 1 }), inst("h1", { t: "a" })] }),
      inst("wrap", {}, { children: [inst("deep", { x: 1 })] }),
    ]),
  });
  const ops = roundTrip(base, next);
  assert.ok(
    ops.every((o) => o.op !== "setField" && o.op !== "createNode"),
    "only instance operations touch the tree",
  );
  assert.deepEqual(
    ops.filter((o) => o.op === "removeInstance").map((o) => (o as { instanceId: string }).instanceId),
    ["old"],
  );
  assert.deepEqual(
    ops.filter((o) => o.op === "setProp"),
    [{ op: "setProp", nodeId: "home", instanceId: "cta", prop: "label", value: "Start" }],
  );
  // A removed prop, or a new component, re-adds the instance; its kept children survive the move.
  const swapped = g({
    home: page([
      inst("hero", {}, { children: [inst("h1", { t: "a" }), inst("img", { src: "/a" })] }, "section@1"),
      inst("cta", {}),
      inst("old"),
    ]),
  });
  const re = roundTrip(base, swapped);
  assert.ok(re.some((o) => o.op === "removeInstance" && o.instanceId === "hero"));
  assert.ok(re.some((o) => o.op === "addInstance" && o.instance.id === "hero" && o.instance.component === "section@1"));
  assert.ok(!re.some((o) => o.op === "removeInstance" && o.instanceId === "h1"), "children are moved, not re-created");
});

test("swapping a parent and child, and emptying or creating whole trees", () => {
  const base = g({ home: page([inst("p", {}, { c: [inst("q", {}, { c: [inst("r")] })] })]) });
  const next = g({ home: page([inst("q", {}, { c: [inst("p", {}, { c: [inst("r")] })] })]) });
  roundTrip(base, next);
  roundTrip(base, g({ home: { type: "page", data: {} } }));
  roundTrip(g({ home: { type: "page", data: {} } }), base);
});

test("property: random edits to random trees always round-trip", () => {
  let seed = 42;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  let nextId = 0;
  const randomTree = (depth: number): Instance[] =>
    Array.from({ length: rand(4) }, () => {
      const id = `i${nextId++}`;
      const props: Record<string, unknown> = rand(2) ? { v: rand(3) } : {};
      const children = depth > 0 && rand(2) ? randomTree(depth - 1) : [];
      return children.length ? inst(id, props, { [rand(2) ? "a" : "b"]: children }, rand(5) ? "box@1" : "card@1") : inst(id, props);
    });
  const all = (list: Instance[]): Instance[] => list.flatMap((i) => [i, ...Object.values(i.slots ?? {}).flatMap(all)]);
  /** A random edit: shuffle, drop, reparent, change props, add. */
  const mutate = (list: Instance[]): Instance[] => {
    const nodes = all(structuredClone(list)).map((i) => ({ id: i.id, component: i.component, props: i.props }) as Instance);
    const keep = nodes
      .filter(() => rand(6) !== 0)
      .map((i) => {
        const r = rand(5);
        if (r === 0) return { ...i, props: { ...i.props, v: rand(9) } };
        if (r === 1) return { ...i, props: {} };
        if (r === 2) return { ...i, component: "card@1" };
        return i;
      });
    for (let k = rand(3); k > 0; k--) keep.push(inst(`n${nextId++}`, { v: rand(3) }));
    // Rebuild a random forest from the survivors, in a random order.
    const roots: Instance[] = [];
    const placed: Instance[] = [];
    for (const i of keep.sort(() => rand(3) - 1)) {
      const parent = placed.length && rand(2) ? placed[rand(placed.length)] : undefined;
      if (parent) {
        const slot = rand(2) ? "a" : "b";
        parent.slots = { ...(parent.slots ?? {}), [slot]: [...(parent.slots?.[slot] ?? []), i] };
      } else roots.push(i);
      placed.push(i);
    }
    return roots;
  };
  for (let run = 0; run < 300; run++) {
    const before = randomTree(3);
    const after = mutate(before);
    const asPage = (list: Instance[]) => (list.length ? page(list) : { type: "page" as const, data: {} });
    roundTrip(g({ home: asPage(before) }), g({ home: asPage(after) }));
  }
});

console.log(`\n${passed} tests passed`);
