/**
 * The scripted agent actor (BUILD_PLAN M1-10): propose-only, through decide().
 * Run: tsx test/agent.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineComponent } from "@enidjs/core";
import { changeSetService, runScriptedAgent, type ScriptedAgent } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const registry = createRegistry([
  defineComponent({ id: "core.box", version: 1, props: z.object({ tone: z.string().optional() }), render: () => null }),
]);

async function world() {
  const store = new MemoryStore();
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["pages.write", "publish"], stepUp: true });
  dir.add({ type: "agent", id: "core.seo" }, { granted: ["pages.write", "publish"], autonomy: "L1" });
  dir.add({ type: "agent", id: "core.copy" }, { granted: ["pages.write", "publish"], autonomy: "L3" });
  store.bootstrap(P);
  const svc = changeSetService({ storage: store, changeSets: store, control: store, policy: dir, registry });
  const seed = await svc.propose(
    {
      projectId: P,
      intent: "seed",
      ops: [
        {
          op: "createNode",
          nodeId: "home",
          type: "page",
          data: { title: "Home", slots: { main: [{ id: "hero", component: "core.box@1", props: {} }] } },
        },
      ],
    },
    owner,
  );
  await svc.publish(P, seed.id, "production");
  return { store, svc, live: () => store.envs.get(`${P}:production`) };
}

const tone: ScriptedAgent["proposals"][number] = {
  intent: "Warmer hero",
  ops: [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "tone", value: "warm" }],
};

await test("an L1 agent's proposals all wait for a person, and nothing is published", async () => {
  const w = await world();
  const before = w.live();
  const run = await runScriptedAgent(
    {
      id: "core.seo",
      proposals: [tone, { ...tone, intent: "Title", ops: [{ op: "setField", nodeId: "home", path: ["title"], value: "Hi" }] }],
    },
    { projectId: P, propose: w.svc.propose },
  );
  assert.deepEqual(
    run.outcomes.map((o) => o.status),
    ["awaiting_approval", "awaiting_approval"],
  );
  assert.equal(w.live(), before);
  assert.ok(run.ms >= 0);
});

await test("propose-only: even an L3 agent whose change is approved cannot publish it", async () => {
  const w = await world();
  const before = w.live();
  const run = await runScriptedAgent({ id: "core.copy", proposals: [tone] }, { projectId: P, propose: w.svc.propose });
  assert.equal(run.outcomes[0]?.status, "approved");
  assert.equal(w.live(), before, "the runner has no way to publish");
});

await test("a refused proposal is recorded and the run continues; agent ids are checked", async () => {
  const w = await world();
  const run = await runScriptedAgent(
    { id: "core.seo", proposals: [{ intent: "Policy", ops: [{ op: "createNode", nodeId: "p1", type: "policy", data: {} }] }, tone] },
    { projectId: P, propose: w.svc.propose },
  );
  assert.deepEqual(
    run.outcomes.map((o) => o.status),
    ["refused", "awaiting_approval"],
  );
  assert.equal((run.outcomes[0] as { reason: string }).reason, "capability_not_granted");
  await assert.rejects(
    runScriptedAgent({ id: "Bad Agent", proposals: [] }, { projectId: P, propose: w.svc.propose }),
    /Agent id "Bad Agent" is invalid/,
  );
});

await test("with a ledger, each run records its compute time charged to the agent", async () => {
  const w = await world();
  const entries: unknown[] = [];
  let t = 1000;
  await runScriptedAgent(
    { id: "core.seo", proposals: [tone] },
    {
      projectId: P,
      propose: w.svc.propose,
      ledger: { recordCost: async (e) => void entries.push(e) },
      usdPerMs: 0.000001,
      now: () => (t += 250),
    },
  );
  assert.deepEqual(entries, [{ projectId: P, scope: "agent:core.seo", kind: "compute_ms", quantity: 250, costUsd: 0.00025 }]);
});

console.log(`\n${passed} tests passed`);
