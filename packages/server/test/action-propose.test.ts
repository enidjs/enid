/**
 * Actions propose change sets (M3-14 follow-up; SPEC §8): ctx.propose proposes as the run's caller,
 * through the same change-set service as the operator API, so decide() rules on that caller's
 * grants and taint. It never publishes.
 * Run: tsx test/action-propose.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineAction, defineComponent, type Capability, type Operation } from "@enidjs/core";
import { actionRunner, changeSetService, memoryIdempotencyStore, PolicyDeniedError } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const ALL: Capability[] = ["graph.read", "pages.write", "data.write", "publish", "rollback", "components.write", "logic.write"];
const registry = createRegistry([
  defineComponent({ id: "core.box", version: 1, props: z.object({ label: z.string().optional() }), render: () => null }),
]);
const label = (text: string): Operation => ({ op: "setProp", nodeId: "home", instanceId: "hero", prop: "label", value: text });

const note = defineAction({
  id: "site.note",
  description: "Propose a new hero label",
  input: z.object({ text: z.string().min(1).max(100), invalid: z.boolean().optional() }),
  output: z.object({ changeSet: z.string(), status: z.string(), proposeGiven: z.boolean() }),
  requires: "data.write",
  run: async ({ input, ctx }) => {
    if (!ctx.propose) return { changeSet: "", status: "none", proposeGiven: false };
    const ops = input.invalid ? ([{ op: "nonsense" }] as unknown as Operation[]) : [label(input.text)];
    const r = await ctx.propose({ intent: `Hero label: ${input.text}`, ops });
    return { changeSet: r.id, status: r.status, proposeGiven: true };
  },
});

async function world(withChangeSets = true) {
  const store = new MemoryStore();
  const dir = new Directory();
  const svc = changeSetService({
    storage: store,
    changeSets: store,
    control: store,
    policy: dir,
    registry,
    history: store,
    records: store,
  });
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ALL, stepUp: true });
  // May call the action (data.write), but may not write pages: the proposal is refused for them.
  const clerk = dir.add({ type: "user", id: "clerk" }, { role: "editor", granted: ["data.write"] });
  // Has publish, but this run read untrusted content: taint revokes publish (TAINT_REVOKED).
  const tainted = dir.add(
    { type: "agent", id: "inbox.reader" },
    { granted: ["pages.write", "data.write", "publish"], autonomy: "L3", tainted: true },
  );
  store.bootstrap(P);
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
  const runner = actionRunner({
    projectId: P,
    actions: [note],
    policy: dir,
    control: store,
    idempotency: memoryIdempotencyStore(),
    audit: async () => undefined,
    ...(withChangeSets ? { changeSets: svc } : {}),
  });
  return { store, svc, runner, owner, clerk, tainted };
}
const key = (n: number) => `propose-key-0000-${String(n).padStart(4, "0")}`;
const liveLabel = (store: MemoryStore) =>
  (store.live(P).get("home")?.data as { slots: { main: { props: { label?: string } }[] } }).slots.main[0]?.props.label ?? null;

await test("an action proposes as its caller; the change set is the caller's, and nothing is published", async () => {
  const w = await world();
  const r = await w.runner.call("site.note", { text: "Hello" }, w.owner, key(1));
  assert.ok(r.ok, JSON.stringify(r));
  const out = r.output as { changeSet: string; status: string; proposeGiven: boolean };
  assert.equal(out.proposeGiven, true);
  assert.equal(out.status, "approved");
  const stored = w.store.sets.get(out.changeSet);
  assert.deepEqual(stored?.actor, { type: "user", id: "owner" }, "made by the caller, not the action or the system");
  assert.equal(stored?.intent, "Hero label: Hello");
  assert.equal(liveLabel(w.store), null, "proposing publishes nothing");
  // A retry with the same key replays the result: no second change set.
  const again = await w.runner.call("site.note", { text: "Hello" }, w.owner, key(1));
  assert.equal(again.ok && (again.output as { changeSet: string }).changeSet, out.changeSet);
  assert.equal(w.store.sets.size, 2, "the seed and this one");
});

await test("a caller who may run the action but not write the page gets 403, and no change set", async () => {
  const w = await world();
  const before = w.store.sets.size;
  const r = await w.runner.call("site.note", { text: "Sneaky" }, w.clerk, key(2));
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.status, 403);
  assert.match(!r.ok ? r.error : "", /Not allowed/);
  assert.equal(w.store.sets.size, before, "nothing is stored");
});

await test("a tainted run's proposal is only a proposal: its caller cannot publish it", async () => {
  const w = await world();
  const r = await w.runner.call("site.note", { text: "From an email" }, w.tainted, key(3));
  assert.ok(r.ok, JSON.stringify(r));
  const id = (r.output as { changeSet: string }).changeSet;
  assert.deepEqual(w.store.sets.get(id)?.actor, { type: "agent", id: "inbox.reader" });
  await assert.rejects(w.svc.publishAs(P, id, "production", w.tainted), PolicyDeniedError);
  assert.equal(liveLabel(w.store), null);
});

await test("an invalid change is the caller's problem (400); without the service, an action has no propose", async () => {
  const w = await world();
  const bad = await w.runner.call("site.note", { text: "x", invalid: true }, w.owner, key(4));
  assert.equal(!bad.ok && bad.status, 400);
  assert.match(!bad.ok ? bad.error : "", /does not match the contract/);
  const none = await world(false);
  const r = await none.runner.call("site.note", { text: "x" }, none.owner, key(5));
  assert.equal(r.ok && (r.output as { proposeGiven: boolean }).proposeGiven, false);
});

console.log(`\n${passed} tests passed`);
