/**
 * Budget scopes, limits, run limits, and prices (BUILD_PLAN M3-10).
 * Run: tsx src/budgets.test.ts
 */
import assert from "node:assert/strict";
import { budgetLimitProblems, budgetScopeProblem, costOf, pricesProblems, runLimitOf, type BudgetLimit } from "./budgets";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

test("scopes are the project, the ask endpoint, or a typed id, as the database allows", () => {
  for (const ok of ["project", "ask-endpoint", "agent:core.seo", "task:report.weekly", "delivery:lead.crm", "link:shop.example"])
    assert.equal(budgetScopeProblem(ok), null, ok);
  for (const bad of ["", "Project", "agent:", "task:Report", "user:owner", "project ", "agent:x y", 42, null])
    assert.match(budgetScopeProblem(bad) ?? "", /is not a budget scope/, String(bad));
});

test("a limit to set: scope, period, and dollars with at most six decimals; nothing else", () => {
  assert.deepEqual(budgetLimitProblems({ scope: "project", period: "month", limitUsd: 20 }), []);
  assert.deepEqual(budgetLimitProblems({ scope: "task:x", period: "run", limitUsd: 0.000001 }), []);
  assert.deepEqual(budgetLimitProblems({ scope: "project", period: "day", limitUsd: 0 }), [], "zero means nothing may be spent");
  const all = budgetLimitProblems({ scope: "?", period: "year", limitUsd: 1e7, by: "me" });
  assert.equal(all.length, 4);
  assert.match(all.join(" "), /"by" is not a budget field.*not a budget scope.*period is hour, day, month, or run.*from 0 to 1000000/);
  assert.match(budgetLimitProblems([]).join(""), /Send/);
  assert.match(budgetLimitProblems({ scope: "project", period: "day", limitUsd: Number.NaN }).join(""), /limitUsd/);
});

test("a run's limit is the lowest run limit among its scopes", () => {
  const limits: BudgetLimit[] = [
    { scope: "project", period: "run", limitUsd: 5, setBy: "user:o", setAt: "" },
    { scope: "task:report", period: "run", limitUsd: 2, setBy: "user:o", setAt: "" },
    { scope: "task:other", period: "run", limitUsd: 0.5, setBy: "user:o", setAt: "" },
    { scope: "project", period: "day", limitUsd: 1, setBy: "user:o", setAt: "" },
  ];
  assert.equal(runLimitOf(limits, ["project", "task:report"]), 2);
  assert.equal(runLimitOf(limits, ["project", "task:new"]), 5);
  assert.equal(runLimitOf(limits.slice(3), ["project"]), null, "day and month limits are not run limits");
});

test("prices: per millisecond, per gigabyte; zero unless set; rounded to a millionth", () => {
  assert.equal(costOf("compute_ms", 1500), 0);
  assert.equal(costOf("compute_ms", 1500, { computeMsUsd: 0.0001 }), 0.15);
  assert.equal(costOf("egress", 2_000_000_000, { egressGbUsd: 0.09 }), 0.18);
  assert.equal(costOf("storage", 500_000_000, { storageGbUsd: 0.023 }), 0.0115);
  assert.equal(costOf("egress", 1, { egressGbUsd: 0.09 }), 0, "a byte rounds to nothing");
  assert.equal(costOf("tokens_in", 1000, { computeMsUsd: 1 }), 0, "tokens are priced by the ModelGateway, not here");
  assert.deepEqual(pricesProblems({ computeMsUsd: 0.1, egressGbUsd: 0, storageGbUsd: 1 }), []);
  assert.match(
    pricesProblems({ gpuUsd: 1, egressGbUsd: -1 }).join(" "),
    /prices\.gpuUsd is not a price.*egressGbUsd is a number of dollars/,
  );
  assert.match(pricesProblems("free").join(""), /prices is/);
});

test("an hourly limit (M4-15, phase 0): accepted, and never a run limit", () => {
  assert.deepEqual(budgetLimitProblems({ scope: "agent:core.seo", period: "hour", limitUsd: 0.5 }), []);
  const limits: BudgetLimit[] = [{ scope: "project", period: "hour", limitUsd: 1, setBy: "user:o", setAt: "" }];
  assert.equal(runLimitOf(limits, ["project"]), null);
});

console.log(`\n${passed} tests passed`);
