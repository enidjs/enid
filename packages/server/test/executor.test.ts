/**
 * The executor (BUILD_PLAN M3-8): each slot once, across racing ticks; catch-up; failures and
 * time limits; the outbox on every tick; schedules checked with what to fix.
 * Run: tsx test/executor.test.ts
 */
import assert from "node:assert/strict";
import { executor, outboxWorker, scheduleProblems } from "../src/index";
import { MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const world = (start = "2026-11-23T09:00:20Z") => {
  const store = new MemoryStore();
  const clock = { t: Date.parse(start) };
  store.clock = () => new Date(clock.t);
  return { store, clock, now: () => new Date(clock.t) };
};

await test("a slot runs once, however many ticks race for it; the next slot runs again", async () => {
  const w = world();
  const ran: string[] = [];
  const ex = executor({
    projectId: P,
    runs: w.store,
    now: w.now,
    tasks: { "report.weekly": { cron: "0 9 * * 1", run: async ({ slot }) => void ran.push(slot.toISOString()) } },
  });
  const results = await Promise.all([ex.tick(), ex.tick(), ex.tick(), ex.tick()]);
  assert.deepEqual(ran, ["2026-11-23T09:00:00.000Z"], "four racing ticks, one run");
  assert.deepEqual(results.map((r) => r.tasks[0]?.status).sort(), ["claimed", "claimed", "claimed", "ran"]);
  w.clock.t += 3 * 86_400_000; // Thursday: the same slot is still the latest
  assert.equal((await ex.tick()).tasks[0]?.status, "claimed");
  w.clock.t += 4 * 86_400_000; // next Monday, 09:00:20
  await ex.tick();
  assert.deepEqual(ran, ["2026-11-23T09:00:00.000Z", "2026-11-30T09:00:00.000Z"]);
  const runs = await w.store.listTaskRuns(P, 10);
  assert.deepEqual(
    runs.map((r) => [r.slot, r.status]),
    [
      ["2026-11-30T09:00:00.000Z", "succeeded"],
      ["2026-11-23T09:00:00.000Z", "succeeded"],
    ],
  );
});

await test("a tick that comes late runs the slot it missed, once, not every slot in between", async () => {
  const w = world("2026-11-24T10:59:00Z");
  const ran: string[] = [];
  const ex = executor({
    projectId: P,
    runs: w.store,
    now: w.now,
    tasks: { probe: { cron: "*/15 * * * *", run: async ({ slot }) => void ran.push(slot.toISOString()) } },
  });
  await ex.tick();
  assert.deepEqual(ran, ["2026-11-24T10:45:00.000Z"]);
  w.clock.t += 2 * 3_600_000; // two hours without a tick: eight slots missed
  await ex.tick();
  assert.deepEqual(ran, ["2026-11-24T10:45:00.000Z", "2026-11-24T12:45:00.000Z"], "only the latest");
  const monthly = executor({
    projectId: P,
    runs: w.store,
    now: w.now,
    tasks: { monthly: { cron: "0 0 1 * *", run: async () => undefined } },
  });
  assert.deepEqual((await monthly.tick()).tasks, [{ task: "monthly", slot: null, status: "not_due" }]);
});

await test("a failing or slow task is recorded as failed and does not stop the others", async () => {
  const w = world();
  let aborted = false;
  const ex = executor({
    projectId: P,
    runs: w.store,
    now: w.now,
    tasks: {
      broken: { cron: "* * * * *", run: async () => Promise.reject(new Error("the probe target is down")) },
      slow: {
        cron: "* * * * *",
        timeoutMs: 100,
        run: ({ signal }) =>
          new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => ((aborted = true), resolve()));
          }),
      },
      fine: { cron: "* * * * *", run: async () => undefined },
    },
  });
  const r = await ex.tick();
  assert.deepEqual(
    r.tasks.map((t) => [t.task, t.status]),
    [
      ["broken", "failed"],
      ["slow", "failed"],
      ["fine", "ran"],
    ],
  );
  assert.match(r.tasks[0]?.error ?? "", /the probe target is down/);
  assert.match(r.tasks[1]?.error ?? "", /took longer than 100 ms/);
  assert.ok(aborted, "the slow task is told to stop");
  const recorded = Object.fromEntries((await w.store.listTaskRuns(P, 10)).map((x) => [x.task, [x.status, x.error !== null]]));
  assert.deepEqual(recorded, { broken: ["failed", true], slow: ["failed", true], fine: ["succeeded", false] });
});

await test("every tick delivers a batch from the outbox", async () => {
  const w = world();
  await w.store.insertRecord({
    projectId: P,
    collection: "leads",
    data: { service: "plumbing" },
    pii: null,
    consent: null,
    source: "form:x@v1",
    idempotencyKey: "key-0000000000000001",
    deleteAfter: null,
    jobs: [{ kind: "notify", payload: { formId: "x", collection: "leads" } }],
  });
  const delivered: string[] = [];
  const outbox = outboxWorker({
    outbox: w.store,
    records: w.store,
    handlers: { notify: async (d) => void delivered.push(d.idempotencyKey) },
    now: w.now,
  });
  const ex = executor({ projectId: P, runs: w.store, outbox, now: w.now });
  const r = await ex.tick();
  assert.deepEqual([r.outbox?.sent, delivered.length, r.tasks], [1, 1, []]);
  assert.equal((await ex.tick()).outbox?.sent, 0, "nothing twice");
});

await test("schedules are checked when the app starts, with what to fix", async () => {
  const run = async () => undefined;
  assert.deepEqual(scheduleProblems({ ok: { cron: "0 9 * * 1", run } }), []);
  const problems = scheduleProblems({
    "Bad Name": { cron: "0 9 * * 1", run },
    weekly: { cron: "0 9 * * MON", run },
    slow: { cron: "* * * * *", run, timeoutMs: 3_600_000 },
  });
  assert.equal(problems.length, 3);
  assert.match(problems.join(" "), /a name is lowercase letters.*day of week field "MON" is not valid.*timeoutMs is a whole number/);
  assert.throws(() => executor({ projectId: P, runs: new MemoryStore(), tasks: { weekly: { cron: "nope", run } } }), /Schedule "weekly"/);
});

console.log(`\n${passed} tests passed`);
