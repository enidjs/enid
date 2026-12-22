/**
 * Version history and rollback (BUILD_PLAN M1-9; T-17; A1.2), and the drift check (M2-6; T-33; A2.6).
 * Run: tsx test/history.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineComponent } from "@enidjs/core";
import { ChangeSetError, PolicyDeniedError, versionService } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const box = defineComponent({ id: "box", version: 1, props: z.object({}), slots: ["children"], render: () => null });
const carousel = defineComponent({ id: "carousel", version: 1, props: z.object({ speed: z.number() }), render: () => null });
async function world() {
  const store = new MemoryStore();
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["graph.read", "rollback"], stepUp: true });
  const editor = dir.add({ type: "user", id: "editor" }, { role: "editor", granted: ["graph.read", "pages.write", "publish"] });
  const system = dir.add({ type: "system", id: "watch" }, { granted: [] });
  const v0 = store.bootstrap(P);
  const commit = async (base: string, id: string, title: string, intent: string, published = true) => {
    store.sets.set(id, { id, intent, status: published ? "published" : "awaiting_approval" } as never);
    const v = await store.commit(P, base, id, [
      {
        op: base === v0 ? "createNode" : "setField",
        nodeId: "home",
        ...(base === v0 ? { type: "page", data: { title } } : { path: ["title"], value: title }),
      } as never,
    ]);
    if (published) {
      Object.assign(store.sets.get(id) as object, { resultVersion: v });
      assert.ok(await store.publish(P, "production", v, base));
    }
    return v;
  };
  const v1 = await commit(v0, "cs1", "One", "first page");
  const v2 = await commit(v1, "cs2", "Two", "new headline");
  // A preview: committed for a change set that waits for approval, never published.
  const preview = await commit(v2, "cs-preview", "Unapproved", "waiting", false);
  const registry = createRegistry([box]);
  const svc = versionService({ storage: store, history: store, policy: dir, registry });
  return { store, dir, svc, owner, editor, system, v0, v1, v2, preview, registry };
}
const title = (w: Awaited<ReturnType<typeof world>>) => (w.store.live(P).get("home")?.data as { title?: string } | undefined)?.title;

await test("history lists versions newest first, with intents and where each is live", async () => {
  const w = await world();
  const h = await w.svc.history(P, w.owner);
  assert.deepEqual(
    h.map((e) => [e.id, e.intent, e.liveIn]),
    [
      [w.preview, "waiting", []],
      [w.v2, "new headline", ["production"]],
      [w.v1, "first page", []],
      [w.v0, null, ["staging"]],
    ],
  );
  await assert.rejects(w.svc.history(P, { type: "user", id: "stranger" }), PolicyDeniedError);
});

await test("A1.2: an owner rolls production back to an earlier version in well under 60 seconds", async () => {
  const w = await world();
  const r = await w.svc.rollback(P, "production", w.v1, w.owner);
  assert.deepEqual([r.from, r.to], [w.v2, w.v1]);
  assert.ok(r.ms < 60_000, `took ${r.ms} ms`);
  assert.equal(title(w), "One");
  assert.deepEqual(
    w.store.audit.at(-1) && [
      w.store.audit.at(-1)?.action,
      w.store.audit.at(-1)?.decision,
      w.store.audit.at(-1)?.reason,
      w.store.audit.at(-1)?.versionId,
    ],
    ["version.rollback", "allow", "rolled_back", w.v1],
  );
  assert.equal((await w.svc.rollback(P, "production", w.v1, w.owner)).from, w.v1, "rolling back to the live version is a no-op");
});

await test("rollback needs the rollback capability; refusals are audited and change nothing", async () => {
  const w = await world();
  await assert.rejects(
    w.svc.rollback(P, "production", w.v1, w.editor),
    (e: Error) => e instanceof PolicyDeniedError && e.reason === "capability_not_granted",
  );
  assert.equal(w.store.audit.at(-1)?.decision, "deny");
  assert.equal(title(w), "Two");
  await assert.rejects(
    w.svc.rollback(P, "production", "no-such-version", w.owner),
    (e: Error) => e instanceof ChangeSetError && /Pick one from the version history/.test(e.message),
  );
});

await test("in a frozen project only the system may roll back", async () => {
  const w = await world();
  w.dir.frozen = true;
  await assert.rejects(
    w.svc.rollback(P, "production", w.v1, w.owner),
    (e: Error) => e instanceof PolicyDeniedError && e.reason === "project_frozen",
  );
  assert.equal((await w.svc.rollback(P, "production", w.v1, w.system)).to, w.v1);
  assert.equal(title(w), "One");
});

await test("a pointer that keeps moving makes rollback report busy instead of overwriting blindly", async () => {
  const w = await world();
  w.store.beforePublish = async () => {
    const current = w.store.envs.get(`${P}:production`) as string;
    w.store.envs.set(`${P}:production`, current === w.v2 ? w.v0 : w.v2);
  };
  await assert.rejects(
    w.svc.rollback(P, "production", w.v1, w.owner),
    (e: Error) => e instanceof ChangeSetError && e.code === "rollback.busy",
  );
  assert.equal(w.store.audit.at(-1)?.reason, "busy");
});

/** A version with a promo page that uses carousel@1, which the world's host does not provide. */
async function drifted(w: Awaited<ReturnType<typeof world>>) {
  w.store.sets.set("cs3", { id: "cs3", intent: "add a carousel" } as never);
  const main = [
    { id: "b", component: "box@1", props: {}, slots: { children: [{ id: "c", component: "carousel@1", props: { speed: 2 } }] } },
  ];
  const v = await w.store.commit(P, w.v2, "cs3", [{ op: "createNode", nodeId: "promo", type: "page", data: { slots: { main } } } as never]);
  // It was published once (on a host that had carousel@1), so it may be rolled back to.
  Object.assign(w.store.sets.get("cs3") as object, { status: "published", resultVersion: v });
  assert.ok(await w.store.publish(P, "production", v, w.v2));
  assert.ok(await w.store.publish(P, "production", w.v2, v));
  return v;
}

await test("A2.6: check reports a version that references a component this host lacks", async () => {
  const w = await world();
  const v3 = await drifted(w);
  const live = await w.svc.check(P, { env: "production" }, w.editor);
  assert.deepEqual([live.version, live.ok, live.findings, live.host], [w.v2, true, [], { components: ["box@1"], actions: [], agents: [] }]);
  const bad = await w.svc.check(P, { version: v3 }, w.editor);
  assert.equal(bad.ok, false);
  assert.deepEqual(
    bad.findings.map((f) => [f.nodeId, f.instanceId, f.code]),
    [["promo", "c", "component.unknown"]],
  );
  assert.match(bad.findings[0]?.message ?? "", /"carousel@1", which is not registered/);
  await assert.rejects(w.svc.check(P, { version: v3 }, { type: "user", id: "stranger" }), PolicyDeniedError);
  await assert.rejects(
    w.svc.check(P, { version: "no-such-version" }, w.owner),
    (e: Error) => e instanceof ChangeSetError && e.code === "version.missing",
  );
  await assert.rejects(
    w.svc.check(P, { env: "staging" }, w.owner).then(() => w.svc.check("other", { env: "production" }, w.owner)),
    (e: Error) => e instanceof ChangeSetError && /Nothing is published/.test(e.message),
  );
});

await test("A2.6: rollback refuses a version that does not validate against this host, before serving it", async () => {
  const w = await world();
  const v3 = await drifted(w);
  await assert.rejects(
    w.svc.rollback(P, "production", v3, w.owner),
    (e: Error) =>
      e instanceof ChangeSetError &&
      e.code === "version.drift" &&
      /does not validate against this deployment \(1 finding\)/.test(e.message) &&
      /Deploy a host that provides these components/.test(e.message),
  );
  assert.equal(w.store.envs.get(`${P}:production`), w.v2, "production is unchanged");
  assert.deepEqual([w.store.audit.at(-1)?.decision, w.store.audit.at(-1)?.reason], ["deny", "drift"]);
  await assert.rejects(w.svc.rollback(P, "production", v3, w.editor), PolicyDeniedError, "authorization comes before the check");

  // The same version rolls back once a host that provides carousel@1 is deployed.
  const upgraded = versionService({ storage: w.store, history: w.store, policy: w.dir, registry: createRegistry([box, carousel]) });
  assert.equal((await upgraded.rollback(P, "production", v3, w.owner)).to, v3);
});

await test("M4-2: a rollback goes only to a version that was published, never to a preview of an unapproved change set", async () => {
  const w = await world();
  await assert.rejects(
    w.svc.rollback(P, "production", w.preview, w.owner),
    (e: unknown) => e instanceof ChangeSetError && e.code === "version.unpublished",
  );
  assert.equal(title(w), "Two", "nothing changed");
  assert.equal(w.store.audit.at(-1)?.reason, "never_published", "the refusal is audited");
  assert.equal((await w.svc.rollback(P, "production", w.v0, w.owner)).to, w.v0, "the first version is always a published one");
});

console.log(`\n${passed} tests passed`);
