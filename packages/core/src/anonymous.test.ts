/**
 * What anyone at all may call (SPEC §11.2, T-25): every combination of exposure, capability, and data
 * class. Security-critical. Run: tsx src/anonymous.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { ANONYMOUS_CALLER, ANONYMOUS_CAPABILITIES, anonymousGrant, isAnonymousCaller } from "./anonymous";
import { actionContractProblems } from "./action-contracts";
import { ActorType, CAPABILITIES, Exposure, decide } from "./contracts";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const CLASSES = [undefined, [], ["public"], ["business"], ["public", "business"], ["personal"], ["public", "personal"]] as const;

test("T-25: an anonymous caller is granted graph.read or data.read, for an action open to anyone that holds nothing personal", () => {
  const granted: string[] = [];
  for (const expose of [undefined, ...Exposure.options])
    for (const requires of CAPABILITIES)
      for (const classes of CLASSES) {
        const action = { requires, ...(expose ? { expose } : {}), ...(classes ? { dataClasses: [...classes] } : {}) };
        const grant = anonymousGrant(action);
        const d = decide({ actor: { ...ANONYMOUS_CALLER, tier: "anonymous" }, granted: grant, capability: requires, tainted: true });
        const at = JSON.stringify(action);
        assert.equal(d.decision, grant.length ? "allow" : "deny", at);
        // The start-up check and the grant agree: no action the app starts with is offered and then refused.
        if (expose === "anonymous") {
          const problems = actionContractProblems({
            id: "a.b",
            description: "x",
            input: z.object({}).strict(),
            output: z.object({}).strict(),
            objectives: { p95Ms: 100, errorRate: 0.1 },
            run: () => ({}),
            ...action,
          });
          assert.equal(problems.length === 0, grant.length > 0, `${at}: ${problems.join(" ")}`);
        }
        if (grant.length) {
          assert.deepEqual(grant, [requires], at);
          granted.push(`${expose} ${requires} ${classes?.join("+")}`);
        }
      }
  assert.deepEqual(granted.sort(), [
    "anonymous data.read business",
    "anonymous data.read public",
    "anonymous data.read public+business",
    "anonymous graph.read business",
    "anonymous graph.read public",
    "anonymous graph.read public+business",
  ]);
  assert.deepEqual(anonymousGrant(undefined), []);
  assert.ok(Object.isFrozen(ANONYMOUS_CAPABILITIES) && Object.isFrozen(ANONYMOUS_CALLER));
});

test("only the unauthenticated caller is the anonymous one", () => {
  for (const type of ActorType.options)
    for (const id of ["anonymous", "peer.example"])
      assert.equal(isAnonymousCaller({ type, id }), type === "external-agent" && id === "anonymous", `${type}:${id}`);
});

console.log(`\n${passed} tests passed`);
