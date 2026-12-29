/**
 * The weekly report (BUILD_PLAN M3-12): weeks, what the report says about a known week, and its
 * Markdown, which keeps text from the graph as data.
 * Run: tsx src/report.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import type { ActionMetric, MonitorRun } from "./action-contracts";
import type { ChangeSetRecord } from "./changeset-store";
import type { ActionDef } from "./contracts";
import { buildWeeklyReport, lastWeekOf, reportMarkdown, weekBounds, weekOf, weekProblem, type PublishEvent } from "./report";

let passed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

await test("weeks run Monday to Monday, UTC, named by their Monday", () => {
  assert.equal(weekOf(new Date("2026-11-24T09:00:00Z")), "2026-11-23"); // a Tuesday
  assert.equal(weekOf(new Date("2026-11-23T00:00:00Z")), "2026-11-23"); // a Monday, at its start
  assert.equal(weekOf(new Date("2026-11-22T23:59:59Z")), "2026-11-16"); // a Sunday
  assert.equal(lastWeekOf(new Date("2026-11-23T07:00:00Z")), "2026-11-16");
  assert.deepEqual(
    Object.values(weekBounds("2026-11-16")).map((d) => d.toISOString()),
    ["2026-11-16T00:00:00.000Z", "2026-11-23T00:00:00.000Z"],
  );
  assert.equal(weekProblem("2026-11-16"), null);
  assert.match(weekProblem("2026-11-17") ?? "", /not a Monday.*2026-11-16/);
  assert.match(weekProblem("2026-02-30") ?? "", /not a date/);
  assert.match(weekProblem("last week") ?? "", /YYYY-MM-DD/);
});

const run = (at: string, source: "monitor" | "seo", failing: Record<string, string>): MonitorRun => ({
  id: at,
  source,
  at,
  version: null,
  passed: 3,
  failed: Object.keys(failing).length,
  results: [
    { kind: "page", target: "route:/", ok: true, problems: [], ms: 1 },
    ...Object.entries(failing).map(([target, problem]) => ({ kind: "form" as const, target, ok: false, problems: [problem], ms: 1 })),
  ],
});
const metric = (hour: string, calls: number, errors: number, slow = 0): ActionMetric => ({
  action: "site.hours",
  hour,
  calls,
  errors,
  buckets: [calls - slow, 0, 0, 0, 0, 0, slow, 0, 0, 0, 0, 0],
  totalMs: 0,
  costUsd: 0,
});
type AnyAction = ActionDef<any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const hours: AnyAction = {
  id: "site.hours",
  description: "Hours",
  input: z.object({}).strict(),
  output: z.object({}).strict(),
  requires: "graph.read",
  expose: "anonymous",
  dataClasses: ["public"],
  objectives: { p95Ms: 100, errorRate: 0.05 },
  run: () => ({}),
};
const publish = (at: string, changeSetId: string, env: string | null = "production"): PublishEvent => ({
  at,
  action: "change.publish",
  versionId: `v-${changeSetId}`,
  changeSetId,
  actor: "user:owner",
  env,
});

await test("a week: problems found, fixed, and open; each change and what followed; leads, spend, and actions", async () => {
  const report = await buildWeeklyReport({
    week: "2026-11-16",
    generatedAt: new Date("2026-11-23T07:00:00Z"),
    events: [
      publish("2026-11-17T10:00:00.000Z", "cs-1"),
      publish("2026-11-18T10:00:00.000Z", "cs-2"),
      { ...publish("2026-11-18T12:00:00.000Z", "cs-x"), action: "version.rollback", changeSetId: null, versionId: "v-cs-1" },
      publish("2026-11-19T10:00:00.000Z", "cs-stage", "staging"),
    ],
    changeDetails: async (id) => ({
      intent: id === "cs-1" ? "New **quote** form <b>" : "Fix the hours page",
      rung: id === "cs-1" ? 2 : 0,
      riskClass: "content",
    }),
    runs: [
      run("2026-11-15T23:00:00.000Z", "monitor", { "form:old": "Form old is broken." }), // before the week: not counted
      run("2026-11-17T09:45:00.000Z", "monitor", { "form:old": "Form old is broken." }),
      run("2026-11-17T10:15:00.000Z", "monitor", { "form:quote": "Form quote: step x refuses every answer." }),
      run("2026-11-18T10:15:00.000Z", "monitor", { "form:quote": "Form quote: step x refuses every answer." }),
      run("2026-11-22T23:45:00.000Z", "monitor", { "form:quote": "Form quote: step x refuses every answer." }),
      run("2026-11-22T06:00:00.000Z", "seo", {}),
    ],
    leads: [
      { collection: "quotes", count: 4 },
      { collection: "leads", count: 12 },
    ],
    costs: [
      { scope: "task:report", kind: "compute_ms", quantity: 1200, costUsd: 0.01 },
      { scope: "delivery:lead.sms", kind: "third_party", quantity: 12, costUsd: 0.1 },
      { scope: "agent:core.seo", kind: "tokens_in", quantity: 0, costUsd: 0 },
    ],
    budgets: [{ scope: "project", period: "month", start: "2026-11-01", limitUsd: 20, spentUsd: 3.5 }],
    metrics: [
      metric("2026-11-16T12:00:00.000Z", 10, 0),
      metric("2026-11-17T11:00:00.000Z", 30, 6, 3),
      metric("2026-11-25T11:00:00.000Z", 99, 99), // after the week: not counted
    ],
    actions: [hours],
  });
  assert.deepEqual([report.checks.monitorRuns, report.checks.seoRuns], [4, 1]);
  assert.deepEqual(
    report.checks.found.map((p) => p.target),
    ["form:old", "form:quote"],
  );
  assert.deepEqual(report.checks.fixed, ["form form:old"]);
  assert.deepEqual(
    report.checks.open.map((p) => p.target),
    ["form:quote"],
  );
  assert.equal(report.changes.length, 3, "the staging publish is left out");
  const [first, second, rollback] = report.changes;
  assert.deepEqual(first?.introduced, ["form form:quote"]);
  assert.deepEqual(first?.cleared, ["form form:old"]);
  assert.equal(first?.rolledBack, true, "a rollback came after it");
  assert.deepEqual([first?.intent, first?.rung], ["New **quote** form <b>", 2]);
  assert.deepEqual([first?.before.errorRate, first?.after.errorRate], [0, 0.2]);
  assert.equal(first?.after.p95Ms, 1000);
  assert.deepEqual(second?.introduced, []);
  assert.equal(rollback?.action, "version.rollback");
  assert.deepEqual(
    report.leads.map((l) => l.collection),
    ["leads", "quotes"],
  );
  assert.deepEqual([report.spend.totalUsd, report.spend.tokensIn, report.spend.tokensOut], [0.11, 0, 0]);
  assert.equal(report.spend.byScope[0]?.scope, "delivery:lead.sms");
  assert.deepEqual(
    report.actions.map((a) => [a.action, a.calls, a.errors, a.missed.length]),
    [["site.hours", 40, 6, 2]],
  );
  assert.equal(report.visitors, null);

  const text = reportMarkdown(report);
  assert.match(text, /^# Week of 2026-11-16\n/);
  assert.match(text, /4 monitor runs and 1 SEO runs\. 2 problems found, 1 fixed, 1 open\./);
  assert.match(
    text,
    /Published "New \\\*\\\*quote\\\*\\\* form \\<b\\>" \(rung 2, content\) by user:owner, later rolled back\./,
    "graph text is escaped",
  );
  assert.ok(!text.includes("<b>"), "no markup from the graph");
  assert.match(text, /new failures: form form:quote; cleared: form form:old; errors 0\.0% to 20\.0%/);
  assert.match(text, /Not recorded: this storage keeps no front-door visits\./);
  assert.match(text, /\$0\.1100 this week\. Model tokens: 0 in, 0 out\./);
  assert.match(text, /\| project \| month from 2026-11-01 \| \$3\.50 \| \$20\.00 \|/);
  assert.match(text, /\| site\.hours \| 40 \| 15\.0% \| 1000 ms \| 100 ms, 5\.0% \| no \|/);
});

await test("an empty week still reads well", async () => {
  const report = await buildWeeklyReport({
    week: "2026-11-16",
    generatedAt: new Date("2026-11-23T07:00:00Z"),
    events: [],
    changeDetails: async () => null,
    runs: [],
    leads: [],
    costs: [],
    budgets: [],
    metrics: [],
    actions: [],
  });
  const text = reportMarkdown(report);
  for (const line of ["Nothing was published.", "No submissions.", "No budget limits are set.", "No action calls.", "$0.0000 this week."])
    assert.ok(text.includes(line), line);
});

await test("agent visitors: totals, surfaces, and the questions the site did not answer", async () => {
  const report = await buildWeeklyReport({
    week: "2026-11-16",
    generatedAt: new Date("2026-11-23T07:00:00Z"),
    events: [],
    changeDetails: async () => null,
    runs: [],
    leads: [],
    costs: [],
    budgets: [],
    metrics: [],
    actions: [],
    visitors: {
      total: 12,
      answered: 7,
      usedModel: 0,
      bySurface: { markdown: 3, ask: 9 },
      unanswered: [{ question: "Do you sell *pizza*?", count: 2 }],
    },
  });
  assert.equal(report.visitors?.total, 12);
  const text = reportMarkdown(report);
  assert.match(text, /12 visits, 7 questions answered, 0 used a model\./);
  assert.match(text, /- ask: 9\n- markdown: 3/);
  assert.match(text, /- Do you sell \\\*pizza\\\*\? \(2\)/, "a visitor's question is escaped, as data");
});

await test("agent changes (M4-6): each with its evidence, cost, and measured outcome; contacts removed, taint marked", async () => {
  const cs = (id: string, extra: Partial<ChangeSetRecord>): ChangeSetRecord => ({
    id,
    projectId: "p",
    baseVersion: "v",
    actor: { type: "agent", id: "seo", runId: "r" },
    intent: "Shorten the roofing title",
    ops: [],
    status: "published",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: [], lowRisk: true },
    findings: [],
    resultVersion: null,
    decidedBy: null,
    createdAt: "2026-11-18T09:00:00.000Z",
    tainted: false,
    rejection: null,
    evidence: [{ kind: "scanner_finding", key: "seo.title:home" }],
    checks: null,
    costUsd: 0.0021,
    outcome: { kind: "kept", at: "2026-11-18T09:15:00.000Z" },
    ...extra,
  });
  const report = await buildWeeklyReport({
    week: "2026-11-16",
    generatedAt: new Date("2026-11-23T07:00:00Z"),
    events: [],
    changeDetails: async () => null,
    runs: [],
    leads: [],
    costs: [],
    budgets: [],
    metrics: [],
    actions: [],
    agentChanges: [
      cs("a", {}),
      cs("b", {
        intent: "Reply to jane@example.org",
        tainted: true,
        outcome: {
          kind: "rolled_back",
          at: "x",
          breach: { kind: "probe", target: "form:q", detail: "form:q passed before and fails now" },
        },
      }),
      cs("c", { outcome: null, costUsd: null, evidence: [] }),
      cs("old", { createdAt: "2026-11-01T00:00:00.000Z" }),
    ],
  });
  assert.deepEqual(
    report.agentChanges?.map((c) => [c.id, c.changeClass, c.outcome]),
    [
      ["a", "content.r0.meta", "kept"],
      ["b", "content.r0.meta", "rolled_back"],
      ["c", "content.r0.meta", "open"],
    ],
    "only the week's",
  );
  assert.equal(report.agentChanges?.[1]?.intent, "[written by a run that read untrusted content] Reply to [removed]");
  const text = reportMarkdown(report);
  assert.match(text, /## Agent changes/);
  assert.match(text, /Evidence: scanner\\_finding seo.title:home. USD 0.0021. Outcome: kept./);
  assert.match(text, /Outcome: rolled back \(form:q passed before and fails now\)/);
  assert.match(text, /Evidence: none given. cost unknown. Outcome: open./);
});

console.log(`\n${passed} tests passed`);
