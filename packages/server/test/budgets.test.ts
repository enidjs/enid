/**
 * Budgets, the run meter, and approvals (BUILD_PLAN M3-10; acceptance A3.3 and A3.9; threat T-16).
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/budgets.test.ts
 */
import assert from "node:assert/strict";
import type { ActorRef, Operation, PolicyContext } from "@enidjs/core";
import {
  APP_CALLER,
  BudgetError,
  BudgetStoppedError,
  EgressError,
  PolicyDeniedError,
  ROLE_CAPABILITIES,
  budgetService,
  egressGuard,
  executor,
  meter,
  outboxWorker,
  runScriptedAgent,
  uploadService,
  type ChangeSetService,
  type Meter,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

function world(start = "2026-11-23T09:00:20Z") {
  const store = new MemoryStore();
  const clock = { t: Date.parse(start) };
  store.clock = () => new Date(clock.t);
  const people = new Directory();
  const as = (id: string, role: "owner" | "admin" | "editor" | "viewer", extra: Partial<PolicyContext> = {}): ActorRef =>
    people.add({ type: "user", id }, { role, granted: [...ROLE_CAPABILITIES[role]], ...extra });
  const owner = as("owner-1", "owner", { stepUp: true });
  const sleepy = as("owner-2", "owner"); // not recently re-authenticated
  const admin = as("admin-1", "admin", { stepUp: true });
  const editor = as("ed", "editor", { stepUp: true });
  const viewer = as("vi", "viewer");
  const agent = people.add({ type: "agent", id: "core.seo" }, { granted: ["graph.read", "policy.manage"] });
  const service = budgetService({
    budgets: store,
    runs: store,
    policy: people,
    audit: (e) => store.appendAudit(e),
    now: () => new Date(clock.t),
  });
  const setLimit = (scope: string, period: "day" | "month" | "run", limitUsd: number) =>
    service.setLimit("site", owner, { scope, period, limitUsd });
  return { store, clock, people, service, owner, sleepy, admin, editor, viewer, agent, setLimit, now: () => new Date(clock.t) };
}

const stoppedWith = (pattern: RegExp) => (e: unknown) => {
  assert.ok(e instanceof BudgetStoppedError, `expected BudgetStoppedError, got ${String(e)}`);
  assert.match(e.message, pattern);
  return true;
};
const denied = (pattern: RegExp) => (e: unknown) => {
  assert.ok(e instanceof PolicyDeniedError, `expected PolicyDeniedError, got ${String(e)}`);
  assert.match(e.reason, pattern);
  return true;
};

/* ------------------------------------------------------------------------------------------ */

await test("A3.3: routine work with no priced units needs no budget and records zero cost", async () => {
  const w = world();
  const m = meter({ projectId: "site", scope: "task:report", budgets: w.store, ledger: w.store });
  assert.equal(await m.record("compute_ms", 1200), true);
  assert.equal(await m.record("egress", 5000), true);
  await m.charge(0);
  assert.equal(m.costUsd(), 0);
  assert.deepEqual(
    w.store.costs.map((c) => [c.kind, c.quantity, c.costUsd, c.scope, c.runId === m.runId]),
    [
      ["compute_ms", 1200, 0, "task:report", true],
      ["egress", 5000, 0, "task:report", true],
      ["third_party", 1, 0, "task:report", true],
    ],
  );
  assert.equal(w.store.costs.filter((c) => c.kind === "tokens_in" || c.kind === "tokens_out").length, 0, "no model tokens");
  assert.equal(m.stopped(), null);
});

await test("deny by default: nothing that costs money runs until the project has a budget", async () => {
  const w = world();
  const m = meter({ projectId: "site", scope: "task:report", budgets: w.store, ledger: w.store });
  await assert.rejects(m.charge(0.01), stoppedWith(/the project has no budget.*enid budget set project month/));
  assert.ok(m.signal.aborted, "the run's signal is aborted");
  await assert.rejects(m.charge(0), stoppedWith(/no budget/), "a stopped run stays stopped");
  assert.equal(w.store.costs.length, 0, "a refused fee is not recorded: it was never incurred");
  const none = meter({ projectId: "site", scope: "task:report" });
  await assert.rejects(none.charge(0.01), stoppedWith(/no budget storage/));
});

await test("budgets are hard: day and month together, all or nothing, and a run's own scope caps it too", async () => {
  const w = world();
  await w.setLimit("project", "day", 0.05);
  await w.setLimit("project", "month", 1);
  await w.setLimit("task:report", "day", 0.02);
  const report = meter({ projectId: "site", scope: "task:report", budgets: w.store, ledger: w.store });
  await report.charge(0.01);
  await report.charge(0.01);
  await assert.rejects(report.charge(0.01), stoppedWith(/the budget for task:report is spent.*enid budget set task:report day/));
  const spent = async () => Object.fromEntries((await w.store.budgetPeriods("site")).map((p) => [`${p.scope} ${p.period}`, p.spentUsd]));
  assert.deepEqual(
    await spent(),
    { "project day": 0.02, "project month": 0.02, "task:report day": 0.02 },
    "the refused charge took nothing",
  );
  const other = meter({ projectId: "site", scope: "delivery:lead.crm", budgets: w.store, ledger: w.store });
  await other.charge(0.03);
  await assert.rejects(other.charge(0.001), stoppedWith(/the budget for project is spent/));
  assert.deepEqual(await spent(), { "project day": 0.05, "project month": 0.05, "task:report day": 0.02 });
  w.clock.t += 86_400_000; // the next day: a new day period, the same month
  const tomorrow = meter({ projectId: "site", scope: "delivery:lead.crm", budgets: w.store, ledger: w.store });
  await tomorrow.charge(0.03);
  assert.deepEqual(await spent(), { "project day": 0.03, "project month": 0.08, "task:report day": 0 });
});

await test("M4-1: a model call's worst case is reserved first, then settled; concurrent runs cannot overshoot; refunds go to the rows taken", async () => {
  const w = world();
  await w.setLimit("project", "day", 1);
  await w.setLimit("project", "month", 5);
  const spent = async () => Object.fromEntries((await w.store.budgetPeriods("site")).map((p) => [`${p.scope} ${p.period}`, p.spentUsd]));
  const a = meter({ projectId: "site", scope: "agent:core.copy", budgets: w.store, ledger: w.store });
  const b = meter({ projectId: "site", scope: "agent:core.seo", budgets: w.store, ledger: w.store });
  const ra = await a.reserve(0.6);
  assert.deepEqual(await spent(), { "project day": 0.6, "project month": 0.6 }, "the worst case is taken before the call");
  // A second run's call cannot start while the first one's worst case is held: no overshoot.
  await assert.rejects(b.reserve(0.6), stoppedWith(/cannot cover this call's worst case \(\$0\.6\)/));
  assert.equal(b.signal.aborted, true, "the refused run is stopped");
  await a.settle(ra, 0.15);
  assert.deepEqual(await spent(), { "project day": 0.15, "project month": 0.15 }, "only the actual cost stays");
  assert.equal(a.costUsd(), 0.15);
  await a.chargeModel({ model: "claude-haiku-5-5", tokensIn: 1200, tokensOut: 300, usd: 0.15 });
  const ledger = w.store.costs.filter((c) => c.scope === "agent:core.copy");
  assert.deepEqual(
    ledger.map((c) => [c.kind, c.quantity, c.costUsd]),
    [
      ["tokens_in", 1200, 0],
      ["tokens_out", 300, 0.15],
    ],
  );
  // A reservation made before midnight refunds yesterday's row, not today's.
  const c = meter({ projectId: "site", scope: "agent:core.copy", budgets: w.store, ledger: w.store });
  const rc = await c.reserve(0.5);
  w.clock.t += 86_400_000;
  await c.settle(rc, 0);
  const today = await spent();
  assert.equal(today["project day"], 0, "today's new period was never charged, and is not refunded below zero");
  assert.equal(today["project month"], 0.15, "the month gets its 0.5 back");
  // The run limit counts the worst case too.
  const capped = meter({ projectId: "site", scope: "agent:core.copy", budgets: w.store, ledger: w.store, runLimitUsd: 0.1 });
  await assert.rejects(capped.reserve(0.2), stoppedWith(/past its run limit of \$0\.1/));
  // Only a run's own limit is marked as its own: an agent run waits for a budget to open again, never for this (R2-4).
  const why = async (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => (e as BudgetStoppedError).perRun,
    );
  assert.equal(await why(capped.reserve(0.2)), true);
  assert.equal(await why(meter({ projectId: "site", scope: "agent:core.copy", budgets: w.store, ledger: w.store }).reserve(1000)), false);
  // Without a store that reserves, no model call runs.
  const none = meter({ projectId: "site", scope: "agent:x", ledger: w.store });
  await assert.rejects(none.reserve(0.01), stoppedWith(/cannot reserve, so no model call runs/));
});

await test("a run limit caps one run; used units are recorded even when they push past a budget, and stop the run", async () => {
  const w = world();
  await w.setLimit("project", "month", 1);
  const capped = meter({ projectId: "site", scope: "task:report", budgets: w.store, ledger: w.store, runLimitUsd: 0.02 });
  await capped.charge(0.015);
  await assert.rejects(capped.charge(0.01), stoppedWith(/more than its run limit of \$0\.02.*enid budget set task:report run/));
  const priced = meter({ projectId: "site", scope: "task:slow", budgets: w.store, ledger: w.store, prices: { computeMsUsd: 0.00001 } });
  assert.equal(await priced.record("compute_ms", 50_000), true, "$0.50 fits");
  assert.equal(await priced.record("compute_ms", 60_000), false, "$0.60 more does not");
  assert.match(priced.stopped()?.message ?? "", /budget for project is spent/);
  const entries = w.store.costs.filter((c) => c.runId === priced.runId).map((c) => c.costUsd);
  assert.deepEqual(entries, [0.5, 0.6], "both are in the ledger: the time was used");
  assert.equal(priced.costUsd(), 1.1);
  const month = (await w.store.budgetPeriods("site")).find((p) => p.period === "month");
  assert.equal(month?.spentUsd, 0.515, "the budget never goes past its limit (I5): the refused charge is not in it");
});

await test("A3.9: a runaway agent stops at its budget with status budget_stopped", async () => {
  const w = world();
  await w.setLimit("project", "day", 0.05);
  let proposed = 0;
  const propose = (async () => {
    proposed++;
    return { status: "awaiting_approval", id: `cs-${proposed}` };
  }) as unknown as ChangeSetService["propose"];
  const ops: Operation[] = [{ op: "setField", nodeId: "page:home", path: ["title"], value: "again" }];
  const runaway = { id: "core.seo", proposals: Array.from({ length: 1000 }, (_, i) => ({ intent: `step ${i}`, ops, costUsd: 0.01 })) };
  const m = meter({ projectId: "site", scope: "agent:core.seo", budgets: w.store, ledger: w.store });
  const run = await runScriptedAgent(runaway, { projectId: "site", propose, meter: m });
  assert.equal(run.status, "budget_stopped");
  assert.match(run.error ?? "", /budget for project is spent/);
  assert.equal(proposed, 5, "five steps fit in $0.05; the sixth was refused before it ran");
  assert.equal(run.outcomes.length, 5);
  assert.equal(run.costUsd, 0.05);
  assert.equal(w.store.costs.filter((c) => c.runId === m.runId && c.kind === "third_party").length, 5);
  const free = await runScriptedAgent({ id: "core.seo", proposals: [{ intent: "x", ops }] }, { projectId: "site", propose });
  assert.equal(free.status, "succeeded", "without a meter, a scripted run is not budgeted (M1-12 behavior)");
});

await test("an estimate above the run limit waits for a person; an approved run runs once, within its estimate", async () => {
  const w = world();
  await w.setLimit("project", "month", 10);
  await w.setLimit("task:report", "run", 1);
  let fee = 2.5;
  const ran: string[] = [];
  const ex = executor({
    projectId: "site",
    runs: w.store,
    budgets: w.store,
    ledger: w.store,
    now: w.now,
    tasks: {
      report: {
        cron: "* * * * *",
        estimateUsd: 3,
        run: async ({ slot, meter: m }) => {
          await m.charge(fee);
          ran.push(slot.toISOString());
        },
      },
    },
  });
  const first = (await ex.tick()).tasks[0];
  assert.equal(first?.status, "waiting_approval");
  assert.equal(first?.estimateUsd, 3);
  assert.deepEqual(ran, [], "it did not run");
  const waiting = (await w.service.runs("site", w.viewer, { status: "waiting_approval" })).runs;
  assert.deepEqual(
    waiting.map((r) => [r.id, r.status, r.estimateUsd]),
    [[first?.runId, "waiting_approval", 3]],
  );

  const runId = first?.runId as string;
  await assert.rejects(w.service.decideRun("site", w.editor, runId, "approved"), denied(/capability_not_granted/));
  await assert.rejects(w.service.decideRun("site", w.viewer, runId, "approved"), denied(/capability_not_granted|role_viewer/));
  await assert.rejects(w.service.decideRun("site", w.sleepy, runId, "approved"), denied(/step_up_required/));
  await assert.rejects(w.service.decideRun("site", w.agent, runId, "approved"), denied(/agent_privileged|not_a_person/));
  assert.deepEqual(await w.service.decideRun("site", w.owner, runId, "approved"), { decided: true });
  assert.deepEqual(await w.service.decideRun("site", w.owner, runId, "approved"), { decided: false }, "only a waiting run is decided");

  w.clock.t += 60_000;
  const second = (await ex.tick()).tasks;
  assert.deepEqual(
    second.map((t) => [t.status, t.runId === runId, t.costUsd ?? null]),
    [
      ["ran", true, 2.5],
      ["waiting_approval", false, null],
    ],
    "the approved run ran, and the new slot waits too",
  );
  assert.deepEqual(ran, ["2026-11-23T09:00:00.000Z"]);

  fee = 4; // more than the approved estimate of $3
  await w.service.decideRun("site", w.admin, second[1]?.runId as string, "approved");
  w.clock.t += 60_000;
  const third = (await ex.tick()).tasks;
  assert.equal(third[0]?.status, "budget_stopped");
  assert.match(third[0]?.error ?? "", /more than its run limit of \$3/);

  await w.service.decideRun("site", w.owner, third[1]?.runId as string, "cancelled");
  w.clock.t += 60_000;
  const fourth = (await ex.tick()).tasks;
  assert.deepEqual(
    fourth.map((t) => t.status),
    ["waiting_approval"],
    "a cancelled run never runs",
  );
  const statuses = (await w.store.listTaskRuns("site", 10)).map((r) => [r.slot.slice(11, 16), r.status, r.decidedBy]);
  assert.deepEqual(statuses, [
    ["09:03", "waiting_approval", null],
    ["09:02", "cancelled", "user:owner-1"],
    ["09:01", "budget_stopped", "user:admin-1"],
    ["09:00", "succeeded", "user:owner-1"],
  ]);
  const audited = w.store.audit
    .filter((e) => e.action.startsWith("run.") || e.action === "budget.set")
    .map((e) => [e.action, e.actor.id, e.decision]);
  assert.deepEqual(audited, [
    ["budget.set", "owner-1", "allow"],
    ["budget.set", "owner-1", "allow"],
    ["run.approve", "ed", "deny"],
    ["run.approve", "vi", "deny"],
    ["run.approve", "owner-2", "deny"],
    ["run.approve", "core.seo", "deny"],
    ["run.approve", "owner-1", "allow"],
    ["run.approve", "owner-1", "allow"],
    ["run.approve", "admin-1", "allow"],
    ["run.cancel", "owner-1", "allow"],
  ]);
});

await test("a task stopped by its budget is aborted, cannot call out, and ends budget_stopped", async () => {
  const w = world();
  await w.setLimit("project", "day", 0.05);
  const guard = egressGuard({
    projectId: "site",
    allow: ["api.example.com"],
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async () => ({ status: 200, headers: [], body: new Uint8Array(10) }),
  });
  let aborted = false;
  let callOut: unknown = null;
  const ex = executor({
    projectId: "site",
    runs: w.store,
    budgets: w.store,
    ledger: w.store,
    now: w.now,
    fetch: (m: Meter) => guard.fetchFor(APP_CALLER, { meter: m }),
    tasks: {
      greedy: {
        cron: "* * * * *",
        run: async ({ meter: m, signal, fetch }) => {
          signal.addEventListener("abort", () => (aborted = true));
          await fetch({ url: "https://api.example.com/before" });
          await m.charge(0.04);
          await m.charge(0.04).catch(() => undefined); // swallowing the refusal does not help
          callOut = await fetch({ url: "https://api.example.com/after" }).catch((e: unknown) => e);
        },
      },
    },
  });
  const t = (await ex.tick()).tasks[0];
  assert.equal(t?.status, "budget_stopped");
  assert.match(t?.error ?? "", /budget for project is spent/);
  assert.ok(aborted);
  assert.ok(callOut instanceof EgressError && callOut.code === "budget_stopped", String(callOut));
  assert.equal((await w.store.listTaskRuns("site", 1))[0]?.costUsd, 0.04);
});

await test("outbound bytes are metered and priced through the egress guard", async () => {
  const w = world();
  await w.setLimit("project", "day", 1);
  const guard = egressGuard({
    projectId: "site",
    allow: ["api.example.com"],
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async () => ({ status: 200, headers: [], body: new Uint8Array(1500) }),
  });
  const m = meter({ projectId: "site", scope: "task:sync", budgets: w.store, ledger: w.store, prices: { egressGbUsd: 1000 } });
  await guard.fetchFor(APP_CALLER, { meter: m })({ url: "https://api.example.com/x", method: "POST", body: "x".repeat(500) });
  const egress = w.store.costs.filter((c) => c.kind === "egress");
  assert.deepEqual(
    egress.map((c) => [c.quantity, c.costUsd, c.scope]),
    [[2000, 0.002, "task:sync"]],
    "500 bytes out and 1500 in, at $1000 per GB",
  );
});

await test("a delivery a budget stops is retried, not lost, and goes out once the budget allows", async () => {
  const w = world();
  await w.setLimit("project", "day", 0.01);
  await w.store.insertRecord({
    projectId: "site",
    collection: "leads",
    data: { service: "plumbing" },
    pii: null,
    consent: null,
    source: "form:x@v1",
    idempotencyKey: "key-0000000000000001",
    deleteAfter: null,
    jobs: [{ kind: "lead.sms", payload: { formId: "x", collection: "leads" } }],
  });
  const sent: string[] = [];
  const worker = outboxWorker({
    outbox: w.store,
    records: w.store,
    budgets: w.store,
    ledger: w.store,
    now: w.now,
    handlers: {
      "lead.sms": async ({ meter: m, idempotencyKey }) => {
        await m.charge(0.02); // the SMS provider's fee
        sent.push(idempotencyKey);
      },
    },
  });
  assert.deepEqual(await worker.runDue("site"), { sent: 0, failed: 1, dead: 0, stale: 0 });
  const [job] = await w.store.listJobs("site", { limit: 5 });
  assert.match(job?.lastError ?? "", /budget_stopped: the budget for project is spent/);
  await w.setLimit("project", "day", 1);
  w.clock.t += 31_000; // past the first backoff
  assert.equal((await worker.runDue("site")).sent, 1);
  assert.equal(sent.length, 1);
});

await test("the budget service: who may read, who may set, and input that says what to fix", async () => {
  const w = world();
  assert.deepEqual(await w.service.status("site", w.viewer), { limits: [], periods: [] });
  const bad: [unknown, RegExp][] = [
    [{ scope: "project", period: "month", limitUsd: 20, extra: 1 }, /"extra" is not a budget field/],
    [{ scope: "everything", period: "month", limitUsd: 20 }, /not a budget scope/],
    [{ scope: "project", period: "week", limitUsd: 20 }, /period is hour, day, month, or run/],
    [{ scope: "project", period: "month", limitUsd: -1 }, /from 0 to 1000000/],
    [{ scope: "project", period: "month", limitUsd: 0.0000001 }, /at most 6 decimals/],
    [{ scope: "project", period: "month", limitUsd: "20" }, /limitUsd is a number/],
    [null, /Send \{ "scope"/],
  ];
  for (const [input, pattern] of bad)
    await assert.rejects(w.service.setLimit("site", w.owner, input), (e: unknown) => e instanceof BudgetError && pattern.test(e.message));
  const limit = { scope: "project", period: "month", limitUsd: 20 };
  await assert.rejects(w.service.setLimit("site", w.editor, limit), denied(/capability_not_granted/));
  await assert.rejects(w.service.setLimit("site", w.viewer, limit), denied(/capability_not_granted|role_viewer/));
  await assert.rejects(w.service.setLimit("site", w.sleepy, limit), denied(/step_up_required/));
  await assert.rejects(w.service.setLimit("site", w.agent, limit), denied(/agent_privileged/));
  await assert.rejects(w.service.setLimit("site", { type: "user", id: "stranger" }, limit), denied(/unknown_actor/));
  w.people.frozen = true;
  await assert.rejects(w.service.setLimit("site", w.owner, limit), denied(/project_frozen/));
  w.people.frozen = false;
  const after = await w.service.setLimit("site", w.owner, limit);
  assert.deepEqual(
    after.limits.map((l) => [l.scope, l.period, l.limitUsd, l.setBy]),
    [["project", "month", 20, "user:owner-1"]],
  );
  assert.deepEqual(
    after.periods.map((p) => [p.scope, p.period, p.start, p.limitUsd, p.spentUsd]),
    [["project", "month", "2026-11-01", 20, 0]],
  );
  assert.deepEqual(
    w.store.audit.map((e) => [e.action, e.actor.id, e.decision]),
    [
      ["budget.set", "ed", "deny"],
      ["budget.set", "vi", "deny"],
      ["budget.set", "owner-2", "deny"],
      ["budget.set", "core.seo", "deny"],
      ["budget.set", "stranger", "deny"],
      ["budget.set", "owner-1", "deny"],
      ["budget.set", "owner-1", "allow"],
    ],
  );
  await assert.rejects(
    w.service.runs("site", w.owner, { status: "bogus" }),
    (e: unknown) => e instanceof BudgetError && /status is one of/.test(e.message),
  );
  await assert.rejects(w.service.decideRun("site", w.owner, "not-a-uuid", "approved"), (e: unknown) => e instanceof BudgetError);
  await assert.rejects(w.service.runs("site", { type: "user", id: "stranger" }), denied(/unknown_actor/));
});

await test("uploads record their bytes, and a priced upload is charged before it is stored", async () => {
  const w = world();
  const png = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
    (c) => c.charCodeAt(0),
  );
  const free = uploadService({
    blobs: w.store,
    policy: w.people,
    control: w.store,
    audit: async () => undefined,
    budgets: w.store,
    ledger: w.store,
  });
  const r = await free.upload("site", w.owner, png);
  assert.deepEqual(
    w.store.costs.map((c) => [c.kind, c.quantity, c.costUsd]),
    [["storage", r.bytes, 0]],
  );
  const priced = uploadService({
    blobs: w.store,
    policy: w.people,
    control: w.store,
    audit: async () => undefined,
    budgets: w.store,
    ledger: w.store,
    prices: { storageGbUsd: 1000 },
  });
  await assert.rejects(
    priced.upload("site", w.owner, png),
    (e: Error & { status?: number }) => e.status === 402 && /no budget/.test(e.message),
  );
  await w.setLimit("project", "day", 1);
  await priced.upload("site", w.owner, png);
  assert.equal(w.store.costs.at(-1)?.costUsd, Math.round(r.bytes * 1e-6 * 1e6) / 1e6);
});

console.log(`\n${passed} tests passed`);
