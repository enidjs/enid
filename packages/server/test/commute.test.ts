/**
 * Property: two changes made on one version that are published in both orders give the same site,
 * and a conflict in one order is never a publish in the other (SPEC §5.4; threat T-04).
 *
 * One order alone may refuse a change as invalid, never as a conflict: a change that passes a
 * component through a parent on its way somewhere else no longer applies once that parent is
 * removed, though the removal applies after it. Nothing is lost; the refused change says why.
 *
 * Cases come from a seed, so a failure repeats: the message names it.
 *   ENID_COMMUTE_CASES   how many cases (default 400)
 *   ENID_COMMUTE_SEED    the first seed (default 1)
 * Run: tsx test/commute.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  applyOperations,
  createRegistry,
  defineComponent,
  jsonEqual,
  type Graph,
  type Instance,
  type Json,
  type Operation,
} from "@enidjs/core";
import { changeSetService } from "../src/index";
import { Directory, MemoryStore } from "./memory";

const CASES = Number(process.env.ENID_COMMUTE_CASES ?? 400);
const FIRST = Number(process.env.ENID_COMMUTE_SEED ?? 1);
const P = "site";
const registry = createRegistry([
  defineComponent({
    id: "box",
    version: 1,
    props: z.object({ label: z.string().optional(), tone: z.string().optional() }),
    slots: ["x", "y"],
    render: () => null,
  }),
]);
const dir = new Directory();
const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["pages.write", "publish"], stepUp: true });

/** mulberry32: small, seeded, and the same everywhere. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, pick: <T>(list: readonly T[]): T => list[below(list.length)] as T, chance: (p: number) => next() < p };
}
type Random = ReturnType<typeof random>;

type Slots = Record<string, Instance[]>;
const PAGES = ["home", "about"];
const slotsOf = (g: Graph, page: string) => (g.get(page)?.data as { slots?: Slots } | undefined)?.slots;
/** Every instance of a page, outermost first. */
function instances(slots: Slots | undefined): Instance[] {
  return Object.values(slots ?? {}).flatMap((list) => list.flatMap((i) => [i, ...instances(i.slots as Slots | undefined)]));
}
function tree(r: Random, name: () => string, depth: number): Instance {
  const slots: Slots = {};
  if (depth < 3)
    for (const s of ["x", "y"]) if (r.chance(0.4)) slots[s] = Array.from({ length: 1 + r.below(3) }, () => tree(r, name, depth + 1));
  return { id: name(), component: "box@1", props: { label: "base" }, ...(Object.keys(slots).length ? { slots } : {}) };
}

/** One operation that applies to g, or null when the dice name an impossible one. */
function operation(r: Random, g: Graph, name: () => string): Operation | null {
  const page = r.pick(PAGES);
  if (r.chance(0.02))
    return g.has(page) ? { op: "deleteNode", nodeId: page } : { op: "createNode", nodeId: page, type: "page", data: { title: name() } };
  if (!g.has(page)) return null;
  if (r.chance(0.12))
    return {
      op: "setField",
      nodeId: page,
      path: r.pick([["title"], ["seo"], ["seo", "title"]]),
      value: r.pick([name(), { title: name() }]),
    };
  const all = instances(slotsOf(g, page));
  const any = all.length ? r.pick(all) : null;
  const place = () => {
    const parent = r.chance(0.5) || !all.length ? null : r.pick(all);
    const slot = parent ? r.pick(["x", "y"]) : "main";
    const list = (parent ? (parent.slots as Slots | undefined) : slotsOf(g, page))?.[slot] ?? [];
    return { parentId: parent?.id ?? null, slot, length: list.length, holds: (id: string) => list.some((i) => i.id === id) };
  };
  const roll = r.below(10);
  if (roll < 3) {
    const at = place();
    return {
      op: "addInstance",
      nodeId: page,
      parentId: at.parentId,
      slot: at.slot,
      index: r.below(at.length + 1),
      instance: tree(r, name, 2),
    };
  }
  if (!any) return null;
  if (roll < 5) return { op: "removeInstance", nodeId: page, instanceId: any.id };
  if (roll < 8) {
    const at = place();
    const length = at.length - (at.holds(any.id) ? 1 : 0);
    return { op: "moveInstance", nodeId: page, instanceId: any.id, parentId: at.parentId, slot: at.slot, index: r.below(length + 1) };
  }
  return { op: "setProp", nodeId: page, instanceId: any.id, prop: r.pick(["label", "tone"]), value: name() };
}
/** One to three operations that apply in turn. */
function change(r: Random, base: Graph, name: () => string): Operation[] {
  const ops: Operation[] = [];
  let g = base;
  for (let want = 1 + r.below(3), tries = 0; ops.length < want && tries < 40; tries++) {
    const op = operation(r, g, name);
    if (!op) continue;
    const next = applyOperations(g, [op]);
    if (!next.ok) continue; // a cycle, or seo that is not an object
    ops.push(op);
    g = next.graph;
  }
  return ops;
}

/** A site with the base, and both changes proposed on it, published in the order given. */
async function publishInOrder(seedOps: Operation[], first: Operation[], second: Operation[]) {
  const store = new MemoryStore();
  await store.bootstrap(P);
  const svc = changeSetService({ storage: store, changeSets: store, control: store, policy: dir, registry });
  const propose = async (ops: Operation[]) => {
    const r = await svc.propose({ projectId: P, intent: "test", ops }, owner);
    return r.status === "approved" ? r.id : null;
  };
  const base = await propose(seedOps);
  assert.ok(base);
  assert.equal((await svc.publish(P, base, "production")).status, "published");
  const [a, b] = [await propose(first), await propose(second)];
  if (!a || !b) return null; // not a valid change on its own (a field the page rules refuse)
  assert.equal((await svc.publish(P, a, "production")).status, "published");
  return { second: (await svc.publish(P, b, "production")).status, graph: store.live(P) };
}
const sameSite = (x: Graph, y: Graph) => x.size === y.size && [...x].every(([id, n]) => jsonEqual(n.data as Json, y.get(id)?.data as Json));

let both = 0;
let refused = 0;
let onlyOne = 0;
let skipped = 0;
for (let seed = FIRST; seed < FIRST + CASES; seed++) {
  const r = random(seed);
  let n = 0;
  const named = (prefix: string) => () => `${prefix}${++n}`;
  const seedOps = PAGES.map((nodeId): Operation => ({
    op: "createNode",
    nodeId,
    type: "page",
    data: { title: nodeId, slots: { main: Array.from({ length: 2 + r.below(3) }, () => tree(r, named("s"), 1)) } } as never,
  }));
  const base = applyOperations(new Map(), seedOps);
  assert.ok(base.ok);
  const a = change(r, base.graph, named("a"));
  const b = change(r, base.graph, named("b"));
  if (!a.length || !b.length) {
    skipped++;
    continue;
  }
  const ab = await publishInOrder(seedOps, a, b);
  const ba = await publishInOrder(seedOps, b, a);
  if (!ab || !ba) {
    skipped++;
    continue;
  }
  const told = `seed ${seed} (ENID_COMMUTE_SEED=${seed} ENID_COMMUTE_CASES=1)\nA ${JSON.stringify(a)}\nB ${JSON.stringify(b)}\nA then B: ${ab.second}; B then A: ${ba.second}`;
  const outcomes = [ab.second, ba.second];
  if (outcomes.some((o) => o !== "published")) {
    const oneOnly = outcomes.includes("published");
    assert.ok(!oneOnly || outcomes.includes("invalid"), `a conflict in one order is a publish in the other: ${told}`);
    if (oneOnly) onlyOne++;
    else refused++;
    continue;
  }
  both++;
  assert.ok(
    sameSite(ab.graph, ba.graph),
    `the order decides the site: ${told}\n${JSON.stringify([...ab.graph])}\n${JSON.stringify([...ba.graph])}`,
  );
}
// The dice must reach both answers, or this proves nothing.
if (CASES >= 100)
  assert.ok(both > CASES / 10 && refused > CASES / 10, `${both} published both, ${refused} refused one, ${skipped} skipped`);
console.log(
  `ok  ${CASES} pairs of changes from seed ${FIRST}: ${both} published both, the same site in either order; ${refused} refused the second in both orders; ${onlyOne} no longer applied in one order; ${skipped} skipped`,
);
