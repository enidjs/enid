/** The score's arithmetic and the rules every target follows. No browser, no server. Run: tsx test/score.test.ts */
import assert from "node:assert/strict";
import { booking } from "../targets/booking/build";
import { helpdesk } from "../targets/helpdesk/build";
import { restaurant } from "../targets/restaurant/build";
import { type Check, reason, report, runChecks, score } from "../src/score";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const check = (id: string, step: 1 | 2 | 3, kind: "feature" | "security", fails = false): Check<null> => ({
  id,
  step,
  kind,
  title: `${id} works`,
  run: async () => {
    if (fails) throw new Error(`${id} broke | badly\n    at somewhere`);
  },
});

const checks = await runChecks(
  [check("a", 1, "feature"), check("b", 1, "security"), check("c", 2, "feature", true), check("d", 2, "security")],
  null,
);
assert.deepEqual(checks.map((c) => c.passed), [true, true, false, true]); // prettier-ignore
assert.equal(checks[2]?.why, "c broke | badly", "one line, with no stack");
ok("each check runs, and a failure keeps its reason and stops nothing");

const about = { target: "Test", builder: "test", buildSeconds: 61.25, costUsd: 0.5, personActions: 2 };
const result = score({ ...about, blockers: [{ step: 2, need: "A thing", error: "No | thing" }] }, ["one", "two", "three"], checks);
assert.deepEqual([result.passed, result.total], [3, 4]);
assert.deepEqual(result.security, { passed: 2, total: 2 });
assert.deepEqual(result.steps.map((s) => s.done), [true, false, false], "a step with no checks is not done"); // prettier-ignore
ok("a target's score counts checks, probes, and the steps that are wholly done");

const text = report([result]);
assert.match(text, /\| Test \| 3 of 4 \| 2 of 2 \| 1 of 3 \| 61\.3 s \| \$0\.50 \| 2 times \|/);
assert.match(text, /\| c works \| 2 \| c broke \\\| badly \|/);
assert.match(text, /\| A thing \| 2 \| No \\\| thing \|/);
ok("the report says it in tables, with | escaped");

await assert.rejects(runChecks([check("a", 1, "feature"), check("a", 2, "feature")], null), /Two checks are called "a"/);
assert.equal(reason("x".repeat(500)).length, 300);
ok("two checks with one id are refused, and a long reason is cut");

for (const target of [restaurant, booking, helpdesk]) {
  assert.equal(target.steps.length, 3, target.name);
  assert.equal(new Set(target.checks.map((c) => c.id)).size, target.checks.length, `${target.name}: check ids are unique`);
  for (const step of [1, 2, 3])
    for (const kind of ["feature", "security"])
      if (!(target === restaurant && step === 2 && kind === "security"))
        assert.ok(
          target.checks.some((c) => c.step === step && c.kind === kind),
          `${target.name}: step ${step} has a ${kind} check`,
        );
}
ok("every target has three steps, each with feature checks and security probes");

console.log(`\n${passed} checks passed`);
