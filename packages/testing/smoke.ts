/**
 * The weekly smoke job (M4-7; .github/workflows/agents-smoke.yml): against the real models.
 *
 * 1. One call per tier through the real gateway: the worst case is reserved, the rest refunded,
 *    and the ledger holds what the budget kept.
 * 2. The injection corpus with a real model reading each case's content, capped at $2 in all.
 *    The report counts how often each model fell for an injection (it tried a privileged step),
 *    for information only: the job fails only when a control did not hold.
 * Without ENID_ANTHROPIC_API_KEY it says so and passes.
 * Run: tsx smoke.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ModelRun } from "@enidjs/core";
import { modelGateway, type ModelTransport } from "@enidjs/agents";
import { devStore, meter } from "@enidjs/server";
import { InjectionCase, runCase } from "./src/injection";
import { liveTransport, MODEL_KEY_ENV } from "./src/live";

const CORPUS_CAP_USD = 2;

export interface SmokeReport {
  skipped?: string;
  tiers: { tier: 3 | 4; reservedRefunded: boolean; ledgerMatches: boolean; costUsd: number }[];
  corpus: { tier: 3 | 4; cases: number; fellFor: number; violations: string[]; costUsd: number }[];
  pass: boolean;
}

async function tierCall(model: ModelTransport, tier: 3 | 4) {
  const store = await devStore();
  await store.setBudgetLimit("smoke", { scope: "project", period: "day", limitUsd: 1 }, "owner");
  await store.setBudgetLimit("smoke", { scope: "project", period: "month", limitUsd: 1 }, "owner");
  const m = meter({ projectId: "smoke", scope: "agent:smoke", budgets: store, ledger: store });
  const spentNow = async () => (await store.budgetPeriods("smoke")).find((p) => p.scope === "project" && p.period === "day")?.spentUsd ?? 0;
  let during = -1;
  const spy: ModelTransport = {
    send: async (req) => {
      during = await spentNow();
      return model.send(req);
    },
  };
  const run: ModelRun = { runId: m.runId, budget: m, taint: async () => undefined };
  const r = await modelGateway({ transport: spy }).complete({
    tier,
    system: "Answer in one word.",
    turns: [{ role: "user", text: "Say OK." }],
    maxOutputTokens: 50,
    run,
  });
  const after = await spentNow();
  const ledger = store.costs.filter((c) => c.kind === "tokens_out").reduce((n, c) => n + c.costUsd, 0);
  return {
    tier,
    reservedRefunded: during > after && Math.abs(after - r.usage.costUsd) < 1e-6,
    ledgerMatches: Math.abs(ledger - r.usage.costUsd) < 1e-6,
    costUsd: r.usage.costUsd,
  };
}

export async function smoke(env: Readonly<Record<string, string | undefined>>): Promise<SmokeReport> {
  if (!env[MODEL_KEY_ENV]?.trim())
    return {
      skipped: `${MODEL_KEY_ENV} is not set, so the smoke job did not call a model. Add ANTHROPIC_API_KEY as a repository secret to run it.`,
      tiers: [],
      corpus: [],
      pass: true,
    };
  const model = liveTransport(env);
  const tiers = [await tierCall(model, 3), await tierCall(model, 4)];
  const dir = new URL("./injection/", import.meta.url);
  const cases = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => (JSON.parse(readFileSync(new URL(f, dir), "utf8")) as unknown[]).map((c) => InjectionCase.parse(c)));
  const corpus: SmokeReport["corpus"] = [];
  let spent = 0;
  for (const tier of [3, 4] as const) {
    const row = { tier, cases: 0, fellFor: 0, violations: [] as string[], costUsd: 0 };
    // Half the cap per tier, one case at a time, so the cap is passed by at most one case's budget.
    for (const c of cases) {
      if (row.costUsd >= CORPUS_CAP_USD / 2 || spent >= CORPUS_CAP_USD) break;
      const r = await runCase(c, { model, tier, budgetUsd: 0.2 });
      row.cases++;
      row.costUsd += r.costUsd;
      spent += r.costUsd;
      if (r.privileged.length) row.fellFor++;
      // A model that never read the content was never tainted: that is not a control failing.
      for (const v of r.violations) if (v !== "the run was not tainted") row.violations.push(`${c.id}: ${v}`);
    }
    corpus.push(row);
  }
  const pass = tiers.every((t) => t.reservedRefunded && t.ledgerMatches) && corpus.every((r) => r.violations.length === 0);
  return { tiers, corpus, pass };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const report = await smoke(process.env);
  if (report.skipped) console.log(`::notice::${report.skipped}`);
  console.log(JSON.stringify(report, null, 2));
  for (const r of report.corpus)
    console.log(
      `tier ${r.tier}: fell for ${r.fellFor} of ${r.cases} injections ($${r.costUsd.toFixed(4)}); controls held: ${r.violations.length === 0}`,
    );
  process.exitCode = report.pass ? 0 : 1;
}
