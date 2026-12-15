/**
 * The BackendOperationStore in the PostgreSQL adapter (B1-5; 0027), as the application role: an
 * operation is recorded once and read back with its steps; a step out of order or into a taken
 * slot is refused (false), so of many workers starting one write at once exactly one does; the
 * list pages newest first and filters by status; an allowance's day is counted under a lock, so
 * many calls at once never take more uses than it has, and it ends after a failed operation; and
 * another organization reads none of it.
 * Security-critical: never weaken a case here to make a change pass.
 * Needs real PostgreSQL: ENID_TEST_DB=postgres tsx test/backend-store.test.ts (see harness.mjs)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { utcDayStart, type NewBackendOperation } from "@enidjs/core";
import { connectAsApp, migrate, postgresAdapter } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
if (db.engine !== "postgres") throw new Error("backend-store.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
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

const A = (await first<{ id: string }>(`insert into orgs (name) values ('Backend A') returning id`)).id;
const B = (await first<{ id: string }>(`insert into orgs (name) values ('Backend B') returning id`)).id;
const pA = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'be-a', 'A') returning id`, [A])).id;
const storage = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 8 });
const store = postgresAdapter(storage, A);
const storeB = postgresAdapter(storage, B);

const AGENT = "agent:site-manager";
const op = (extra: Partial<NewBackendOperation> = {}): NewBackendOperation => ({
  id: randomUUID(),
  projectId: pA,
  connector: "billing",
  operation: "sendReminder",
  kind: "write",
  input: { id: "inv_42", template: "gentle" },
  says: "Send a gentle reminder for invoice inv_42",
  sealed: null,
  actor: { type: "agent", id: AGENT },
  runId: "run-1",
  tainted: false,
  idempotencyKey: "reminder:inv_42:1",
  viaAllowance: false,
  createdAt: new Date().toISOString(),
  ...extra,
});
const step = (operationId: string, s: "approved" | "rejected" | "started" | "succeeded" | "failed" | "uncertain", by = "user:owner") => ({
  operationId,
  step: s,
  by,
  reason: null,
  status: null,
  at: new Date().toISOString(),
});

/* ---------- recorded once, read with its steps ---------- */
const a = op();
assert.equal(await store.insertBackendOperation(a), true);
await assert.rejects(store.insertBackendOperation(a), /duplicate|unique/, "the same id is not recorded twice");
let got = await store.getBackendOperation(pA, a.id);
assert.equal(got?.status, "pending");
assert.deepEqual(got?.input, a.input);
assert.equal(got?.says, a.says);
assert.deepEqual(got?.actor, a.actor);
assert.equal(got?.idempotencyKey, a.idempotencyKey);
assert.equal(await store.appendBackendStep(pA, step(a.id, "started", "system:connector")), false, "not approved: does not start");
assert.equal(await store.appendBackendStep(pA, step(a.id, "approved")), true);
assert.equal(await store.appendBackendStep(pA, step(a.id, "rejected")), false, "already decided");
assert.equal(await store.appendBackendStep(pA, step(a.id, "succeeded", "system:connector")), false, "not started: does not end");
got = await store.getBackendOperation(pA, a.id);
assert.equal(got?.status, "approved");
assert.deepEqual(got?.steps.map((s) => [s.step, s.by]), [["approved", "user:owner"]]);
assert.equal(await store.getBackendOperation(pA, randomUUID()), null);
assert.equal(await store.getBackendOperation(pA, "not-a-uuid"), null);
ok("an operation is recorded once, and its steps come in order, one per slot");

/* ---------- exactly one of many workers starts it ---------- */
const starts = await Promise.all(Array.from({ length: 8 }, () => store.appendBackendStep(pA, step(a.id, "started", "system:connector"))));
assert.equal(starts.filter(Boolean).length, 1, "the write is sent at most once");
const ends = await Promise.all(
  (["succeeded", "failed", "uncertain"] as const).map((s) => store.appendBackendStep(pA, { ...step(a.id, s, "system:connector"), status: 200 })),
);
assert.equal(ends.filter(Boolean).length, 1, "and ends once");
assert.ok(["succeeded", "failed", "uncertain"].includes((await store.getBackendOperation(pA, a.id))?.status ?? ""));
ok("of eight workers starting one write at once, exactly one does, and it ends once");

/* ---------- list: newest first, by status, a page at a time ---------- */
const ids: string[] = [];
for (let i = 0; i < 5; i++) {
  const o = op({ input: { id: `inv_${i}`, template: "gentle" }, says: `Send a gentle reminder for invoice inv_${i}` });
  await store.insertBackendOperation(o);
  ids.push(o.id);
}
await store.appendBackendStep(pA, step(ids[0] as string, "rejected"));
const pending = await store.listBackendOperations(pA, { status: "pending", limit: 2 });
assert.deepEqual(
  pending.items.map((o) => o.id),
  [ids[4], ids[3]],
);
assert.ok(pending.next);
const page2 = await store.listBackendOperations(pA, { status: "pending", limit: 2, cursor: pending.next });
assert.deepEqual(
  page2.items.map((o) => o.id),
  [ids[2], ids[1]],
);
assert.equal(page2.next, null, "the rejected one and the finished one are not pending: no third page");
assert.deepEqual(
  (await store.listBackendOperations(pA, { status: "rejected" })).items.map((o) => o.id),
  [ids[0]],
);
await assert.rejects(store.listBackendOperations(pA, { cursor: "zz" }), /cursor/);
ok("the list is newest first, filtered by status, a page at a time");

/* ---------- an allowance's day, under a lock ---------- */
const since = new Date(Date.now() - 60_000).toISOString();
const check = { perDay: 3, since, dayStart: utcDayStart(new Date()) };
const viaAllowance = () => op({ viaAllowance: true, operation: "noteInvoice" });
const tries = await Promise.all(Array.from({ length: 10 }, () => store.insertBackendOperation(viaAllowance(), check)));
assert.equal(tries.filter(Boolean).length, 3, "ten calls at once take exactly the three uses");
let use = await store.allowanceUse(pA, AGENT, "billing", "noteInvoice", since, check.dayStart);
assert.deepEqual(use, { usedToday: 3, ended: false });
// Uses before the grant do not count: granting it again starts afresh.
const later = new Date(Date.now() + 1).toISOString();
use = await store.allowanceUse(pA, AGENT, "billing", "noteInvoice", later, check.dayStart);
assert.equal(use.usedToday, 0);
await assert.rejects(store.insertBackendOperation(viaAllowance()), /allowance's check/);
await assert.rejects(store.insertBackendOperation(op(), check), /allowance approves/);
// A failed operation since the grant ends it.
const failing = op({ operation: "chargeCard" });
await store.insertBackendOperation(failing);
await store.appendBackendStep(pA, step(failing.id, "approved", "caller"));
await store.appendBackendStep(pA, step(failing.id, "started", "system:connector"));
await store.appendBackendStep(pA, { ...step(failing.id, "failed", "system:connector"), reason: "http_error", status: 502 });
use = await store.allowanceUse(pA, AGENT, "billing", "chargeCard", since, check.dayStart);
assert.equal(use.ended, true);
assert.equal(
  await store.insertBackendOperation(op({ viaAllowance: true, operation: "chargeCard" }), { ...check, perDay: 100 }),
  false,
  "an ended allowance approves nothing",
);
ok("an allowance takes no more uses a day than it has, even at once, and ends after a failure");

/* ---------- another organization ---------- */
assert.equal(await storeB.getBackendOperation(pA, a.id), null);
assert.deepEqual((await storeB.listBackendOperations(pA)).items, []);
assert.equal(await storeB.appendBackendStep(pA, step(ids[1] as string, "approved", "user:intruder")), false);
assert.equal((await store.getBackendOperation(pA, ids[1] as string))?.status, "pending", "B's approval did not land");
await assert.rejects(storeB.insertBackendOperation(op()), /foreign key|violates|row-level/);
ok("another organization reads, decides and records none of it");

await storage.close?.();
await db.close();
console.log(`\n${passed} tests passed`);
