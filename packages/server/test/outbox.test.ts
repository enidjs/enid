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

await test("T-14: a receiver that hangs does not use up the attempts of jobs that never had their turn", async () => {
  const w = await world();
  // Three deliveries to a receiver that hangs, older than twenty to one that works.
  for (let i = 0; i < 3; i++) await w.add(`key-hanging-000000000${i}`, ["crm"]);
  for (let i = 0; i < 20; i++) await w.add(`key-healthy-0000000${String(i).padStart(2, "0")}`, ["notify"]);
  const started: string[] = [];
  const arrived: string[] = [];
  const seenAttempts = new Set<number>();
  const worker = w.worker(
    {
      crm: (d) =>
        new Promise((resolve) => {
          started.push(d.idempotencyKey);
          // The whole time limit passes on the worker's clock too.
          d.signal.addEventListener("abort", () => ((w.clock.t += 20), resolve()));
        }),
      notify: async (d) => {
        arrived.push(d.idempotencyKey);
        seenAttempts.add(d.job.attempts);
      },
    },
    // Two hanging deliveries fill a lease, and they are due again at once: the worst case.
    { timeoutMs: 20, leaseMs: 40, maxAttempts: 3, backoff: () => 0 },
  );
  const open = () => w.store.outbox.filter((j) => j.status === "pending" || j.status === "failed").length;
  let runs = 0;
  for (; open() > 0 && runs < 50; runs++) {
    await worker.runDue(P, { limit: 50 });
    for (const j of w.store.outbox)
      assert.equal(j.attempts, [...started, ...arrived].filter((id) => id === j.id).length, "an attempt is a delivery that was started");
    w.clock.t += 40; // the next run comes once this run's lease is over
  }
  const healthy = w.store.outbox.filter((j) => j.kind === "notify");
  assert.deepEqual(
    [healthy.length, healthy.filter((j) => j.status === "sent").length],
    [20, 20],
    `every healthy job is sent (${runs} runs)`,
  );
  assert.deepEqual([arrived.length, new Set(arrived).size], [20, 20], "each arrives once");
  assert.deepEqual([...seenAttempts], [1], "each on its first attempt");
  const hung = w.store.outbox.filter((j) => j.kind === "crm");
  assert.deepEqual(
    hung.map((j) => [j.status, j.attempts]),
    hung.map(() => ["dead", 3]),
    "the hanging ones are dead after three real attempts each",
  );
  assert.equal(started.length, 9);
  assert.ok(
    hung.every((j) => /longer than 20 ms/.test(j.lastError ?? "")),
    "and say why",
  );
});

await test("T-14: workers that keep stopping use up only the attempts of the delivery they were in", async () => {
  const w = await world();
  for (let i = 0; i < 5; i++) await w.add(`key-stopper-000000000${i}`);
  const attempts = () => w.store.outbox.map((j) => j.attempts);
  const releases: (() => void)[] = [];
  const stopped: Promise<unknown>[] = [];
  for (const expected of [
    [1, 0, 0, 0, 0],
    [1, 1, 0, 0, 0],
    [1, 1, 1, 0, 0],
  ]) {
    let reached: () => void = () => undefined;
    const inside = new Promise<void>((r) => (reached = r));
    // A worker that stops inside its first delivery: nothing is heard from it until the end of the test.
    const held = new Promise<void>((r) => releases.push(r));
    stopped.push(w.worker({ notify: () => (reached(), held) }, { maxAttempts: 1 }).runDue(P));
    await inside;
    assert.deepEqual(attempts(), expected, "each stop costs one job one attempt, and the next worker goes on to an untried job");
    w.clock.t += 300_001;
  }
  const last = w.worker({ notify: async () => undefined }, { maxAttempts: 1 });
  assert.deepEqual(await last.runDue(P), { sent: 2, failed: 0, dead: 3, stale: 0 });
  const statuses = () => w.store.outbox.map((j) => j.status);
  assert.deepEqual(statuses(), ["dead", "dead", "dead", "sent", "sent"], "dead only where a delivery was started");
  assert.match(w.store.outbox[0]?.lastError ?? "", /Stopped after 1 attempts; the last ones ended without a result/);
  for (const release of releases) release();
  const none = { sent: 0, failed: 0, dead: 0, stale: 5 };
  assert.deepEqual(await Promise.all(stopped), [none, none, none], "their late finishes change nothing");
  assert.deepEqual(statuses(), ["dead", "dead", "dead", "sent", "sent"]);
});

await test("jobs never tried go before retries, so a hanging receiver holds new deliveries up once, not on every retry", async () => {
  const w = await world();
  // Two hanging deliveries fill a run's lease, and are due again at once, ahead of newer jobs by age.
  for (let i = 0; i < 2; i++) await w.add(`key-hanging-100000000${i}`, ["crm"]);
  for (let i = 0; i < 5; i++) {
    w.clock.t += 1;
    await w.add(`key-waiting-100000000${i}`, ["notify"]);
  }
  const order: string[] = [];
  const worker = w.worker(
    {
      crm: (d) =>
        new Promise((resolve) => {
          order.push("crm");
          d.signal.addEventListener("abort", () => ((w.clock.t += 20), resolve()));
        }),
      notify: async (d) => void order.push(d.idempotencyKey),
    },
    { timeoutMs: 20, leaseMs: 40, backoff: () => 0 },
  );
  assert.deepEqual(await worker.runDue(P), { sent: 0, failed: 2, dead: 0, stale: 5 });
  w.clock.t += 40;
  assert.equal((await worker.runDue(P)).sent, 5, "the next run delivers every waiting job");
  const waiting = w.store.outbox.filter((j) => j.kind === "notify").map((j) => j.id);
  assert.deepEqual(order, ["crm", "crm", ...waiting, "crm", "crm"], "oldest first, then the retries");
});

await test("a job is started by one claim only, and the start renews its lease", async () => {
  const w = await world();
  await w.add("key-0000000000000009");
  const claim = async () => (await w.store.claimJobs(P, { limit: 1, leaseMs: 1000, count: false }))[0];
  const first = await claim();
  assert.ok(first);
  assert.equal(first.attempts, 0, "claimed, not counted");
  assert.equal(await claim(), undefined, "held while the lease lasts");
  w.clock.t += 1000;
  const second = await claim();
  assert.ok(second);
  assert.equal(await w.store.startJob(P, first, 1000), null, "the first claim ran out and another holds the job");
  assert.equal(await w.store.startJob("other", second, 1000), null, "another project's job");
  w.clock.t += 900;
  const started = await w.store.startJob(P, second, 1000);
  assert.equal(started?.attempts, 1);
  assert.equal(Date.parse(started?.nextAttemptAt ?? "") - w.clock.t, 1000, "a whole lease from the start");
  assert.equal(await w.store.startJob(P, second, 1000), null, "started once");
  assert.equal(await w.store.completeJob(P, second.id, 1), true);
  assert.equal(await w.store.startJob(P, started as NonNullable<typeof started>, 1000), null, "a sent job is not started");
});

console.log(`\n${passed} tests passed`);
