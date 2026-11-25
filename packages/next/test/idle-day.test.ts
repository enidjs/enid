/**
 * A3.3 (BUILD_PLAN M3): routine and idle runs spend zero model tokens over 24 hours. A real
 * createEnidApp with the framework's own tasks (the API Monitor every 15 minutes, the SEO scanner
 * daily, the weekly report on Monday) and a host schedule, ticked once a simulated minute for a
 * day, with idle time between. Afterwards the cost ledger holds no token entries and no model
 * cost, and every task ran as scheduled.
 * Run: tsx test/idle-day.test.ts
 */
import assert from "node:assert/strict";
import { devStore } from "@enidjs/server";
import { createEnidApp } from "../src/app";

const MONDAY = Date.parse("2026-11-23T00:00:00Z"); // a Monday, so the weekly report is due at 07:00
let now = MONDAY;
const store = await devStore();
let hostRuns = 0;
const app = createEnidApp({
  projectId: "idle",
  storage: store,
  inline: false,
  clock: () => new Date(now),
  schedules: { "site.hourly": { cron: "0 * * * *", run: async () => void hostRuns++ } },
});
await app.ready;

for (let minute = 0; minute < 24 * 60; minute++) {
  now = MONDAY + minute * 60_000;
  await app.tick();
}

const runs = [...store.taskRuns.values()].filter((r) => r.projectId === "idle");
const count = (task: string) => runs.filter((r) => r.task === task && r.status === "succeeded").length;
assert.equal(count("enid.monitor"), 96, "the monitor every 15 minutes");
// The first tick also runs each task's latest missed slot (the executor's catch-up): yesterday's
// 06:00 scan and last Monday's report, then today's.
assert.equal(count("enid.seo"), 2, "the SEO scanner: the missed slot, then today's");
assert.equal(count("enid.report"), 2, "the weekly report: last Monday's missed slot, then today's");
assert.equal(count("site.hourly"), 24);
assert.equal(hostRuns, 24);
const costs = store.costs.filter((c) => c.projectId === "idle");
assert.deepEqual(
  costs.filter((c) => c.kind === "tokens_in" || c.kind === "tokens_out"),
  [],
  "no model tokens, routine or idle",
);
assert.ok(costs.length > 0, "the routine runs are metered (compute time), so the ledger is not empty by accident");
console.log(
  `ok  A3.3: a simulated day of routine and idle runs (${runs.length} task runs, ${costs.length} ledger entries) spends zero model tokens`,
);
console.log("\n1 checks passed");
