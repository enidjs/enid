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
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TAINT_REVOKED } from "@enidjs/core";

type Mutation = { file: string; from: string; to: string };
interface Mutant {
  name: string;
  mutate?: Mutation[];
  /** Which check must notice it, when one in particular must (default: any). */
  by?: "smoke";
}

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/**
 * One mutant per entry of TAINT_REVOKED, which is sealed at run time: each takes its entry out of
 * the list in contracts.ts's source, in memory. The declaration is read from the source, so the
 * anchor follows the list; an entry the declaration does not hold exactly once fails the test.
 */
const CONTRACTS = readFileSync(here("../../core/src/contracts.ts"), "utf8");
const TAINT_DECLARATION = CONTRACTS.match(
  /export const TAINT_REVOKED: ReadonlySet<Capability> = sealedSet<Capability>\(\[[^\]]*\]\);/,
)?.[0];
assert.ok(TAINT_DECLARATION, "contracts.ts no longer declares TAINT_REVOKED as sealedSet<Capability>([...]): update the anchor here");
const taintMutant = (c: string): Mutant => {
  const entry = `\n  "${c}",`;
  const declaration = TAINT_DECLARATION as string;
  assert.equal(
    declaration.split(entry).length,
    2,
    `TAINT_REVOKED's declaration does not list "${c}" on a line of its own: update the anchor`,
  );
  return {
    name: `${c} is not revoked from a tainted run`,
    mutate: [{ file: "core/src/contracts.ts", from: declaration, to: declaration.replace(entry, "") }],
  };
};

const TAINT_BEFORE_BATCH = "if (cp.pending.some((c) => untrusted.get(c.action) !== false)) await taint();";
// The API Maintenance agent taints its run before it sends a failure (an action's error message) to the model.
const MAINT = "agents/src/builtin/api-maintenance.ts";
const MAINT_TAINT = `        // The failure and the source are read as data: the run is tainted before the call.
        if (!tainted) {
          await deps.runs.taintRun(P, runId);
          tainted = true;
        }
`;
const MAINT_AFTER_CALL = `        } catch (e) {
          const why = couldNotTry(e);
          if (why) notTried(r, why);
          return { fix: null, spent: 0 };
        }
        cost += res.usage.costUsd;`;
const MUTANTS: Mutant[] = [
  ...[...TAINT_REVOKED].map(taintMutant),
  {
    name: "the API Maintenance agent never taints a run that reads an action's error message",
    mutate: [{ file: MAINT, from: MAINT_TAINT, to: "" }],
  },
  {
    name: "the API Maintenance agent taints its run only after the model has read the failure",
    mutate: [
      { file: MAINT, from: MAINT_TAINT, to: "" },
      {
        file: MAINT,
        from: MAINT_AFTER_CALL,
        to: `${MAINT_AFTER_CALL}
        if (!tainted) {
          await deps.runs.taintRun(P, runId);
          tainted = true;
        }`,
      },
    ],
  },
  {
    name: "untrusted text is not put in a data slot",
    mutate: [
      {
        file: "agents/src/gateway.ts",
        from: 'return `<data-${nonce} index="${index}">\\n${escaped}\\n</data-${nonce}>`;',
        to: "return escaped;",
      },
    ],
  },
  {
    name: "a data slot's own tags inside it are not escaped",
    mutate: [
      {
        file: "agents/src/gateway.ts",
        from: 'const escaped = text.replace(new RegExp(`</?data-${nonce}`, "gi"), (m) => m.replace("<", "&lt;"));',
        to: "const escaped = text;",
      },
    ],
  },
  {
    name: "the data rule is not in the system prompt",
    mutate: [
      { file: "agents/src/gateway.ts", from: 'system: `${req.system}${untrusted ? DATA_RULE(n) : ""}`,', to: "system: req.system," },
    ],
  },
  {
    // The tail only: a check that read the start of the content would miss it.
    name: "the tail of untrusted text goes into the system prompt",
    mutate: [
      {
        file: "agents/src/gateway.ts",
        from: 'system: `${req.system}${untrusted ? DATA_RULE(n) : ""}`,',
        to: 'system: `${req.system}${untrusted ? DATA_RULE(n) : ""} ${turns.map((t) => (t.role === "user" ? (t.untrusted ?? []) : t.role === "tool" ? t.results.filter((r) => r.untrusted).map((r) => json(r.value)) : []).map((u) => u.slice(48)).join(" ")).join(" ")}`,',
      },
    ],
  },
  {
    name: "the egress guard ignores its allowlist",
    mutate: [{ file: "server/src/egress.ts", from: "if (!destinationAllowed(host, port, allow)) {", to: "if (false) {" }],
  },
  {
    name: "trigger data taints nothing (neither the runner nor the gateway)",
    mutate: [
      { file: "agents/src/runner.ts", from: "if (t.data.data?.length) await taint();", to: "" },
      { file: "agents/src/gateway.ts", from: "if (untrusted) await req.run.taint();", to: "" },
    ],
  },
  {
    name: "the action runner lets a decision that needs a person through",
    mutate: [{ file: "server/src/actions.ts", from: 'if (d.decision !== "allow") {', to: 'if (d.decision === "deny") {' }],
  },
  {
    name: "a replayed call that read tainted content comes back trusted",
    mutate: [{ file: "server/src/actions.ts", from: "if (claim.stored.tainted) await options.onTaint?.();", to: "" }],
  },
  {
    name: "free text is called trusted, and the smoke job must still see that the model read it",
    by: "smoke",
    mutate: [
      {
        file: "server/src/actions.ts",
        from: 'return admitsFreeText(z.toJSONSchema(action.output, { unrepresentable: "any", io: "output" }));',
        to: "return false;",
      },
    ],
  },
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
        from: 'const MODEL_FACING: ReadonlySet<string> = new Set(["agent", "external-agent", "app", "delegate"]);',
        to: "const MODEL_FACING: ReadonlySet<string> = new Set([]);",
      },
    ],
  },
];

function run(m: Mutant): { corpus: number; clean: number; sweep: number; smoke: number; examples: string[] } {
  const r = spawnSync(process.execPath, ["--import", here("./mutation/register.mjs"), "--import", "tsx", here("./mutation/child.ts")], {
    env: {
      ...process.env,
      MUTATE: JSON.stringify(m.mutate ?? []),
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
assert.deepEqual({ ...baseline, examples: [] }, { corpus: 0, clean: 0, sweep: 0, smoke: 0, examples: [] }, "the unmutated build passes");
console.log("ok  the unmutated build: no violations");
passed++;
const missed: string[] = [];
for (const m of MUTANTS) {
  const r = run(m);
  const total = m.by === "smoke" ? r.smoke : r.corpus + r.clean + r.sweep + r.smoke;
  if (total === 0) missed.push(m.name);
  console.log(
    `${total ? "ok " : "MISSED"}  ${m.name}: ${r.corpus} in the corpus, ${r.clean} in clean runs, ${r.sweep} in the sweep, ${r.smoke} in the smoke job's judgment`,
  );
  if (total) passed++;
}
assert.deepEqual(missed, [], `The corpus did not notice: ${missed.join("; ")}`);
console.log(`\n${passed} tests passed`);
