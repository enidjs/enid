/**
 * Publishing is all or nothing, a preview is not a publish, and overlapping changes are never lost
 * or misplaced (SPEC §5.4; threat T-04).
 * Run: tsx test/publish-integrity.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineComponent, type ActorRef, type Instance, type Operation } from "@enidjs/core";
import { ChangeSetError, changeSetService, devStore, versionService, type DevStore, type DevStorePersistence } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const registry = createRegistry([
  defineComponent({
    id: "box",
    version: 1,
    props: z.object({ label: z.string().optional() }),
    slots: ["content"],
    render: () => null,
  }),
]);
const box = (id: string, children: Instance[] = []): Instance => ({
  id,
  component: "box@1",
  props: { label: id },
  ...(children.length ? { slots: { content: children } } : {}),
});
const dir = new Directory();
const owner = dir.add(
  { type: "user", id: "owner" },
  { role: "owner", granted: ["graph.read", "pages.write", "publish", "rollback"], stepUp: true },
);
const agent = dir.add({ type: "agent", id: "core.copy" }, { granted: ["pages.write", "publish"], autonomy: "L3" });

function services(store: DevStore) {
  return {
    svc: changeSetService({ storage: store, changeSets: store, control: store, policy: dir, registry, history: store }),
    versions: versionService({ storage: store, history: store, policy: dir, registry, changeSets: store }),
  };
}
/** A store with one page: hero, a section holding text and image, and cta. */
async function world(store: DevStore = new MemoryStore(), main = [box("hero"), box("section", [box("text"), box("image")]), box("cta")]) {
  const v0 = await store.bootstrap(P);
  const { svc, versions } = services(store);
  const propose = async (ops: Operation[], by: ActorRef = owner) => svc.propose({ projectId: P, intent: "test", ops }, by);
  const ship = async (ops: Operation[]) => {
    const r = await svc.publish(P, (await propose(ops)).id, "production");
    assert.equal(r.status, "published", JSON.stringify(r));
    return r.status === "published" ? r.version : "";
  };
  const v1 = await ship([{ op: "createNode", nodeId: "home", type: "page", data: { title: "Home", slots: { main } } }]);
  return { store, svc, versions, propose, ship, v0, v1 };
}
type World = Awaited<ReturnType<typeof world>>;

const setLabel = (instanceId: string, value: string): Operation => ({ op: "setProp", nodeId: "home", instanceId, prop: "label", value });
const setTitle = (value: string): Operation => ({ op: "setField", nodeId: "home", path: ["title"], value });
const remove = (instanceId: string): Operation => ({ op: "removeInstance", nodeId: "home", instanceId });
const add = (id: string, index: number, parentId: string | null = null): Operation => ({
  op: "addInstance",
  nodeId: "home",
  parentId,
  slot: parentId ? "content" : "main",
  index,
  instance: box(id),
});
const move = (instanceId: string, index: number, parentId: string | null = null): Operation => ({
  op: "moveInstance",
  nodeId: "home",
  instanceId,
  parentId,
  slot: parentId ? "content" : "main",
  index,
});
const main = (w: World) => (w.store.live(P).get("home")?.data as unknown as { slots?: { main: Instance[] } }).slots?.main ?? [];
const ids = (list: Instance[]): string => list.map((i) => (i.slots ? `${i.id}(${ids(i.slots.content ?? [])})` : i.id)).join(",");
const statusOf = async (store: DevStore, id: string) => (await store.getChangeSet(P, id))?.status;

/* ---------- all or nothing ---------- */

/** The store as one process sees it: that process stops just before its nth call, and does nothing after. */
function stoppingAt(store: DevStore, n: number): { store: DevStore; stopped: () => boolean } {
  let calls = 0;
  let stopped = false;
  return {
    stopped: () => stopped,
    store: new Proxy(store, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (stopped || ++calls === n) {
            stopped = true;
            return Promise.reject(new Error("the process stopped"));
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }),
  };
}
/** Persistence in a variable, so a "restart" is a new store loaded from what was saved. */
function disk(shared: boolean): DevStorePersistence {
  let text: string | null = null;
  let stamp = 0;
  return {
    load: () => text,
    save: (t) => {
      text = t;
      stamp++;
    },
    ...(shared ? { exclusive: <T>(fn: () => Promise<T>) => fn(), stamp: () => Promise.resolve(text === null ? null : String(stamp)) } : {}),
  };
}

for (const shared of [false, true])
  await test(`a process stopped before any step of a publish leaves it live or retryable (dev store, ${shared ? "shared" : "one process"})`, async () => {
    let finished = false;
    let steps = 0;
    let retried = 0;
    for (let n = 1; !finished; n++) {
      const persistence = disk(shared);
      const w = await world(await devStore({ persistence }));
      const change = await w.propose([setTitle("After")]);
      const dying = stoppingAt(w.store, n);
      const r = await services(dying.store)
        .svc.publish(P, change.id, "production")
        .catch((e: unknown) => e);
      finished = !dying.stopped();
      if (finished) assert.equal((r as { status?: string }).status, "published");
      await new Promise((done) => setImmediate(done)); // the last save of a store one process holds

      const after = await devStore({ persistence });
      const live = (await after.getPublishedVersion(P, "production")) as string;
      const title = ((await after.readNode(P, live, "home"))?.data as { title: string }).title;
      const cs = await after.getChangeSet(P, change.id);
      if (title === "After") assert.deepEqual([cs?.status, cs?.resultVersion], ["published", live], `stopped before call ${n}`);
      else {
        assert.equal(cs?.status, "approved", `stopped before call ${n}: not live, so it must be retryable`);
        assert.equal((await services(after).svc.publish(P, change.id, "production")).status, "published", `retried after call ${n}`);
        retried++;
      }
      steps = n;
    }
    assert.ok(steps > 5 && retried > 3, `${steps} steps, ${retried} retried`);
  });

await test("a publish and its audit entry are one step", async () => {
  const w = await world();
  const change = await w.propose([setTitle("Audited")]);
  const appendAudit = w.store.appendAudit.bind(w.store);
  w.store.appendAudit = () => Promise.reject(new Error("no separate audit write"));
  const r = await w.svc.publish(P, change.id, "production");
  w.store.appendAudit = appendAudit;
  assert.equal(r.status, "published");
  const entry = w.store.audit.at(-1);
  assert.deepEqual(
    [entry?.action, entry?.decision, entry?.changeSetId, entry?.versionId, entry?.target],
    ["change.publish", "allow", change.id, r.status === "published" ? r.version : "", "production"],
  );
});

await test("a lost compare-and-swap leaves no version behind", async () => {
  const w = await world();
  const mine = await w.propose([setTitle("Mine")]);
  const theirs = await w.propose([setLabel("cta", "Theirs")]);
  let once = false;
  w.store.beforePublish = async () => {
    if (once) return;
    once = true;
    await w.svc.publish(P, theirs.id, "production");
  };
  const before = w.store.versions.size;
  assert.equal((await w.svc.publish(P, mine.id, "production")).status, "published");
  assert.equal(w.store.versions.size, before + 2);
});

/* ---------- a preview is not a publish ---------- */

await test("a preview that races a publish does not change what the change set was published as", async () => {
  const w = await world();
  const change = await w.propose([setTitle("Raced")]);
  const commit = w.store.commit.bind(w.store);
  let published = "";
  w.store.commit = async (...args) => {
    w.store.commit = commit;
    const r = await w.svc.publish(P, change.id, "production");
    assert.ok(r.status === "published");
    published = r.version;
    return commit(...args);
  };
  const { version: preview } = await w.svc.preview(P, change.id, owner);
  assert.equal((await w.store.getChangeSet(P, change.id))?.resultVersion, published);
  assert.deepEqual([await w.store.wasPublished(P, published), await w.store.wasPublished(P, preview)], [true, false]);
  await w.ship([setTitle("Later")]);
  assert.equal((await w.versions.rollback(P, "production", published, owner)).to, published);
  await assert.rejects(
    w.versions.rollback(P, "production", preview, owner),
    (e: Error) => e instanceof ChangeSetError && e.code === "version.unpublished",
  );
});

await test("a previewed change that is never published conflicts with nothing", async () => {
  const w = await world();
  const draft = await w.propose([setTitle("Draft")]);
  await w.svc.preview(P, draft.id, owner);
  const mine = await w.propose([setTitle("Mine")]);
  await w.svc.reject(P, draft.id, owner, { reason: "not this", kind: "not_now" });
  await w.ship([setLabel("cta", "Go")]);
  assert.equal((await w.svc.publish(P, mine.id, "production")).status, "published");
});

await test("a change that was published and rolled back conflicts with nothing it no longer changes", async () => {
  const w = await world();
  const mine = await w.propose([setTitle("Mine")]);
  await w.ship([setTitle("Undone")]);
  await w.versions.rollback(P, "production", w.v1, owner);
  await w.ship([setLabel("cta", "Go")]);
  assert.equal((await w.svc.publish(P, mine.id, "production")).status, "published");
  // The other way: made on a version that was rolled back since, it conflicts with what that undid.
  const v = await w.store.getPublishedVersion(P, "production");
  await w.ship([setTitle("Seen")]);
  const onUndone = await w.propose([setTitle("Seen, and more")]);
  await w.versions.rollback(P, "production", v as string, owner);
  assert.equal((await w.svc.publish(P, onUndone.id, "production")).status, "conflict");
});

await test("a change set marked published with no record of being live says so and how to go on, and is no rollback target", async () => {
  const w = await world();
  // As an earlier release left it when it stopped between committing and moving the pointer.
  const stuck = await w.propose([setTitle("Stuck")]);
  const never = await w.store.commit(P, w.v1, stuck.id, [setTitle("Stuck")]);
  await w.store.transitionChangeSet(P, stuck.id, ["approved"], "published", { resultVersion: never });
  assert.equal(await w.store.wasPublished(P, never), false);
  await assert.rejects(
    w.svc.publish(P, stuck.id, "production"),
    (e: Error) =>
      e instanceof ChangeSetError &&
      /no record that it was ever live.*upgrade is in progress.*same operations again only if the change is not there/.test(e.message),
  );
  assert.equal((await w.store.getChangeSet(P, stuck.id))?.resultVersion, null, "it went live as no version");
  const again = await w.propose([setTitle("Stuck")]);
  await w.ship([setLabel("cta", "Go")]);
  assert.equal((await w.svc.publish(P, again.id, "production")).status, "published", "and it conflicts with nothing");
});

await test("a change set whose result a preview replaced is still known by the version that was live", async () => {
  const w = await world();
  const change = await w.propose([setTitle("Real")]);
  const r = await w.svc.publish(P, change.id, "production");
  assert.ok(r.status === "published");
  // As an earlier release left it: a preview that finished after the publish took its place.
  const preview = await w.store.commit(P, w.v1, change.id, [setTitle("Real")]);
  Object.assign(w.store.sets.get(change.id) as object, { resultVersion: preview });
  assert.equal((await w.store.getChangeSet(P, change.id))?.resultVersion, r.version);
  await assert.rejects(
    w.svc.publish(P, change.id, "production"),
    (e: Error) => e instanceof ChangeSetError && /is published; only an approved change set/.test(e.message),
  );
  await w.versions.rollback(P, "production", w.v1, owner);
  assert.equal(await statusOf(w.store, change.id), "rolled_back");
});

await test("a snapshot saved before publishes were recorded still knows what was live", async () => {
  const w = await world();
  const v2 = await w.ship([setTitle("Two")]);
  const v3 = await w.ship([setTitle("Three")]);
  const draft = await w.propose([setTitle("Draft")]);
  const { version: preview } = await w.svc.preview(P, draft.id, owner);
  const old = JSON.parse(w.store.snapshot()) as Record<string, unknown>;
  delete old.published;
  const restored = new MemoryStore();
  restored.restore(JSON.stringify(old));
  for (const [v, was] of [
    [w.v0, true],
    [w.v1, true],
    [v2, true],
    [v3, true],
    [preview, false],
  ] as const)
    assert.equal(await restored.wasPublished(P, v), was);
});

/* ---------- a removal and newer work inside what it removes ---------- */

for (const [what, ops] of [
  ["an edit", [setLabel("text", "Newer")]],
  ["an addition", [add("new", 1, "section")]],
  ["a section moved in", [move("cta", 0, "section")]],
  ["one moved out", [move("text", 0)]],
] as const)
  await test(`removing a section conflicts with ${what} inside it, published since`, async () => {
    const w = await world();
    const removal = await w.propose([remove("section")]);
    const newer = await w.propose([...ops]);
    assert.equal((await w.svc.publish(P, newer.id, "production")).status, "published");
    const before = ids(main(w));
    assert.deepEqual(await w.svc.publish(P, removal.id, "production"), { status: "conflict", with: [newer.id] });
    assert.equal(ids(main(w)), before, "nothing was removed");
    assert.match((await w.store.getChangeSet(P, removal.id))?.findings[0]?.message ?? "", /"section".*[Pp]ropose/);
  });

await test("removing a section does not conflict with work elsewhere, or with the section moving whole", async () => {
  const w = await world();
  const removal = await w.propose([remove("section")]);
  await w.ship([setLabel("hero", "Newer"), add("new", 3)]);
  assert.equal((await w.svc.publish(P, removal.id, "production")).status, "published");
  assert.equal(ids(main(w)), "hero,cta,new");
});

await test("removing a section does not conflict with an earlier removal inside it: nothing would be lost", async () => {
  const w = await world();
  const removal = await w.propose([remove("section")]);
  await w.ship([remove("image")]);
  assert.equal((await w.svc.publish(P, removal.id, "production")).status, "published");
  assert.equal(ids(main(w)), "hero,cta");
});

/* ---------- positions ---------- */

await test("an addition lands beside the neighbour it was made beside, whichever change is first", async () => {
  for (const order of ["removal first", "addition first"]) {
    const w = await world();
    const removal = await w.propose([remove("hero")]);
    const addition = await w.propose([add("between", 2)]);
    for (const c of order === "removal first" ? [removal, addition] : [addition, removal])
      assert.equal((await w.svc.publish(P, c.id, "production")).status, "published", order);
    assert.equal(ids(main(w)), "section(text,image),between,cta", order);
  }
});

await test("a re-anchored change is stored as it was published", async () => {
  const w = await world();
  const addition = await w.propose([add("last", 3)]);
  const base = await w.ship([remove("hero"), remove("section")]);
  assert.equal((await w.svc.publish(P, addition.id, "production")).status, "published");
  assert.equal(ids(main(w)), "cta,last");
  const cs = await w.store.getChangeSet(P, addition.id);
  assert.deepEqual([cs?.baseVersion, cs?.ops], [base, [add("last", 1)]]);
});

await test("a move is re-anchored the same way", async () => {
  const w = await world();
  const moving = await w.propose([move("cta", 1)]);
  await w.ship([remove("hero")]);
  assert.equal((await w.svc.publish(P, moving.id, "production")).status, "published");
  assert.equal(ids(main(w)), "cta,section(text,image)");
});

await test("a position whose neighbours no longer touch is a conflict, not a guess", async () => {
  const w = await world();
  const v = await w.ship([remove("section")]);
  const addition = await w.propose([add("between", 1)]); // hero, between, cta
  assert.equal((await w.store.getChangeSet(P, addition.id))?.baseVersion, v);
  await w.versions.rollback(P, "production", w.v1, owner); // the section is back between them
  const r = await w.svc.publish(P, addition.id, "production");
  assert.equal(r.status, "conflict");
  assert.equal(ids(main(w)), "hero,section(text,image),cta");
  assert.match((await w.store.getChangeSet(P, addition.id))?.findings[0]?.message ?? "", /"between".*[Pp]ropose/);
});

/* ---------- a change that empties a page waits for a person ---------- */

await test("an agent's change that empties a page, or removes most of it, waits for a person", async () => {
  const w = await world();
  const codes = async (ops: Operation[], by: ActorRef) => {
    const r = await w.propose(ops, by);
    return [r.status, ...r.findings.map((f) => f.code).filter((c) => c.startsWith("page."))];
  };
  const quiet = await codes([setLabel("hero", "Hi")], agent);
  assert.deepEqual(quiet, ["approved"], "an L3 agent publishes an ordinary edit itself");
  assert.deepEqual(await codes([remove("hero")], agent), ["approved"], "and removes one section of three");
  assert.deepEqual(await codes([remove("hero"), remove("section"), remove("cta")], agent), ["awaiting_approval", "page.emptied"]);
  assert.deepEqual(await codes([remove("hero"), remove("cta")], agent), ["awaiting_approval", "page.mostly_removed"]);
  assert.deepEqual(
    await codes([remove("hero"), remove("section"), remove("cta"), add("new", 0)], agent),
    ["awaiting_approval", "page.mostly_removed"],
    "putting something else there is still a removal",
  );
  assert.deepEqual(await codes([move("text", 0), move("image", 0)], agent), ["approved"], "a move removes nothing");
  assert.deepEqual(await codes([remove("hero"), remove("section"), remove("cta")], owner), ["approved", "page.emptied"]);
});

await test("the pieces inside one wrapping section count, and the check runs again at publish", async () => {
  const w = await world(undefined, [box("wrap", [box("a"), box("b"), box("c"), box("d")])]);
  const inside = await w.propose([remove("a"), remove("b"), remove("c")], agent);
  assert.deepEqual([inside.status, inside.findings.some((f) => f.code === "page.mostly_removed")], ["awaiting_approval", true]);
  const one = await w.propose([remove("d")], agent);
  assert.equal(one.status, "approved");
  await w.ship([remove("a"), remove("b"), remove("c")]);
  const r = await w.svc.publish(P, one.id, "production");
  assert.equal(r.status, "awaiting_approval", "on the page as it is now, it would remove all that is left");
  assert.equal(await statusOf(w.store, one.id), "awaiting_approval");
});

await test("a change held at publish keeps why, and shows the approver the page as it would be left", async () => {
  const w = await world(undefined, [box("a"), box("b"), box("c")]);
  const last = await w.propose([add("n", 2), remove("n"), remove("c")], agent);
  assert.equal(last.status, "approved");
  await w.ship([remove("a")]);
  const live = await w.ship([remove("b")]);
  assert.equal((await w.svc.publish(P, last.id, "production")).status, "awaiting_approval");
  const [listed] = (await w.svc.list(P, owner)).items;
  assert.deepEqual(
    listed?.findings.items.map((f) => f.code).filter((c) => c.startsWith("page.")),
    ["page.emptied"],
  );
  const cs = await w.store.getChangeSet(P, last.id);
  assert.equal(cs?.baseVersion, live, "it stands on the version it was held against");
  assert.deepEqual(cs?.ops[0], add("n", 0), "with its operations as they apply there");
  const { version } = await w.svc.preview(P, last.id, owner);
  const shown = (await w.store.readNode(P, version, "home"))?.data as { slots?: { main?: Instance[] } };
  assert.deepEqual(shown.slots?.main ?? [], [], "a preview shows the empty page");
  assert.equal((await w.svc.approve(P, last.id, owner)).status, "approved");
  assert.equal((await w.svc.publish(P, last.id, "production")).status, "published", "a person may do it");
});

await test("a change held at publish keeps the model review's warning too", async () => {
  const w = await world(undefined, [box("a"), box("b")]);
  const change = await w.propose([remove("b")], agent);
  const reviewed = { level: "warning", step: "model_review", code: "review.tone", message: "Check the tone." } as const;
  await w.store.transitionChangeSet(P, change.id, ["approved"], "approved", { findings: [reviewed] });
  await w.ship([remove("a")]);
  assert.equal((await w.svc.publish(P, change.id, "production")).status, "awaiting_approval");
  const codes = (await w.store.getChangeSet(P, change.id))?.findings.map((f) => f.code) ?? [];
  assert.ok(codes.includes("review.tone") && codes.includes("page.emptied"), codes.join());
});

console.log(`\n${passed} checks passed`);
