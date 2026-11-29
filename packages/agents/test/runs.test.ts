/**
 * Runs (BUILD_PLAN M4-2) over the dev store: the lease (at most maxConcurrency per agent; an
 * expired lease frees its place), the checkpoint (round-trips verbatim; over 1 MiB refused), and
 * the policy provider (a run's taint read on every decision, never cached; grants are the
 * install's, intersected with the manifest; an unknown or mismatched run is unknown).
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/runs.test.ts
 */
import assert from "node:assert/strict";
import { decide, type AgentManifest, type Classification, type PolicyContextProvider } from "@enidjs/core";
import { devStore } from "@enidjs/server";
import {
  AgentInstall,
  CheckpointError,
  decodeCheckpoint,
  emptyCheckpoint,
  encodeCheckpoint,
  runPolicy,
  type Checkpoint,
} from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const key = (n: number) => `trigger-key-${String(n).padStart(8, "0")}`;

await test("the lease: at most maxConcurrency per agent; a live lease is its holder's; an expired one frees its place", async () => {
  const store = await devStore();
  let now = Date.parse("2026-11-26T10:00:00Z");
  store.clock = () => new Date(now);
  const until = (s: number) => new Date(now + s * 1000);
  const runs = await Promise.all(
    [1, 2, 3].map(async (n) => (await store.createRun(P, { agentNode: "agent:copy", trigger: {}, idempotencyKey: key(n) })).id),
  );
  const [a, b, c] = runs as [string, string, string];
  assert.equal(await store.acquireLease(P, a, { holder: "h-a", until: until(60), maxConcurrency: 2 }), true);
  assert.equal(await store.acquireLease(P, b, { holder: "h-b", until: until(60), maxConcurrency: 2 }), true);
  assert.equal(await store.acquireLease(P, c, { holder: "h-c", until: until(60), maxConcurrency: 2 }), false, "two places, both taken");
  assert.equal(
    await store.acquireLease(P, a, { holder: "h-x", until: until(60), maxConcurrency: 9 }),
    false,
    "a live lease is its holder's",
  );
  const other = (await store.createRun(P, { agentNode: "agent:seo", trigger: {}, idempotencyKey: key(9) })).id;
  assert.equal(
    await store.acquireLease(P, other, { holder: "h-o", until: until(60), maxConcurrency: 1 }),
    true,
    "another agent's places are its own",
  );
  assert.equal(
    (await store.createRun(P, { agentNode: "agent:copy", trigger: {}, idempotencyKey: key(1) })).created,
    false,
    "one run per key",
  );
  now += 61_000;
  assert.equal(
    await store.acquireLease(P, c, { holder: "h-c", until: until(60), maxConcurrency: 2 }),
    true,
    "expired leases free their places",
  );
  assert.ok(
    (await store.dueRuns(P, 10)).some((r) => r.id === a),
    "a run whose lease expired is due again",
  );
  assert.equal(await store.finishRun(P, c, "h-c", { status: "succeeded", costUsd: 0 }), true);
  // Counted per agent, across its installs: a second install of the same agent shares its places.
  const solo = await store.createRun(P, { agentNode: "agent:solo-a", agent: "solo", trigger: {}, idempotencyKey: key(20) });
  const twin = await store.createRun(P, { agentNode: "agent:solo-b", agent: "solo", trigger: {}, idempotencyKey: key(21) });
  assert.equal(await store.acquireLease(P, solo.id, { holder: "s1", until: until(60), maxConcurrency: 1 }), true);
  assert.equal(
    await store.acquireLease(P, twin.id, { holder: "s2", until: until(60), maxConcurrency: 1 }),
    false,
    "two installs, one place",
  );
  assert.equal(
    await store.acquireLease(P, c, { holder: "h-c", until: until(60), maxConcurrency: 2 }),
    false,
    "a finished run never runs again",
  );
});

await test("the checkpoint: versioned, round-trips verbatim through the store, refused over 1 MiB or when it does not parse", async () => {
  const store = await devStore();
  const id = (await store.createRun(P, { agentNode: "agent:copy", trigger: {}, idempotencyKey: key(1) })).id;
  assert.equal(await store.acquireLease(P, id, { holder: "h", until: new Date(Date.now() + 60_000), maxConcurrency: 1 }), true);
  const c: Checkpoint = {
    ...emptyCheckpoint(),
    turns: [
      { role: "user", text: "Fix the typo.", untrusted: ["a page's words"] },
      {
        role: "assistant",
        raw: [
          { type: "thinking", thinking: "", signature: "s" },
          { type: "tool_use", id: "t1", name: "a__b", input: {} },
        ],
      },
      { role: "tool", results: [{ callId: "t1", value: { ok: true }, untrusted: true }] },
    ],
    calls: [{ id: "t1", action: "a.b", untrusted: true, ok: true }],
    counters: { turns: 1, toolCalls: 1, ms: 1234, costUsd: 0.0042 },
    tainted: true,
  };
  assert.equal(
    await store.checkpointRun(P, id, "h", { checkpoint: encodeCheckpoint(c), costUsd: 0.0042, until: new Date(Date.now() + 60_000) }),
    true,
  );
  assert.deepEqual(decodeCheckpoint((await store.getRun(P, id))?.checkpoint), c, "verbatim, the provider's blocks included");
  assert.deepEqual(decodeCheckpoint(null), emptyCheckpoint(), "a new run starts empty");
  const huge: Checkpoint = {
    ...emptyCheckpoint(),
    turns: [
      { role: "user", text: "x".repeat(200_000) },
      ...Array.from({ length: 5 }, () => ({
        role: "tool" as const,
        results: [{ callId: "t", value: "y".repeat(200_000), untrusted: true }],
      })),
    ],
  };
  assert.throws(
    () => encodeCheckpoint(huge),
    (e: unknown) => e instanceof CheckpointError && /at most 1048576 are kept/.test(e.message),
  );
  await assert.rejects(
    store.checkpointRun(P, id, "h", { checkpoint: huge, costUsd: 0, until: new Date() }),
    /at most 1048576 bytes/,
    "the store refuses it too",
  );
  assert.throws(() => decodeCheckpoint({ v: 2 }), CheckpointError, "an unknown version is refused, never guessed at");
  assert.throws(() => decodeCheckpoint({ ...c, extra: 1 }), CheckpointError, "unknown keys are refused");
});

await test("the policy provider: a run's taint is read on every decision; grants are the install's within the manifest", async () => {
  const store = await devStore();
  const id = (await store.createRun(P, { agentNode: "agent:copy", trigger: {}, idempotencyKey: key(1) })).id;
  const manifest: AgentManifest = {
    id: "copy",
    version: "1.0.0",
    description: "Copy fixes.",
    triggers: [{ type: "manual" }],
    capabilities: ["graph.read", "pages.write", "publish"],
    autonomy: { start: "L1", max: "L3" },
    limits: { maxTurns: 10, maxToolCalls: 20, maxSeconds: 60, maxConcurrency: 1 },
    egress: [],
  };
  // The owner granted more than the manifest asks for (net.fetch): the manifest bounds it.
  let install: AgentInstall = { agent: "copy@1.0.0", grants: ["graph.read", "pages.write", "publish", "net.fetch"], autonomy: "L3" };
  let reads = 0;
  const base: PolicyContextProvider = { policyContext: async () => ({ actor: { type: "user", id: "u", role: "owner" }, granted: [] }) };
  const policy = runPolicy(base, {
    runs: {
      getRun: async (p, r) => {
        reads++;
        return store.getRun(p, r);
      },
    },
    installs: { install: async (_p, node) => (node === "agent:copy" ? { install, manifest } : null) },
  });
  const actor = { type: "agent" as const, id: "copy", runId: id };
  const content: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
  const ctx1 = await policy.policyContext(P, actor, content);
  assert.deepEqual(ctx1?.granted, ["graph.read", "pages.write", "publish"], "net.fetch is not in the manifest, so it is not granted");
  assert.equal(ctx1?.tainted, false);
  assert.equal(ctx1?.actor.runId, id);
  await store.taintRun(P, id);
  const ctx2 = await policy.policyContext(P, actor, content);
  assert.ok(ctx2);
  assert.equal(ctx2.tainted, true, "read again, not cached");
  assert.equal(reads, 2, "the run is read on every decision");
  assert.equal(decide({ ...ctx2, capability: "publish", classification: content }).reason, "tainted_run");
  // The install changes: the next decision sees it.
  install = { ...install, grants: ["graph.read"] };
  assert.deepEqual((await policy.policyContext(P, actor, content))?.granted, ["graph.read"]);
  // Autonomy (M4-6): the lowest of the change class's level, the install's, and the manifest's max.
  install = { ...install, grants: ["graph.read"], autonomy: "L3" };
  assert.equal(
    (await policy.policyContext(P, actor, content))?.autonomy,
    "L1",
    "a class with no level yet is at the manifest's start, whatever the install allows",
  );
  const levels = await devStore();
  await levels.stepClassAutonomy(P, "agent:copy", "content.r0", { kind: "pin", start: "L1", level: "L3" }, new Date().toISOString());
  const withLevels = (inst: AgentInstall, max: AgentManifest["autonomy"]["max"]) =>
    runPolicy(base, {
      runs: store,
      autonomy: levels,
      installs: { install: async () => ({ install: inst, manifest: { ...manifest, autonomy: { start: "L1", max } } }) },
    });
  assert.equal(
    (await withLevels(install, "L3").policyContext(P, actor, content))?.autonomy,
    "L3",
    "the class earned L3, and both caps allow it",
  );
  assert.equal((await withLevels(install, "L1").policyContext(P, actor, content))?.autonomy, "L1", "capped at the manifest's max");
  assert.equal(
    (await withLevels({ ...install, autonomy: "L2" }, "L3").policyContext(P, actor, content))?.autonomy,
    "L2",
    "capped at the install's level",
  );
  const meta: Classification = { ...content, lowRisk: true };
  assert.equal(
    (await withLevels(install, "L3").policyContext(P, actor, meta))?.autonomy,
    "L1",
    "another class (content.r0.meta) has its own level",
  );
  // Unknown or mismatched: null, so decide() refuses.
  assert.equal(await policy.policyContext(P, { ...actor, runId: "00000000-0000-4000-8000-000000000000" }, content), null, "no such run");
  assert.equal(await policy.policyContext(P, { ...actor, id: "seo" }, content), null, "the run belongs to another agent");
  install = { ...install, agent: "copy@0.9.0" };
  assert.equal(await policy.policyContext(P, actor, content), null, "the install runs another version than the deployment provides");
  // Other actors go to the base provider.
  assert.equal((await policy.policyContext(P, { type: "user", id: "u" }, content))?.actor.role, "owner");
});

console.log(`\n${passed} tests passed`);
