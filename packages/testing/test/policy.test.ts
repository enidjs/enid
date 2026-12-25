/**
 * decide() against the reference written from SECURITY-MODEL.md §4 (policy/reference.ts), and §4's
 * named properties, on the reduced sets of inputs (policy/space.ts). The full set runs nightly:
 * test/policy-full.ts. Security-critical: a difference is settled in §4, and then in whichever of
 * the two is wrong; never by copying one into the other.
 * Run: tsx test/policy.test.ts
 */
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { ActorType, AutonomyLevel, CAPABILITIES, decide, RiskClass, Role, type PolicyInput } from "@enidjs/core";
import { reference } from "./policy/reference";
import { compare, FULL, PROPERTIES, REDUCED, report, sizeOf, type Decide, type Values } from "./policy/space";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

test("the sets hold every actor, role, capability, autonomy level, and risk class there is", () => {
  const has = (values: Iterable<unknown>, all: readonly string[], what: string) => {
    const seen = new Set(values);
    for (const v of all) assert.ok(seen.has(v), `${what} "${v}" is in no input. Add it to test/policy/space.ts.`);
  };
  for (const [name, v] of Object.entries({ full: FULL, ...REDUCED })) {
    has(
      v.actor.map((a) => a.type),
      ActorType.options,
      `${name}: the actor type`,
    );
    has(
      v.actor.map((a) => a.role),
      Role.options,
      `${name}: the role`,
    );
    has(v.capability, CAPABILITIES, `${name}: the capability`);
  }
  for (const v of [FULL, REDUCED.changes]) {
    has(v.autonomy, AutonomyLevel.options, "the autonomy level");
    has(
      v.classification.map((c) => c?.riskClass),
      RiskClass.options,
      "the risk class",
    );
  }
  for (const v of [FULL, REDUCED.callers]) has(v.grantsRole, Role.options, "the role given");
});

test("the full set holds every value the reduced sets do, so the nightly run misses nothing they notice", () => {
  for (const [name, reduced] of Object.entries(REDUCED))
    for (const [field, values] of Object.entries(reduced))
      for (const v of values as readonly unknown[])
        assert.ok(
          (FULL[field as keyof Values] as readonly unknown[]).some((x) => isDeepStrictEqual(x, v)),
          `${name}: ${field} has ${String(v)}, which FULL lacks. Add it to FULL in test/policy/space.ts.`,
        );
});

test("both the full set and a reduced one notice a budget rule that lets an edge value through", () => {
  const agent = FULL.actor.filter((a) => a.type === "agent");
  const lets = (through: (budget: number) => boolean): Decide => {
    return (i) => decide(i.budgetRemainingUsd !== undefined && through(i.budgetRemainingUsd) ? { ...i, budgetRemainingUsd: 1 } : i);
  };
  for (const [what, mutant] of [
    ["NaN", lets(Number.isNaN)],
    ["zero", lets((b) => b === 0)],
    ["below zero", lets((b) => b < 0)],
  ] as const)
    for (const budgetRemainingUsd of [FULL.budgetRemainingUsd, REDUCED.callers.budgetRemainingUsd])
      assert.ok(
        compare(mutant, reference, { ...REDUCED.callers, actor: agent, budgetRemainingUsd }).differences.length > 0,
        `missed: ${what}`,
      );
});

for (const [name, values] of Object.entries(REDUCED)) {
  const r = compare(decide, reference, values);
  test(`${name}: decide() and the reference agree on ${r.inputs.toLocaleString("en")} inputs`, () => {
    assert.equal(r.inputs, sizeOf(values));
    assert.equal(
      r.differences.length,
      0,
      `decide() and the reference differ. Settle each in SECURITY-MODEL.md §4 first, then fix the one that is wrong:\n${report(r.differences)}`,
    );
  });
  test(`${name}: every named property holds`, () => {
    assert.equal(r.broken.length, 0, `decide() broke a property that must always hold (SECURITY-MODEL.md §4):\n${report(r.broken)}`);
  });
}

test("only a linked site's calls read whether a connection is live", () => {
  const others = {
    ...REDUCED.callers,
    actor: FULL.actor.filter((a) => a.type !== "app"),
    grantsRole: [undefined],
    budgetRemainingUsd: [undefined],
  };
  for (const linkAccess of ["none", "live"] as const)
    assert.deepEqual(compare((i) => decide({ ...i, linkAccess }), reference, others).differences, [], linkAccess);
});

test("the parts of a split comparison are disjoint and together are the whole", () => {
  const small: Values = { ...REDUCED.callers, budgetRemainingUsd: [undefined], grantsRole: [undefined], stepUp: [false] };
  const parts = [0, 1, 2].map((k) => compare(decide, reference, small, k, 3).inputs);
  assert.equal(
    parts.reduce((n, x) => n + x, 0),
    sizeOf(small),
  );
  assert.ok(parts.every((n) => n > 0));
});

test("the comparison notices each rule breaking, and the properties notice theirs", () => {
  const small: Values = {
    ...REDUCED.callers,
    budgetRemainingUsd: [undefined, -1],
    autonomy: ["L0", "L3"],
    grantsRole: [undefined, "owner"],
    recordAccess: ["own"],
    connectorFreeText: [undefined],
    stepUp: [false],
  };
  const content = small.classification[1];
  const mutants: [string, Decide, (keyof typeof PROPERTIES)?][] = [
    ["a freeze is ignored", (i) => decide({ ...i, projectFrozen: false })],
    ["a tainted run keeps its capabilities", (i) => decide({ ...i, tainted: false })],
    ["a tainted change set is anyone's", (i) => decide({ ...i, changeSetTainted: false })],
    ["step-up is assumed", (i) => decide({ ...i, stepUp: true })],
    ["L0 is L1", (i) => decide({ ...i, autonomy: i.autonomy === "L0" ? "L1" : i.autonomy })],
    ["a role above one's own", (i) => decide({ ...i, grantsRole: undefined })],
    [
      "a role that is not one of the four writes",
      (i) =>
        decide(i.actor.type === "user" && (i.actor.role as string) === "superadmin" ? { ...i, actor: { ...i.actor, role: "admin" } } : i),
    ],
    ["a spent budget", (i) => decide({ ...i, budgetRemainingUsd: undefined })],
    [
      "a refused proposal is held",
      (i) => (i.capability === "pages.write" && decide(i).reason === "step_up_required" ? { decision: "require_approval" } : decide(i)),
    ],
    ["an ungranted capability", (i) => decide({ ...i, granted: [...CAPABILITIES] }), "ungranted"],
    ["an unclassified publish", (i) => decide({ ...i, classification: i.classification ?? content }), "unclassified"],
    ["taint allows", (i) => (i.tainted && i.actor.type === "agent" ? { decision: "allow" } : decide(i)), "taint"],
    ["a tainted change set allows", (i) => (i.changeSetTainted ? { decision: "allow" } : decide(i)), "taint"],
    ["a freeze allows", (i) => (i.projectFrozen ? { decision: "allow" } : decide(i)), "freeze"],
    [
      "a connected agent is its person",
      (i) => decide(i.actor.type === "delegate" && i.actor.for ? { ...i, actor: { ...i.actor.for } } : i),
      "delegate",
    ],
    [
      "a viewer's connected agent proposes",
      (i) => decide(i.actor.for ? { ...i, actor: { ...i.actor, for: { ...i.actor.for, role: "owner" } } } : i),
    ],
    ["a token approves", (i) => decide({ ...i, approvalWithoutSignIn: false }), "approval"],
    ["an unconnected site is a connected one", (i) => decide({ ...i, linkAccess: "live" }), "link"],
    [
      "a connected site submits a form",
      (i) => (i.actor.type === "app" && i.linkAccess === "live" && i.capability === "records.create" ? { decision: "allow" } : decide(i)),
      "link",
    ],
    ["L0 allows", (i) => (i.autonomy === "L0" ? { decision: "allow" } : decide(i)), "autonomy"],
  ];
  for (const [name, mutant, property] of mutants) {
    const r = compare(mutant, reference, small);
    assert.ok(r.differences.length > 0, `the comparison missed: ${name}`);
    if (property)
      assert.ok(
        r.broken.some((b) => b.what === PROPERTIES[property]),
        `the property "${PROPERTIES[property]}" missed: ${name}`,
      );
  }
  // An example names the input that differs, so a failure can be reproduced.
  const [first] = compare((i: PolicyInput) => decide({ ...i, stepUp: true }), reference, small).differences;
  assert.equal(first?.example.stepUp, false);
});

console.log(`\n${passed} tests passed`);
