/**
 * The MemoryStore in the PostgreSQL adapter (M4-15; 0025), as the application role: a fact is
 * added, the same fact again is ignored, a new value replaces the old (mem0's add/update/ignore);
 * preferences are counted; entries are found by full text, newest first; a forgotten entry is
 * wiped and gone; another organization reads and changes none of it. And an hour budget stops
 * trySpend at its limit.
 * Security-critical: never weaken a case here to make a change pass.
 * Needs real PostgreSQL: ENID_TEST_DB=postgres tsx test/memory-store.test.ts (see harness.mjs)
 */
import assert from "node:assert/strict";
import { connectAsApp, migrate, postgresAdapter } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
if (db.engine !== "postgres") throw new Error("memory-store.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
console.log(`# engine: ${db.label}`);

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const first = async <R>(sql: string, params: unknown[] = []) => {
  const [row] = (await db.query(sql, params)).rows as R[];
  assert.ok(row, `no row from: ${sql}`);
  return row;
};
await migrate({
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, p: readonly unknown[] = []) => (await db.query(sql, [...p])).rows as R[],
});

const A = (await first<{ id: string }>(`insert into orgs (name) values ('Memory A') returning id`)).id;
const B = (await first<{ id: string }>(`insert into orgs (name) values ('Memory B') returning id`)).id;
const pA = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'mem-a', 'A') returning id`, [A])).id;
const storage = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 4 });
const store = postgresAdapter(storage, A);
const storeB = postgresAdapter(storage, B);
const NODE = "agent:seo";
const fact = (value: string) => ({ subject: "page:home", predicate: "tone", value });

/* ---------- add, ignore, update ---------- */
const added = await store.remember(pA, { agentNode: NODE, kind: "fact", data: fact("plain"), note: "Plain words.", tainted: false, source: "agent" });
assert.equal(added.result, "added");
const again = await store.remember(pA, { agentNode: NODE, kind: "fact", data: fact("plain"), note: "Plain words.", tainted: false, source: "agent" });
assert.equal(again.result, "ignored");
// A tainted run never closes a clean fact.
const flooded = await store.remember(pA, { agentNode: NODE, kind: "fact", data: fact("shouty"), note: "Shout.", tainted: true, source: "agent" });
assert.equal(flooded.result, "ignored");
let live = await store.recall(pA, NODE, { kinds: ["fact"] });
assert.deepEqual(live.map((e) => [e.data, e.tainted]), [[fact("plain"), false]], "the clean fact stays, untouched");
const changed = await store.remember(pA, { agentNode: NODE, kind: "fact", data: fact("warm"), note: "Warmer now.", tainted: false, source: "agent" });
assert.equal(changed.result, "updated");
live = await store.recall(pA, NODE, { kinds: ["fact"] });
assert.equal(live.length, 1, "one live value per subject and predicate");
assert.deepEqual(live[0]?.data, fact("warm"));
const old = await store.getMemory(pA, (added as { entry: { id: string } }).entry.id);
assert.ok(old?.validTo, "the old value is closed, not deleted (valid_from / valid_to)");
await assert.rejects(store.remember(pA, { agentNode: NODE, kind: "fact", data: { ...fact("x"), extra: 1 }, tainted: false, source: "agent" }));
// A tainted fact: a clean write of the same value does not clean it.
const about = { subject: "page:about", predicate: "tone", value: "warm" };
const tf = await store.remember(pA, { agentNode: NODE, kind: "fact", data: about, note: "Warmer now.", tainted: true, source: "agent" });
assert.equal(tf.result, "added");
const cleanRepeat = await store.remember(pA, { agentNode: NODE, kind: "fact", data: about, note: "Warmer now.", tainted: false, source: "agent" });
assert.equal(cleanRepeat.result, "ignored");
assert.equal((await store.getMemory(pA, (tf as { entry: { id: string } }).entry.id))?.tainted, true, "the taint stays");
live = [(tf as { entry: (typeof live)[number] }).entry];
ok("a fact is added; the same again is ignored and keeps its taint; a tainted write never closes a clean fact; a clean new value replaces");

/* ---------- preferences are counted ---------- */
const pref = (changeSet: string) => ({
  agentNode: NODE,
  kind: "preference" as const,
  data: { topic: "field.seo.title", verdict: "rejected", count: 1, changeSet, reason: "wrong" },
  tainted: false,
  source: "framework" as const,
});
await store.remember(pA, pref("cs-1"));
await store.remember(pA, pref("cs-2"));
const prefs = await store.recall(pA, NODE, { kinds: ["preference"] });
assert.equal(prefs.length, 1);
assert.equal((prefs[0]?.data as { count: number }).count, 2);
// A tainted decision never merges into a clean count, and stays tainted.
await store.remember(pA, { ...pref("cs-3"), tainted: true });
const both = await store.recall(pA, NODE, { kinds: ["preference"] });
assert.deepEqual(
  both.map((e) => [e.tainted, (e.data as { count: number }).count]).sort(),
  [
    [false, 2],
    [true, 1],
  ],
);
ok("the same preference again is counted, not repeated; clean and tainted counts stay apart");

/* ---------- a tainted run cannot fill memory ---------- */
const FLOOD = "agent:flood";
const many = (i: number, tainted: boolean) =>
  store.remember(pA, { agentNode: FLOOD, kind: "fact", data: { subject: `page:p${i}`, predicate: "tone", value: "x" }, tainted, source: "agent" });
for (let i = 0; i < 50; i++) assert.equal((await many(i, true)).result, "added");
assert.equal((await many(50, true)).result, "full", "the 51st tainted fact is refused");
assert.equal((await many(51, false)).result, "added", "a clean write still finds room");
await assert.rejects(
  db.query(
    `insert into agent_memory (org_id, project_id, agent_node, kind, data, tainted, source) values ($1, $2, $3, 'fact', '{"subject":"page:x","predicate":"tone","value":"y"}', true, 'agent')`,
    [A, pA, FLOOD],
  ),
  /50 live tainted/,
  "the database refuses it too",
);
ok("tainted facts and preferences are capped at 50 per install, in the store and in the database; clean writes are not");

/* ---------- full text, newest first ---------- */
await store.remember(pA, {
  agentNode: NODE,
  kind: "episode",
  data: { runId: "r1", trigger: "schedule", status: "succeeded", turns: 0, toolCalls: 0, proposed: 2, costUsd: 0 },
  note: "Proposed two shorter titles.",
  tainted: false,
  source: "framework",
});
const found = await store.recall(pA, NODE, { text: "shorter titles" });
assert.equal(found.length, 1);
assert.equal(found[0]?.kind, "episode");
assert.equal((await store.recall(pA, NODE, { text: "nothing like this" })).length, 0);
ok("recall searches the note and the data with PostgreSQL full text");

/* ---------- another organization ---------- */
assert.deepEqual(await storeB.listMemory(pA), [], "B lists none of A's memory, even naming A's project");
assert.deepEqual(await storeB.recall(pA, NODE), []);
assert.equal(await storeB.getMemory(pA, live[0]?.id as string), null);
assert.equal(await storeB.forgetMemory(pA, live[0]?.id as string), false, "and cannot forget it");
assert.equal(await storeB.editMemory(pA, live[0]?.id as string, { note: "B was here" }), null, "or edit it");
await assert.rejects(
  storeB.remember(pA, { agentNode: NODE, kind: "fact", data: fact("b"), tainted: false, source: "agent" }),
  "or write into A's project",
);
assert.equal((await store.getMemory(pA, live[0]?.id as string))?.note, "Warmer now.");
ok("another organization reads, edits, forgets, and writes none of it");

/* ---------- edit and forget ---------- */
const id = live[0]?.id as string;
const edited = await store.editMemory(pA, id, { note: "The owner wants warm words." });
assert.equal(edited?.note, "The owner wants warm words.");
assert.equal(edited?.tainted, true, "an edit keeps the taint");
assert.equal(await store.forgetMemory(pA, id), true);
const gone = await store.getMemory(pA, id);
assert.ok(gone === null || (gone.note === null && JSON.stringify(gone.data) === "{}"));
live = await store.recall(pA, NODE, { kinds: ["fact"] });
assert.ok(!live.some((e) => e.id === id), "a forgotten entry is gone from recall");
assert.equal(await store.editMemory(pA, id, { note: "back" }), null);
ok("an edit keeps the taint; a forgotten entry is wiped, closed, and cannot change");

/* ---------- an hour budget stops spending ---------- */
await store.setBudgetLimit(pA, { scope: "agent:seo", period: "hour", limitUsd: 1 }, "owner");
await store.setBudgetLimit(pA, { scope: "agent:seo", period: "day", limitUsd: 10 }, "owner");
assert.equal(await store.trySpend(pA, "agent:seo", 0.7), true);
assert.equal(await store.trySpend(pA, "agent:seo", 0.7), false, "the hour stops it, though the day has room");
const periods = (await store.budgetPeriods(pA)).filter((p) => p.scope === "agent:seo");
const hour = periods.find((p) => p.period === "hour");
assert.ok(hour, "the hour's period is reported");
assert.match(hour?.start ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}$/);
assert.equal(hour?.spentUsd, 0.7);
ok("an hour budget stops trySpend at its limit, and is reported as the hour");

await storage.close?.();
await db.close();
console.log(`\n${passed} tests passed`);
