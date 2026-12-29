/**
 * The weekly report over a store (BUILD_PLAN M3-12): a real publish (its audit entry names the
 * environment), monitor runs, a lead, costs, and telemetry in one week; the report is built once
 * and kept; operators read it with analytics.read.
 * Run: tsx test/report.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineComponent, type ActionDef, type Operation } from "@enidjs/core";
import { PolicyDeniedError, ReportError, changeSetService, reportService, weeklyReporter } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const registry = createRegistry([
  defineComponent({ id: "core.box", version: 1, props: z.object({ label: z.string().optional() }), render: () => null }),
]);
type AnyAction = ActionDef<any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const hours: AnyAction = {
  id: "site.hours",
  description: "Hours",
  input: z.object({}).strict(),
  output: z.object({ open: z.string() }).strict(),
  requires: "graph.read",
  expose: "anonymous",
  dataClasses: ["public"],
  objectives: { p95Ms: 200, errorRate: 0.05 },
  run: () => ({ open: "9-5" }),
};

async function world() {
  const store = new MemoryStore();
  const clock = { t: Date.parse("2026-11-17T10:00:00Z") }; // Tuesday of the week of 2026-11-16
  const now = () => new Date(clock.t);
  store.clock = now;
  store.bootstrap(P);
  const dir = new Directory();
  const owner = dir.add(
    { type: "user", id: "owner" },
    { role: "owner", granted: ["graph.read", "pages.write", "publish", "analytics.read"], stepUp: true },
  );
  const viewer = dir.add({ type: "user", id: "viewer" }, { role: "viewer", granted: ["graph.read", "analytics.read"] });
  const changes = changeSetService({ storage: store, changeSets: store, control: store, policy: dir, registry, now });
  const reporter = weeklyReporter({ projectId: P, sources: store, store, changeSets: store, budgets: store, actions: [hours], now });
  const service = reportService({ reporter, store, policy: dir });
  return { store, clock, now, dir, owner, viewer, changes, reporter, service };
}

await test("a week over the store: the publish, the monitor, a lead, spend, and telemetry, kept once", async () => {
  const w = await world();
  const ops: Operation[] = [
    {
      op: "createNode",
      nodeId: "home",
      type: "page",
      data: { title: "Home", slots: { main: [{ id: "b", component: "core.box@1", props: {} }] } },
    },
  ];
  const proposed = await w.changes.propose({ projectId: P, intent: "Add the home page", ops }, w.owner);
  const published = await w.changes.publish(P, proposed.id, "production");
  assert.equal(published.status, "published");
  const entry = w.store.audit.find((e) => e.action === "change.publish" && e.decision === "allow");
  assert.equal(entry?.target, "production", "the publish audit entry names the environment");

  w.clock.t += 15 * 60_000;
  await w.store.saveMonitorRun(P, {
    id: "r1",
    source: "monitor",
    at: w.now().toISOString(),
    version: null,
    passed: 4,
    failed: 1,
    results: [{ kind: "form", target: "form:quote", ok: false, problems: ["Form quote: no records key."], ms: 2 }],
  });
  await w.store.insertRecord({
    projectId: P,
    collection: "leads",
    data: {},
    pii: null,
    consent: null,
    source: "form:x@v1",
    idempotencyKey: "key-0000000000000001",
    deleteAfter: null,
    jobs: [],
  });
  await w.store.recordCost({ projectId: P, scope: "delivery:lead.sms", kind: "third_party", quantity: 1, costUsd: 0.0079 });
  for (let i = 0; i < 25; i++) await w.store.recordActionCall(P, "site.hours", w.now(), { ms: 5, ok: true });

  w.clock.t = Date.parse("2026-11-23T07:00:00Z"); // Monday morning: the report for last week
  assert.deepEqual(await w.reporter.buildAndStore(), { week: "2026-11-16", stored: true });
  assert.deepEqual(await w.reporter.buildAndStore(), { week: "2026-11-16", stored: false }, "built once");
  const report = await w.service.get(P, w.viewer, "2026-11-16");
  assert.ok(report);
  assert.deepEqual(
    report.changes.map((c) => [c.intent, c.actor, c.rung, c.introduced]),
    [["Add the home page", "user:owner", 1, ["form form:quote"]]],
  );
  assert.deepEqual(
    report.checks.open.map((p) => p.problem),
    ["Form quote: no records key."],
  );
  assert.deepEqual(report.leads, [{ collection: "leads", count: 1 }]);
  assert.equal(report.spend.totalUsd, 0.0079);
  assert.deepEqual(
    report.actions.map((a) => [a.action, a.calls, a.missed]),
    [["site.hours", 25, []]],
  );
  assert.deepEqual(
    (await w.service.list(P, w.viewer)).reports.map((r) => r.week),
    ["2026-11-16"],
  );
  assert.equal(await w.service.get(P, w.viewer, "2026-11-09"), null, "a week with no stored report");
});

await test("a preview builds any week from the live data and stores nothing; weeks are checked", async () => {
  const w = await world();
  const preview = await w.service.preview(P, w.viewer, "2026-11-16");
  assert.equal(preview.week, "2026-11-16");
  assert.deepEqual((await w.service.list(P, w.viewer)).reports, [], "a preview is not stored");
  await assert.rejects(
    w.service.preview(P, w.viewer, "2026-11-30"),
    (e: unknown) => e instanceof ReportError && /has not started yet/.test(e.message),
  );
  await assert.rejects(
    w.service.get(P, w.viewer, "2026-11-17"),
    (e: unknown) => e instanceof ReportError && /not a Monday/.test(e.message),
  );
  await assert.rejects(
    w.service.list(P, { type: "user", id: "stranger" }),
    (e: unknown) => e instanceof PolicyDeniedError && e.reason === "unknown_actor",
  );
  const noRead = w.dir.add({ type: "agent", id: "core.seo" }, { granted: ["graph.read"] });
  await assert.rejects(w.service.preview(P, noRead, "2026-11-16"), (e: unknown) => e instanceof PolicyDeniedError);
});

console.log(`\n${passed} tests passed`);
