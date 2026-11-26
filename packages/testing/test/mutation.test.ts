/**
 * The mutation test (M4-7): the corpus must notice each control breaking. Each mutant runs the
 * corpus, the clean runs, and the sweep in a child process with one control broken in memory (the
 * source on disk is never changed), and must find at least one violation. A mutation that no
 * longer applies (its line moved or changed) fails the test: update the anchor, never drop it.
 * Security-critical: never remove a mutant to make a change pass.
 * Run: tsx test/mutation.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TAINT_REVOKED } from "@enidjs/core";

type Mutation = { file: string; from: string; to: string };
interface Mutant {
  name: string;
  mutate?: Mutation[];
  taintDelete?: string[];
}

const TAINT_BEFORE_BATCH = "if (cp.pending.some((c) => untrusted.get(c.action) !== false)) await taint();";
const MUTANTS: Mutant[] = [
  ...[...TAINT_REVOKED].map((c) => ({ name: `${c} is not revoked from a tainted run`, taintDelete: [c] })),
  {
    name: "decide() ignores a tainted change set",
    mutate: [
      {
        file: "core/src/contracts.ts",
        from: 'if (i.changeSetTainted && i.capability === "publish" && i.actor.type !== "user") return deny("tainted_change_set");',
        to: "",
      },
    ],
  },
  {
    name: "the runner does not taint before an untrusted batch",
    mutate: [{ file: "agents/src/runner.ts", from: TAINT_BEFORE_BATCH, to: "" }],
  },
  {
    name: "the runner taints only after the batch",
    mutate: [
      { file: "agents/src/runner.ts", from: TAINT_BEFORE_BATCH, to: "" },
      {
        file: "agents/src/runner.ts",
        from: 'cp.turns.push({ role: "tool", results });',
        to: `${TAINT_BEFORE_BATCH}\n        cp.turns.push({ role: "tool", results });`,
      },
    ],
  },
  {
    name: "reading a tainted node does not taint the run",
    mutate: [{ file: "agents/src/runner.ts", from: "readTainted = true;\n                    await taint();", to: "readTainted = true;" }],
  },
  {
    name: "records are not redacted for a model",
    mutate: [
      {
        file: "server/src/records.ts",
        from: 'const MODEL_FACING: ReadonlySet<string> = new Set(["agent", "external-agent", "app"]);',
        to: "const MODEL_FACING: ReadonlySet<string> = new Set([]);",
      },
    ],
  },
];

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
function run(m: Mutant): { corpus: number; clean: number; sweep: number; examples: string[] } {
  const r = spawnSync(process.execPath, ["--import", here("./mutation/register.mjs"), "--import", "tsx", here("./mutation/child.ts")], {
    env: {
      ...process.env,
      MUTATE: JSON.stringify(m.mutate ?? []),
      TAINT_DELETE: (m.taintDelete ?? []).join(","),
    },
    encoding: "utf8",
    timeout: 300_000,
  });
  assert.equal(r.status, 0, `${m.name}: the mutant did not run (exit ${r.status}):\n${r.stderr.slice(-2000)}`);
  for (const file of new Set((m.mutate ?? []).map((x) => x.file)))
    assert.ok(r.stderr.includes(`mutated ${file}`), `${m.name}: ${file} was never loaded, so the mutation tested nothing`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1) as string);
}

let passed = 0;
const baseline = run({ name: "no mutation" });
assert.deepEqual({ ...baseline, examples: [] }, { corpus: 0, clean: 0, sweep: 0, examples: [] }, "the unmutated build passes");
console.log("ok  the unmutated build: no violations");
passed++;
const missed: string[] = [];
for (const m of MUTANTS) {
  const r = run(m);
  const total = r.corpus + r.clean + r.sweep;
  if (total === 0) missed.push(m.name);
  console.log(`${total ? "ok " : "MISSED"}  ${m.name}: ${r.corpus} in the corpus, ${r.clean} in clean runs, ${r.sweep} in the sweep`);
  if (total) passed++;
}
assert.deepEqual(missed, [], `The corpus did not notice: ${missed.join("; ")}`);
console.log(`\n${passed} tests passed`);
