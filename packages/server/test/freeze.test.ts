/**
 * The freeze switch on every surface (BUILD_PLAN M2-5; threat T-18; acceptance A2.7 for the API).
 * The host's policy provider here never reports a freeze; the services must read it from storage.
 * Run: tsx test/freeze.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineAction, defineComponent } from "@enidjs/core";
import {
  actionRunner,
  agentSwitchService,
  changeSetService,
  freezeService,
  memoryIdempotencyStore,
  PolicyDeniedError,
  versionService,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const registry = createRegistry([defineComponent({ id: "core.box", version: 1, props: z.object({}), render: () => null })]);
const denied = (reason: string) => (e: Error) => e instanceof PolicyDeniedError && e.reason === reason;

function world() {
  const store = new MemoryStore();
  const dir = new Directory(); // never reports a freeze: dir.frozen stays false
  const owner = dir.add(
    { type: "user", id: "owner" },
    { role: "owner", granted: ["graph.read", "pages.write", "publish", "rollback", "policy.manage"] },
  );
  const steppedUp = dir.add({ type: "user", id: "owner2" }, { role: "owner", granted: ["graph.read", "policy.manage"], stepUp: true });
  const editor = dir.add({ type: "user", id: "editor" }, { role: "editor", granted: ["graph.read", "pages.write", "publish"] });
  const agent = dir.add({ type: "agent", id: "core.seo" }, { granted: ["graph.read", "policy.manage"], autonomy: "L3" });
  const system = dir.add({ type: "system", id: "watch" }, { granted: [] });
  const v0 = store.bootstrap(P);
  const freeze = freezeService({ control: store, policy: dir, audit: (e) => store.appendAudit(e) });
  const changes = changeSetService({ storage: store, changeSets: store, control: store, policy: dir, registry });
  const versions = versionService({ storage: store, history: store, policy: dir, registry });
  const write = defineAction({
    id: "site.write",
    description: "a write",
    input: z.object({}),
    requires: "pages.write",
    run: () => ({ ok: true }),
  });
  const read = defineAction({
    id: "site.read",
    description: "a read",
    input: z.object({}),
    requires: "graph.read",
    run: () => ({ ok: true }),
  });
  const runner = actionRunner({
    projectId: P,
    actions: [write, read],
    policy: dir,
    control: store,
    idempotency: memoryIdempotencyStore(),
    audit: (e) => store.appendAudit(e),
  });
  return { store, dir, owner, steppedUp, editor, agent, system, v0, freeze, changes, versions, runner };
}
const page = (title: string) => [{ op: "createNode" as const, nodeId: `p-${title}`, type: "page" as const, data: { title } }];

await test("an owner freezes the project at once, without step-up; it is audited and idempotent", async () => {
  const w = world();
  assert.deepEqual(await w.freeze.set(P, true, w.owner), { frozen: true, changed: true });
  assert.equal(await w.store.isFrozen(P), true);
  assert.deepEqual([w.store.audit.at(-1)?.action, w.store.audit.at(-1)?.decision], ["project.freeze", "allow"]);
  assert.deepEqual(await w.freeze.set(P, true, w.owner), { frozen: true, changed: false });
  assert.equal(w.store.audit.at(-1)?.reason, "already_frozen");
  assert.deepEqual(await w.freeze.status(P, w.editor), { frozen: true });
});

await test("A2.7 (API): while frozen, every write refuses on every service, though the host's provider never says so", async () => {
  const w = world();
  const before = await w.changes.propose({ projectId: P, intent: "before", ops: page("a") }, w.owner);
  assert.equal(before.status, "approved");
  await w.freeze.set(P, true, w.owner);

  await assert.rejects(w.changes.propose({ projectId: P, intent: "x", ops: page("b") }, w.owner), denied("project_frozen"));
  await assert.rejects(w.changes.publish(P, before.id, "production"), denied("project_frozen"));
  assert.equal(await w.store.getPublishedVersion(P, "production"), w.v0, "nothing was published");
  await assert.rejects(w.versions.rollback(P, "production", w.v0, w.owner), denied("project_frozen"));
  const r = await w.runner.call("site.write", {}, w.owner, "freeze-key-000001");
  assert.deepEqual([r.ok, !r.ok && r.reason], [false, "project_frozen"]);
  assert.equal((await w.runner.call("site.read", {}, w.owner, "freeze-key-000002")).ok, true, "reads still work");
  assert.equal((await w.versions.history(P, w.editor)).length, 1, "history still reads");

  await w.freeze.set(P, false, w.steppedUp);
  const after = await w.changes.publish(P, before.id, "production");
  assert.equal(after.status, "published", "the change set approved before the freeze publishes after it");
});

await test("unfreezing is a security change: owners need step-up; editors and agents are refused; the system may", async () => {
  const w = world();
  await w.freeze.set(P, true, w.owner);
  await assert.rejects(w.freeze.set(P, false, w.owner), denied("step_up_required"));
  assert.deepEqual([w.store.audit.at(-1)?.action, w.store.audit.at(-1)?.reason], ["project.unfreeze", "step_up_required"]);
  await assert.rejects(w.freeze.set(P, false, w.editor), denied("capability_not_granted"));
  await assert.rejects(
    w.freeze.set(P, false, w.agent),
    denied("agent_privileged"),
    "an agent's request needs approval, which the switch does not queue",
  );
  await assert.rejects(w.freeze.set(P, false, { type: "user", id: "stranger" }), denied("unknown_actor"));
  assert.equal(await w.store.isFrozen(P), true, "every refusal left it frozen");
  assert.deepEqual(await w.freeze.set(P, false, w.steppedUp), { frozen: false, changed: true });
  await w.freeze.set(P, true, w.system);
  assert.deepEqual(await w.freeze.set(P, false, w.system), { frozen: false, changed: true });
});

await test("freezing needs policy.manage: an editor cannot, and status needs graph.read", async () => {
  const w = world();
  await assert.rejects(w.freeze.set(P, true, w.editor), denied("capability_not_granted"));
  await assert.rejects(w.freeze.status(P, { type: "user", id: "stranger" }), PolicyDeniedError);
  assert.equal(await w.store.isFrozen(P), false);
});

await test("M4-2: the stop-agents switch: stopping without step-up, resuming with it, never by an editor or agent, audited, kept", async () => {
  const w = world();
  const sw = agentSwitchService({ control: w.store, policy: w.dir, audit: (e) => w.store.appendAudit(e) });
  assert.deepEqual(await sw.status(P, w.editor), { stopped: false });
  await assert.rejects(sw.set(P, true, w.editor), PolicyDeniedError, "an editor cannot stop agents");
  await assert.rejects(sw.set(P, true, w.agent), PolicyDeniedError, "an agent cannot stop agents");
  assert.deepEqual(await sw.set(P, true, w.owner), { stopped: true, changed: true }, "stopping is a kill switch: no step-up");
  assert.equal(await w.store.agentsStopped(P), true);
  await assert.rejects(sw.set(P, false, w.owner), denied("step_up_required"), "resuming needs step-up");
  await assert.rejects(sw.set(P, false, w.agent), PolicyDeniedError);
  assert.deepEqual(await sw.set(P, false, w.steppedUp), { stopped: false, changed: true });
  assert.deepEqual(
    w.store.audit.filter((e) => e.action === "agents.stop" || e.action === "agents.resume").map((e) => [e.action, e.decision]),
    [
      ["agents.stop", "deny"],
      ["agents.stop", "deny"],
      ["agents.stop", "allow"],
      ["agents.resume", "deny"],
      ["agents.resume", "deny"],
      ["agents.resume", "allow"],
    ],
  );
  // Kept like freeze: a dev store restored from its snapshot still has agents stopped.
  await w.store.setAgentsStopped(P, true);
  const again = new MemoryStore();
  again.restore(w.store.snapshot());
  assert.equal(await again.agentsStopped(P), true);
});

console.log(`\n${passed} tests passed`);
