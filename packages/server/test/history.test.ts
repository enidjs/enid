/**
 * Version history and rollback (BUILD_PLAN M1-9; T-17; A1.2).
 * Run: tsx test/history.test.ts
 */
import assert from "node:assert/strict";
import { ChangeSetError, PolicyDeniedError, versionService } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
async function world() {
  const store = new MemoryStore();
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["graph.read", "rollback"], stepUp: true });
  const editor = dir.add({ type: "user", id: "editor" }, { role: "editor", granted: ["graph.read", "pages.write", "publish"] });
  const system = dir.add({ type: "system", id: "watch" }, { granted: [] });
  const v0 = store.bootstrap(P);
  const commit = async (base: string, id: string, title: string, intent: string) => {
    store.sets.set(id, { id, intent } as never);
    return store.commit(P, base, id, [
      {
        op: base === v0 ? "createNode" : "setField",
        nodeId: "home",
        ...(base === v0 ? { type: "page", data: { title } } : { path: ["title"], value: title }),
      } as never,
    ]);
  };
  const v1 = await commit(v0, "cs1", "One", "first page");
  const v2 = await commit(v1, "cs2", "Two", "new headline");
  store.envs.set(`${P}:production`, v2);
  const svc = versionService({ storage: store, history: store, policy: dir });
  return { store, dir, svc, owner, editor, system, v0, v1, v2 };
}
const title = (w: Awaited<ReturnType<typeof world>>) => (w.store.live(P).get("home")?.data as { title?: string } | undefined)?.title;

await test("history lists versions newest first, with intents and where each is live", async () => {
  const w = await world();
  const h = await w.svc.history(P, w.owner);
  assert.deepEqual(
    h.map((e) => [e.id, e.intent, e.liveIn]),
    [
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

console.log(`\n${passed} tests passed`);
