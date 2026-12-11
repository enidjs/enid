/**
 * Pages that show and change data (Track A, A2): param routes, the record forms' cross-site check,
 * and the generic records actions through the shared runner.
 * Security cases: a parameter can never carry a path or markup; a record post needs this site's
 * origin and the visitor's session token; the records actions are allowed only for a visitor,
 * only where the collection's rule is "own", and never on another visitor's record; a host's own
 * action cannot borrow the rule.
 * Run: tsx test/record-pages.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  defineAction,
  fillLink,
  matchRoute,
  orderParamRoutes,
  paramRouteProblem,
  RecordLink,
  type ActorRef,
  type Operation,
} from "@enidjs/core";
import {
  actionRunner,
  appRecordActions,
  appRecordsService,
  checkRecordPost,
  CSRF_COOKIE,
  ephemeralKeys,
  memoryIdempotencyStore,
  recordActionAccess,
  resolveRoute,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const page = (title: string) => ({ type: "page", data: { title } });

await test("param routes: a parameter is one segment of id characters; patterns are ordered, not stored order", () => {
  assert.deepEqual(matchRoute("/todos/:id", "/todos/abc-123_X"), { id: "abc-123_X" });
  assert.deepEqual(matchRoute("/u/:user/todos/:id", "/u/ann/todos/7"), { user: "ann", id: "7" });
  for (const bad of ["/todos", "/todos/a/b", "/todos/a.b", "/todos/..", "/todos/%3Cscript%3E", "/todos/<b>", `/todos/${"a".repeat(65)}`])
    assert.equal(matchRoute("/todos/:id", bad), null, bad);
  assert.equal(matchRoute("/todos/new", "/todos/abc"), null);
  assert.deepEqual(orderParamRoutes(["/:a/:b", "/todos/:id", "/x", "/todos/:id/edit", "/bad/:Id", "/dup/:id/:id"]), [
    "/todos/:id/edit",
    "/todos/:id",
    "/:a/:b",
  ]);
  assert.match(paramRouteProblem("/a/x:id") ?? "", /not a parameter/);
  assert.match(paramRouteProblem("/a/:id/:id") ?? "", /twice/);
  assert.equal(fillLink("/todos/:id", { id: "abc" }), "/todos/abc");
  assert.equal(fillLink("/todos/:id", { id: "../x" }), null, "a value that is not an id never makes a link");
  assert.equal(fillLink("/todos/:id", {}), null);
  assert.ok(RecordLink.safeParse("/todos/:id").success);
  for (const bad of ["javascript:alert(1)", "//evil.example/:id", "https://evil.example", "/todos/:slug", "/a/x:id"])
    assert.equal(RecordLink.safeParse(bad).success, false, bad);
});

await test("resolveRoute: the exact route first, then param routes, with their values; cached per version", async () => {
  const store = new MemoryStore();
  const v0 = store.bootstrap(P);
  store.sets.set("cs1", { id: "cs1" } as never);
  const v1 = await store.commit(P, v0, "cs1", [
    { op: "createNode", nodeId: "page:list", type: "page", data: page("List").data },
    { op: "createNode", nodeId: "page:detail", type: "page", data: page("Detail").data },
    { op: "createNode", nodeId: "page:new", type: "page", data: page("New").data },
    { op: "createNode", nodeId: "route:/todos", type: "route", data: { page: "page:list" } },
    { op: "createNode", nodeId: "route:/todos/:id", type: "route", data: { page: "page:detail" } },
    { op: "createNode", nodeId: "route:/todos/new", type: "route", data: { page: "page:new" } },
    { op: "createNode", nodeId: "route:/broken/:id", type: "route", data: { page: "page:missing" } },
  ] as Operation[]);
  const at = (path: string) => resolveRoute(store, P, v1, path);
  assert.deepEqual([(await at("/todos"))?.pageId, (await at("/todos"))?.params], ["page:list", {}]);
  assert.equal((await at("/todos/new"))?.pageId, "page:new", "an exact route wins over a pattern");
  const detail = await at("/todos/0b5c");
  assert.deepEqual(
    [detail?.pageId, detail?.routeId, detail?.path, detail?.params],
    ["page:detail", "route:/todos/:id", "/todos/0b5c", { id: "0b5c" }],
  );
  assert.equal(await at("/todos/a.b"), null);
  assert.equal(await at("/todos/a/b"), null);
  assert.equal(await at("/broken/1"), null, "a pattern pointing at no page resolves nothing");
  // A later version has its own patterns.
  store.sets.set("cs2", { id: "cs2" } as never);
  const v2 = await store.commit(P, v1, "cs2", [
    { op: "createNode", nodeId: "route:/notes/:id", type: "route", data: { page: "page:detail" } },
  ] as Operation[]);
  assert.equal(await resolveRoute(store, P, v1, "/notes/1"), null);
  assert.deepEqual((await resolveRoute(store, P, v2, "/notes/1"))?.params, { id: "1" });
});

await test("checkRecordPost: this site's origin and the session token in the form, or refused", () => {
  const token = "a".repeat(43);
  const req = (headers: Record<string, string>) =>
    new Request("https://site.example/_enid/records/create", { method: "POST", headers: { host: "site.example", ...headers } });
  const same = { origin: "https://site.example", "sec-fetch-site": "same-origin", cookie: `${CSRF_COOKIE}=${token}; session=s` };
  assert.deepEqual(checkRecordPost(req(same), token), { ok: true });
  assert.equal(checkRecordPost(req({}), token).ok, false, "no browser signals: not from a visitor's browser");
  const refused = (r: ReturnType<typeof checkRecordPost>) => (r.ok ? "ok" : r.reason);
  assert.equal(refused(checkRecordPost(req({ ...same, "sec-fetch-site": "cross-site" }), token)), "cross_site");
  assert.equal(refused(checkRecordPost(req({ ...same, origin: "https://evil.example" }), token)), "origin_mismatch");
  assert.equal(refused(checkRecordPost(req(same), null)), "csrf_token");
  assert.equal(refused(checkRecordPost(req(same), "b".repeat(43))), "csrf_token");
  assert.equal(refused(checkRecordPost(req({ ...same, cookie: "session=s" }), token)), "csrf_token");
  assert.equal(refused(checkRecordPost(req({ ...same, cookie: `${CSRF_COOKIE}=short` }), "short")), "csrf_token");
});

/** A published todos collection (rule given) and the records actions on a runner. */
async function actionsWorld(rule: "own" | "none" | null) {
  const store = new MemoryStore();
  const v0 = store.bootstrap(P);
  store.sets.set("cs", { id: "cs" } as never);
  const v1 = await store.commit(P, v0, "cs", [
    {
      op: "createNode",
      nodeId: "collection:todos",
      type: "collection",
      data: {
        name: "todos",
        fields: { title: { type: "text", label: "Title", personal: false }, done: { type: "boolean", label: "Done" } },
        ...(rule ? { access: { visitor: { create: rule, read: rule, update: rule, archive: rule } } } : {}),
      },
    },
  ] as Operation[]);
  store.envs.set(`${P}:production`, v1);
  const people = new Directory();
  // The policy's context names the actor without the session (as Enid Auth's does); callers carry it.
  people.add({ type: "visitor", id: ALICE }, { granted: [] });
  people.add({ type: "visitor", id: BOB }, { granted: [] });
  const alice: ActorRef = { type: "visitor", id: ALICE, session: "s-a" };
  const bob: ActorRef = { type: "visitor", id: BOB, session: "s-b" };
  const owner = people.add({ type: "user", id: "owner" }, { role: "owner", granted: ["graph.read", "data.read", "data.write"] });
  const agent = people.add({ type: "agent", id: "core.site" }, { granted: ["graph.read", "data.write"] });
  const svc = appRecordsService({
    records: store,
    storage: store,
    policy: people,
    audit: (e) => store.appendAudit(e),
    keys: await ephemeralKeys(),
  });
  // A host's own action that requires the same capability: the rule hook must not grant it.
  const sneaky = defineAction({
    id: "site.sneaky",
    description: "A host action asking for records.own.write (test)",
    input: z.object({ collection: z.string() }).strict(),
    requires: "records.own.write",
    run: () => ({ ran: true }),
  });
  const runner = actionRunner({
    projectId: P,
    actions: [...appRecordActions(svc), sneaky],
    policy: people,
    control: store,
    idempotency: memoryIdempotencyStore(),
    audit: (e) => store.appendAudit(e),
    recordAccess: recordActionAccess(svc, P),
  });
  return { store, svc, runner, alice, bob, owner, agent };
}
let n = 0;
const k = () => `call-key-${String(++n).padStart(12, "0")}`;

await test("records actions: a visitor creates, changes and archives their own records, decided by the collection's rule", async () => {
  const w = await actionsWorld("own");
  const created = await w.runner.call("records.create", { collection: "todos", values: { title: "Buy milk", done: false } }, w.alice, k());
  assert.ok(created.ok, JSON.stringify(created));
  const id = (created.output as { id: string }).id;
  assert.deepEqual(Object.keys(created.output as object).sort(), ["created", "id"], "ids and flags only, never a record's text");
  const updated = await w.runner.call("records.update", { collection: "todos", id, values: { done: true } }, w.alice, k());
  assert.deepEqual(updated, { ok: true, output: { id, updated: true }, replayed: false });
  const r = await w.svc.get(P, w.alice, { collection: "todos", id });
  assert.deepEqual(r?.fields, { title: "Buy milk", done: true });
  assert.deepEqual(await w.runner.call("records.archive", { collection: "todos", id }, w.alice, k()), {
    ok: true,
    output: { archived: true },
    replayed: false,
  });
  assert.equal((await w.svc.list(P, w.alice, { collection: "todos" })).records.length, 0);
  // A retry with the same call key stores it once; another visitor's same key is their own record.
  const key = k();
  const once = await w.runner.call("records.create", { collection: "todos", values: { title: "A" } }, w.alice, key);
  const again = await w.runner.call("records.create", { collection: "todos", values: { title: "A" } }, w.alice, key);
  const bobs = await w.runner.call("records.create", { collection: "todos", values: { title: "A" } }, w.bob, key);
  assert.ok(once.ok && again.ok && bobs.ok);
  assert.equal((again.output as { id: string }).id, (once.output as { id: string }).id);
  assert.notEqual((bobs.output as { id: string }).id, (once.output as { id: string }).id);
});

await test("records actions (security): never on another visitor's record", async () => {
  const w = await actionsWorld("own");
  const created = await w.runner.call("records.create", { collection: "todos", values: { title: "Alice's" } }, w.alice, k());
  const id = (created as { output: { id: string } }).output.id;
  const changed = await w.runner.call("records.update", { collection: "todos", id, values: { title: "pwned" } }, w.bob, k());
  assert.equal(changed.ok ? 200 : changed.status, 404);
  const archived = await w.runner.call("records.archive", { collection: "todos", id }, w.bob, k());
  assert.deepEqual(archived.ok && archived.output, { archived: false });
  assert.deepEqual((await w.svc.get(P, w.alice, { collection: "todos", id }))?.fields, { title: "Alice's" });
});

await test("records actions (security): refused where the rule is none or absent, for staff, agents and anonymous callers", async () => {
  for (const rule of ["none", null] as const) {
    const w = await actionsWorld(rule);
    const r = await w.runner.call("records.create", { collection: "todos", values: { title: "x" } }, w.alice, k());
    // "none" grants nothing, so decide() refuses for the missing grant.
    assert.deepEqual([r.ok, !r.ok && r.status, !r.ok && r.reason], [false, 403, "capability_not_granted"], String(rule));
    assert.equal(w.store.records.length, 0);
  }
  const w = await actionsWorld("own");
  for (const by of [w.owner, w.agent] as ActorRef[]) {
    const r = await w.runner.call("records.create", { collection: "todos", values: { title: "x" } }, by, k());
    assert.deepEqual([r.ok, !r.ok && r.reason], [false, "records_own_visitors_only"], by.type);
  }
  const anon = await w.runner.call(
    "records.create",
    { collection: "todos", values: { title: "x" } },
    { type: "external-agent", id: "anonymous" },
    k(),
  );
  assert.equal(anon.ok, false);
  const unknown = await w.runner.call("records.create", { collection: "nope", values: { title: "x" } }, w.alice, k());
  assert.deepEqual([unknown.ok, !unknown.ok && unknown.reason], [false, "capability_not_granted"]);
  // A host action asking for the same capability is not granted it by the rule.
  const sneaky = await w.runner.call("site.sneaky", { collection: "todos" }, w.alice, k());
  assert.deepEqual([sneaky.ok, !sneaky.ok && sneaky.reason], [false, "capability_not_granted"]);
  // Strict input: unknown keys, an owner field, or a made-up id are refused before any decision.
  for (const input of [
    { collection: "todos", values: { title: "x" }, owner: BOB },
    { collection: "todos", values: { title: "x" }, ownerAccountId: BOB },
  ]) {
    const r = await w.runner.call("records.create", input, w.alice, k());
    assert.equal(!r.ok && r.status, 400);
  }
  const badId = await w.runner.call("records.archive", { collection: "todos", id: "../../x" }, w.alice, k());
  assert.equal(!badId.ok && badId.status, 400);
  assert.equal(w.store.records.length, 0);
});

console.log(`\n${passed} tests passed`);
