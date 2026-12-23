/**
 * Builds the targets and scores them: pnpm bench.
 *
 *   pnpm bench                                build all three with the reference build, and score them
 *   pnpm bench --target booking               one target (repeat for more)
 *   pnpm bench --steps 1                      build and score only the first step (1 to 3)
 *   pnpm bench --target booking --app <dir>   score an app someone else built (in <dir>), with
 *        --builder <name> --minutes <n> --cost-usd <n> --person-actions <n>  what building it took
 *   --out <dir>    where results.json and report.md go (default benchmarks/real-sites/out)
 *   --keep         leave the built apps on disk, and print where
 *
 * No model is called, here or in any check. The exit code is 0 when the run finished, whatever the
 * score: the score is the result. With --at-least <n>, fewer than n checks passed exits 1.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { booking } from "../targets/booking/build";
import { helpdesk } from "../targets/helpdesk/build";
import { restaurant } from "../targets/restaurant/build";
import { createApp, removeApp, startApp } from "./app";
import { Builder } from "./builder";
import { People } from "./people";
import { report, runChecks, score, type TargetResult } from "./score";
import type { Target } from "./target";

const TARGETS: Record<string, Target> = { restaurant, booking, helpdesk };

const { values: o } = parseArgs({
  // pnpm passes its own "--" along.
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    target: { type: "string", multiple: true },
    steps: { type: "string", default: "3" },
    app: { type: "string" },
    builder: { type: "string" },
    minutes: { type: "string", default: "0" },
    "cost-usd": { type: "string", default: "0" },
    "person-actions": { type: "string", default: "0" },
    "at-least": { type: "string", default: "0" },
    out: { type: "string" },
    keep: { type: "boolean", default: false },
  },
});
const stop = (message: string): never => {
  console.error(message);
  process.exit(2);
};
const amount = (name: "steps" | "minutes" | "cost-usd" | "person-actions" | "at-least") => {
  const n = Number(o[name]);
  return Number.isFinite(n) && n >= 0 ? n : stop(`--${name} is a number of 0 or more.`);
};
const steps = amount("steps");
if (![1, 2, 3].includes(steps)) stop("--steps is 1, 2, or 3.");
const names = o.target ?? Object.keys(TARGETS);
for (const n of names) if (!TARGETS[n]) stop(`There is no target "${n}". Use ${Object.keys(TARGETS).join(", ")}.`);
if (o.app && names.length !== 1) stop("--app scores one app, so name its target too: --target booking --app <dir>.");

const browser = await chromium.launch().catch((e: unknown) => {
  if (/Executable doesn't exist/.test(String(e)))
    stop("The checks need a browser. Install it once: pnpm --filter real-sites-benchmark exec playwright install chromium");
  throw e;
});

/** Builds one target (or takes the app it is given) and scores it. */
async function run(key: string): Promise<TargetResult> {
  const target = TARGETS[key] as Target;
  const say = (line: string) => console.log(`${key}: ${line}`);
  const dir = o.app ? resolve(o.app) : createApp(key, target.template);
  const app = await startApp(dir);
  const people = new People(browser, app);
  try {
    let build = {
      builder: o.builder ?? "someone else",
      buildSeconds: amount("minutes") * 60,
      costUsd: amount("cost-usd"),
      personActions: amount("person-actions"),
      blockers: [] as TargetResult["blockers"],
    };
    if (!o.app) {
      const started = performance.now();
      const b = await Builder.start(app, people);
      for (const [i, s] of target.steps.slice(0, steps).entries()) {
        b.step = i + 1;
        say(`building step ${i + 1}, ${s.title}`);
        // A step that cannot be built is a result too: it is written down, and the rest is scored.
        await s.build(b).catch((e: unknown) => b.blocked(`Build ${s.title}`, e instanceof Error ? e.message : String(e)));
      }
      const buildSeconds = (performance.now() - started) / 1000;
      build = { builder: "reference build, no model", buildSeconds, costUsd: 0, personActions: b.personActions, blockers: b.blockers };
    }
    const mark = `m${Date.now().toString(36)}`;
    const checks = await runChecks(target.checks.filter((c) => c.step <= steps), { app, people, mark }); // prettier-ignore
    for (const c of checks) say(`${c.passed ? "pass" : "FAIL"}  ${c.title}${c.why ? `: ${c.why}` : ""}`);
    const titles = target.steps.slice(0, steps).map((s) => s.title);
    return score({ target: target.name, ...build }, titles, checks);
  } finally {
    await app.stop();
    if (o.keep) say(`the app is in ${dir}`);
    else if (!o.app) removeApp(dir);
  }
}

// The targets share nothing, so they are built and scored at the same time.
const settled = await Promise.allSettled(names.map(run));
await browser.close();
const broken = settled.filter((r) => r.status === "rejected");
for (const r of broken) console.error(r.reason);
const results = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));

const out = resolve(o.out ?? join(fileURLToPath(new URL("..", import.meta.url)), "out"));
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
writeFileSync(join(out, "report.md"), report(results));
console.log(`\n${report(results)}\nWritten to ${out}`);
if (broken.length) process.exitCode = 1;
const passed = results.reduce((n, r) => n + r.passed, 0);
if (passed < amount("at-least")) {
  console.error(`${passed} checks passed; at least ${o["at-least"]} should.`);
  process.exitCode = 1;
}
