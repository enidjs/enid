/**
 * Tests for the file conventions loader and agent declarations (BUILD_PLAN M2-3).
 * Run: npx tsx src/conventions.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, hostManifest } from "./components";
import { checkAgainstHost } from "./composites";
import { agentRef, ConventionError, defineAgent, isAgentDef, loadConventions, type ConventionSource } from "./conventions";
import { defineAction, defineComponent } from "./contracts";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const manifest = {
  id: "seo",
  version: "1.2.0",
  description: "Finds and fixes SEO problems.",
  triggers: [{ type: "manual" as const }],
  capabilities: ["graph.read" as const],
  autonomy: { start: "L1" as const, max: "L2" as const },
  limits: { maxTurns: 10, maxToolCalls: 20, maxSeconds: 60, maxConcurrency: 1 },
  egress: [],
};
const hero = defineComponent({ id: "marketing.hero", version: 1, props: z.object({ title: z.string() }), render: () => null });
const hero2 = defineComponent({ ...hero, version: 2 });
const refer = defineAction({
  id: "leads.refer",
  description: "Refer a lead",
  input: z.object({}),
  requires: "data.write",
  run: () => ({}),
});
const problems = (sources: ConventionSource[]): readonly string[] => {
  try {
    loadConventions(sources);
  } catch (e) {
    if (e instanceof ConventionError) return e.problems;
    throw e;
  }
  return [];
};

test("defineAgent checks the manifest strictly and marks the definition", () => {
  const a = defineAgent(manifest);
  assert.ok(isAgentDef(a));
  assert.equal(agentRef(a), "seo@1.2.0");
  assert.ok(!isAgentDef({ ...manifest }), "a plain object is not an agent definition");
  assert.throws(
    () => defineAgent({ ...manifest, version: "1" }),
    (e: Error) => e instanceof ConventionError && /version/.test(e.message),
  );
  assert.throws(() => defineAgent({ ...manifest, sudo: true } as never), ConventionError, "unknown keys are refused");
  assert.throws(() => defineAgent({ ...manifest, capabilities: ["root" as never] }), ConventionError);
});

test("loadConventions collects components, actions, and agents, and lists what the host provides", () => {
  const app = loadConventions([
    { kind: "components", file: "components/hero.tsx", module: { hero, hero2, helper: () => 1, LABEL: "x" } },
    { kind: "actions", file: "actions/leads.ts", module: { refer } },
    { kind: "agents", file: "agents/seo/agent.ts", module: { default: defineAgent(manifest) } },
  ]);
  assert.deepEqual(app.provides, { components: ["marketing.hero@1", "marketing.hero@2"], actions: ["leads.refer"], agents: ["seo@1.2.0"] });
  assert.equal(app.components.length, 2);
  assert.equal(createRegistry(app.components).refs().length, 2, "the components build a registry");
  assert.deepEqual(hostManifest(createRegistry(app.components), app.provides), app.provides);
});

test("every problem is reported at once, with its file and a fix", () => {
  const found = problems([
    { kind: "components", file: "components/empty.tsx", module: { notAComponent: {} } },
    { kind: "components", file: "components/a.tsx", module: { hero } },
    { kind: "components", file: "components/b.tsx", module: { hero } },
    { kind: "actions", file: "actions/none.ts", module: {} },
    { kind: "actions", file: "actions/a.ts", module: { refer } },
    { kind: "actions", file: "actions/b.ts", module: { refer } },
    { kind: "agents", file: "agents/two/agent.ts", module: { a: defineAgent(manifest), b: defineAgent({ ...manifest, id: "x" }) } },
    { kind: "agents", file: "agents/wrong/agent.ts", module: { default: defineAgent(manifest) } },
  ]);
  assert.equal(found.length, 6);
  assert.match(found[0] ?? "", /components\/empty\.tsx exports no component\. Export defineComponent/);
  assert.match(found[1] ?? "", /components\/b\.tsx: component "marketing\.hero@1" is also defined in components\/a\.tsx/);
  assert.match(found[2] ?? "", /actions\/none\.ts exports no action/);
  assert.match(found[3] ?? "", /actions\/b\.ts: action "leads\.refer" is also defined in actions\/a\.ts/);
  assert.match(found[4] ?? "", /agents\/two\/agent\.ts must export exactly one defineAgent/);
  assert.match(found[5] ?? "", /the agent's id is "seo" but its folder is agents\/wrong/);
});

test("the drift check refuses an installed agent the host does not provide (fail closed)", () => {
  const registry = createRegistry([]);
  const node = (id: string, data: Record<string, unknown>) => ({ id, type: "agent" as const, data: data as never });
  const nodes = [node("agent:seo", { agent: "seo@1.2.0" }), node("agent:old", { agent: "seo@0.9.0" }), node("agent:bad", { name: "x" })];
  const findings = checkAgainstHost(registry, nodes, { agents: ["seo@1.2.0"] });
  assert.deepEqual(
    findings.map((f) => [f.nodeId, f.code]),
    [
      ["agent:bad", "agent.invalid"],
      ["agent:old", "agent.unknown"],
    ],
  );
  assert.match(findings[1]?.message ?? "", /It provides seo@1\.2\.0; update the install/);
  assert.equal(checkAgainstHost(registry, nodes).length, 3, "a host that declares no agents refuses every installed one");
});

console.log(`\n${passed} tests passed`);
