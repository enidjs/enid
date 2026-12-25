/**
 * Records an app can use (Track A, A1): a signed-in visitor creates, reads, changes and archives
 * only their own records, only where the collection's access rule says "own" (records.own.*).
 * Security cases: another visitor's record is never read, changed or archived; access "none"
 * refuses; staff, agents and anonymous callers are refused; another project's records are not
 * found; personal fields are sealed at rest and opened only for their owner.
 * Run: tsx test/app-records.test.ts
 */
import assert from "node:assert/strict";
import type { ActorRef, Id, Operation, PolicyContext, PolicyContextProvider } from "@enidjs/core";
import { AppRecordsError, appRecordsService, DEFAULT_CREATES_PER_HOUR, ephemeralKeys, PolicyDeniedError } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const OTHER = "other-site";
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const own = { create: "own", read: "own", update: "own", archive: "own" } as const;
/** The test collection; access null means it has no access rule at all. */
const todos = (access: Record<string, string> | null, starts = false, diary = false) => ({
  name: "todo-items",
  fields: {
    title: { type: "text", label: "Title", personal: false },
    done: { type: "boolean", label: "Done" },
    note: { type: "longtext", label: "Private note" }, // personal by default
    old: { type: "text", label: "Old", personal: false, deprecated: true },
    ...(diary ? { day: { type: "date", label: "Day", notBefore: "today" }, time: { type: "text", label: "Time", personal: false } } : {}),
    status: {
      type: "enum",
      label: "Status",
      options: [
        { value: "requested", label: "Requested" },
        { value: "confirmed", label: "Confirmed" },
      ],
      setBy: "staff",
      ...(starts ? { startsAs: "requested" } : {}),
    },
  },
  ...(diary ? { oneFor: ["day", "time"] } : {}),
  ...(access !== null ? { access: { visitor: access } } : {}),
});
const key = (n: number) => `key-${String(n).padStart(16, "0")}`;

async function world(
  options: {
    access?: Record<string, string> | null;
    starts?: boolean;
    diary?: boolean;
    noKeys?: boolean;
    policy?: PolicyContextProvider;
  } = {},
) {
  const store = new MemoryStore();
  const keys = await ephemeralKeys();
  for (const project of [P, OTHER]) {
    const v0 = store.bootstrap(project);
    store.sets.set(`cs-${project}`, { id: `cs-${project}` } as never);
    const v1 = await store.commit(project, v0, `cs-${project}`, [
      {
        op: "createNode",
        nodeId: "collection:todos",
        type: "collection",
        data: todos(options.access === undefined ? own : options.access, options.starts, options.diary),
      },
      {
        op: "createNode",
        nodeId: "collection:replies",
        type: "collection",
        data: {
          name: "replies",
          fields: {
            todo: { type: "reference", label: "To-do", collection: "todo-items" },
            body: { type: "text", label: "Reply", personal: false },
          },
          access: { visitor: own },
        },
      },
      { op: "createNode", nodeId: "collection:notes", type: "collection", data: { ...todos(null), name: "notes" } },
    ] as Operation[]);
    store.envs.set(`${project}:production`, v1);
  }
  const people = new Directory();
  const alice = people.add({ type: "visitor", id: ALICE, session: "s-a" }, { granted: [] });
  const bob = people.add({ type: "visitor", id: BOB, session: "s-b" }, { granted: [] });
  const owner = people.add(
    { type: "user", id: "owner" },
    { role: "owner", granted: ["graph.read", "data.read", "data.write", "leads.read"] },
  );
  const agent = people.add({ type: "agent", id: "core.site" }, { granted: ["graph.read", "data.read", "data.write"] });
  const svc = appRecordsService({
    records: store,
    storage: store,
    policy: options.policy ?? people,
    audit: (e) => store.appendAudit(e),
    ...(options.noKeys ? {} : { keys }),
  });
  return { store, svc, people, alice, bob, owner, agent, anonymous: { type: "external-agent", id: "anonymous" } as ActorRef };
}
type World = Awaited<ReturnType<typeof world>>;
const make = (w: World, by: ActorRef, title: string, n: number, extra: Record<string, unknown> = {}) =>
  w.svc.create(P, by, { collection: "todo-items", values: { title, ...extra }, idempotencyKey: key(n) });

await test("a visitor creates records they own and lists only theirs, newest first, with pages", async () => {
  const w = await world();
  const a1 = await make(w, w.alice, "Buy milk", 1);
  const a2 = await make(w, w.alice, "Call mum", 2, { note: "her birthday" });
  await make(w, w.bob, "Bob's own", 3);
  assert.equal(a1.created, true);
  const list = await w.svc.list(P, w.alice, { collection: "todo-items" });
  assert.deepEqual(
    list.records.map((r) => [r.fields.title, r.fields.note ?? null, r.personal]),
    [
      ["Call mum", "her birthday", "opened"],
      ["Buy milk", null, "none"],
    ],
  );
  assert.equal(list.next, null);
  const page1 = await w.svc.list(P, w.alice, { collection: "todo-items", limit: 1 });
  assert.deepEqual([page1.records.map((r) => r.id), page1.next], [[a2.id], a2.id]);
  const page2 = await w.svc.list(P, w.alice, { collection: "todo-items", limit: 1, cursor: page1.next });
  assert.deepEqual([page2.records.map((r) => r.id), page2.next], [[a1.id], null]);
  assert.deepEqual(
    (await w.svc.list(P, w.bob, { collection: "todo-items" })).records.map((r) => r.fields.title),
    ["Bob's own"],
  );
  // The same key stores it once.
  assert.deepEqual(await make(w, w.alice, "Buy milk", 1), { id: a1.id, created: false });
  // Stored with its owner; the personal field sealed at rest, never in data or the audit.
  const stored = w.store.records.find((r) => r.id === a2.id);
  assert.equal(stored?.ownerAccountId, ALICE);
  assert.ok(stored?.pii && !JSON.stringify(stored.data).includes("birthday"));
  assert.ok(!JSON.stringify(w.store.audit).includes("birthday") && !JSON.stringify(w.store.audit).includes("Buy milk"));
  assert.equal(w.store.audit.filter((e) => e.action === "records.create" && e.decision === "allow").length, 3);
});

await test("matching on non-personal fields, never on sealed ones", async () => {
  const w = await world();
  await make(w, w.alice, "One", 1, { done: true });
  await make(w, w.alice, "Two", 2, { done: false });
  await make(w, w.bob, "Bob done", 3, { done: true });
  const done = await w.svc.list(P, w.alice, { collection: "todo-items", where: { done: true } });
  assert.deepEqual(
    done.records.map((r) => r.fields.title),
    ["One"],
  );
  await assert.rejects(w.svc.list(P, w.alice, { collection: "todo-items", where: { note: "x" } }), /personal, so it is sealed/);
  await assert.rejects(w.svc.list(P, w.alice, { collection: "todo-items", where: { nope: 1 } }), /not a field/);
});

await test("security: a field only staff set is never the visitor's to set, on a new record or their own; it starts as the collection says", async () => {
  const w = await world({ starts: true });
  const a = await make(w, w.alice, "Haircut", 1);
  const read = async () => (await w.svc.get(P, w.alice, { collection: "todo-items", id: a.id }))?.fields;
  assert.deepEqual(await read(), { title: "Haircut", status: "requested" }, "it starts as requested, and its owner sees that");
  const refused = (p: Promise<unknown>) =>
    assert.rejects(p, (e: unknown) => {
      assert.ok(e instanceof AppRecordsError);
      assert.equal(e.status, 403);
      assert.match(e.message, /Only staff set "status" in "todo-items"\. Send the record without it\./);
      return true;
    });
  // Any value: another option, the one it has, one that is not an option, empty, null.
  let n = 10;
  for (const status of ["confirmed", "requested", "nonsense", "", null, true]) {
    await refused(make(w, w.alice, "Mine", n++, { status }));
    await refused(w.svc.update(P, w.alice, { collection: "todo-items", id: a.id, values: { title: "Changed", status } }));
  }
  assert.deepEqual(await read(), { title: "Haircut", status: "requested" }, "nothing of a refused change is stored");
  assert.equal(w.store.records.length, 1, "no refused record is stored");
  const denied = w.store.audit.filter((e) => e.decision === "deny" && e.reason === "field_set_by_staff: status");
  assert.equal(denied.length, 12, "each refusal is audited, by field name");
  assert.ok(!JSON.stringify(w.store.audit).includes("nonsense"), "never with the value");
  // What staff set stays when the visitor changes the rest.
  const stored = w.store.records.find((r) => r.id === a.id);
  assert.ok(stored);
  stored.data = { ...stored.data, status: "confirmed" };
  const after = await w.svc.update(P, w.alice, { collection: "todo-items", id: a.id, values: { title: "Haircut and beard" } });
  assert.deepEqual(after?.fields, { title: "Haircut and beard", status: "confirmed" });
});

await test("security: one live record for each day and time, whoever owns the other and however close together they ask", async () => {
  const w = await world({ diary: true });
  const book = (by: ActorRef, n: number, day: string, time: string) =>
    w.svc.create(P, by, { collection: "todo-items", values: { title: "Cut", day, time }, idempotencyKey: key(n) });
  const taken = (p: Promise<unknown>) =>
    assert.rejects(
      p,
      (e: unknown) => e instanceof AppRecordsError && e.status === 409 && e.message === "Day and Time: already taken. Choose another.",
    );
  const [day, other] = ["2099-01-05", "2099-01-06"];
  const a = await book(w.alice, 1, day, "nine");
  assert.deepEqual(await book(w.alice, 1, day, "nine"), { id: a.id, created: false }, "a repeat of the same booking is that booking");
  await taken(book(w.bob, 2, day, "nine"));
  await taken(book(w.alice, 3, day, "nine"));
  const b = await book(w.bob, 4, day, "ten");
  // The store may come from another copy of the module (next dev): its error is known by name.
  const insert = w.store.insertRecord.bind(w.store);
  w.store.insertRecord = () => Promise.reject(Object.assign(new Error("x"), { name: "RecordTakenError" }));
  await taken(book(w.bob, 8, day, "noon"));
  w.store.insertRecord = insert;
  // Asked for at once: one gets it.
  const both = await Promise.allSettled([book(w.alice, 5, other, "nine"), book(w.bob, 6, other, "nine")]);
  assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  // Moving onto a taken time is refused; changing something else is not.
  const change = (by: ActorRef, id: string, values: Record<string, unknown>) =>
    w.svc.update(P, by, { collection: "todo-items", id, values });
  await taken(change(w.bob, b.id, { time: "nine" }));
  assert.equal((await change(w.bob, b.id, { title: "Beard", day, time: "ten" }))?.fields.title, "Beard");
  // Archived, the time is free again.
  await w.svc.archive(P, w.alice, { collection: "todo-items", id: a.id });
  assert.equal((await change(w.bob, b.id, { time: "nine" }))?.fields.time, "nine");
  // A day that is over is refused; a stored one that has passed since may stay while the rest changes.
  await assert.rejects(book(w.alice, 7, "2020-01-01", "nine"), /day: That day is in the past/);
  const stored = w.store.records.find((r) => r.id === b.id);
  assert.ok(stored);
  stored.data = { ...stored.data, day: "2020-01-01" };
  assert.equal((await change(w.bob, b.id, { title: "Late note", day: "2020-01-01" }))?.fields.title, "Late note");
  await assert.rejects(change(w.bob, b.id, { day: "2020-01-02" }), /in the past/);
  // Alice changes her note; before that is stored she moves, and Bob takes the time she left. Her note
  // lands on the booking as it is now, and does not put her back on Bob's time.
  const c = await book(w.alice, 20, "2099-02-01", "nine");
  const read = w.store.getRecord.bind(w.store);
  w.store.getRecord = async (...args) => {
    const r = await read(...args);
    w.store.getRecord = read;
    await change(w.alice, c.id, { time: "ten" });
    await book(w.bob, 21, "2099-02-01", "nine");
    return r;
  };
  assert.deepEqual((await change(w.alice, c.id, { title: "Short" }))?.fields, { title: "Short", day: "2099-02-01", time: "ten" });
});

await test("security: a time is judged by what the record holds now, not by what it held when the change was read", async () => {
  const w = await world({ diary: true });
  const book = (by: ActorRef, n: number, day: string, time: string) =>
    w.svc.create(P, by, { collection: "todo-items", values: { title: "Cut", day, time }, idempotencyKey: key(n) });
  const [day, other] = ["2099-01-05", "2099-01-06"];
  await book(w.alice, 1, day, "nine");
  const b = await book(w.bob, 2, day, "ten");
  const stored = w.store.records.find((r) => r.id === b.id);
  assert.ok(stored);
  /** Changes Bob's booking, with something else happening right after it was read. */
  const change = (values: Record<string, unknown>, meanwhile: () => Promise<unknown>) => {
    const read = w.store.getRecord.bind(w.store);
    w.store.getRecord = async (...args) => {
      const r = await read(...args);
      w.store.getRecord = read;
      await meanwhile();
      return r;
    };
    return w.svc.update(P, w.bob, { collection: "todo-items", id: b.id, values });
  };
  // Staff move it to another day: nine is taken on the old day and free on the new one.
  const moved = await change({ time: "nine" }, async () => {
    stored.data = { ...stored.data, day: other };
  });
  assert.deepEqual([moved?.fields.day, moved?.fields.time], [other, "nine"]);
  // Someone takes the time first: refused, and the booking stays as it was.
  await assert.rejects(
    change({ time: "noon" }, () => book(w.alice, 3, other, "noon")),
    (e: unknown) => e instanceof AppRecordsError && e.status === 409 && e.message === "Day and Time: already taken. Choose another.",
  );
  assert.deepEqual([stored.data.day, stored.data.time], [other, "nine"]);
});

await test("security: a change made while a customer's own is on its way is kept: staff's status, and their other tab's", async () => {
  const w = await world({ starts: true });
  const a = await make(w, w.alice, "Haircut", 1, { note: "short" });
  const stored = w.store.records.find((r) => r.id === a.id);
  assert.ok(stored);
  const change = (values: Record<string, unknown>) => w.svc.update(P, w.alice, { collection: "todo-items", id: a.id, values });
  /** Runs once, or every time, right after a change has read the record and before it writes. */
  const between = (what: () => Promise<unknown>, always = false) => {
    const read = w.store.getRecord.bind(w.store);
    w.store.getRecord = async (...args) => {
      const r = await read(...args);
      if (!always) w.store.getRecord = read;
      await what();
      return r;
    };
    return () => {
      w.store.getRecord = read;
    };
  };
  const confirm = async () => {
    stored.data = { ...stored.data, status: "confirmed" };
  };
  between(confirm);
  assert.deepEqual((await change({ title: "Beard" }))?.fields, { title: "Beard", status: "confirmed", note: "short" });
  between(() => change({ note: "long" }));
  assert.deepEqual(
    (await change({ title: "Both" }))?.fields,
    { title: "Both", status: "confirmed", note: "long" },
    "a personal field changed in between is kept too",
  );
  between(() => w.svc.archive(P, w.alice, { collection: "todo-items", id: a.id }));
  assert.equal(await change({ title: "Late" }), null, "archived in between: there is nothing to change");
  // A record that never holds still: the customer is told, and nothing is overwritten.
  const b = await make(w, w.alice, "Busy", 2);
  const busy = w.store.records.find((r) => r.id === b.id);
  assert.ok(busy);
  let n = 0;
  const stop = between(async () => {
    busy.data = { ...busy.data, title: `staff ${++n}` };
  }, true);
  await assert.rejects(
    w.svc.update(P, w.alice, { collection: "todo-items", id: b.id, values: { done: true } }),
    (e: unknown) => e instanceof AppRecordsError && e.status === 409 && /Try again/.test(e.message),
  );
  stop();
  assert.deepEqual([busy.data.title, busy.data.done], [`staff ${n}`, undefined]);
});

await test("security: a record refers only to a live record its owner may read; every other id gets one answer", async () => {
  const w = await world();
  const reply = (by: ActorRef, n: number, todo: unknown) =>
    w.svc.create(P, by, { collection: "replies", values: { todo, body: "Hi" }, idempotencyKey: key(n) });
  const [a, a2, b] = [await make(w, w.alice, "Alice's", 1), await make(w, w.alice, "Second", 2), await make(w, w.bob, "Bob's", 3)];
  const r = await reply(w.alice, 10, a.id.toUpperCase());
  const under = async (id: string) =>
    (await w.svc.list(P, w.alice, { collection: "replies", where: { todo: id } })).records.map((x) => x.id);
  assert.deepEqual([await under(a.id), await under(a2.id)], [[r.id], []], "listed under the record it belongs to, and no other");
  // Another customer's, a made-up id, a record of another collection, and an archived one: the same words.
  await w.svc.archive(P, w.alice, { collection: "todo-items", id: a2.id });
  const said = new Set<string>();
  let n = 20;
  for (const id of [b.id, "99999999-9999-4999-8999-999999999999", r.id, a2.id])
    for (const tried of [reply(w.alice, n++, id), w.svc.update(P, w.alice, { collection: "replies", id: r.id, values: { todo: id } })])
      await assert.rejects(tried, (e: unknown) => {
        assert.ok(e instanceof AppRecordsError);
        said.add(`${e.status} ${e.message}`);
        return true;
      });
  assert.deepEqual([...said], ['400 todo: You have no such record in "todo-items". It may be archived.']);
  await assert.rejects(reply(w.alice, 40, "not-an-id"), /Send the id of a record/);
  assert.equal(w.store.records.filter((x) => x.collection === "replies").length, 1, "nothing else was stored");
  // The record it belongs to is archived later: the reply can still change.
  await w.svc.archive(P, w.alice, { collection: "todo-items", id: a.id });
  assert.equal(
    (await w.svc.update(P, w.alice, { collection: "replies", id: r.id, values: { todo: a.id, body: "Yo" } }))?.fields.body,
    "Yo",
  );
  // Where the rule lets nobody read the other collection, no reference to it is accepted.
  const closed = await world({ access: { create: "own" } });
  assert.equal((await closed.svc.collection(P, "replies")) ?? null, null, "such a collection is not valid, so it is not published");
});

await test("security: a visitor cannot read, change or archive another visitor's record", async () => {
  const w = await world();
  const a = await make(w, w.alice, "Alice's", 1, { note: "secret" });
  assert.equal(await w.svc.get(P, w.bob, { collection: "todo-items", id: a.id }), null);
  assert.equal(await w.svc.update(P, w.bob, { collection: "todo-items", id: a.id, values: { title: "pwned" } }), null);
  assert.deepEqual(await w.svc.archive(P, w.bob, { collection: "todo-items", id: a.id }), { archived: false });
  // The store refuses too: a change that names another owner matches nothing.
  assert.equal(await w.store.updateRecord(P, a.id, { collection: "todo-items", owner: BOB }, { data: { title: "x" }, pii: null }), null);
  assert.equal(await w.store.archiveRecord(P, a.id, { collection: "todo-items", owner: BOB }), false);
  assert.deepEqual(await w.store.listRecords(P, { collection: "todo-items", owner: BOB, limit: 10 }), []);
  // Alice's record is as she left it.
  const mine = await w.svc.get(P, w.alice, { collection: "todo-items", id: a.id });
  assert.deepEqual(mine?.fields, { title: "Alice's", note: "secret" });
  // Another visitor's idempotency key never finds her record.
  const his = await make(w, w.bob, "Bob's", 1);
  assert.notEqual(his.id, a.id, "the same key stores Bob his own record");
  // Her record is not found through a collection whose rule is none.
  await assert.rejects(w.svc.get(P, w.alice, { collection: "notes", id: a.id }), PolicyDeniedError);
});

await test("a visitor changes and archives their own record; archived records are gone from the app", async () => {
  const w = await world();
  const a = await make(w, w.alice, "Draft", 1, { note: "keep me", done: false });
  const changed = await w.svc.update(P, w.alice, { collection: "todo-items", id: a.id, values: { title: "Final", done: "on" } });
  assert.deepEqual(changed?.fields, { title: "Final", done: true, note: "keep me" }, "fields not sent keep their values");
  assert.ok(changed?.updatedAt);
  const cleared = await w.svc.update(P, w.alice, { collection: "todo-items", id: a.id, values: { note: "" } });
  assert.deepEqual(cleared?.fields, { title: "Final", done: true }, "a field sent empty is cleared");
  await assert.rejects(w.svc.update(P, w.alice, { collection: "todo-items", id: a.id, values: { old: "x" } }), /deprecated/);
  await assert.rejects(w.svc.update(P, w.alice, { collection: "todo-items", id: a.id, values: { nope: "x" } }), AppRecordsError);
  assert.deepEqual(await w.svc.archive(P, w.alice, { collection: "todo-items", id: a.id }), { archived: true });
  assert.deepEqual(await w.svc.archive(P, w.alice, { collection: "todo-items", id: a.id }), { archived: false }, "once");
  assert.equal(await w.svc.get(P, w.alice, { collection: "todo-items", id: a.id }), null);
  assert.deepEqual((await w.svc.list(P, w.alice, { collection: "todo-items" })).records, []);
  assert.equal(await w.svc.update(P, w.alice, { collection: "todo-items", id: a.id, values: { title: "back" } }), null, "no changes after");
  // Soft delete: the row is still stored, marked archived.
  assert.ok(w.store.records.find((r) => r.id === a.id)?.archivedAt);
  assert.deepEqual(
    w.store.audit.filter((e) => e.action.startsWith("records.") && e.decision === "allow").map((e) => e.action),
    ["records.create", "records.update", "records.update", "records.archive"],
  );
});

await test("security: access none (or no rule) refuses every operation, audited", async () => {
  for (const access of [null, { create: "none", read: "none", update: "none", archive: "none" }]) {
    const w = await world({ access });
    // The rule grants nothing, so decide() refuses for the missing grant (and would for the rule).
    await assert.rejects(make(w, w.alice, "x", 1), (e: unknown) => e instanceof PolicyDeniedError && e.reason === "capability_not_granted");
    await assert.rejects(w.svc.list(P, w.alice, { collection: "todo-items" }), PolicyDeniedError);
    assert.equal(w.store.records.length, 0);
    assert.ok(w.store.audit.some((e) => e.action === "records.create" && e.decision === "deny" && e.reason === "capability_not_granted"));
  }
  // Each operation by its own rule: read only, no writes.
  const w = await world({ access: { read: "own" } });
  await assert.rejects(make(w, w.alice, "x", 1), PolicyDeniedError);
  assert.deepEqual((await w.svc.list(P, w.alice, { collection: "todo-items" })).records, []);
  // A collection that is not published is not found.
  await assert.rejects(w.svc.list(P, w.alice, { collection: "nope" }), (e: unknown) => e instanceof AppRecordsError && e.status === 404);
});

await test("security: staff, agents and anonymous callers are refused; grants are read on every call", async () => {
  const w = await world();
  for (const by of [w.owner, w.agent, w.anonymous]) {
    await assert.rejects(make(w, by, "x", 1), PolicyDeniedError, by.type);
    await assert.rejects(w.svc.list(P, by, { collection: "todo-items" }), PolicyDeniedError, by.type);
  }
  assert.ok(w.store.audit.some((e) => e.reason === "records_own_visitors_only"));
  assert.ok(w.store.audit.some((e) => e.reason === "unknown_actor"));
  // Rule 3: a visitor whose account goes away is refused at once.
  await make(w, w.alice, "x", 1);
  w.people.people.delete(`visitor:${ALICE}`);
  await assert.rejects(
    w.svc.list(P, w.alice, { collection: "todo-items" }),
    (e: unknown) => e instanceof PolicyDeniedError && e.reason === "unknown_actor",
  );
});

await test("security: another project's records are not found (cross-tenant)", async () => {
  // A provider that knows each visitor in their own project only, as Enid Auth's does.
  const directory = new Directory();
  directory.add({ type: "visitor", id: ALICE }, { granted: [] });
  const scoped: PolicyContextProvider = {
    policyContext: async (project: Id, actor: ActorRef): Promise<PolicyContext | null> =>
      project === P ? directory.policyContext(project, actor) : null,
  };
  const w = await world({ policy: scoped });
  const a = await make(w, w.alice, "Alice's", 1);
  await assert.rejects(
    w.svc.list(OTHER, w.alice, { collection: "todo-items" }),
    (e: unknown) => e instanceof PolicyDeniedError && e.reason === "unknown_actor",
  );
  // The store keeps projects apart even for the right owner.
  assert.equal(await w.store.getRecord(OTHER, a.id), null);
  assert.deepEqual(await w.store.listRecords(OTHER, { collection: "todo-items", owner: ALICE, limit: 10 }), []);
  assert.equal(await w.store.archiveRecord(OTHER, a.id, { collection: "todo-items", owner: ALICE }), false);
});

await test("personal fields need the records key; without it nothing is stored", async () => {
  const w = await world({ noKeys: true });
  await assert.rejects(make(w, w.alice, "x", 1, { note: "private" }), (e: unknown) => e instanceof AppRecordsError && e.status === 503);
  assert.equal(w.store.records.length, 0);
  // Non-personal fields alone need no key.
  assert.equal((await make(w, w.alice, "plain", 2)).created, true);
});

await test("input is checked against the collection: types, unknown fields, the key's shape", async () => {
  const w = await world();
  await assert.rejects(make(w, w.alice, "x".repeat(201), 1), /at most 200/);
  await assert.rejects(make(w, w.alice, "x", 2, { done: "maybe" }), /true or false/);
  await assert.rejects(make(w, w.alice, "x", 3, { title: { $gt: "" } }), /Send text/);
  await assert.rejects(
    w.svc.create(P, w.alice, { collection: "todo-items", values: { title: "x" }, idempotencyKey: "short" }),
    /idempotencyKey/,
  );
  await assert.rejects(w.svc.list(P, w.alice, { collection: "todo-items", limit: 1000 }), /limit/);
  assert.equal(w.store.records.length, 0);
  assert.deepEqual(await w.svc.list(P, w.alice, { collection: "todo-items", cursor: "not-an-id" }), { records: [], next: null });
  assert.equal(await w.svc.get(P, w.alice, { collection: "todo-items", id: "not-an-id" }), null);
});

await test("security: a store change or archive that names no owner is refused (security review of A1)", async () => {
  const w = await world();
  const a1 = await make(w, w.alice, "Buy milk", 1);
  const noOwner = { collection: "todo-items" } as unknown as Parameters<typeof w.store.archiveRecord>[2];
  await assert.rejects(w.store.updateRecord(P, a1.id, noOwner, { data: { title: "x" }, pii: null }), /must name the owner/);
  await assert.rejects(w.store.archiveRecord(P, a1.id, noOwner), /must name the owner/);
  assert.equal(await w.store.archiveRecord(P, a1.id, { collection: "todo-items", owner: BOB }), false);
  assert.equal((await w.svc.get(P, w.alice, { collection: "todo-items", id: a1.id }))?.fields.title, "Buy milk");
});

await test("pages: a cursor is found wherever its record is now (archived too), only among the same owner's", async () => {
  const w = await world();
  const a1 = await make(w, w.alice, "one", 1);
  const a2 = await make(w, w.alice, "two", 2);
  const a3 = await make(w, w.alice, "three", 3);
  const b1 = await make(w, w.bob, "bob", 4);
  await w.svc.archive(P, w.alice, { collection: "todo-items", id: a2.id });
  // The page after an archived cursor goes on from where it was, as PostgreSQL does.
  const after = await w.store.listRecords(P, { collection: "todo-items", owner: ALICE, cursor: a2.id, limit: 5 });
  assert.deepEqual(
    after.map((r) => r.id),
    [a1.id],
  );
  assert.deepEqual(
    (await w.store.listRecords(P, { collection: "todo-items", owner: ALICE, cursor: a3.id, limit: 5 })).map((r) => r.id),
    [a1.id],
  );
  assert.deepEqual(await w.store.listRecords(P, { collection: "todo-items", owner: ALICE, cursor: b1.id, limit: 5 }), []);
});

await test("security: a visitor may create only so many records an hour in a collection (security review of A1)", async () => {
  const w = await world();
  const svc = appRecordsService({
    records: w.store,
    storage: w.store,
    policy: w.people,
    audit: (e) => w.store.appendAudit(e),
    createsPerHour: 3,
  });
  const add = (by: ActorRef, n: number) =>
    svc.create(P, by, { collection: "todo-items", values: { title: `t${n}` }, idempotencyKey: key(n) });
  for (const n of [1, 2, 3]) assert.equal((await add(w.alice, n)).created, true);
  const first = (await w.store.listRecords(P, { collection: "todo-items", owner: ALICE, limit: 5 })).at(-1);
  await svc.archive(P, w.alice, { collection: "todo-items", id: first?.id ?? "" });
  await assert.rejects(
    add(w.alice, 4),
    (e: unknown) => e instanceof AppRecordsError && e.status === 429 && /in the last hour/.test(e.message),
  );
  assert.equal((await add(w.bob, 5)).created, true, "another visitor has their own allowance");
  assert.ok(w.store.audit.some((e) => e.action === "records.create" && e.decision === "deny" && e.reason === "create_limit"));
  // An hour later the allowance is back.
  const later = appRecordsService({
    records: w.store,
    storage: w.store,
    policy: w.people,
    audit: (e) => w.store.appendAudit(e),
    createsPerHour: 3,
    now: () => new Date(Date.now() + 3_700_000),
  });
  assert.equal(
    (await later.create(P, w.alice, { collection: "todo-items", values: { title: "t6" }, idempotencyKey: key(6) })).created,
    true,
  );
  // The default is generous for a person, small for a script.
  assert.equal(DEFAULT_CREATES_PER_HOUR, 60);
});

await test("security: two visitors may send the same key; each gets their own record, and neither learns of the other's", async () => {
  const w = await world();
  const a = await make(w, w.alice, "Alice's", 7);
  const b = await make(w, w.bob, "Bob's", 7);
  assert.deepEqual([a.created, b.created], [true, true]);
  assert.notEqual(a.id, b.id);
  assert.deepEqual(await make(w, w.bob, "again", 7), { id: b.id, created: false });
  assert.ok(!w.store.records.some((r) => r.idempotencyKey === key(7)), "stored under each owner's own key");
});

console.log(`\n${passed} tests passed`);
