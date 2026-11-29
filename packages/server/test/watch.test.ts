/**
 * The post-publish watch (BUILD_PLAN M4-6; design E9; threat T-17; acceptance A4.3;
 * security-critical): an agent's change that breaks its page's form is rolled back by the system,
 * to the version before it and to no other, within 60 s of the breach; a site that was already
 * failing is not rolled back; a person's change is never rolled back; a later publish stops the
 * watch without a rollback; a clean 15 minutes keeps the change.
 * Run: tsx test/watch.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  createRegistry,
  defineComponent,
  findBreach,
  type ActorRef,
  type ChangeSetRecord,
  type Instance,
  type JsonObject,
  type MonitorResult,
  type NodeType,
  type UrgentNotice,
} from "@enidjs/core";
import { ChangeSetError, changeSetService, versionService, WATCH_ACTOR, watchService, watchTargets } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const registry = createRegistry([
  defineComponent({ id: "core.box", version: 1, props: z.object({ label: z.string().optional() }), render: () => null }),
]);
const box = (id: string, label: string): Instance => ({ id, component: "core.box@1", props: { label } });

async function world(options: { watchPeople?: boolean } = {}) {
  const store = new MemoryStore();
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["pages.write", "publish", "rollback"], stepUp: true });
  const agent = dir.add({ type: "agent", id: "core.copy" }, { granted: ["pages.write", "publish"], autonomy: "L3" });
  dir.add(WATCH_ACTOR, { granted: [] });
  let now = Date.parse("2026-11-30T10:00:00Z");
  const clock = () => new Date(now);
  const notices: Omit<UrgentNotice, "at">[] = [];
  const rolledBack: ChangeSetRecord[] = [];
  const kept: ChangeSetRecord[] = [];
  /** The form's dry run fails on a version whose hero says "BROKEN"; or everywhere, once the site is broken. */
  let siteBroken = false;
  const probe = async (version: string): Promise<MonitorResult[]> => {
    const home = await store.readNode(P, version, "home");
    const broken = siteBroken || JSON.stringify(home?.data ?? {}).includes("BROKEN");
    return [
      { kind: "page", target: "render:home", ok: true, problems: [], ms: 5 },
      {
        kind: "form",
        target: "form:form:quote",
        ok: !broken,
        problems: broken ? ["The form's dry run failed: step contact has no fields."] : [],
        ms: 3,
      },
    ];
  };
  const versions = versionService({
    storage: store,
    history: store,
    policy: dir,
    registry,
    changeSets: store,
    onRolledBack: async (cs) => void rolledBack.push(cs),
    now: clock,
  });
  const watch = watchService({
    projectId: P,
    watches: store,
    changeSets: store,
    storage: store,
    probe,
    rollback: (env, to, o) => versions.rollback(P, env, to, WATCH_ACTOR, o),
    notify: async (n) => void notices.push(n),
    autonomy: { kept: async (cs) => void kept.push(cs) },
    ...(options.watchPeople ? { watchPeople: true } : {}),
    now: clock,
  });
  const svc = changeSetService({
    storage: store,
    changeSets: store,
    control: store,
    policy: dir,
    registry,
    history: store,
    watch,
    now: clock,
  });
  store.bootstrap(P);
  const seed = await svc.propose(
    {
      projectId: P,
      intent: "seed",
      ops: [{ op: "createNode", nodeId: "home", type: "page", data: { title: "Home", slots: { main: [box("hero", "Hello")] } } }],
    },
    owner,
  );
  await svc.publish(P, seed.id, "production");
  const setHero = (label: string) => [{ op: "setProp" as const, nodeId: "home", instanceId: "hero", prop: "label", value: label }];
  /** An agent's change of the hero's label, approved by the owner and published. */
  const agentPublishes = async (label: string) => {
    const r = await svc.propose({ projectId: P, intent: `Say ${label}`, ops: setHero(label) }, agent);
    if (r.status === "awaiting_approval") await svc.approve(P, r.id, owner);
    const before = await store.getPublishedVersion(P, "production");
    const pub = await svc.publish(P, r.id, "production");
    assert.equal(pub.status, "published");
    return { id: r.id, before: before as string, after: (pub as { version: string }).version };
  };
  const ownerPublishes = async (label: string) => {
    const r = await svc.propose({ projectId: P, intent: `Owner: ${label}`, ops: setHero(label) }, owner);
    const pub = await svc.publish(P, r.id, "production");
    assert.equal(pub.status, "published");
    return { id: r.id, after: (pub as { version: string }).version };
  };
  return {
    store,
    versions,
    watch,
    owner: owner as ActorRef,
    notices,
    rolledBack,
    kept,
    advance: (ms: number) => void (now += ms),
    breakSite: () => void (siteBroken = true),
    live: () => store.getPublishedVersion(P, "production"),
    agentPublishes,
    ownerPublishes,
  };
}

const MINUTE = 60_000;
type World = Awaited<ReturnType<typeof world>>;
const watchOf = (w: World, csId: string) => [...w.store.watches.values()].find((x) => x.changeSetId === csId);

await test("A4.3 / T-17: an agent's change that breaks its page's form is rolled back to the version before it, timed", async () => {
  const w = await world();
  const { id, before, after } = await w.agentPublishes("BROKEN");
  const watched = watchOf(w, id);
  assert.ok(watched, "the publish started a watch");
  assert.equal(watched.previousVersion, before);
  assert.equal(watched.baseline.probes.find((p) => p.target === "form:form:quote")?.ok, true, "the form passed before the publish");
  assert.equal((await w.watch.tick()).checked, 0, "nothing is due before the first minute");
  // The breach is there from the publish; the first check, one minute later, finds it.
  w.advance(MINUTE);
  const started = Date.now();
  const r = await w.watch.tick();
  const elapsed = Date.now() - started;
  assert.equal(r.rolledBack, 1);
  assert.ok(elapsed < 60_000, `rolled back ${elapsed} ms after the check found the breach (target: within 60 s)`);
  console.log(`    rolled back ${elapsed} ms after the breach was found`);
  assert.equal(await w.live(), before, "production serves the version before the change");
  assert.notEqual(await w.live(), after);
  const cs = await w.store.getChangeSet(P, id);
  assert.equal(cs?.status, "rolled_back");
  assert.equal(cs?.outcome?.kind, "rolled_back");
  const detail = cs?.outcome?.kind === "rolled_back" ? (cs.outcome.breach?.detail ?? "") : "";
  assert.match(detail, /form:form:quote passed before the publish and fails now/);
  assert.deepEqual(
    w.rolledBack.map((c) => c.id),
    [id],
    "the rollback tells autonomy (the class is demoted)",
  );
  assert.equal(watchOf(w, id)?.status, "rolled_back");
  assert.deepEqual(
    w.notices.map((n) => n.kind),
    ["rollback"],
    "an urgent notice, at once",
  );
  const audit = w.store.audit.map((a) => `${a.actor.id} ${a.action} ${a.decision}`);
  assert.ok(audit.includes("enid.watch version.rollback allow"), "the rollback is the system's, and audited");
  assert.ok(audit.includes("enid.watch watch.rollback allow"));
});

await test("a site that was already failing before the publish is not rolled back", async () => {
  const w = await world();
  w.breakSite();
  const { id, after } = await w.agentPublishes("Fine words");
  for (const m of [1, 4, 10]) {
    w.advance(m * MINUTE);
    assert.equal((await w.watch.tick()).rolledBack, 0);
  }
  assert.equal(await w.live(), after, "still live");
  assert.equal(watchOf(w, id)?.status, "kept", "a probe that failed before the publish is the site's state, not the change's");
});

await test("a person's change is never rolled back automatically; the owner is told of the breach", async () => {
  const w = await world({ watchPeople: true });
  const { id, after } = await w.ownerPublishes("BROKEN by hand");
  assert.equal(watchOf(w, id)?.autoRollback, false);
  w.advance(MINUTE);
  const r = await w.watch.tick();
  assert.deepEqual([r.rolledBack, r.breached], [0, 1]);
  assert.equal(await w.live(), after, "the person's change stays live");
  assert.equal((await w.store.getChangeSet(P, id))?.status, "published");
  assert.deepEqual(
    w.notices.filter((n) => n.changeSetId === id).map((n) => n.kind),
    ["watch_breach"],
    "(the seed's watch was stopped by this publish, and said so)",
  );
  // Without watchPeople, a person's publish is not watched at all.
  const quiet = await world();
  const theirs = await quiet.ownerPublishes("Plain");
  assert.equal(watchOf(quiet, theirs.id), undefined);
});

await test("a later publish over a watched one stops its watch without a rollback, and the owner is told", async () => {
  const w = await world();
  const first = await w.agentPublishes("BROKEN");
  const second = await w.ownerPublishes("Fixed by the owner");
  assert.equal(watchOf(w, first.id)?.status, "superseded");
  assert.equal((await w.store.getChangeSet(P, first.id))?.outcome?.kind, "superseded");
  w.advance(MINUTE);
  assert.equal((await w.watch.tick()).rolledBack, 0);
  assert.equal(await w.live(), second.after, "the later publish stays live");
  assert.deepEqual(
    w.notices.map((n) => n.kind),
    ["watch_stopped"],
  );
});

await test("the system rollback goes only from the watched version, to the one before it", async () => {
  const w = await world();
  const { before, after } = await w.agentPublishes("Words");
  // From a version production does not serve: nothing moves.
  await assert.rejects(
    w.versions.rollback(P, "production", before, WATCH_ACTOR, { expect: before }),
    (e: unknown) => e instanceof ChangeSetError && e.code === "rollback.moved",
  );
  assert.equal(await w.live(), after);
  assert.ok(
    w.store.audit.some((a) => a.action === "version.rollback" && a.reason === "pointer_moved"),
    "the refusal is audited",
  );
  // A pointer that moves between the check and the rollback is a supersede: the later publish stays.
  const broken = await w.agentPublishes("BROKEN");
  w.advance(MINUTE);
  const real = w.store.publish.bind(w.store);
  let raced = false;
  w.store.publish = async (p, env, to, from) => {
    if (!raced && from === broken.after) {
      raced = true;
      // Someone else's publish lands first (here, to the seed version: not the one before the change).
      await real(p, env, before, from);
      return false;
    }
    return real(p, env, to, from);
  };
  assert.equal((await w.watch.tick()).superseded, 1);
  assert.equal(await w.live(), before, "only what the other publish set; the watch moved nothing");
});

await test("a clean 15 minutes keeps the change: outcome kept with the watch's checks, and autonomy counts it once", async () => {
  const w = await world();
  const { id, after } = await w.agentPublishes("Good words");
  for (const m of [1, 4, 10]) {
    w.advance(m * MINUTE);
    await w.watch.tick();
  }
  w.advance(10 * MINUTE);
  assert.equal((await w.watch.tick()).checked, 0, "a closed watch is not checked again");
  assert.equal(await w.live(), after);
  const cs = await w.store.getChangeSet(P, id);
  assert.equal(cs?.outcome?.kind, "kept");
  assert.deepEqual(cs?.checks?.watch, { checks: 3, probes: 6, failed: 0 });
  assert.deepEqual(
    w.kept.map((c) => c.id),
    [id],
  );
  assert.equal(watchOf(w, id)?.results.length, 3, "checked at 1, 5, and 15 minutes");
});

await test("two ticks at once roll back once", async () => {
  const w = await world();
  const { before } = await w.agentPublishes("BROKEN");
  w.advance(MINUTE);
  const [a, b] = await Promise.all([w.watch.tick(), w.watch.tick()]);
  assert.equal(a.rolledBack + b.rolledBack, 1);
  assert.equal(await w.live(), before);
});

await test("a person's rollback of an agent's change marks it rolled_back too", async () => {
  const w = await world();
  const { id, before } = await w.agentPublishes("Words");
  await w.versions.rollback(P, "production", before, w.owner);
  assert.equal((await w.store.getChangeSet(P, id))?.status, "rolled_back");
  assert.deepEqual(
    w.rolledBack.map((c) => c.id),
    [id],
  );
});

await test("what a breach is: measured against each probe's own baseline", () => {
  const ok = (target: string, ms = 10): MonitorResult => ({ kind: "page", target, ok: true, problems: [], ms });
  const bad = (target: string): MonitorResult => ({ kind: "form", target, ok: false, problems: ["fails"], ms: 1 });
  const none = { calls: 0, errors: 0 };
  const base = (probes: MonitorResult[], before = none) => ({ probes, before, atStart: none });
  assert.equal(findBreach(base([ok("render:a")]), { probes: [ok("render:a")], errors: none }), null);
  assert.equal(
    findBreach(base([ok("render:a", 10)]), { probes: [ok("render:a", 150)], errors: none }),
    null,
    "slower, but under 200 ms more",
  );
  assert.equal(findBreach(base([ok("render:a", 100)]), { probes: [ok("render:a", 350)], errors: none })?.kind, "slow");
  assert.equal(findBreach(base([bad("form:x")]), { probes: [bad("form:x")], errors: none }), null, "failing before too");
  assert.equal(findBreach(base([]), { probes: [bad("form:new")], errors: none })?.kind, "probe", "a new probe that fails");
  // Action errors: at least 5, and above twice the rate of the hour before.
  const before = { calls: 100, errors: 10 };
  assert.equal(findBreach(base([], before), { probes: [], errors: { calls: 20, errors: 4 } }), null, "fewer than 5");
  assert.equal(findBreach(base([], before), { probes: [], errors: { calls: 20, errors: 5 } })?.kind, "errors", "25% against 10%");
  assert.equal(findBreach(base([], { calls: 100, errors: 20 }), { probes: [], errors: { calls: 20, errors: 5 } }), null, "25% against 20%");
});

await test("the probes a change needs: its pages, the pages on its routes or showing its forms, and those forms", () => {
  const nodes: { id: string; type: NodeType; data: JsonObject }[] = [
    { id: "home", type: "page" as const, data: { slots: { main: [{ id: "f", component: "form@1", props: { form: "form:quote" } }] } } },
    { id: "about", type: "page" as const, data: {} },
    { id: "route:/", type: "route" as const, data: { page: "home" } },
    { id: "route:/about", type: "route" as const, data: { page: "about" } },
    { id: "form:quote", type: "form" as const, data: { collection: "leads" } },
    { id: "leads", type: "collection" as const, data: {} },
    { id: "theme", type: "theme" as const, data: {} },
  ];
  assert.deepEqual(watchTargets([nodes], ["home#field:title"]), ["form:form:quote", "render:home"]);
  assert.deepEqual(watchTargets([nodes], ["form:quote"]), ["form:form:quote", "render:home"], "the page that shows the form");
  assert.deepEqual(watchTargets([nodes], ["route:/about"]), ["render:about", "route:/about"]);
  assert.deepEqual(watchTargets([nodes], ["leads"]), ["form:form:quote", "render:home"], "a collection reaches its forms");
  assert.deepEqual(watchTargets([nodes], ["theme"]), ["form:form:quote", "render:about", "render:home"], "the theme reaches every page");
});

console.log(`\n${passed} tests passed`);
