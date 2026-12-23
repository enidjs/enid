/**
 * The RunStore in the PostgreSQL adapter (BUILD_PLAN M4-2; 0016), as the application role: one run
 * per idempotency key; at most maxConcurrency live leases per agent, under racing runners; an
 * expired lease frees its place; a checkpoint round-trips verbatim and is refused over 1 MiB; only
 * the lease holder checkpoints or finishes; taint is one-way and read as stored; another
 * organization sees none of it.
 * Security-critical: never weaken a case here to make a change pass.
 * Needs real PostgreSQL: ENID_TEST_DB=postgres tsx test/runs.test.ts (see harness.mjs)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connectAsApp, migrate, postgresAdapter } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
if (db.engine !== "postgres") throw new Error("runs.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
console.log(`# engine: ${db.label}`);

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const first = async <R>(sql: string, params: unknown[] = []) => {
  const [row] = (await db.query(sql, params)).rows as R[];
  assert.ok(row, `no row from: ${sql}`);
  return row;
};
await migrate({
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, p: readonly unknown[] = []) => (await db.query(sql, [...p])).rows as R[],
});

const A = (await first<{ id: string }>(`insert into orgs (name) values ('Runs A') returning id`)).id;
const B = (await first<{ id: string }>(`insert into orgs (name) values ('Runs B') returning id`)).id;
const pA = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'runs-a', 'A') returning id`, [A])).id;
const storage = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 8 });
const store = postgresAdapter(storage, A);
const storeB = postgresAdapter(storage, B);
const key = () => `run-${randomUUID()}`;
const soon = (s = 60) => new Date(Date.now() + s * 1000);

/* ---------- one run per key ---------- */
const k = key();
const r1 = await store.createRun(pA, { agentNode: "agent:copy", trigger: { type: "manual" }, idempotencyKey: k });
const again = await store.createRun(pA, { agentNode: "agent:copy", trigger: { type: "manual" }, idempotencyKey: k });
assert.deepEqual([r1.created, again.created, again.id], [true, false, r1.id]);
const got = await store.getRun(pA, r1.id);
assert.equal(got?.status, "queued");
assert.equal(got?.tainted, false);
assert.equal(got?.agentNode, "agent:copy");
assert.ok(
  (await store.dueRuns(pA, 10)).some((r) => r.id === r1.id),
  "a queued run is due",
);
await assert.rejects(store.createRun(pA, { agentNode: "not a node!", trigger: {}, idempotencyKey: key() }), /not an agent node id/);
ok("a trigger's idempotency key starts one run; a repeat finds it");

/* ---------- leases: at most maxConcurrency per agent, under a race ---------- */
const racing = await Promise.all(
  Array.from({ length: 10 }, async () => (await store.createRun(pA, { agentNode: "agent:race", trigger: {}, idempotencyKey: key() })).id),
);
const taken = await Promise.all(racing.map((id) => store.acquireLease(pA, id, { holder: randomUUID(), until: soon(), maxConcurrency: 2 })));
assert.equal(taken.filter(Boolean).length, 2, "ten racing runners, two places: exactly two hold a lease");
const other = await store.createRun(pA, { agentNode: "agent:other", trigger: {}, idempotencyKey: key() });
assert.equal(
  await store.acquireLease(pA, other.id, { holder: randomUUID(), until: soon(), maxConcurrency: 2 }),
  true,
  "another agent has its own places",
);
const h1 = randomUUID();
assert.equal(await store.acquireLease(pA, r1.id, { holder: h1, until: soon(), maxConcurrency: 1 }), true);
assert.equal(
  await store.acquireLease(pA, r1.id, { holder: randomUUID(), until: soon(), maxConcurrency: 5 }),
  false,
  "a live lease is its holder's",
);
assert.equal(
  await store.acquireLease(pA, r1.id, { holder: h1, until: soon(120), maxConcurrency: 1 }),
  true,
  "its holder may take it again",
);
// An expired lease frees its place.
const crashed = await store.createRun(pA, { agentNode: "agent:solo", trigger: {}, idempotencyKey: key() });
const waiting = await store.createRun(pA, { agentNode: "agent:solo", trigger: {}, idempotencyKey: key() });
assert.equal(
  await store.acquireLease(pA, crashed.id, { holder: randomUUID(), until: new Date(Date.now() + 300), maxConcurrency: 1 }),
  true,
);
assert.equal(await store.acquireLease(pA, waiting.id, { holder: randomUUID(), until: soon(), maxConcurrency: 1 }), false);
await new Promise((r) => setTimeout(r, 400));
assert.equal(
  await store.acquireLease(pA, waiting.id, { holder: randomUUID(), until: soon(), maxConcurrency: 1 }),
  true,
  "the crashed run's place is free",
);
assert.ok(
  (await store.dueRuns(pA, 100)).some((r) => r.id === crashed.id),
  "a run whose lease expired is due again",
);
// Per agent, across its installs: two installs of one agent share its places.
const instA = await store.createRun(pA, { agentNode: "agent:twin-a", agent: "twin", trigger: {}, idempotencyKey: key() });
const instB = await store.createRun(pA, { agentNode: "agent:twin-b", agent: "twin", trigger: {}, idempotencyKey: key() });
assert.equal(await store.acquireLease(pA, instA.id, { holder: randomUUID(), until: soon(), maxConcurrency: 1 }), true);
assert.equal(
  await store.acquireLease(pA, instB.id, { holder: randomUUID(), until: soon(), maxConcurrency: 1 }),
  false,
  "two installs, one place",
);
assert.equal((await store.getRun(pA, instA.id))?.agent, "twin");
ok("at most maxConcurrency live leases per agent, even racing and across installs; an expired lease frees its place and makes its run due");

/* ---------- a run that could not ask its model waits (R2-4) ---------- */
const held = await store.createRun(pA, { agentNode: "agent:wait", trigger: {}, idempotencyKey: key() });
const hw = randomUUID();
const waitsUntil = (at: Date) => ({ v: 1, turns: [], retry: { why: "outage", count: 1, at: at.toISOString() } });
const isDue = async () => (await store.dueRuns(pA, 200)).some((r) => r.id === held.id);
assert.equal(await store.acquireLease(pA, held.id, { holder: hw, until: soon(), maxConcurrency: 1 }), true);
// Its lease is let go at once, so only the wait keeps it from being due.
await store.checkpointRun(pA, held.id, hw, { checkpoint: waitsUntil(soon(60)), costUsd: 0, until: new Date(Date.now() - 1000) });
assert.equal(await isDue(), false, "not before its time");
assert.equal(await store.acquireLease(pA, held.id, { holder: hw, until: soon(), maxConcurrency: 1 }), true);
await store.checkpointRun(pA, held.id, hw, { checkpoint: waitsUntil(soon(-60)), costUsd: 0.01, until: new Date(Date.now() - 1000) });
assert.equal(await isDue(), true, "due once its time has come");
const since = soon(-3600);
const listed = await store.listRuns(pA, { agentNode: "agent:wait", since, limit: 10 });
assert.deepEqual(
  listed.map((r) => [r.id, r.retry?.why, r.retry?.count, r.costUsd, "checkpoint" in r]),
  [[held.id, "outage", 1, 0.01, false]],
  "listed with its wait, and without its transcript",
);
assert.deepEqual(await store.listRuns(pA, { agentNode: "agent:wait", statuses: ["failed"], since, limit: 10 }), []);
assert.deepEqual(await store.listRuns(pA, { agentNode: "agent:wait", since: soon(60), limit: 10 }), [], "only since the time asked");
assert.equal((await store.listRuns(pA, { since, limit: 2 })).length, 2, "at most the limit");
assert.deepEqual(await storeB.listRuns(pA, { since, limit: 10 }), [], "another organization sees none of it");
ok("a waiting run is due only at its time; the list of runs carries the wait, no transcript, and nothing of another organization");

/* ---------- checkpoints and finishing: only the holder ---------- */
const checkpoint = {
  v: 1,
  turns: [
    { role: "user", text: "Fix the typo." },
    { role: "assistant", raw: [{ type: "text", text: "Done." }] },
  ],
  n: [1, 2.5, null],
};
assert.equal(await store.checkpointRun(pA, r1.id, h1, { checkpoint, costUsd: 0.0123, until: soon() }), true);
assert.deepEqual((await store.getRun(pA, r1.id))?.checkpoint, checkpoint, "round-trips verbatim");
assert.equal((await store.getRun(pA, r1.id))?.costUsd, 0.0123);
assert.equal(await store.checkpointRun(pA, r1.id, randomUUID(), { checkpoint: {}, costUsd: 0, until: soon() }), false, "not the holder");
await assert.rejects(
  store.checkpointRun(pA, r1.id, h1, { checkpoint: { blob: "x".repeat(1024 * 1024) }, costUsd: 0, until: soon() }),
  /at most 1048576 bytes/,
);
assert.equal(await store.finishRun(pA, r1.id, randomUUID(), { status: "succeeded", costUsd: 0.02 }), false, "not the holder");
await assert.rejects(store.finishRun(pA, r1.id, h1, { status: "running", costUsd: 0 }), /not a final status/);
assert.equal(await store.finishRun(pA, r1.id, h1, { status: "max_turns", costUsd: 0.02, error: "ran out of turns" }), true);
const done = await store.getRun(pA, r1.id);
assert.deepEqual([done?.status, done?.leaseUntil, done?.error], ["max_turns", null, "ran out of turns"]);
assert.ok(done?.finishedAt);
assert.equal(
  await store.acquireLease(pA, r1.id, { holder: h1, until: soon(), maxConcurrency: 1 }),
  false,
  "a finished run never runs again",
);
ok("a checkpoint round-trips verbatim and is refused over 1 MiB; only the holder checkpoints or finishes; a finished run is done");

/* ---------- taint: one-way, as stored ---------- */
assert.equal(await store.runTainted(pA, other.id), false);
await store.taintRun(pA, other.id);
await store.taintRun(pA, other.id);
assert.equal(await store.runTainted(pA, other.id), true);
await assert.rejects(db.query(`update runs set tainted = false where id = $1`, [other.id]), /never cleared/);
assert.equal(await store.runTainted(pA, randomUUID()), null, "no such run");
ok("taint is one-way and read as stored");

/* ---------- another organization ---------- */
assert.equal(await storeB.getRun(pA, other.id), null);
assert.equal(await storeB.runTainted(pA, other.id), null);
assert.deepEqual(await storeB.dueRuns(pA, 100), []);
assert.equal(await storeB.acquireLease(pA, waiting.id, { holder: randomUUID(), until: soon(), maxConcurrency: 9 }), false);
await storeB.taintRun(pA, waiting.id);
assert.equal(await store.runTainted(pA, waiting.id), false, "another organization cannot touch a run");
ok("another organization sees, leases, and taints none of another's runs");

console.log(`\n${passed} checks passed`);
await db.close();
