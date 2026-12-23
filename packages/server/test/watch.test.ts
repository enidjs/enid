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
  type ActionMetric,
  type MonitorResult,
  type NodeType,
  type UrgentNotice,
} from "@enidjs/core";
import {
  ChangeSetError,
  changeSetService,
  tokenScoped,
  tokenService,
  versionService,
  WATCH_ACTOR,
  watchService,
  watchTargets,
} from "../src/index";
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

async function world(
  options: {
    watchPeople?: boolean;
    /** The version service does not mark rolled-back change sets (as when marking fails). */
    noMark?: boolean;
    /** Every rollback the watch asks for fails. */
    rollbackFails?: boolean;
    /** Action telemetry the watch reads. */
    metrics?: ActionMetric[];
  } = {},
) {
  const store = new MemoryStore();
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["pages.write", "publish", "rollback"], stepUp: true });
  const agent = dir.add({ type: "agent", id: "core.copy" }, { granted: ["pages.write", "publish"], autonomy: "L3" });
  dir.add(WATCH_ACTOR, { granted: [] });
  let now = Date.parse("2026-11-30T10:00:00Z");
  const clock = () => new Date(now);
  store.clock = clock;
  // An outside agent the owner connected (R1-2), through a real token: it acts for them, and a person publishes what it proposes.
  const policy = tokenScoped(dir, store);
  const tokens = tokenService({
    tokens: store,
    policy,
    control: store,
    audience: "https://site.example",
    audit: (e) => store.appendAudit(e),
    now: clock,
  });
  const minted = await tokens.mint(P, owner, { scopes: ["pages.write"], agent: "Claude Code" });
  const verified = await tokens.verify(P, minted.token);
  assert.ok(verified.ok);
  const connected: ActorRef = verified.principal;
  const notices: Omit<UrgentNotice, "at">[] = [];
  const rolledBack: ChangeSetRecord[] = [];
  const kept: ChangeSetRecord[] = [];
  const demoted: ChangeSetRecord[] = [];
  /** Probes throw for these versions (a store that is down). */
  const throwing = new Set<string>();
  /** The form's dry run fails on a version whose hero says "BROKEN"; or everywhere, once the site is broken. */
  let siteBroken = false;
  const probe = async (version: string): Promise<MonitorResult[]> => {
    if (throwing.has(version) || throwing.has("*")) throw new Error("the store is down");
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
    policy,
    registry,
    ...(options.noMark ? {} : { changeSets: store }),
    onRolledBack: async (cs) => void rolledBack.push(cs),
    // As the app wires it: a rollback by anyone but the watch stops the open watches.
    onMoved: async ({ env, to, by }) => void (by.id === WATCH_ACTOR.id ? 0 : await watch.stop(env, to)),
    now: clock,
  });
  const watch = watchService({
    projectId: P,
    watches: store,
    changeSets: store,
    storage: store,
    probe,
    rollback: options.rollbackFails
      ? async () => {
          throw new Error("the database is read-only");
        }
      : (env, to, o) => versions.rollback(P, env, to, WATCH_ACTOR, o),
    notify: async (n) => void notices.push(n),
    autonomy: { kept: async (cs) => void kept.push(cs), demote: async (cs) => void demoted.push(cs) },
    ...(options.metrics ? { metrics: { actionMetrics: async () => options.metrics as ActionMetric[] } } : {}),
    ...(options.watchPeople ? { watchPeople: true } : {}),
    now: clock,
  });
  const svc = changeSetService({
    storage: store,
    changeSets: store,
    control: store,
    policy,
    registry,
    history: store,
    watch,
    notify: async (n) => void notices.push(n),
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
  /** An agent's change of the hero's label, published by the owner. */
  const agentPublishes = async (label: string, by: ActorRef = agent) => {
    const r = await svc.propose({ projectId: P, intent: `Say ${label}`, ops: setHero(label) }, by);
    if (r.status === "awaiting_approval") await svc.approve(P, r.id, owner);
    const before = await store.getPublishedVersion(P, "production");
    const pub = await svc.publishAs(P, r.id, "production", owner);
    assert.equal(pub.status, "published");
    return { id: r.id, before: before as string, after: (pub as { version: string }).version };
  };
  const ownerPublishes = async (label: string) => {
    const r = await svc.propose({ projectId: P, intent: `Owner: ${label}`, ops: setHero(label) }, owner);
    const pub = await svc.publish(P, r.id, "production");
    assert.equal(pub.status, "published");
    return { id: r.id, after: (pub as { version: string }).version };
  };
  /** A box added beside the hero: another part of the page. */
  const add = (id: string) => [
    {
      op: "addInstance" as const,
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 1,
      instance: box(id, id),
    },
  ];
  const adds = async (id: string, by: ActorRef) => {
    const r = await svc.propose({ projectId: P, intent: `Add ${id}`, ops: add(id) }, by);
    const pub = await svc.publishAs(P, r.id, "production", owner);
    assert.equal(pub.status, "published");
    return { id: r.id, after: (pub as { version: string }).version };
  };
  /** An agent's own change, which nobody approves: approved by its level, and published as the agent. */
  const agentProposes = async (text: string, part: "title" | "hero" = "title") => {
    const title = [{ op: "setField", nodeId: "home", path: ["title"], value: `Roof repairs, number ${text}` }];
    const r = await svc.propose({ projectId: P, intent: `Say ${text}`, ops: part === "title" ? title : setHero(text) }, agent);
    assert.equal(r.status, "approved", JSON.stringify(r));
    return r.id;
  };
  const again = (id: string) => svc.publish(P, id, "production");
  return {
    ownerAdds: (id: string) => adds(id, owner),
    agentAdds: (id: string) => adds(id, agent),
    agentProposes,
    again,
    agentTries: async (text: string) => {
      const id = await agentProposes(text);
      return { id, result: await again(id) };
    },
    store,
    versions,
    watch,
    owner: owner as ActorRef,
    connected,
    notices,
    rolledBack,
    kept,
    demoted,
    throwing,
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

await test("a connected agent's change is watched as any agent's is, though a person published it, and a bad one is rolled back", async () => {
  const w = await world();
  const { id, before } = await w.agentPublishes("BROKEN", w.connected);
  assert.ok(watchOf(w, id), "the publish started a watch");
  w.advance(MINUTE);
  assert.equal((await w.watch.tick()).rolledBack, 1);
  assert.equal(await w.live(), before);
  assert.equal((await w.store.getChangeSet(P, id))?.status, "rolled_back");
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

await test("a later publish that puts a break right is never undone: the watch ends without a rollback, and the owner is told", async () => {
  const w = await world();
  const first = await w.agentPublishes("BROKEN");
  const second = await w.ownerPublishes("Fixed by the owner");
  assert.equal(watchOf(w, first.id)?.status, "watching", "it is carried forward, and says nothing yet");
  assert.equal(w.notices.length, 0);
  w.advance(MINUTE);
  assert.equal((await w.watch.tick()).rolledBack, 0);
  assert.equal(await w.live(), second.after, "the later publish stays live");
  assert.equal(watchOf(w, first.id)?.status, "superseded");
  assert.equal((await w.store.getChangeSet(P, first.id))?.outcome?.kind, "superseded");
  assert.deepEqual(
    w.notices.map((n) => n.kind),
    ["watch_stopped"],
  );
  assert.deepEqual([w.kept.length, w.demoted.map((c) => c.id)], [0, [first.id]], "it earns nothing, and its class is demoted");
});

await test("R2-2: a break from the first of two changes is found after the second; nothing is undone", async () => {
  const w = await world();
  const first = await w.agentPublishes("BROKEN");
  const second = await w.ownerAdds("note");
  w.advance(MINUTE);
  const t = await w.watch.tick();
  assert.deepEqual([t.breached, t.rolledBack], [1, 0]);
  assert.equal(await w.live(), second.after, "a rollback would undo the owner's publish");
  assert.equal(watchOf(w, first.id)?.breach?.target, "form:form:quote");
  assert.match(
    w.notices[0]?.summary ?? "",
    new RegExp(`Change set ${first.id} broke form:form:quote on production. Something else was published`),
  );
  assert.deepEqual([w.notices.length, w.demoted.map((c) => c.id)], [1, [first.id]]);
});

await test("R2-2: a break the later publish made is reported, and is not held against the watched change", async () => {
  const w = await world();
  const first = await w.agentPublishes("Good words");
  await w.ownerPublishes("BROKEN");
  w.advance(MINUTE);
  assert.equal((await w.watch.tick()).breached, 1);
  assert.match(w.notices[0]?.summary ?? "", /stopped working on production after change set .* and what was published over it/);
  assert.deepEqual([w.demoted.length, w.kept.length], [0, 0]);
  assert.equal((await w.store.getChangeSet(P, first.id))?.status, "published");
});

await test("R2-2: carried to the end, a change is kept and counted; one whose part was changed again is not", async () => {
  const run = async (later: (w: World) => Promise<unknown>) => {
    const w = await world();
    const first = await w.agentPublishes("Good words");
    w.advance(MINUTE);
    await w.watch.tick();
    await later(w);
    for (const m of [4, 10]) {
      w.advance(m * MINUTE);
      await w.watch.tick();
    }
    return { kept: w.kept.length, outcome: (await w.store.getChangeSet(P, first.id))?.outcome?.kind };
  };
  assert.deepEqual(await run((w) => w.ownerAdds("note")), { kept: 1, outcome: "kept" });
  assert.deepEqual(await run((w) => w.ownerPublishes("The owner's words")), { kept: 0, outcome: "superseded" });
});

await test("R2-2: two watches at once: the later agent's change alone is rolled back, the first goes on and can still be", async () => {
  const w = await world();
  const first = await w.agentPublishes("Good words");
  const second = await w.agentPublishes("BROKEN");
  w.advance(MINUTE);
  const t = await w.watch.tick();
  assert.deepEqual([t.rolledBack, t.breached], [1, 0], "reported once, by the watch of the change that made it");
  assert.equal(await w.live(), first.after);
  assert.equal(watchOf(w, second.id)?.status, "rolled_back");
  assert.equal(watchOf(w, first.id)?.status, "watching");
  assert.deepEqual(
    w.notices.map((n) => n.kind),
    ["rollback"],
  );
  for (const m of [4, 10]) {
    w.advance(m * MINUTE);
    await w.watch.tick();
  }
  assert.equal(watchOf(w, first.id)?.status, "kept");
});

await test("R2-2: a person's break between two agents' changes is reported, though the last one has a watch", async () => {
  const w = await world();
  await w.agentPublishes("Good words");
  await w.ownerPublishes("BROKEN");
  await w.agentAdds("note");
  w.advance(MINUTE);
  const t = await w.watch.tick();
  assert.deepEqual([t.breached, t.rolledBack, w.demoted.length], [1, 0, 0]);
});

await test("R2-2: one agent publish at a time: the next waits, approved, until the watch ends; a person's never waits", async () => {
  const w = await world();
  const first = await w.agentTries("one");
  assert.equal(first.result.status, "published");
  const second = await w.agentTries("two");
  assert.deepEqual(second.result, { status: "approved", busy: true, watching: true });
  assert.equal((await w.store.getChangeSet(P, second.id))?.status, "approved", "it can be tried again");
  await w.ownerAdds("note");
  assert.equal((await w.again(second.id)).status, "approved", "a person's publish does not end the wait");
  for (const m of [1, 4, 10]) {
    w.advance(m * MINUTE);
    await w.watch.tick();
  }
  assert.equal((await w.again(second.id)).status, "published");
});

await test("R2-2: an agent's change that is live with no watch yet holds the next one, for 20 minutes at most", async () => {
  const w = await world();
  w.throwing.add("*"); // The baseline cannot be probed, so the first change's watch is never written.
  assert.equal((await w.agentTries("one")).result.status, "published");
  assert.equal(w.store.watches.size, 0);
  w.throwing.clear();
  const second = await w.agentTries("two");
  assert.equal(second.result.status, "approved");
  w.advance(21 * MINUTE);
  assert.equal((await w.again(second.id)).status, "published");
});

await test("R2-2: of two agents that publish at the same moment, one is live and the other waits", async () => {
  const w = await world();
  const [a, b] = [await w.agentProposes("one"), await w.agentProposes("two", "hero")];
  const r = await Promise.all([w.again(a), w.again(b)]);
  assert.deepEqual(r.map((x) => x.status).sort(), ["approved", "published"]);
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
  assert.deepEqual(watchTargets([nodes], ["home#field:title"]), ["form:form:quote", "route:/", "render:home"], "and the route to the page");
  assert.deepEqual(watchTargets([nodes], ["form:quote"]), ["form:form:quote", "render:home"], "the page that shows the form");
  assert.deepEqual(watchTargets([nodes], ["route:/about"]), ["route:/about", "render:about"], "routes and forms come first");
  assert.deepEqual(watchTargets([nodes], ["leads"]), ["form:form:quote", "render:home"], "a collection reaches its forms");
  assert.deepEqual(watchTargets([nodes], ["theme"]), ["form:form:quote", "render:about", "render:home"], "the theme reaches every page");
});

await test("review of 2c939d3: the site breaking after the publish (a freeze) is not the change's doing", async () => {
  const w = await world();
  const { id, after } = await w.agentPublishes("Fine words");
  w.advance(4 * MINUTE);
  // The owner freezes the project: every form's dry run now fails, on both versions alike.
  w.breakSite();
  for (const m of [1, 4, 10]) {
    w.advance(m * MINUTE);
    assert.equal((await w.watch.tick()).rolledBack, 0);
  }
  assert.equal(await w.live(), after);
  assert.equal(w.rolledBack.length, 0, "nothing demoted");
  assert.equal(watchOf(w, id)?.status, "kept");
});

await test("review of 2c939d3: a rollback to a newer version marks nothing; a rollback past several marks them all", async () => {
  const w = await world();
  const seed = (await w.live()) as string;
  const y = await w.agentPublishes("First");
  const x = await w.agentPublishes("Second");
  await w.versions.rollback(P, "production", y.after, w.owner);
  assert.deepEqual(
    w.rolledBack.map((c) => c.id),
    [x.id],
  );
  // Forward again to the newer version: Y is still live inside it, so it stays published.
  await w.versions.rollback(P, "production", x.after, w.owner);
  assert.equal((await w.store.getChangeSet(P, y.id))?.status, "published");
  assert.equal(w.rolledBack.length, 1, "no one is demoted for a move forward");
  // Back to the seed from Second's version: Y is undone too.
  await w.versions.rollback(P, "production", seed, w.owner);
  assert.equal((await w.store.getChangeSet(P, y.id))?.status, "rolled_back");
});

await test("review of 2c939d3: a person's rollback stops the open watches, so putting the version back is never undone", async () => {
  const w = await world();
  const { id, before, after } = await w.agentPublishes("BROKEN");
  await w.versions.rollback(P, "production", before, w.owner);
  assert.equal(watchOf(w, id)?.status, "superseded", "the person's rollback stopped it");
  await w.versions.rollback(P, "production", after, w.owner);
  w.advance(MINUTE);
  assert.equal((await w.watch.tick()).rolledBack, 0);
  assert.equal(await w.live(), after, "the version the person put back stays live");
  assert.equal(w.kept.length, 0, "and it never counts as kept");
});

await test("review of 2c939d3: a watch that cannot start, or cannot roll back, says so and still demotes", async () => {
  const w = await world();
  w.throwing.add("*");
  const { id } = await w.agentPublishes("Unwatched");
  assert.equal(watchOf(w, id), undefined);
  assert.ok(
    w.notices.some((n) => n.kind === "watch_breach" && n.changeSetId === id && /could not start/.test(n.summary)),
    "the owner is told at once",
  );
  assert.ok(w.store.audit.some((a) => a.action === "watch.start" && a.decision === "deny"));
  const r = await world({ rollbackFails: true });
  const broken = await r.agentPublishes("BROKEN");
  r.advance(MINUTE);
  assert.equal((await r.watch.tick()).breached, 1);
  assert.deepEqual(
    r.demoted.map((c) => c.id),
    [broken.id],
    "demoted although the rollback failed",
  );
  assert.equal(watchOf(r, broken.id)?.status, "breached");
});

await test("review of 2c939d3: when the rollback does not mark the change set, the watch marks it and demotes", async () => {
  const w = await world({ noMark: true });
  const { id, before } = await w.agentPublishes("BROKEN");
  w.advance(MINUTE);
  assert.equal((await w.watch.tick()).rolledBack, 1);
  assert.equal(await w.live(), before);
  const cs = await w.store.getChangeSet(P, id);
  assert.equal(cs?.status, "rolled_back");
  assert.equal(cs?.outcome?.kind, "rolled_back");
  assert.deepEqual(
    w.demoted.map((c) => c.id),
    [id],
  );
});

await test("review of 2c939d3: one watch that throws never stops the others", async () => {
  const w = await world();
  const first = await w.agentPublishes("Good words");
  // A watch on staging whose probes throw, due first.
  const stuck = await w.store.createWatch({
    projectId: P,
    changeSetId: first.id,
    env: "staging",
    version: "v-missing",
    previousVersion: "v-older",
    author: { type: "agent", id: "core.copy" },
    autoRollback: true,
    targets: [],
    startedAt: "2026-11-30T09:00:00.000Z",
    nextCheckAt: "2026-11-30T09:01:00.000Z",
    baseline: { probes: [], before: { calls: 0, errors: 0 }, atStart: { calls: 0, errors: 0 } },
  });
  w.store.getPublishedVersion = ((real) => async (p: string, env: string) => {
    if (env === "staging") throw new Error("staging is down");
    return real(p, env as "production");
  })(w.store.getPublishedVersion.bind(w.store));
  w.advance(MINUTE);
  const r = await w.watch.tick();
  assert.deepEqual([r.failed, r.checked], [1, 1], "the production watch was still checked");
  assert.equal(watchOf(w, first.id)?.results.length, 1);
  const s = await w.store.getWatch(P, stuck);
  assert.equal(s?.status, "watching", "tried again later");
  assert.ok(w.store.audit.some((a) => a.action === "watch.check" && a.decision === "deny"));
});

await test("review of 2c939d3: the error rate is watched on production only", async () => {
  const row = (hour: string, calls: number, errors: number): ActionMetric => ({
    action: "leads.refer",
    hour,
    calls,
    errors,
    buckets: [],
    totalMs: 0,
    costUsd: 0,
  });
  // The hour before the publish: 1 error in 100 calls.
  const metrics: ActionMetric[] = [row("2026-11-30T09:00:00.000Z", 100, 1)];
  const w = await world({ metrics });
  const { id } = await w.agentPublishes("Fine words");
  // Since the publish: 9 errors in 10 calls.
  metrics.push(row("2026-11-30T10:00:00.000Z", 10, 9));
  w.advance(MINUTE);
  assert.equal((await w.watch.tick()).rolledBack, 1);
  assert.equal(watchOf(w, id)?.breach?.kind, "errors");
  // The same errors do not trip a staging watch: telemetry is not kept per environment.
  const staged = await world({ metrics: [row("2026-11-30T09:00:00.000Z", 100, 1), row("2026-11-30T10:00:00.000Z", 10, 9)] });
  const stagingWatch = await staged.store.createWatch({
    projectId: P,
    changeSetId: (await staged.agentPublishes("Other words")).id,
    env: "staging",
    version: (await staged.store.getPublishedVersion(P, "staging")) as string,
    previousVersion: (await staged.live()) as string,
    author: { type: "agent", id: "core.copy" },
    autoRollback: true,
    targets: [],
    startedAt: "2026-11-30T09:59:00.000Z",
    nextCheckAt: "2026-11-30T10:00:00.000Z",
    baseline: { probes: [], before: { calls: 100, errors: 1 }, atStart: { calls: 0, errors: 0 } },
  });
  staged.advance(MINUTE);
  await staged.watch.tick();
  assert.notEqual((await staged.store.getWatch(P, stagingWatch))?.breach?.kind, "errors");
});

await test("review of 2c939d3: a redirect's target, a route to a deleted page, and pages showing an asset are probed", async () => {
  const nodes: { id: string; type: NodeType; data: JsonObject }[] = [
    { id: "home", type: "page", data: { slots: { main: [{ id: "i", component: "image@1", props: { src: "asset:logo" } }] } } },
    { id: "route:/", type: "route", data: { page: "home" } },
    { id: "route:/gone", type: "route", data: { page: "old" } },
    { id: "redirect:/old", type: "redirect", data: { to: "/missing" } },
    { id: "asset:logo", type: "asset", data: {} },
  ];
  assert.deepEqual(watchTargets([nodes], ["old"]), ["route:/gone"], "the route pointing at a deleted page");
  assert.deepEqual(watchTargets([nodes], ["redirect:/old"]), ["redirect:/old"]);
  assert.deepEqual(watchTargets([nodes], ["asset:logo"]), ["render:home"]);
});

console.log(`\n${passed} tests passed`);
