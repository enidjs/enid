/**
 * Putting search fixes live with no person (R2-1; security-critical): one at a time, the oldest
 * first, only what may publish itself, and nothing while agents are stopped, the site is frozen, or
 * a change is being watched. Run: tsx test/search-fixes.test.ts
 */
import assert from "node:assert/strict";
import type { AuditEvent, ChangeSetRecord, ChangeSetStatus, Operation } from "@enidjs/core";
import { searchFixes } from "../src/search-fixes";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const title = (value: string): Operation => ({ op: "setField", nodeId: "home", path: ["seo", "title"], value }) as Operation;

function world() {
  const sets: ChangeSetRecord[] = [];
  const audit: AuditEvent[] = [];
  const tried: string[] = [];
  const state = { stopped: false, frozen: false, watched: false, stopAfterReads: Infinity, reads: 0 };
  /** What the change-set service answers; "published" unless a test says otherwise. */
  const answers = new Map<string, () => { status: string }>();
  const add = (id: string, ops: Operation[], over: Partial<ChangeSetRecord> = {}) => {
    sets.push({
      id,
      ops,
      status: "approved",
      actor: { type: "agent", id: "enid.seo-manager", runId: "r1" },
      decidedBy: null,
      findings: [],
      classification: { rung: 0, riskClass: "content", destructive: false, touched: [], lowRisk: true },
      createdAt: `2026-12-22T06:00:${String(sets.length).padStart(2, "0")}.000Z`,
      ...over,
    } as unknown as ChangeSetRecord);
  };
  const get = (id: string) => sets.find((s) => s.id === id) as ChangeSetRecord;
  const fixes = searchFixes({
    projectId: "p",
    storage: {
      getPublishedVersion: async () => "v1",
      readNode: async (_p: string, _v: string, id: string) =>
        ({ id, type: "page", data: { title: "Roofs since 1998", slots: {} } }) as never,
    },
    changeSets: {
      // Newest first, two a page, as the stores list them.
      listOpen: async (_p, q) => {
        const rows = sets.filter((s) => s.status === q.status).reverse();
        const from = Number(q.cursor ?? 0);
        return { items: rows.slice(from, from + 2), next: from + 2 < rows.length ? String(from + 2) : null };
      },
      transitionChangeSet: async (_p, id, from, to, update) => {
        const cs = get(id);
        if (!from.includes(cs.status)) return false;
        Object.assign(cs, { status: to }, update);
        return true;
      },
    },
    publish: async (_p, id, env) => {
      assert.equal(env, "production");
      tried.push(id);
      const r = (answers.get(id) ?? (() => ({ status: "published" })))();
      get(id).status = r.status as ChangeSetStatus;
      return r;
    },
    watches: { openWatches: async () => (state.watched ? [{} as never] : []) },
    agentSwitch: { agentsStopped: async () => state.stopped || ++state.reads > state.stopAfterReads },
    control: { isFrozen: async () => state.frozen },
    audit: async (e) => void audit.push(e),
  });
  return { add, get, fixes, state, answers, tried, audit };
}

await test("one change a tick, the oldest first, across pages of the list", async () => {
  const w = world();
  for (const id of ["a", "b", "c", "d", "e"]) w.add(id, [title("Slate roofs")]);
  for (const id of ["a", "b", "c", "d", "e"]) assert.equal((await w.fixes.tick()).published, id);
  assert.deepEqual(await w.fixes.tick(), { published: null, held: [], failed: 0 });
  assert.deepEqual(w.tried, ["a", "b", "c", "d", "e"]);
});

await test("stopped, frozen, or watching: nothing is published, or even tried", async () => {
  for (const why of ["stopped", "frozen", "watched"] as const) {
    const w = world();
    w.add("a", [title("Slate roofs")]);
    w.state[why] = true;
    await w.fixes.tick();
    assert.deepEqual(w.tried, [], why);
    assert.equal(w.get("a").status, "approved");
    w.state[why] = false;
    assert.equal((await w.fixes.tick()).published, "a", `${why} no longer`);
  }
  const w = world();
  w.add("a", [title("Slate roofs")]);
  w.state.stopAfterReads = 1;
  await w.fixes.tick();
  assert.deepEqual(w.tried, [], "stopped after the tick began: still nothing");
});

await test("what is not a search fix, is a person's, or was decided by a person is left alone", async () => {
  const w = world();
  w.add("words", [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "label", value: "Half price" } as Operation]);
  w.add("visible", [{ op: "setField", nodeId: "home", path: ["title"], value: "Roofs" } as Operation]);
  w.add("person", [title("Slate roofs")], { actor: { type: "user", id: "ann" } });
  w.add("decided", [title("Slate roofs")], { decidedBy: "user:ann" });
  w.add("waiting", [title("Slate roofs")], { status: "awaiting_approval" });
  assert.deepEqual(await w.fixes.tick(), { published: null, held: [], failed: 0 });
  assert.deepEqual(w.tried, []);
});

await test("a number the page does not show sends the change to a person, and the next one has its turn", async () => {
  const w = world();
  w.add("price", [title("Slate roofs from £99")]);
  w.add("since", [title("Slate roofs since 1998")]);
  const r = await w.fixes.tick();
  assert.deepEqual([r.held, r.published], [["price"], "since"]);
  const held = w.get("price");
  assert.equal(held.status, "awaiting_approval");
  assert.equal(held.findings[0]?.code, "search_fix.new_number");
  assert.match(held.findings[0]?.message ?? "", /say 99, which the page does not show/);
  assert.deepEqual(
    w.audit.map((a) => [a.changeSetId, a.decision, a.reason]),
    [["price", "require_approval", "new_number"]],
  );
});

await test("refused, in conflict, or failing: the next one has its turn; busy: it waits", async () => {
  const w = world();
  w.add("refused", [title("Slate roofs")]);
  w.add("conflict", [title("Slate roofs")]);
  w.add("throws", [title("Slate roofs")]);
  w.add("good", [title("Slate roofs")]);
  w.answers.set("refused", () => ({ status: "awaiting_approval" }));
  w.answers.set("conflict", () => ({ status: "conflict" }));
  w.answers.set("throws", () => {
    throw new Error("the database is away");
  });
  assert.deepEqual(await w.fixes.tick(), { published: "good", held: [], failed: 1 });
  const b = world();
  b.add("a", [title("Slate roofs")]);
  b.add("b", [title("Slate roofs")]);
  b.answers.set("a", () => ({ status: "approved" }));
  assert.equal((await b.fixes.tick()).published, null);
  assert.deepEqual(b.tried, ["a"], "another change is going live: nothing else is tried");
});

console.log(`\n${passed} passed`);
