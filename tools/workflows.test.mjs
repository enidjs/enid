/**
 * Fork safety for the GitHub Actions workflows (launch automation §3: "Safe CI for forks").
 *
 * A pull request from a fork is untrusted code. It must run every test, with no secrets and
 * read-only permissions, and nothing that costs money or publishes may run on it. This checks
 * every file in .github/workflows/ against these rules, then plants each kind of mistake in a
 * made-up workflow and checks that it is caught, so a rule cannot silently stop working.
 *
 *  1. Triggers are only push, pull_request, schedule, workflow_dispatch, or merge_group. Never
 *     pull_request_target or workflow_run: both run fork-supplied events with the base
 *     repository's secrets and a write token.
 *  2. The workflow sets `permissions` at the top, and only to read or none.
 *  3. A job may ask for a write permission only in a workflow that pull requests cannot start,
 *     and only behind an `environment` (where the owner adds a required reviewer).
 *  4. A workflow that pull requests can start references no secret at all.
 *  5. The maintainer-only workflows (the live smoke tests, the docs eval, the release, the site image, the docs
 *     deploy) exist and cannot be started by a pull request.
 *  6. Every checkout sets `persist-credentials: false`.
 *  7. No `run:` script interpolates `${{ github.event.* }}`, `github.head_ref`, or `inputs.*`
 *     (script injection); pass them through `env:` instead.
 *  8. No job runs on a self-hosted runner.
 *
 * It also checks that the nightly policy comparison cannot pass when one of its shards did not.
 *
 * Run: node tools/workflows.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { parseYaml } from "./yaml.mjs";

const root = new URL("..", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};

/* ---------- the rules ---------- */

const ALLOWED_TRIGGERS = new Set(["push", "pull_request", "schedule", "workflow_dispatch", "merge_group"]);
const PR_TRIGGERS = new Set(["pull_request", "merge_group"]);
const READ_LEVELS = new Set(["read", "none"]);
/** Live smoke tests, the paid docs eval, the release, the docs deploy, and the site image: never from a pull request. */
export const MAINTAINER_ONLY = ["agents-smoke.yml", "docs-eval.yml", "release.yml", "docs-deploy.yml", "site-image.yml"];

const triggersOf = (wf) => {
  const on = wf.on;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on;
  return Object.keys(on ?? {});
};

const permissionProblems = (perms, where) => {
  if (perms === "read-all" || (perms && typeof perms === "object" && Object.keys(perms).length === 0)) return [];
  if (typeof perms === "string") return [`${where}: permissions "${perms}" is not read-only. Use "contents: read".`];
  return Object.entries(perms)
    .filter(([, level]) => !READ_LEVELS.has(level))
    .map(([scope, level]) => `${where}: "${scope}: ${level}" is a write permission`);
};

/** Every step of every job, with where it is. */
function* steps(wf) {
  for (const [jobId, job] of Object.entries(wf.jobs ?? {})) {
    for (const [n, step] of (job?.steps ?? []).entries()) yield { jobId, n, step };
  }
}

/** Returns what is wrong with one workflow, as fix instructions. An empty list means it is safe. */
export function checkWorkflow(file, text) {
  const problems = [];
  let wf;
  try {
    wf = parseYaml(text);
  } catch (e) {
    return [`${file}: ${e.message}. Keep workflows to plain YAML (no anchors or flow mappings).`];
  }
  const triggers = triggersOf(wf);
  if (triggers.length === 0) problems.push(`${file}: no "on:" triggers found`);
  for (const t of triggers) {
    if (!ALLOWED_TRIGGERS.has(t)) {
      problems.push(
        `${file}: the trigger "${t}" is not allowed. pull_request_target and workflow_run run fork-supplied events with secrets and a write token; use pull_request (no secrets), or push/schedule/workflow_dispatch for maintainer-only work.`,
      );
    }
  }
  const prReachable = triggers.some((t) => PR_TRIGGERS.has(t));

  if (wf.permissions === undefined) {
    problems.push(`${file}: set "permissions:" at the top of the workflow, to "contents: read".`);
  } else {
    for (const p of permissionProblems(wf.permissions, `${file} (top level)`)) {
      problems.push(`${p}. The top-level permissions must be read-only; grant a write permission on the one job that needs it.`);
    }
  }

  for (const [jobId, job] of Object.entries(wf.jobs ?? {})) {
    if (job?.permissions !== undefined) {
      const writes = permissionProblems(job.permissions, `${file} job "${jobId}"`);
      if (writes.length && prReachable) {
        problems.push(...writes.map((p) => `${p}, in a workflow pull requests can start. Move this job to a maintainer-only workflow.`));
      } else if (writes.length && !job.environment) {
        problems.push(...writes.map((p) => `${p} without an environment. Add "environment:" so a required reviewer approves the run.`));
      }
    }
    const runsOn = JSON.stringify(job?.["runs-on"] ?? "");
    if (/self-hosted/.test(runsOn)) {
      problems.push(`${file} job "${jobId}": runs on a self-hosted runner. Use a GitHub-hosted runner (ubuntu-latest).`);
    }
  }

  if (prReachable && /\$\{\{\s*secrets\./.test(text)) {
    problems.push(
      `${file}: references a secret, and pull requests can start it. Same-repository pull requests would receive it. Move the step to a maintainer-only workflow (push to main, schedule, or workflow_dispatch).`,
    );
  }
  if (MAINTAINER_ONLY.includes(file) && prReachable) {
    problems.push(`${file} is maintainer-only (live models, money, or publishing). Remove its pull_request trigger.`);
  }

  for (const { jobId, n, step } of steps(wf)) {
    const where = `${file} job "${jobId}" step ${n + 1}`;
    if (typeof step?.uses === "string" && /^actions\/checkout@/.test(step.uses)) {
      if (step.with?.["persist-credentials"] !== "false") {
        problems.push(`${where}: actions/checkout must set "persist-credentials: false", so later steps cannot reuse the token.`);
      }
    }
    if (typeof step?.run === "string") {
      for (const [expr] of step.run.matchAll(/\$\{\{[^}]*\}\}/g)) {
        if (/github\.event\.|github\.head_ref|\binputs\./.test(expr)) {
          problems.push(
            `${where}: "${expr}" is interpolated into a script (script injection). Pass it through "env:" and use "$NAME" instead.`,
          );
        }
      }
    }
  }
  return problems;
}

/* ---------- the reader reads the real workflows correctly ---------- */

const ci = parseYaml(read(".github/workflows/ci.yml"));
assert.deepEqual(Object.keys(ci.on).sort(), ["pull_request", "push", "schedule"], "the YAML reader misread ci.yml's triggers");
assert.deepEqual(ci.on.push.branches, ["main"]);
assert.deepEqual(ci.permissions, { contents: "read" });
assert.equal(ci.jobs.check.steps[0].with["persist-credentials"], "false");
assert.ok(ci.jobs.postgres.services.postgres.options.includes("--health-retries 20"), "folded scalars must be read");
assert.ok(
  ci.jobs.secrets.steps.some((s) => typeof s.run === "string" && s.run.includes("sha256sum --check")),
  "literal scalars must be read",
);
const release = parseYaml(read(".github/workflows/release.yml"));
assert.equal(release.jobs.publish.permissions["id-token"], "write");
assert.equal(release.jobs.publish.environment, "npm");
ok("the YAML reader reads ci.yml and release.yml as GitHub does");

/* ---------- every workflow in the repository is fork-safe ---------- */

const files = readdirSync(new URL(".github/workflows/", root)).filter((f) => /\.ya?ml$/.test(f));
assert.ok(files.length > 0, "no workflows found in .github/workflows/");
const problems = files.flatMap((f) => checkWorkflow(f, read(`.github/workflows/${f}`)));
assert.deepEqual(problems, [], `workflows that are not fork-safe:\n  ${problems.join("\n  ")}`);
ok(`all ${files.length} workflows are fork-safe: allowed triggers, read-only tokens, no secrets on pull requests`);

for (const f of MAINTAINER_ONLY) {
  assert.ok(
    files.includes(f),
    `${f} is missing. The maintainer-only workflows are ${MAINTAINER_ONLY.join(", ")}; update MAINTAINER_ONLY if one was renamed.`,
  );
}
ok(`the maintainer-only workflows exist and pull requests cannot start them: ${MAINTAINER_ONLY.join(", ")}`);

assert.ok(triggersOf(ci).includes("pull_request"), "ci.yml must run on pull_request, so contributors' changes are tested");
assert.ok(!/\$\{\{\s*secrets\./.test(read(".github/workflows/ci.yml")), "ci.yml must not reference secrets");
ok("ci.yml runs on every pull request, with no secrets");

/* ---------- the nightly policy comparison fails unless every shard passed ---------- */

/** What would let policy-nightly.yml pass with a shard failed, stopped, or missing. */
function checkShards(text) {
  const { compare, complete } = parseYaml(text).jobs;
  const problems = [];
  const said = (steps, wanted) => steps.some((s) => typeof s.run === "string" && s.run.includes(wanted));
  if (compare.strategy["fail-fast"] !== "false") problems.push('compare: set "fail-fast: false", so every shard reports what it finds.');
  const comparison = compare.steps.find((s) => typeof s.run === "string" && s.run.includes("test:policy-full"));
  if (!(Number(comparison?.["timeout-minutes"]) < Number(compare["timeout-minutes"])))
    problems.push(
      "compare: give the comparison step a shorter timeout-minutes than its job. GitHub calls a job that ran out of time cancelled, and the run too.",
    );
  if (comparison?.env?.SHARD !== "${{ matrix.shard }}/${{ strategy.job-total }}")
    problems.push("compare: give each job its shard as matrix.shard of strategy.job-total, so the number of shards is stated once.");
  if (complete?.needs !== "compare" || complete?.if !== "always()")
    problems.push('complete: set "needs: compare" and "if: always()", so it also runs, and fails, after a shard that did not pass.');
  if (complete?.steps[0].env?.RESULT !== "${{ needs.compare.result }}" || !said(complete.steps.slice(0, 1), '[ "$RESULT" != "success" ]'))
    problems.push("complete: its first step must fail unless needs.compare.result is success.");
  if (!said(complete?.steps ?? [], "test:policy-full --check"))
    problems.push("complete: run test:policy-full --check on the shards' records.");
  for (const [id, job] of Object.entries({ compare, complete }))
    if (job?.["continue-on-error"] !== undefined || job?.steps.some((s) => s["continue-on-error"] !== undefined))
      problems.push(`${id}: remove continue-on-error, which reports a failure as success.`);
  return problems;
}
const nightly = read(".github/workflows/policy-nightly.yml");
assert.deepEqual(checkShards(nightly), [], "policy-nightly.yml could pass without comparing every input");
for (const [from, to] of [
  ["fail-fast: false", "fail-fast: true"],
  ["        timeout-minutes: 150\n", ""],
  ["/${{ strategy.job-total }}\n", "/8\n"],
  ["    if: always()\n", ""],
  ['!= "success"', '= "failure"'],
  ["--check", "--shard"],
  ["    needs: compare\n", "    needs: compare\n    continue-on-error: true\n"],
]) {
  const broken = nightly.replace(from, to);
  assert.notEqual(broken, nightly, `the planted mistake "${from}" did not change the workflow; fix the test`);
  assert.ok(checkShards(broken).length > 0, `the check missed a planted mistake: ${from} became ${to || "nothing"}`);
}
ok("the nightly policy comparison fails when a shard failed, was stopped, or is missing");

/* ---------- each rule catches its mistake ---------- */

const SAFE = `name: probe
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - run: pnpm test
`;
assert.deepEqual(checkWorkflow("probe.yml", SAFE), [], "the safe probe must pass");

const planted = {
  pull_request_target: SAFE.replace("  pull_request:\n", "  pull_request_target:\n"),
  workflow_run: SAFE.replace("  pull_request:\n", "  workflow_run:\n    workflows: [ci]\n"),
  "no top-level permissions": SAFE.replace("permissions:\n  contents: read\n", ""),
  "write-all at the top": SAFE.replace("permissions:\n  contents: read\n", "permissions: write-all\n"),
  "a write at the top": SAFE.replace("  contents: read\n", "  contents: write\n"),
  "a job write on a pull request": SAFE.replace("    runs-on:", "    permissions:\n      pull-requests: write\n    runs-on:"),
  "a secret on a pull request": SAFE.replace(
    "      - run: pnpm test\n",
    "      - run: pnpm test\n        env:\n          KEY: ${{ secrets.ANTHROPIC_API_KEY }}\n",
  ),
  "checkout keeps credentials": SAFE.replace("          persist-credentials: false\n", "          fetch-depth: 0\n"),
  "script injection": SAFE.replace("      - run: pnpm test\n", '      - run: echo "${{ github.event.pull_request.title }}"\n'),
  "self-hosted runner": SAFE.replace("runs-on: ubuntu-latest", "runs-on: [self-hosted, linux]"),
};
for (const [mistake, text] of Object.entries(planted)) {
  assert.notEqual(text, SAFE, `the planted mistake "${mistake}" did not change the probe; fix the test`);
  assert.ok(checkWorkflow("probe.yml", text).length > 0, `the check missed a planted mistake: ${mistake}`);
}
const maintainerOnly = SAFE.replace("  pull_request:\n", "");
assert.deepEqual(checkWorkflow("probe.yml", maintainerOnly), []);
assert.ok(checkWorkflow("release.yml", SAFE).length > 0, "a maintainer-only workflow with a pull_request trigger must fail");
const writeNoEnv = maintainerOnly.replace("    runs-on:", "    permissions:\n      id-token: write\n    runs-on:");
assert.ok(checkWorkflow("probe.yml", writeNoEnv).length > 0, "a write permission without an environment must fail");
assert.deepEqual(checkWorkflow("probe.yml", writeNoEnv.replace("    runs-on:", "    environment: npm\n    runs-on:")), []);
ok(`each of the ${Object.keys(planted).length + 2} planted mistakes is caught, and the safe forms pass`);

console.log(`\n${passed} checks passed`);
