/**
 * The docs eval (BUILD_PLAN M2-8; acceptance A2.2): a coding agent given only the bundled docs
 * completes the quickstart in at least 4 of 5 runs.
 *
 *   tsx eval/run.ts                 5 runs with Claude (an `ant auth login` profile, or ANTHROPIC_API_KEY
 *                                   exported or in apps/docs/.env)
 *   tsx eval/run.ts --runs 1        one run
 *   tsx eval/run.ts --scripted      the scripted stand-in: proves the harness and grading, no model
 *
 * Options: --model <id> (default ENID_EVAL_MODEL, else claude-opus-5-5), --max-iterations <n>
 * (default 40), --keep (keep each run's app in .eval-runs/). Each run gets a fresh app; grading
 * reads the live site. The report is written to .eval-runs/report-<time>.json. Exit code 0 when
 * the pass rate is at least 80% (4 of 5), 1 otherwise.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runClaude, type AgentResult } from "./agent";
import { createSandbox, grade, TASK, tools, type Grade } from "./harness";
import { runScripted } from "./scripted";

const { values: o } = parseArgs({
  options: {
    runs: { type: "string" },
    scripted: { type: "boolean" },
    model: { type: "string" },
    "max-iterations": { type: "string" },
    keep: { type: "boolean" },
  },
});
const runs = Number(o.runs ?? (o.scripted ? 1 : 5));
const model = o.model ?? process.env.ENID_EVAL_MODEL ?? "claude-opus-5-5";
const maxIterations = Number(o["max-iterations"] ?? 40);
if (!Number.isInteger(runs) || runs < 1 || !Number.isInteger(maxIterations) || maxIterations < 1) {
  console.error("--runs and --max-iterations take whole numbers from 1.");
  process.exit(2);
}
if (!o.scripted) {
  // Credentials, in the SDK's order: an exported key, else apps/docs/.env (gitignored), else
  // the `ant auth login` profile (~/.config/anthropic, or ANTHROPIC_CONFIG_DIR / ANTHROPIC_PROFILE).
  const envFile = fileURLToPath(new URL("../.env", import.meta.url));
  if (existsSync(envFile) && !process.env.ANTHROPIC_API_KEY) process.loadEnvFile(envFile);
  // An empty ANTHROPIC_API_KEY= line means "no key", not an empty key that hides the profile.
  if (!process.env.ANTHROPIC_API_KEY?.trim()) delete process.env.ANTHROPIC_API_KEY;
  const configDir = process.env.ANTHROPIC_CONFIG_DIR ?? join(homedir(), ".config", "anthropic");
  const hasProfile = Boolean(process.env.ANTHROPIC_PROFILE) || existsSync(join(configDir, "active_config"));
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN && !hasProfile) {
    console.error(
      "No Claude credentials. Run `ant auth login`, or put ANTHROPIC_API_KEY=<your key> in apps/docs/.env (gitignored) or export it, then run this again. --scripted needs none.",
    );
    process.exit(2);
  }
}

const task = (base: string) => `You are working in a Next.js app that uses Enid. Its dev server is running at ${base}.
You have never used Enid. Everything you need is in its bundled documentation at node_modules/@enidjs/next/docs/; start with llms.txt there. Do not guess how Enid works: read the docs.
The enid CLI is installed and configured for this site (ENID_URL and ENID_TOKEN are set); run it with the run_enid tool.

Complete this task on the site:
1. Change the home page's main headline to exactly: ${TASK.headline}
2. Add a page at /about whose title is "${TASK.aboutTitle}", with a heading that reads "${TASK.aboutTitle}" and a paragraph that reads exactly: ${TASK.aboutText}
3. Publish the changes so they are live, then check them with http_get.

When everything is live, reply with a short summary of what you did.`;

interface RunRecord {
  run: number;
  pass: boolean;
  grade: Grade | null;
  error: string | null;
  agent: Omit<AgentResult, "final"> | null;
  summary: string | null;
  seconds: number;
}

const records: RunRecord[] = [];
const log = (line: string) => console.log(line);
console.log(`Docs eval: ${runs} run(s), ${o.scripted ? "scripted stand-in" : `model ${model}`}`);

for (let run = 1; run <= runs; run++) {
  const started = Date.now();
  console.log(`\nRun ${run}/${runs}`);
  const record: RunRecord = { run, pass: false, grade: null, error: null, agent: null, summary: null, seconds: 0 };
  const sb = await createSandbox(`run-${run}`).catch((e: Error) => {
    record.error = `setup: ${e.message}`;
    return null;
  });
  if (sb) {
    try {
      const t = tools(sb);
      if (o.scripted) {
        // Grading must fail on the untouched site, or a pass would mean nothing.
        const untouched = await grade(sb);
        if (untouched.checks.some((c) => c.ok))
          throw new Error(`grading passed checks on an untouched site: ${JSON.stringify(untouched.checks)}`);
        log("  grading: every check fails on the untouched site");
        record.summary = await runScripted(t, log);
      } else {
        const result = await runClaude(task(sb.base), t, { model, maxIterations, log });
        const { final, ...rest } = result;
        record.agent = rest;
        record.summary = final.slice(0, 2000);
        if (result.stopReason === "refusal") record.error = "the model declined the task";
      }
    } catch (e) {
      record.error = (e as Error).message;
    }
    try {
      record.grade = await grade(sb);
      record.pass = record.grade.pass && !record.error;
    } catch (e) {
      record.error ??= `grading: ${(e as Error).message}`;
    }
    await sb.stop();
    if (!o.keep) rmSync(sb.root, { recursive: true, force: true });
  }
  record.seconds = Math.round((Date.now() - started) / 1000);
  for (const c of record.grade?.checks ?? [])
    console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok || !c.detail ? "" : ` (${c.detail})`}`);
  if (record.error) console.log(`  error: ${record.error}`);
  if (record.agent)
    console.log(
      `  ${record.agent.turns} turns, ${record.agent.costUsd === null ? "cost unknown" : `about $${record.agent.costUsd.toFixed(2)}`}`,
    );
  console.log(`  ${record.pass ? "PASS" : "FAIL"} in ${record.seconds}s`);
  records.push(record);
}

const passes = records.filter((r) => r.pass).length;
const rate = passes / runs;
const cost = records.reduce((sum, r) => sum + (r.agent?.costUsd ?? 0), 0);
const outDir = fileURLToPath(new URL("../.eval-runs/", import.meta.url));
mkdirSync(outDir, { recursive: true });
const reportPath = join(outDir, `report-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(reportPath, JSON.stringify({ model: o.scripted ? "scripted" : model, runs, passes, rate, costUsd: cost, records }, null, 2));
console.log(
  `\n${passes}/${runs} passed (${Math.round(rate * 100)}%; the bar is 80%).${o.scripted ? "" : ` Estimated cost $${cost.toFixed(2)}.`}`,
);
console.log(`Report: ${reportPath}`);
process.exitCode = rate >= 0.8 ? 0 : 1;
