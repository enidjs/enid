/**
 * Live-loop acceptance checks that run in-process (BUILD_PLAN M1-11):
 * A1.6 limits with fix instructions, A1.1 edit-to-live timing, A1.7 no response mixes versions.
 * Run: tsx test/live-loop.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineComponent, GRAPH_LIMITS, type Instance, type Operation } from "@enidjs/core";
import { changeSetService, resolvePublished } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const registry = createRegistry([
  defineComponent({ id: "core.box", version: 1, props: z.object({ tone: z.string().optional() }), slots: ["c"], render: () => null }),
]);
async function world() {
  const store = new MemoryStore();
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["pages.write", "publish"], stepUp: true });
  store.bootstrap(P);
  const svc = changeSetService({ storage: store, changeSets: store, control: store, policy: dir, registry });
  const ship = async (ops: Operation[]) => {
    const r = await svc.propose({ projectId: P, intent: "test", ops }, owner);
    return r.status === "approved" ? svc.publish(P, r.id, "production") : r;
  };
  return { store, svc, owner, ship };
}

await test("A1.6: a change set over the size or depth limits is rejected with a fix instruction", async () => {
  const w = await world();
  const tooMany = Array.from(
    { length: GRAPH_LIMITS.maxOps + 1 },
    (_, i) => ({ op: "createNode", nodeId: `f${i}`, type: "fact", data: {} }) as Operation,
  );
  await assert.rejects(w.svc.propose({ projectId: P, intent: "big", ops: tooMany }, w.owner), /does not match the contract/);
  let deep: Instance = { id: "d0", component: "core.box@1", props: {} };
  for (let i = 1; i <= GRAPH_LIMITS.maxTreeDepth; i++) deep = { id: `d${i}`, component: "core.box@1", props: {}, slots: { c: [deep] } };
  const r = await w.svc.propose(
    { projectId: P, intent: "deep", ops: [{ op: "createNode", nodeId: "p", type: "page", data: { slots: { main: [deep] } } }] },
    w.owner,
  );
  assert.equal(r.status, "invalid");
  assert.equal(r.findings[0]?.code, "limit.tree_depth");
  assert.match(r.findings[0]?.message ?? "", /Flatten the tree/);
});

await test("A1.1: proposal to live, p95 well under 10 seconds (in-process, excluding network and render)", async () => {
  const w = await world();
  await w.ship([{ op: "createNode", nodeId: "home", type: "page", data: { title: "0" } }]);
  const times: number[] = [];
  for (let i = 1; i <= 60; i++) {
    const t = performance.now();
    const r = await w.ship([{ op: "setField", nodeId: "home", path: ["title"], value: String(i) }]);
    assert.equal(r.status, "published");
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)] ?? Infinity;
  console.log(`    p95 ${p95.toFixed(2)} ms over ${times.length} publishes`);
  assert.ok(p95 < 10_000);
});

await test("A1.7: at least 1,000 reads during 40 concurrent publishes never mix two versions", async () => {
  const w = await world();
  // Each version routes "/" to a different page whose title names that version, and retitles the page
  // it replaces. So a mix shows either way round: a newer route names a page the older version lacks,
  // and an older route's page, read from a newer version, has its retired title.
  const version = (n: number): Operation[] =>
    n === 0
      ? [
          { op: "createNode", nodeId: "home-0", type: "page", data: { title: "v0" } },
          { op: "createNode", nodeId: "route:/", type: "route", data: { page: "home-0" } },
        ]
      : [
          { op: "createNode", nodeId: `home-${n}`, type: "page", data: { title: `v${n}` } },
          { op: "setField", nodeId: "route:/", path: ["page"], value: `home-${n}` },
          { op: "setField", nodeId: `home-${n - 1}`, path: ["title"], value: `retired in v${n}` },
        ];
  await w.ship(version(0));
  // Readers and the publisher interleave on the microtask queue, with no timers, so how they overlap
  // does not depend on the runner's speed. Readers keep reading until the publisher has finished
  // (and at least 1,000 reads are in), so reads span every publish. The cap only stops a runaway loop.
  const MIN_READS = 1000;
  const MAX_READS = 100_000;
  let done = false;
  const publishing = (async () => {
    try {
      for (let n = 1; n <= 40; n++) await w.ship(version(n));
    } finally {
      done = true;
    }
  })();
  const reads: NonNullable<Awaited<ReturnType<typeof resolvePublished>>>[] = [];
  let straddled = 0;
  const reader = async () => {
    while ((!done || reads.length < MIN_READS) && reads.length < MAX_READS) {
      const page = await resolvePublished(w.store, P, "production", "/");
      assert.ok(page, "every read resolves /");
      // The read pinned page.version; if production has moved since, a publish landed mid-read.
      if ((await w.store.getPublishedVersion(P, "production")) !== page.version) straddled++;
      reads.push(page);
    }
  };
  await Promise.all([publishing, ...Array.from({ length: 8 }, reader)]);
  assert.ok(reads.length >= MIN_READS && reads.length < MAX_READS, `read count ${reads.length} is within bounds`);
  for (const page of reads) {
    assert.equal(page.page.title, `v${page.pageId.slice("home-".length)}`, "the route and the page came from the same version");
  }
  const seen = new Set(reads.map((r) => r.pageId));
  console.log(`    ${reads.length} reads saw ${seen.size} different versions, ${straddled} straddled a publish, none mixed`);
  assert.ok(seen.size > 1, "reads overlapped publishes");
  assert.ok(straddled > 0, "some reads were in flight while a publish landed");
});

console.log(`\n${passed} tests passed`);
