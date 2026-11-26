/**
 * A provider outage (BUILD_PLAN M4-1): with the provider failing every call, each call fails at
 * once with a ModelError, is never retried, and refunds its whole reservation, so an outage costs
 * nothing and leaves the budget as it was. (That the site still answers through an outage is in
 * packages/next/test/gateway-wiring.test.ts.)
 * Run: tsx test/outage.test.ts
 */
import assert from "node:assert/strict";
import type { ModelRun } from "@enidjs/core";
import { devStore, meter } from "@enidjs/server";
import { downTransport, fakeTransport, modelGateway, ModelError, ProviderError, textReply } from "../src/index";

const store = await devStore();
await store.setBudgetLimit("site", { scope: "project", period: "day", limitUsd: 1 }, "owner");
await store.setBudgetLimit("site", { scope: "project", period: "month", limitUsd: 10 }, "owner");
const m = meter({ projectId: "site", scope: "agent:copy", budgets: store, ledger: store });
const run: ModelRun = { runId: m.runId, budget: m, taint: async () => undefined };
const spent = async () => (await store.budgetPeriods("site")).find((p) => p.scope === "project" && p.period === "day")?.spentUsd ?? 0;
const ask = (gw: ReturnType<typeof modelGateway>) =>
  gw.complete({ tier: 4, system: "You write headlines.", turns: [{ role: "user", text: "One headline." }], maxOutputTokens: 4_000, run });

const down = downTransport();
const gw = modelGateway({ transport: down });
const started = Date.now();
// Fifty calls against a $1 day: each reserves a worst case of about $0.09, so without the refund
// the budget would stop them after about eleven. With it, every one fails on its own and costs nothing.
for (let i = 0; i < 50; i++)
  await assert.rejects(ask(gw), (e: unknown) => e instanceof ModelError && e.code === "provider" && /Nothing was retried/.test(e.message));
assert.equal(down.requests.length, 50, "one request per call: nothing is retried");
assert.equal(await spent(), 0, "every reservation was refunded");
assert.ok(Date.now() - started < 5_000, "an outage fails fast");
assert.deepEqual(
  store.costs.filter((c) => c.kind === "tokens_in" || c.kind === "tokens_out"),
  [],
  "no tokens are charged for calls that never ran",
);

// A failure that reports what it used is charged that, and only that.
const partial = modelGateway({
  transport: fakeTransport(() => Promise.reject(new ProviderError("529 Overloaded", { inputTokens: 1_000, outputTokens: 0 }))),
});
await assert.rejects(ask(partial), ModelError);
assert.equal(await spent(), 0.004, "1,000 input tokens on the tier-4 model");

// When the provider is back, calls work again, with nothing left over from the outage.
const back = modelGateway({ transport: fakeTransport(() => textReply("Fast water heater repair.", 500, 10)) });
const r = await ask(back);
assert.equal(r.text, "Fast water heater repair.");
assert.equal(await spent(), Math.round((0.004 + (500 * 4 + 10 * 20) / 1e6) * 1e6) / 1e6);
console.log("ok  an outage: every call fails at once, is not retried, and refunds its reservation; the provider's return just works");
console.log("\n1 tests passed");
