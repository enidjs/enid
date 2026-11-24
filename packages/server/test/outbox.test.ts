/**
 * The outbox worker (BUILD_PLAN M3-3; acceptance A3.5; invariant I6): delivery, retries with
 * backoff, dead-lettering, a stopped worker's jobs taken over without loss or a second record.
 * Run: tsx test/outbox.test.ts
 * (The same takeover against PostgreSQL, with a real killed process: packages/postgres/test/outbox.test.ts.)
 */
import assert from "node:assert/strict";
import type { NewRecord } from "@enidjs/core";
import { backoffMs, ephemeralKeys, outboxWorker, recordContext, seal, type Delivery, type DeliveryHandler } from "../src/index";
import { MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const keys = await ephemeralKeys();

async function world() {
  const store = new MemoryStore();
  const clock = { t: Date.parse("2026-11-23T12:00:00Z") };
  store.clock = () => new Date(clock.t);
  const add = async (key: string, kinds: string[] = ["notify"]) => {
    const record: NewRecord = {
      projectId: P,
      collection: "leads",
      data: { service: "plumbing" },
      pii: await seal(keys, JSON.stringify({ email: "ada@example.com" }), recordContext(P, "leads", key)),
      consent: null,
      source: "form:form:quote@v1",
      idempotencyKey: key,
      deleteAfter: null,
      jobs: kinds.map((kind) => ({ kind, payload: { formId: "form:quote", collection: "leads" } })),
    };
    return store.insertRecord(record);
  };
  const worker = (handlers: Record<string, DeliveryHandler>, extra: Partial<Parameters<typeof outboxWorker>[0]> = {}) =>
    outboxWorker({ outbox: store, records: store, keys, handlers, now: () => new Date(clock.t), ...extra });
  return { store, clock, add, worker };
}

await test("a job is delivered with its record's fields opened and the job id as the idempotency key", async () => {
  const w = await world();
  const { id } = await w.add("key-0000000000000001");
  const seen: Delivery[] = [];
  const r = await w.worker({ notify: async (d) => void seen.push(d) }).runDue(P);
  assert.deepEqual(r, { sent: 1, failed: 0, dead: 0, stale: 0 });
  const job = w.store.outbox[0];
  assert.equal(job?.status, "sent");
  assert.equal(seen[0]?.idempotencyKey, job?.id);
  assert.deepEqual(seen[0]?.record?.fields, { service: "plumbing", email: "ada@example.com" });
  assert.equal(seen[0]?.record?.id, id);
  assert.deepEqual(await w.worker({ notify: async () => assert.fail("sent twice") }).runDue(P), { sent: 0, failed: 0, dead: 0, stale: 0 });
});

await test("a failure is retried with backoff; after maxAttempts the job is dead, kept, and can be retried by hand", async () => {
  const w = await world();
  await w.add("key-0000000000000002");
  let calls = 0;
  const flaky = w.worker(
    {
      notify: async () => {
        calls++;
        throw new Error("503 from the CRM");
      },
    },
    { maxAttempts: 3 },
  );
  assert.deepEqual(await flaky.runDue(P), { sent: 0, failed: 1, dead: 0, stale: 0 });
  const job = () => w.store.outbox[0] as (typeof w.store.outbox)[number];
  assert.deepEqual([job().status, job().attempts, job().lastError], ["failed", 1, "Error: 503 from the CRM"]);
  assert.equal(Date.parse(job().nextAttemptAt) - w.clock.t, 30_000, "the first retry is 30 seconds later");
  assert.deepEqual(await flaky.runDue(P), { sent: 0, failed: 0, dead: 0, stale: 0 }, "not due yet");
  w.clock.t += 30_000;
  await flaky.runDue(P);
  assert.equal(Date.parse(job().nextAttemptAt) - w.clock.t, 60_000, "then a minute");
  w.clock.t += 60_000;
  assert.deepEqual(await flaky.runDue(P), { sent: 0, failed: 0, dead: 1, stale: 0 });
  assert.deepEqual([job().status, job().attempts, calls], ["dead", 3, 3]);
  w.clock.t += 86_400_000;
  assert.equal((await flaky.runDue(P)).dead, 0, "a dead job is not claimed again");
  assert.equal(await w.store.retryJob(P, job().id), true);
  assert.deepEqual(await w.worker({ notify: async () => undefined }).runDue(P), { sent: 1, failed: 0, dead: 0, stale: 0 });
  assert.deepEqual([backoffMs(1), backoffMs(2), backoffMs(8), backoffMs(20)], [30_000, 60_000, 3_600_000, 3_600_000]);
});

await test("a kind with no handler is dead at once, with what to add; a slow delivery times out and is retried", async () => {
  const w = await world();
  await w.add("key-0000000000000003", ["crm.push"]);
  assert.equal((await w.worker({}).runDue(P)).dead, 1);
  assert.match(w.store.outbox[0]?.lastError ?? "", /No delivery handler for kind "crm.push"\. Add one to deliveries/);

  await w.add("key-0000000000000004");
  let aborted = false;
  const slow = w.worker(
    {
      notify: (d) =>
        new Promise((resolve) => {
          d.signal.addEventListener("abort", () => ((aborted = true), resolve()));
        }),
    },
    { timeoutMs: 20, leaseMs: 60_000 },
  );
  assert.deepEqual(await slow.runDue(P), { sent: 0, failed: 1, dead: 0, stale: 0 });
  assert.ok(aborted, "the handler is told to stop");
  assert.match(w.store.outbox[1]?.lastError ?? "", /longer than 20 ms/);
  assert.throws(() => w.worker({}, { timeoutMs: 60_000, leaseMs: 60_000 }), /shorter than leaseMs/);
});

await test("A3.5: a worker stopped mid-delivery loses no lead and duplicates none", async () => {
  const w = await world();
  for (let i = 0; i < 5; i++) await w.add(`key-batch-00000000000${i}`, ["notify", "crm"]);
  // The receiver: what arrived, by idempotency key.
  const arrived: string[] = [];
  const receive: DeliveryHandler = async (d) => void arrived.push(d.idempotencyKey);

  // Worker 1 delivers two jobs, then stops in the middle of the third: it never hears back.
  let n = 0;
  let release: () => void = () => undefined;
  // Resolved when the worker reaches the third delivery, so the test waits for that point, not for a clock.
  let reachedStop: () => void = () => undefined;
  const atStop = new Promise<void>((r) => (reachedStop = r));
  const stopped = w
    .worker({
      notify: async (d) => {
        if (++n === 2) {
          arrived.push(d.idempotencyKey); // the receiver got it, but the worker never hears back
          const held = new Promise<void>((r) => (release = r));
          reachedStop();
          await held;
          return;
        }
        await receive(d);
      },
      crm: receive,
    })
    .runDue(P, { limit: 10 });
  await atStop;
  assert.equal(w.store.outbox.filter((j) => j.status === "sent").length, 2, "two delivered before the stop");

  // Worker 2 starts while worker 1's lease holds: nothing is due. Once the lease runs out, it
  // takes every job worker 1 had not finished.
  const next = w.worker({ notify: receive, crm: receive });
  assert.equal((await next.runDue(P, { limit: 10 })).sent, 0, "leased jobs are not taken early");
  w.clock.t += 300_001;
  assert.equal((await next.runDue(P, { limit: 10 })).sent, 8);

  // The stopped worker comes back late and finishes its claim: nothing changes.
  release();
  const late = await stopped;
  assert.deepEqual([late.sent, late.stale], [2, 8], "its late finish is ignored, and it delivers none of the jobs it no longer holds");

  assert.equal(w.store.records.length, 5, "no lead lost, none written twice");
  assert.equal(w.store.outbox.length, 10);
  assert.ok(
    w.store.outbox.every((j) => j.status === "sent"),
    "every job delivered",
  );
  assert.deepEqual(new Set(arrived), new Set(w.store.outbox.map((j) => j.id)), "every job arrived");
  assert.equal(arrived.length, 11, "one job arrived twice: the one in flight when the worker stopped");
  assert.equal(new Set(arrived).size, 10, "and its idempotency key lets the receiver drop the repeat");
});

console.log(`\n${passed} tests passed`);
