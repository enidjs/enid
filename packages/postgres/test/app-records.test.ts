/**
 * Records an app can use (Track A, A1; migration 0024) against PostgreSQL, through the adapter as
 * enid_app: a record's owner, changes and archiving; a query or change that names one visitor
 * never reaches another's record; another organization's records are not found; the owner must
 * be an account of the same project; the app role still cannot delete.
 * Needs real PostgreSQL: ENID_TEST_DB=postgres tsx test/app-records.test.ts (pnpm test:pg).
 */
import assert from "node:assert/strict";
import { RecordTakenError, type NewRecord } from "@enidjs/core";
import { connectAsApp, migrate, postgresAdapter, RecordStorageError } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
if (db.engine !== "postgres")
  throw new Error("app-records.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
console.log(`# engine: ${db.label}`);
await migrate({
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, p: readonly unknown[] = []) => (await db.query(sql, [...p])).rows as R[],
});

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const first = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as R;

const orgA = (await first<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const orgB = (await first<{ id: string }>(`insert into orgs (name) values ('Org B') returning id`)).id;
const project = async (org: string, slug: string) =>
  (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, $2, $2) returning id`, [org, slug])).id;
const pA = await project(orgA, "site-a");
const pA2 = await project(orgA, "site-a2");
const pB = await project(orgB, "site-b");
const visitor = async (org: string, p: string) =>
  (
    await first<{ id: string }>(
      `insert into auth_accounts (org_id, project_id, kind) values ($1, $2, 'visitor') returning id::text as id`,
      [org, p],
    )
  ).id;
const alice = await visitor(orgA, pA);
const bob = await visitor(orgA, pA);
const carol = await visitor(orgA, pA2); // another project of the same organization
const dave = await visitor(orgB, pB);

const storage = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 2 });
const a = postgresAdapter(storage, orgA);
const b = postgresAdapter(storage, orgB);

let n = 0;
const record = (projectId: string, owner: string | null, data: NewRecord["data"]): NewRecord => ({
  projectId,
  collection: "todo-items",
  data,
  pii: null,
  consent: null,
  source: "app",
  idempotencyKey: `todo-key-${String(++n).padStart(8, "0")}`,
  deleteAfter: null,
  jobs: [],
  ownerAccountId: owner,
});

try {
  /* ---------- owner, list, match, pages ---------- */
  const a1 = await a.insertRecord(record(pA, alice, { title: "one", done: true }));
  const a2 = await a.insertRecord(record(pA, alice, { title: "two", done: false }));
  const a3 = await a.insertRecord(record(pA, alice, { title: "three", done: true }));
  const b1 = await a.insertRecord(record(pA, bob, { title: "bob", done: true }));
  const form = await a.insertRecord(record(pA, null, { title: "a form's" }));
  const titles = async (q: Parameters<typeof a.listRecords>[1]) => (await a.listRecords(pA, q)).map((r) => r.data.title);
  assert.deepEqual(await titles({ collection: "todo-items", owner: alice, limit: 10 }), ["three", "two", "one"]);
  assert.deepEqual(await titles({ collection: "todo-items", owner: bob, limit: 10 }), ["bob"]);
  assert.deepEqual(await titles({ collection: "todo-items", limit: 10 }), ["a form's", "bob", "three", "two", "one"], "staff: every owner");
  assert.deepEqual(await titles({ collection: "todo-items", owner: alice, where: { done: true }, limit: 10 }), ["three", "one"]);
  assert.deepEqual(await titles({ collection: "todo-items", owner: alice, where: { done: "true" }, limit: 10 }), [], "typed equality");
  assert.deepEqual(await titles({ collection: "todo-items", owner: alice, cursor: a3.id, limit: 1 }), ["two"]);
  assert.deepEqual(await titles({ collection: "todo-items", owner: alice, cursor: a2.id, limit: 5 }), ["one"]);
  assert.deepEqual(await titles({ collection: "todo-items", owner: alice, cursor: "00000000-0000-4000-8000-000000000000", limit: 5 }), []);
  const got = await a.getRecord(pA, a1.id);
  assert.deepEqual([got?.ownerAccountId, got?.updatedAt, got?.archivedAt], [alice, null, null]);
  assert.equal((await a.getRecord(pA, form.id))?.ownerAccountId, null);
  ok("records carry their owner; a list for one owner holds only theirs, matched on fields, in pages, newest first");

  /* ---------- changes and archiving, by owner ---------- */
  assert.equal(await a.updateRecord(pA, a1.id, { collection: "todo-items", owner: bob }, { data: { title: "pwned" }, pii: null }), null);
  assert.equal(await a.archiveRecord(pA, a1.id, { collection: "todo-items", owner: bob }), false);
  assert.equal(await a.updateRecord(pA, a1.id, { collection: "other", owner: alice }, { data: { title: "x" }, pii: null }), null);
  assert.equal((await a.getRecord(pA, a1.id))?.data.title, "one", "another visitor's change matched nothing");
  const changed = await a.updateRecord(
    pA,
    a1.id,
    { collection: "todo-items", owner: alice },
    { data: { title: "uno", done: false }, pii: null },
  );
  assert.deepEqual(changed?.data, { title: "uno", done: false });
  assert.ok(changed?.updatedAt && changed.updatedAt >= changed.createdAt);
  // With what it was when it was read, a change lands only while that is still so: of two at once, one.
  const mine = { collection: "todo-items", owner: alice };
  const tryOn = (was: { data: Record<string, string | boolean>; pii: null }, title: string) =>
    a.updateRecord(pA, a1.id, mine, { data: { title }, pii: null, was });
  assert.equal(await tryOn({ data: { title: "one", done: true }, pii: null }, "stale"), null);
  for (let i = 0; i < 20; i++) {
    const now = await a.getRecord(pA, a1.id);
    assert.ok(now);
    const was = { data: now.data as Record<string, string | boolean>, pii: null };
    const both = await Promise.all([tryOn(was, `x${i}`), tryOn(was, `y${i}`)]);
    assert.equal(both.filter(Boolean).length, 1, `round ${i}`);
  }
  const pii = (s: string) => ({ ciphertext: Buffer.from(s.repeat(60)).toString("base64"), keyId: "k_0123456789abcdef" });
  const uno = { title: "uno", done: false };
  assert.ok(await a.updateRecord(pA, a1.id, mine, { data: uno, pii: pii("a") }));
  const sealedNow = (await a.getRecord(pA, a1.id))?.pii ?? null;
  assert.equal(await a.updateRecord(pA, a1.id, mine, { data: uno, pii: null, was: { data: uno, pii: pii("b") } }), null);
  assert.equal(await a.updateRecord(pA, a1.id, mine, { data: uno, pii: null, was: { data: uno, pii: null } }), null);
  assert.ok(await a.updateRecord(pA, a1.id, mine, { data: uno, pii: null, was: { data: uno, pii: sealedNow } }));
  assert.equal(await a.archiveRecord(pA, a1.id, { collection: "todo-items", owner: alice }), true);
  assert.equal(await a.archiveRecord(pA, a1.id, { collection: "todo-items", owner: alice }), false, "once");
  assert.equal(await a.updateRecord(pA, a1.id, { collection: "todo-items", owner: alice }, { data: { title: "back" }, pii: null }), null);
  assert.deepEqual(await titles({ collection: "todo-items", owner: alice, limit: 10 }), ["three", "two"]);
  assert.deepEqual(await titles({ collection: "todo-items", owner: alice, includeArchived: true, limit: 10 }), ["three", "two", "uno"]);
  assert.ok((await a.getRecord(pA, a1.id))?.archivedAt, "archived, not deleted");
  assert.equal((await first<{ n: number }>(`select count(*)::int as n from records where id = $1`, [a1.id])).n, 1);
  assert.equal((await a.getRecord(pA, b1.id))?.data.title, "bob");
  ok("a change or archive that names another owner, or another collection, matches nothing; archiving is a soft delete");

  /* ---------- a change or archive must name an owner (security review of A1) ---------- */
  const noOwner = { collection: "todo-items" } as unknown as Parameters<typeof a.archiveRecord>[2];
  await assert.rejects(a.updateRecord(pA, a2.id, noOwner, { data: { title: "pwned" }, pii: null }), /must name the owner/);
  await assert.rejects(a.archiveRecord(pA, a2.id, noOwner), /must name the owner/);
  await assert.rejects(a.archiveRecord(pA, a2.id, { collection: "todo-items", owner: "" }), /must name the owner/);
  // A record with no owner (a form's) is changed by no one through these calls.
  assert.equal(await a.archiveRecord(pA, form.id, { collection: "todo-items", owner: alice }), false);
  assert.equal((await a.getRecord(pA, a2.id))?.data.title, "two");
  ok("a change or an archive that names no owner is refused before SQL: no call reaches every owner's records");

  /* ---------- a record's identity never changes (records_guard, 0024) ---------- */
  const asApp = (sql: string, params: unknown[]) => storage.withTenant(orgA, (tx) => tx.query(sql, params));
  for (const [column, value] of [
    ["owner_account_id", bob],
    ["project_id", pA2],
    ["collection", "other-items"],
    ["created_at", "2020-01-01T00:00:00Z"],
    ["idempotency_key", "another-key-000000"],
    ["source", "forged"],
    ["consent", JSON.stringify({ publish: true })],
  ] as const) {
    await assert.rejects(asApp(`update records set ${column} = $2 where id = $1`, [a2.id, value]), /do not change/, column);
  }
  await assert.rejects(asApp(`update records set archived_at = null where id = $1`, [a1.id]), /stays archived/);
  const still = await a.getRecord(pA, a2.id);
  assert.deepEqual([still?.ownerAccountId, still?.collection], [alice, "todo-items"]);
  // The owner's own change still works: fields, updated_at.
  assert.ok(await a.updateRecord(pA, a2.id, { collection: "todo-items", owner: alice }, { data: { title: "two", done: true }, pii: null }));
  ok(
    "the database refuses any update that moves a record's owner, project, collection, creation time, key, consent or source, or un-archives it",
  );

  /* ---------- pages: a cursor from another owner gives nothing ---------- */
  assert.deepEqual(await titles({ collection: "todo-items", owner: alice, cursor: b1.id, limit: 5 }), []);
  assert.deepEqual(
    await titles({ collection: "todo-items", owner: alice, cursor: a1.id, limit: 5 }),
    [],
    "an archived cursor: nothing older",
  );
  ok("a page cursor is found only among the same owner's records in the same collection");

  /* ---------- the same key, another owner ---------- */
  const key = record(pA, alice, { title: "keyed" });
  const k1 = await a.insertRecord(key);
  assert.deepEqual(await a.insertRecord(key), { id: k1.id, created: false });
  await assert.rejects(a.insertRecord({ ...key, ownerAccountId: bob }), RecordStorageError);
  ok("a repeat finds the record only for the same owner: another visitor's key never returns it");

  /* ---------- the owner is an account of the same project ---------- */
  await assert.rejects(a.insertRecord(record(pA, carol, { title: "x" })), /records_owner_account/);
  await assert.rejects(a.insertRecord(record(pA, "00000000-0000-4000-8000-000000000000", { title: "x" })), /records_owner_account/);
  await assert.rejects(a.insertRecord(record(pA, "not-a-uuid", { title: "x" })), /account id/);
  ok("the database refuses an owner that is not an account of the record's project");

  /* ---------- cross-tenant ---------- */
  assert.equal(await b.getRecord(pA, a2.id), null);
  assert.deepEqual(await b.listRecords(pA, { collection: "todo-items", owner: alice, limit: 10 }), []);
  assert.equal(await b.updateRecord(pA, a2.id, { collection: "todo-items", owner: alice }, { data: { title: "x" }, pii: null }), null);
  assert.equal(await b.archiveRecord(pA, a2.id, { collection: "todo-items", owner: alice }), false);
  await assert.rejects(b.insertRecord(record(pA, alice, { title: "x" })), /not found in this organization/);
  // An account of org B named as the owner of org B's own record works; naming org A's account does not.
  assert.equal((await b.insertRecord(record(pB, dave, { title: "dave" }))).created, true);
  await assert.rejects(b.insertRecord(record(pB, alice, { title: "x" })), /records_owner_account/);
  assert.equal((await a.getRecord(pA, a2.id))?.data.title, "two");
  ok("another organization reads, changes, archives and adds nothing in this one's records");

  /* ---------- the app role still cannot delete; constraints hold ---------- */
  await assert.rejects(
    storage.withTenant(orgA, (tx) => tx.query(`delete from records where id = $1`, [a2.id])),
    /permission denied/,
  );
  await assert.rejects(
    storage.withTenant(orgA, (tx) => tx.query(`update records set archived_at = created_at - interval '1 day' where id = $1`, [a2.id])),
    /records_archived_after_created/,
  );
  await assert.rejects(a.listRecords(pA, { collection: "todo-items", where: { "a'b": 1 }, limit: 5 }), RecordStorageError);
  await assert.rejects(a.listRecords(pA, { collection: "todo-items", owner: "x", limit: 5 }), RecordStorageError);
  ok("enid_app cannot delete a record; archived_at cannot precede created_at; bad queries are refused before SQL");

  /* ---------- one record for each combination of values (oneFor) ---------- */
  {
    const slot = (day: string, time: string) => ({ day, time });
    const book = (owner: string, v: Record<string, string>) => ({
      ...record(pA, owner, { ...v, note: "x" }),
      collection: "bookings",
      oneFor: v,
    });
    const isTaken = (e: unknown) => e instanceof RecordTakenError;
    const mine = book(alice, slot("2099-01-05", "nine"));
    const kept = await a.insertRecord(mine);
    assert.deepEqual(await a.insertRecord(mine), { id: kept.id, created: false }, "a repeat is the same record, not a taken time");
    await assert.rejects(a.insertRecord(book(bob, slot("2099-01-05", "nine"))), isTaken);
    const ten = await a.insertRecord(book(bob, slot("2099-01-05", "ten")));
    // Two at once, on two connections, many times over: one gets each time.
    for (let i = 0; i < 20; i++) {
      const v = slot("2099-02-01", `t${i}`);
      const both = await Promise.allSettled([a.insertRecord(book(alice, v)), a.insertRecord(book(bob, v))]);
      assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"], `round ${i}`);
      assert.ok(both.every((r) => r.status === "fulfilled" || isTaken(r.reason)));
    }
    const move = (v: Record<string, string>) =>
      a.updateRecord(pA, ten.id, { collection: "bookings", owner: bob }, { data: { ...v, note: "y" }, pii: null, oneFor: v });
    await assert.rejects(move(slot("2099-01-05", "nine")), isTaken);
    assert.deepEqual(
      (await a.getRecord(pA, ten.id))?.data,
      { ...slot("2099-01-05", "ten"), note: "x" },
      "a refused change leaves nothing behind",
    );
    // Worked out from an old read, it is not judged at all: the caller reads again.
    const old = { data: { ...slot("2099-01-04", "ten"), note: "x" }, pii: null };
    const late = { data: { ...slot("2099-01-05", "nine"), note: "y" }, pii: null, oneFor: slot("2099-01-05", "nine"), was: old };
    assert.equal(await a.updateRecord(pA, ten.id, { collection: "bookings", owner: bob }, late), null);
    // Two bookings moved onto one time at once, many times over: one gets it, the other stays where it was.
    const [p1, p2] = [await a.insertRecord(book(alice, slot("2099-03-01", "a"))), await a.insertRecord(book(bob, slot("2099-03-01", "b")))];
    for (let i = 0; i < 20; i++) {
      const to = slot("2099-03-02", `t${i}`);
      const go = (id: string, owner: string) =>
        a.updateRecord(pA, id, { collection: "bookings", owner }, { data: { ...to, note: "x" }, pii: null, oneFor: to });
      const both = await Promise.allSettled([go(p1.id, alice), go(p2.id, bob)]);
      assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"], `round ${i}`);
      assert.ok(
        both.every((r) => r.status === "fulfilled" || isTaken(r.reason)),
        `round ${i}`,
      );
      const there = await Promise.all([p1, p2].map(async (r) => (await a.getRecord(pA, r.id))?.data.time === to.time));
      assert.equal(there.filter(Boolean).length, 1, `round ${i}: one record holds it`);
    }
    assert.equal((await move(slot("2099-01-05", "ten")))?.data.note, "y", "its own time is not taken by itself");
    assert.equal(await a.archiveRecord(pA, kept.id, { collection: "bookings", owner: alice }), true);
    assert.equal((await move(slot("2099-01-05", "nine")))?.data.time, "nine", "an archived record frees its time");
    // Read at nine, moved to eleven, nine taken by another: the change that was read at nine is not stored.
    const was = { data: { ...slot("2099-01-05", "nine"), note: "y" }, pii: null };
    assert.ok(await move(slot("2099-01-05", "eleven")));
    await a.insertRecord(book(alice, slot("2099-01-05", "nine")));
    assert.equal(
      await a.updateRecord(pA, ten.id, { collection: "bookings", owner: bob }, { data: { ...was.data, note: "z" }, pii: null, was }),
      null,
    );
    assert.equal((await a.getRecord(pA, ten.id))?.data.time, "eleven");
    // Another collection, project or organization holds nothing here.
    await a.insertRecord({ ...book(alice, slot("2099-01-05", "nine")), collection: "tables" });
    await a.insertRecord({ ...book(carol, slot("2099-01-05", "nine")), projectId: pA2 });
    await b.insertRecord({ ...book(dave, slot("2099-01-05", "nine")), projectId: pB });
    ok("one live record for each combination of values: two at once never both get it; archived ones free it");
  }
} finally {
  await storage.close();
  await db.close();
}
console.log(`\n${passed} checks passed`);
