/**
 * Actions: the runner and the HTTP router (BUILD_PLAN M1-7; SPEC §8).
 * Run: tsx test/actions.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { defineAction, type AuditEvent } from "@enidjs/core";
import {
  ActionError,
  actionRouter,
  actionRunner,
  frameworkReads,
  isUntrusted,
  memoryIdempotencyStore,
  MAX_ACTION_BODY,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

let runs = 0;
let gate: Promise<void> | null = null;
const refer = defineAction({
  id: "leads.refer",
  description: "Refer a lead",
  input: z.object({ name: z.string().min(1).max(100), email: z.string().email() }),
  output: z.object({ id: z.string() }),
  requires: "data.write",
  run: async ({ input, ctx }) => {
    runs++;
    if (gate) await gate;
    if (input.name === "taken") throw new ActionError(409, "That lead already exists.");
    if (input.name === "boom") throw new Error("database exploded with secret details");
    if (input.name === "bad-output") return { id: 1 } as unknown as { id: string };
    return { id: `lead-${input.name}-${ctx.actor.id}` };
  },
});
const lookup = defineAction({
  id: "site.hours",
  description: "Opening hours",
  input: z.object({}),
  requires: "graph.read",
  expose: "anonymous",
  output: z.object({ open: z.string() }).strict(),
  objectives: { p95Ms: 200, errorRate: 0.01 },
  run: () => ({ open: "9-5" }),
});

function setup() {
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["data.write", "graph.read"] });
  const viewer = dir.add({ type: "user", id: "viewer" }, { role: "viewer", granted: ["graph.read"] });
  dir.add({ type: "external-agent", id: "anonymous" }, { granted: ["graph.read"] });
  const audit: AuditEvent[] = [];
  const runner = actionRunner({
    projectId: "site",
    actions: [refer, lookup],
    policy: dir,
    control: new MemoryStore(),
    idempotency: memoryIdempotencyStore(),
    audit: async (e) => void audit.push(e),
  });
  return { runner, owner, viewer, audit };
}
const key = (n: number) => `key-0000-0000-${String(n).padStart(4, "0")}`;
const lead = { name: "ada", email: "ada@example.com" };

/* ---------------- the runner ---------------- */

await test("actions must have valid, unique ids and object input schemas", () => {
  const base = {
    projectId: "p",
    policy: new Directory(),
    control: new MemoryStore(),
    idempotency: memoryIdempotencyStore(),
    audit: async () => undefined,
  };
  assert.throws(() => actionRunner({ ...base, actions: [{ ...refer, id: "Leads.Refer" }] }), /lowercase/);
  assert.throws(() => actionRunner({ ...base, actions: [refer, refer] }), /defined twice/);
  assert.throws(() => actionRunner({ ...base, actions: [{ ...refer, input: z.string() } as never] }), /z\.object/);
});

await test("an allowed call runs, returns checked output, and is audited with a hash of the input only", async () => {
  const { runner, owner, audit } = setup();
  runs = 0;
  assert.deepEqual(await runner.call("leads.refer", lead, owner, key(1)), { ok: true, output: { id: "lead-ada-owner" }, replayed: false });
  assert.equal(runs, 1);
  const entry = audit.at(-1);
  assert.equal(entry?.action, "action.leads.refer");
  assert.equal(entry?.decision, "allow");
  assert.equal(entry?.reason, "ok");
  assert.match(entry?.inputHash ?? "", /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(audit), /ada@example\.com/, "raw input never goes in the audit log");
});

await test("an action's principal carries the caller's session, so what it calls re-reads it (Enid Auth, plan P6)", async () => {
  const seen: unknown[] = [];
  const probe = defineAction({
    id: "probe.principal",
    description: "Reports its principal",
    input: z.object({}),
    requires: "graph.read",
    run: ({ ctx }) => {
      seen.push(ctx.principal);
      return { ok: true };
    },
  });
  const dir = new Directory();
  dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["graph.read"] });
  const runner = actionRunner({
    projectId: "site",
    actions: [probe],
    policy: dir,
    control: new MemoryStore(),
    idempotency: memoryIdempotencyStore(),
    audit: async () => undefined,
  });
  const session = "33333333-3333-4333-8333-333333333333";
  assert.equal((await runner.call("probe.principal", {}, { type: "user", id: "owner", session }, key(900))).ok, true);
  assert.deepEqual(seen, [{ type: "user", id: "owner", session }]);
});

await test("unknown actions, bad keys, and invalid or extra input are refused before anything runs", async () => {
  const { runner, owner } = setup();
  runs = 0;
  const unknown = await runner.call("leads.nope", lead, owner, key(2));
  assert.ok(!unknown.ok && unknown.status === 404);
  const badKey = await runner.call("leads.refer", lead, owner, "short");
  assert.ok(!badKey.ok && badKey.status === 400 && /Idempotency-Key of 16 to 128/.test(badKey.error));
  const invalid = await runner.call("leads.refer", { name: "", email: "nope" }, owner, key(3));
  assert.ok(!invalid.ok && invalid.status === 400 && /name: .*; email: /.test(invalid.error));
  const extra = await runner.call("leads.refer", { ...lead, admin: true }, owner, key(4));
  assert.ok(!extra.ok && extra.status === 400 && /Unknown fields are rejected/.test(extra.error));
  assert.equal(runs, 0);
});

await test("decide() refuses callers without the capability; the refusal is audited and nothing runs", async () => {
  const { runner, viewer, audit } = setup();
  runs = 0;
  const r = await runner.call("leads.refer", lead, viewer, key(5));
  assert.deepEqual(r, {
    ok: false,
    status: 403,
    error: 'Not allowed (capability_not_granted). Ask an owner or admin for the "data.write" capability.',
    reason: "capability_not_granted",
  });
  // An action that requires "publish": the error says what to change, not whom to ask.
  const publishes = defineAction({
    id: "site.go-live",
    description: "Publish",
    input: z.object({}),
    output: z.object({}).strict(),
    requires: "publish",
    run: () => ({}),
  });
  const dir = new Directory();
  const agent = dir.add({ type: "agent", id: "copy" }, { granted: ["publish"], autonomy: "L3" });
  const pub = actionRunner({
    projectId: "site",
    actions: [publishes],
    policy: dir,
    control: new MemoryStore(),
    idempotency: memoryIdempotencyStore(),
    audit: async () => undefined,
  });
  const unclassified = await pub.call("site.go-live", {}, agent, key(7));
  assert.ok(!unclassified.ok && unclassified.status === 403 && unclassified.reason === "unclassified_publish");
  assert.match(unclassified.error, /Have the action propose a change set \(ctx\.propose\)/);
  // A person is refused it too, however recent their sign-in: nobody publishes a change that is not named.
  const boss = dir.add({ type: "user", id: "boss" }, { role: "owner", granted: ["publish"], stepUp: true });
  const byPerson = await pub.call("site.go-live", {}, boss, key(8));
  assert.ok(!byPerson.ok && byPerson.status === 403 && byPerson.reason === "unclassified_publish");
  const stranger = await runner.call("leads.refer", lead, { type: "user", id: "stranger" }, key(6));
  assert.ok(!stranger.ok && stranger.reason === "unknown_actor");
  assert.equal(runs, 0);
  assert.deepEqual(
    audit.map((a) => `${a.decision}:${a.reason}`),
    ["deny:capability_not_granted", "deny:unknown_actor"],
  );
});

await test("a repeated key with the same input replays the result without running again", async () => {
  const { runner, owner } = setup();
  runs = 0;
  await runner.call("leads.refer", lead, owner, key(7));
  const again = await runner.call("leads.refer", { email: lead.email, name: lead.name }, owner, key(7));
  assert.deepEqual(again, { ok: true, output: { id: "lead-ada-owner" }, replayed: true });
  assert.equal(runs, 1, "the action ran once");
  const different = await runner.call("leads.refer", { ...lead, name: "bob" }, owner, key(7));
  assert.ok(!different.ok && different.status === 422 && /different input/.test(different.error));
  assert.equal(runs, 1);
});

await test("R2-5: once: the start is recorded after the decision and before the action; a call started before is not run again", async () => {
  const { runner, owner, viewer, audit } = setup();
  runs = 0;
  const ranAtStart: number[] = [];
  const once = (started = false) => ({ once: { started, start: async () => void ranAtStart.push(runs) } });
  // Refused: nothing is recorded as started, so it is decided again next time.
  const refused = await runner.call("leads.refer", lead, viewer, key(70), once());
  assert.ok(!refused.ok && refused.status === 403);
  assert.deepEqual(ranAtStart, []);
  assert.ok((await runner.call("leads.refer", lead, owner, key(71), once())).ok);
  assert.deepEqual([ranAtStart, runs], [[0], 1], "recorded once, before the action ran");
  // The result is known here: it is replayed, even when the caller only knows that the call started.
  assert.deepEqual(await runner.call("leads.refer", lead, owner, key(71), once(true)), {
    ok: true,
    output: { id: "lead-ada-owner" },
    replayed: true,
  });
  // Nothing is known here (a new process): not run, now or on another try.
  for (let i = 0; i < 2; i++) {
    const lost = await runner.call("leads.refer", lead, owner, key(72), once(true));
    assert.ok(!lost.ok && lost.status === 409 && /not known whether "leads\.refer" finished/.test(lost.error));
    assert.deepEqual([audit.at(-1)?.decision, audit.at(-1)?.reason], ["allow", "uncertain"]);
  }
  // Refused by now: the caller still hears that an earlier attempt may have done it.
  const both = await runner.call("leads.refer", lead, viewer, key(73), once(true));
  assert.ok(!both.ok && both.status === 403 && /^Not allowed .*not known whether/.test(both.error));
  assert.equal(runs, 1);
  // A start that cannot be recorded: the action does not run, and the key is free for the next try.
  const failing = { once: { started: false, start: () => Promise.reject(new Error("the database is away")) } };
  await assert.rejects(runner.call("leads.refer", lead, owner, key(74), failing), /database is away/);
  assert.equal(runs, 1);
  assert.ok((await runner.call("leads.refer", lead, owner, key(74), once())).ok);
});

await test("an expected failure is stored and replayed; an unexpected one frees the key", async () => {
  const { runner, owner, audit } = setup();
  runs = 0;
  const taken = { name: "taken", email: "t@example.com" };
  assert.deepEqual(await runner.call("leads.refer", taken, owner, key(8)), { ok: false, status: 409, error: "That lead already exists." });
  assert.deepEqual(await runner.call("leads.refer", taken, owner, key(8)), { ok: false, status: 409, error: "That lead already exists." });
  assert.equal(runs, 1, "a stored failure is replayed, not re-run");

  const boom = { name: "boom", email: "b@example.com" };
  await assert.rejects(runner.call("leads.refer", boom, owner, key(9)), /database exploded/);
  await assert.rejects(runner.call("leads.refer", boom, owner, key(9)), /database exploded/);
  assert.equal(runs, 3, "the key was freed, so the retry ran");
  await assert.rejects(
    runner.call("leads.refer", { name: "bad-output", email: "x@example.com" }, owner, key(10)),
    /does not match its output schema/,
  );
  assert.equal(audit.at(-1)?.reason, "error:internal");
});

await test("a second call with the same key while the first runs is told to retry; keys are per actor", async () => {
  const { runner, owner } = setup();
  runs = 0;
  let open: () => void = () => undefined;
  gate = new Promise((r) => (open = r));
  const first = runner.call("leads.refer", lead, owner, key(11));
  await new Promise((r) => setTimeout(r, 10));
  const second = await runner.call("leads.refer", lead, owner, key(11));
  assert.ok(!second.ok && second.status === 409 && /still running/.test(second.error));
  open();
  gate = null;
  assert.equal((await first).ok, true);
  assert.equal(runs, 1);

  const dir = new Directory();
  const a = dir.add({ type: "user", id: "a" }, { role: "owner", granted: ["data.write"] });
  const b = dir.add({ type: "user", id: "b" }, { role: "owner", granted: ["data.write"] });
  const shared = actionRunner({
    projectId: "p",
    actions: [refer],
    policy: dir,
    control: new MemoryStore(),
    idempotency: memoryIdempotencyStore(),
    audit: async () => undefined,
  });
  const ra = await shared.call("leads.refer", lead, a, key(12));
  const rb = await shared.call("leads.refer", lead, b, key(12));
  assert.ok(
    ra.ok && rb.ok && !rb.replayed && (rb.output as { id: string }).id === "lead-ada-b",
    "the same key from another actor is a different call",
  );
});

/* ---------------- the HTTP router ---------------- */

await test("HTTP: method, content type, size, JSON shape, and sign-in are checked; results carry no-store", async () => {
  const { runner, owner } = setup();
  const handle = actionRouter(runner, {
    authenticate: async (req) => (req.headers.get("authorization") === "Bearer owner" ? owner : null),
    exposure: (id) => (id === "site.hours" ? "anonymous" : undefined),
  });
  const post = (body: string, headers: Record<string, string> = {}, id = "leads.refer") =>
    handle(
      new Request(`https://site.example/_enid/actions/${id}`, {
        method: "POST",
        body,
        headers: { "content-type": "application/json", authorization: "Bearer owner", "idempotency-key": key(20), ...headers },
      }),
      id,
    );

  assert.equal((await handle(new Request("https://site.example/_enid/actions/leads.refer"), "leads.refer")).status, 405);
  assert.equal((await post(JSON.stringify({ input: lead }), { "content-type": "text/plain" })).status, 415);
  assert.equal((await post(JSON.stringify({ input: { ...lead, name: "x".repeat(MAX_ACTION_BODY) } }))).status, 413);
  assert.equal((await post("{not json")).status, 400);
  assert.equal((await post(JSON.stringify({ input: lead, actor: "admin" }))).status, 400);
  assert.equal((await post(JSON.stringify({ input: lead }), { authorization: "" })).status, 401);

  const ok = await post(JSON.stringify({ input: lead }));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { output: { id: "lead-ada-owner" } });
  assert.equal(ok.headers.get("cache-control"), "no-store");
  const replay = await post(JSON.stringify({ input: lead }));
  assert.equal(replay.headers.get("idempotent-replayed"), "true");

  const anon = await post("{}", { authorization: "", "idempotency-key": key(21) }, "site.hours");
  assert.equal(anon.status, 200, "an action exposed to anonymous callers runs without sign-in");
  assert.deepEqual(await anon.json(), { output: { open: "9-5" } });
});

await test("untrusted by schema (M4-2): only outputs that cannot carry words are trusted", () => {
  const trusted = [
    z.object({ ok: z.boolean(), n: z.number(), tone: z.enum(["warm", "cool"]), kind: z.literal("x") }),
    z.object({ id: z.uuid(), at: z.iso.datetime(), slug: z.string().regex(/^[a-z0-9-]{1,64}$/), code: z.string().regex(/^[A-Z]{3}$/) }),
    z.object({ sku: z.string().regex(/^SKU-\d{6}$/), ref: z.string().regex(/^[a-z]{2}_[0-9a-f]{8}$/), ulid: z.ulid() }),
    z.object({ items: z.array(z.object({ id: z.uuid(), count: z.number().int() })), maybe: z.number().nullable().optional() }),
    z.union([z.number(), z.boolean()]),
  ];
  for (const output of trusted) assert.equal(isUntrusted({ output }), false, JSON.stringify(z.toJSONSchema(output)));
  const untrusted = [
    z.object({ note: z.string() }),
    z.object({ ok: z.boolean(), nested: z.object({ text: z.string().max(10) }) }),
    z.object({ anything: z.unknown() }),
    z.object({ rows: z.record(z.string(), z.unknown()) }),
    z.object({ byName: z.record(z.string(), z.number()) }), // the keys are text
    z.object({ link: z.url() }),
    z.object({ email: z.email() }),
    z.object({ loose: z.string().regex(/^.*$/) }),
    z.object({ spaced: z.string().regex(/^[a-z ]+$/) }),
    z.object({ notDigits: z.string().regex(/^\D+$/) }),
    z.object({ negated: z.string().regex(/^[^<>]+$/) }),
    z.object({ unanchored: z.string().regex(/[a-z]+/) }),
    // Each of these once passed a denylist (M4-2 review): an allowlist of shapes refuses them all.
    // eslint-disable-next-line no-control-regex -- the case under test: any ASCII, control characters included
    z.object({ ascii: z.string().regex(/^[\x00-\x7f]+$/) }),
    z.object({ printable: z.string().regex(/^[!-~]+$/) }),
    z.object({ word: z.string().regex(/^\w+$/) }),
    z.object({ letters: z.string().regex(/^\p{L}+$/u) }),
    z.object({ tabbed: z.string().regex(/^[a-z\t]+$/) }),
    z.object({ nbsp: z.string().regex(/^[a-z\u00a0]{1,20}$/) }),
    z.object({ unbounded: z.string().regex(/^[a-z-]+$/) }),
    z.object({ long: z.string().regex(/^[a-z0-9-]{1,65}$/) }),
    z.object({ longInAll: z.string().regex(/^[a-z]{40}[0-9]{30}$/) }),
    z.object({ grouped: z.string().regex(/^(ab|cd){1,10}$/) }),
    z.object({ cuid: z.cuid() }),
    z.object({ cuid2: z.cuid2() }),
    z.union([z.number(), z.string()]),
    z.array(z.string()),
    z.any(),
  ];
  for (const output of untrusted)
    assert.equal(isUntrusted({ output }), true, JSON.stringify(z.toJSONSchema(output, { unrepresentable: "any" })));
  assert.equal(isUntrusted({}), true, "no output schema means untrusted");
  assert.equal(isUntrusted({ output: z.object({ note: z.string() }), trusted: true }), false, "unless declared trusted");
  assert.equal(isUntrusted(refer), true, "an id as a plain z.string() is free text: give it a format or a pattern");
});

await test("the framework's reads: records and visit questions are untrusted by their schemas; a graph read taints only by the mark", async () => {
  const store = new MemoryStore();
  const reads = frameworkReads({
    records: { list: async () => ({ records: [] }) },
    visits: { visitStats: async () => ({ total: 0, answered: 0, usedModel: 0, bySurface: {}, unanswered: [] }) },
    storage: store,
  });
  const byId = new Map(reads.map((a) => [a.id, a]));
  assert.equal(isUntrusted(byId.get("enid.records.list") as never), true, "records: what visitors wrote");
  assert.equal(isUntrusted(byId.get("enid.visits.stats") as never), true, "visits and the ask's questions");
  assert.equal(isUntrusted({ ...(byId.get("enid.records.list") as object), trusted: undefined } as never), true);
  const graph = byId.get("enid.graph.node");
  assert.equal(graph?.trusted, true, "the site's own content is declared trusted");
  // A tainted revision taints the reader before the result reaches it; a clean one does not.
  const v0 = store.bootstrap("site");
  const record = async (tainted: boolean, title: string) =>
    store.createChangeSet({
      projectId: "site",
      baseVersion: (await store.getPublishedVersion("site", "production")) ?? v0,
      actor: { type: "agent", id: "core.copy" },
      intent: "t",
      ops: [{ op: tainted ? "createNode" : "createNode", nodeId: tainted ? "faq" : "about", type: "page", data: { title } }],
      status: "approved",
      classification: { rung: 0, riskClass: "content", destructive: false, touched: [] },
      findings: [],
      tainted,
    });
  const t = await record(true, "From a lead");
  const v1 = await store.commit("site", v0, t, [{ op: "createNode", nodeId: "faq", type: "page", data: { title: "From a lead" } }]);
  const c = await record(false, "About");
  const v2 = await store.commit("site", v1, c, [{ op: "createNode", nodeId: "about", type: "page", data: { title: "About" } }]);
  assert.ok(await store.publish("site", "production", v2, v0));
  const calls: string[] = [];
  const ctx = (label: string) => ({
    actor: { type: "agent" as const, id: "core.reader" },
    principal: { type: "agent" as const, id: "core.reader" },
    projectId: "site",
    idempotencyKey: "k-0000000000000000",
    tainted: false,
    readTainted: async () => void calls.push(label),
  });
  await graph?.run({ input: { id: "about" }, ctx: ctx("about") });
  assert.deepEqual(calls, [], "a clean revision does not taint");
  const out = await graph?.run({ input: { id: "faq" }, ctx: ctx("faq") });
  assert.deepEqual(calls, ["faq"], "a tainted revision taints the reader");
  assert.equal((out as { node: { data: { title: string } } }).node.data.title, "From a lead");
});

await test("a replayed call that read tainted content reports the taint again; a clean one does not", async () => {
  // A run resumed after a crash calls again under the same key: the stored result must stay untrusted.
  let reads = 0;
  const tainting = defineAction({
    id: "site.faq",
    description: "Read a page a tainted run wrote",
    input: z.object({ clean: z.boolean(), fail: z.boolean().optional() }),
    output: z.object({ title: z.string() }).strict(),
    requires: "graph.read",
    trusted: true,
    run: async ({ input, ctx }) => {
      reads++;
      if (!input.clean) await ctx.readTainted?.();
      // A refusal whose message echoes what it read: the stored failure is tainted too.
      if (input.fail) throw new ActionError(409, "The page 'From a lead' is locked.");
      return { title: "From a lead" };
    },
  });
  const dir = new Directory();
  const agent = dir.add({ type: "agent", id: "copy" }, { granted: ["graph.read"], autonomy: "L1" });
  const audited: AuditEvent[] = [];
  const runner = actionRunner({
    projectId: "site",
    actions: [tainting],
    policy: dir,
    control: new MemoryStore(),
    idempotency: memoryIdempotencyStore(),
    audit: async (e) => void audited.push(e),
  });
  let taints = 0;
  const onTaint = async () => void taints++;
  assert.ok((await runner.call("site.faq", { clean: false }, agent, key(40), { onTaint })).ok);
  assert.equal(taints, 1);
  const again = await runner.call("site.faq", { clean: false }, agent, key(40), { onTaint });
  assert.ok(again.ok && again.replayed, "replayed, not run again");
  assert.deepEqual([reads, taints], [1, 2], "and the replay tainted the caller again");
  assert.ok((await runner.call("site.faq", { clean: true }, agent, key(41), { onTaint })).ok);
  assert.ok((await runner.call("site.faq", { clean: true }, agent, key(41), { onTaint })).ok);
  assert.equal(taints, 2, "a clean read, replayed, taints nothing");
  // A failed call that read tainted content: its replay taints again too.
  const failed = await runner.call("site.faq", { clean: false, fail: true }, agent, key(42), { onTaint });
  assert.ok(!failed.ok && failed.status === 409);
  assert.equal(taints, 3);
  const failedAgain = await runner.call("site.faq", { clean: false, fail: true }, agent, key(42), { onTaint });
  assert.ok(!failedAgain.ok && failedAgain.status === 409);
  assert.deepEqual([reads, taints], [3, 4], "the failure was replayed, not run again, and tainted the caller again");
  // Every entry names its call, and a replay is audited as one.
  assert.deepEqual(
    audited.map((e) => [e.callKey, e.reason]),
    [
      [key(40), "ok"],
      [key(40), "replayed"],
      [key(41), "ok"],
      [key(41), "replayed"],
      [key(42), "error:409"],
      [key(42), "replayed"],
    ],
  );
});

console.log(`\n${passed} tests passed`);
