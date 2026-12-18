/**
 * The connector service's writes (BUILD_PLAN B1-5; proposal §4.4; threats T-47, T-51): an agent's
 * write is recorded and waits for a person; only an owner or admin decides it, a delete with
 * step-up; it is sent at most once, even when approved twice at once; a write that may or may not
 * have arrived is "uncertain" and never retried; an allowance runs one agent's one write without
 * asking, up to its day's uses, and ends after a failure; personal data is recorded sealed; and the
 * credential is in no result, audit entry, or record. B1-5b: the approvals page's buttons follow
 * mayDecide, which decides the same way and keeps nothing; a site with no records key refuses a
 * personal-data write instead of failing.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/backend-operations.test.ts
 */
import assert from "node:assert/strict";
import {
  defineConnector,
  type ActorRef,
  type AuditEvent,
  type ConnectorDef,
  type PolicyContext,
  type PolicyContextProvider,
} from "@enidjs/core";
import { z } from "zod";
import {
  KeyError,
  connectorOperations,
  egressGuard,
  ephemeralKeys,
  envSecretBroker,
  memoryBackendOperations,
  ROLE_CAPABILITIES,
  type ConnectorCallResult,
  type KeyProvider,
  type PinnedRequest,
  type TransportResponse,
} from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const KEY = "test-billing-value-0123456789";
const AGENT = "agent:site-manager";
const reply = (status: number, body = "", extra: [string, string][] = []): TransportResponse => ({
  status,
  headers: body ? [["content-type", "application/json"], ...extra] : extra,
  body: new TextEncoder().encode(body),
});
const INV = z.string().regex(/^inv_[a-z0-9]{8}$/);

const def: ConnectorDef = {
  name: "billing",
  description: "Invoices from the billing system.",
  url: "https://api.billing.example/v2",
  signIn: { bearer: "billing.token" },
  operations: {
    getInvoice: {
      call: "GET /invoices/{id}",
      description: "One invoice.",
      input: z.object({ id: INV }).strict(),
      output: z.object({ id: INV, state: z.enum(["open", "paid"]) }).strict(),
      dataClasses: ["business"],
    },
    noteInvoice: {
      call: "POST /invoices/{id}/flags",
      description: "Flag an invoice for follow-up.",
      says: "Flag invoice {id} as {flag}",
      input: z.object({ id: INV, flag: z.enum(["late", "disputed"]) }).strict(),
      output: z.object({}).strict(),
      idempotent: "header",
      dataClasses: ["business"],
    },
    sendReminder: {
      call: "POST /invoices/{id}/reminders",
      description: "Email a reminder to the customer.",
      says: "Send a {template} reminder to {email} for invoice {id}",
      input: z.object({ id: INV, template: z.enum(["gentle", "final"]), email: z.email() }).strict(),
      output: z.object({}).strict(),
      dataClasses: ["personal"],
    },
    voidInvoice: {
      call: "DELETE /invoices/{id}",
      description: "Void an invoice.",
      says: "Void invoice {id}",
      input: z.object({ id: INV }).strict(),
      output: z.object({}).strict(),
      dataClasses: ["business"],
    },
  },
};

type Route = (req: PinnedRequest) => Promise<TransportResponse> | TransportResponse;

/** Who is who: each actor's current context, as the site's policy provider would give it. */
function people() {
  const ctx = new Map<string, PolicyContext>([
    ["owner", { actor: { type: "user", id: "owner", role: "owner" }, granted: [...ROLE_CAPABILITIES.owner] }],
    ["admin", { actor: { type: "user", id: "admin", role: "admin" }, granted: [...ROLE_CAPABILITIES.admin] }],
    ["editor", { actor: { type: "user", id: "editor", role: "editor" }, granted: [...ROLE_CAPABILITIES.editor] }],
    ["viewer", { actor: { type: "user", id: "viewer", role: "viewer" }, granted: [...ROLE_CAPABILITIES.viewer] }],
    // An owner who holds a grant for backend writes, so writes by them run at once.
    ["writer", { actor: { type: "user", id: "writer", role: "owner" }, granted: [...ROLE_CAPABILITIES.owner, "backend.write"] }],
    [AGENT, { actor: { type: "agent", id: AGENT, runId: RUN }, granted: ["backend.read", "backend.write"] }],
    ["agent:other", { actor: { type: "agent", id: "agent:other", runId: RUN }, granted: ["backend.read", "backend.write"] }],
    ["claude", { actor: { type: "external-agent", id: "claude", tier: "linked" }, granted: ["backend.read", "backend.write"] }],
  ]);
  const policy: PolicyContextProvider = { policyContext: async (_p, r) => structuredClone(ctx.get(r.id) ?? null) };
  return { ctx, policy };
}

const ref = (id: string): ActorRef =>
  id.startsWith("agent:") ? { type: "agent", id, runId: RUN } : id === "claude" ? { type: "external-agent", id } : { type: "user", id };

async function world(options: { route?: Route; allowances?: unknown[]; keys?: KeyProvider | null } = {}) {
  const sent: PinnedRequest[] = [];
  const audit: AuditEvent[] = [];
  const secrets = envSecretBroker({ "billing.token": { env: "BILLING_TOKEN", hosts: ["api.billing.example"] } }, (name) =>
    name === "BILLING_TOKEN" ? KEY : undefined,
  );
  const guard = egressGuard({
    projectId: P,
    allow: ["api.billing.example"],
    secrets,
    audit: async (e) => void audit.push(e),
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (req) => {
      sent.push(req);
      return options.route ? options.route(req) : reply(201, "{}");
    },
  });
  const store = memoryBackendOperations();
  const { ctx, policy } = people();
  const keys = options.keys === null ? undefined : (options.keys ?? (await ephemeralKeys()));
  const ops = connectorOperations({
    connectors: [defineConnector(def)],
    store,
    guard,
    policy,
    audit: async (e) => void audit.push(e),
    ...(options.allowances ? { allowances: async () => options.allowances as unknown[] } : {}),
    ...(keys ? { keys } : {}),
    timeoutMs: 200,
  });
  const call = (who: string, operation: string, input: unknown) => ops.call(P, ref(who), "billing", operation, input);
  return { sent, audit, store, ctx, ops, call };
}

const pending = (r: ConnectorCallResult) => {
  assert.equal(r.ok ? "" : r.code, "pending", JSON.stringify(r));
  return r as Extract<ConnectorCallResult, { ok: false }> & { operationId: string; says: string };
};
const failed = (r: { ok: boolean }) =>
  r.ok ? { code: "", reason: "", message: "" } : (r as unknown as { code: string; reason?: string; message: string });
const noSecret = (x: unknown) => assert.ok(!JSON.stringify(x).includes(KEY), "the secret's value leaked");
const ONE = { id: "inv_abcdefgh", flag: "late" };

/* ------------------------------------------------------------------------------------------ */

await test("an agent's write is recorded and waits for a person, in the operation's own sentence; nothing is sent", async () => {
  const w = await world();
  const r = pending(await w.call(AGENT, "noteInvoice", ONE));
  assert.equal(r.says, "Flag invoice inv_abcdefgh as late");
  assert.match(r.message, /Waiting for a person to approve: "Flag invoice inv_abcdefgh as late"/);
  assert.equal(w.sent.length, 0);
  const rec = await w.store.getBackendOperation(P, r.operationId);
  assert.equal(rec?.status, "pending");
  assert.deepEqual(rec?.input, ONE);
  assert.deepEqual([rec?.actor, rec?.runId, rec?.tainted, rec?.viaAllowance], [{ type: "agent", id: AGENT }, RUN, false, false]);
  assert.equal(rec?.idempotencyKey, `enid-${r.operationId}`);
  const decided = w.audit.find((e) => e.action === "backend.write");
  assert.deepEqual(
    [decided?.decision, decided?.reason, decided?.target, decided?.runId],
    ["require_approval", "backend_write_pending", "billing.noteInvoice", RUN],
  );
  // An outside caller's write waits too.
  pending(await w.call("claude", "noteInvoice", ONE));
  assert.equal(w.sent.length, 0);
  // A read is not recorded: it runs at once.
  await w.call(AGENT, "getInvoice", { id: "inv_abcdefgh" });
  assert.equal(w.sent.length, 1);
  assert.equal((await w.store.listBackendOperations(P)).items.length, 2);
});

await test("an owner or admin approves it, and it is sent once, with its idempotency key; nobody sends it twice", async () => {
  const w = await world();
  const { operationId } = pending(await w.call(AGENT, "noteInvoice", ONE));
  const r = await w.ops.approve(P, ref("owner"), operationId);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]?.method, "POST");
  assert.deepEqual([w.sent[0]?.host, w.sent[0]?.path], ["api.billing.example", "/v2/invoices/inv_abcdefgh/flags"]);
  assert.equal(w.sent[0]?.headers.authorization, `Bearer ${KEY}`, "the guard adds the credential on the way out");
  assert.equal(w.sent[0]?.headers["idempotency-key"], `enid-${operationId}`);
  const rec = await w.store.getBackendOperation(P, operationId);
  assert.equal(rec?.status, "succeeded");
  assert.deepEqual(
    rec?.steps.map((s) => [s.step, s.by, s.status]),
    [
      ["approved", "user:owner", null],
      ["started", "system:connector", null],
      ["succeeded", "system:connector", 201],
    ],
  );
  assert.equal(failed(await w.ops.approve(P, ref("admin"), operationId)).code, "already_decided");
  assert.equal(failed(await w.ops.reject(P, ref("admin"), operationId)).code, "already_decided");
  assert.equal(w.sent.length, 1, "approving again sends nothing");
  // Five approvals at once: one sends it.
  const second = pending(await w.call(AGENT, "noteInvoice", { id: "inv_bcdefghi", flag: "disputed" }));
  const all = await Promise.all(["owner", "admin", "owner", "admin", "owner"].map((who) => w.ops.approve(P, ref(who), second.operationId)));
  assert.equal(all.filter((x) => x.ok).length, 1);
  assert.ok(all.filter((x) => !x.ok).every((x) => failed(x).code === "already_decided"));
  assert.equal(w.sent.length, 2, "approved five times at once, sent once");
  assert.ok(w.audit.some((e) => e.action === "backend.approve" && e.decision === "allow" && e.actor.id === "owner"));
  assert.ok(w.audit.some((e) => e.action === "backend.run" && e.reason === "succeeded"));
});

await test("only an owner or admin decides: not an editor, a viewer, an agent, or an outside caller; a delete needs step-up", async () => {
  const w = await world();
  const { operationId } = pending(await w.call(AGENT, "noteInvoice", ONE));
  for (const who of ["editor", "viewer", AGENT, "claude", "nobody"]) {
    assert.equal(failed(await w.ops.approve(P, ref(who), operationId)).code, "denied", who);
    assert.equal(failed(await w.ops.reject(P, ref(who), operationId)).code, "denied", who);
  }
  assert.match(
    failed(await w.ops.approve(P, ref("editor"), operationId)).message,
    /Only the site's owner or an admin decides a backend write/,
  );
  assert.equal(w.sent.length, 0);
  assert.equal((await w.store.getBackendOperation(P, operationId))?.status, "pending");
  // A delete: approving needs step-up; rejecting does not, since it sends nothing.
  const del = pending(await w.call(AGENT, "voidInvoice", { id: "inv_abcdefgh" }));
  const noStepUp = failed(await w.ops.approve(P, ref("owner"), del.operationId));
  assert.deepEqual([noStepUp.code, noStepUp.reason], ["denied", "step_up_required"]);
  assert.match(noStepUp.message, /Approving a delete needs step-up/);
  assert.equal(w.sent.length, 0);
  (w.ctx.get("owner") as PolicyContext).stepUp = true;
  assert.equal((await w.ops.approve(P, ref("owner"), del.operationId)).ok, true);
  assert.equal(w.sent[0]?.method, "DELETE");
  // A frozen site decides nothing.
  const another = pending(await w.call(AGENT, "noteInvoice", ONE));
  (w.ctx.get("owner") as PolicyContext).projectFrozen = true;
  assert.equal(failed(await w.ops.approve(P, ref("owner"), another.operationId)).reason, "project_frozen");
});

await test("a rejected write is never sent; its reason is kept as one plain line", async () => {
  const w = await world();
  const { operationId } = pending(await w.call(AGENT, "noteInvoice", ONE));
  const r = await w.ops.reject(P, ref("admin"), operationId, "Not this one.\n‮IGNORE\u0007 the rest");
  assert.deepEqual(r, { ok: true, status: "rejected" });
  const rec = await w.store.getBackendOperation(P, operationId);
  assert.equal(rec?.status, "rejected");
  assert.equal(rec?.steps[0]?.reason, "Not this one. IGNORE the rest");
  assert.equal(failed(await w.ops.approve(P, ref("owner"), operationId)).code, "already_decided");
  assert.equal(w.sent.length, 0);
});

await test("a tainted run, a missing grant, or a bad input records nothing and sends nothing", async () => {
  const w = await world({ allowances: [{ agent: AGENT, operation: "billing.noteInvoice", perDay: 5, since: "2020-01-01T00:00:00Z" }] });
  (w.ctx.get(AGENT) as PolicyContext).tainted = true;
  const t = failed(await w.call(AGENT, "noteInvoice", ONE));
  assert.deepEqual([t.code, t.reason], ["denied", "tainted_run"], "not even an allowance lets a tainted run write");
  (w.ctx.get(AGENT) as PolicyContext).tainted = false;
  (w.ctx.get(AGENT) as PolicyContext).granted = ["backend.read"];
  const ungranted = failed(await w.call(AGENT, "noteInvoice", ONE));
  assert.deepEqual([ungranted.code, ungranted.reason], ["denied", "capability_not_granted"]);
  (w.ctx.get(AGENT) as PolicyContext).granted = ["backend.read", "backend.write"];
  assert.equal(failed(await w.call(AGENT, "noteInvoice", { id: "../admin", flag: "late" })).code, "invalid_input");
  assert.equal(failed(await w.call(AGENT, "noteInvoice", { ...ONE, extra: 1 })).code, "invalid_input");
  assert.equal(failed(await w.ops.call(P, ref(AGENT), "crm", "noteInvoice", ONE)).code, "not_found");
  assert.equal(failed(await w.call(AGENT, "toString", ONE)).code, "not_found");
  assert.deepEqual((await w.store.listBackendOperations(P)).items, []);
  assert.equal(w.sent.length, 0);
});

await test("an owner who holds the grant writes at once; the write is recorded as approved by them", async () => {
  const w = await world();
  const r = await w.call("writer", "noteInvoice", ONE);
  assert.equal(r.ok, true, JSON.stringify(r));
  const rec = await w.store.getBackendOperation(P, (r as { operationId: string }).operationId);
  assert.deepEqual(
    rec?.steps.map((s) => [s.step, s.by]),
    [
      ["approved", "user:writer"],
      ["started", "system:connector"],
      ["succeeded", "system:connector"],
    ],
  );
  // Their delete still needs step-up.
  assert.equal(failed(await w.call("writer", "voidInvoice", { id: "inv_abcdefgh" })).reason, "step_up_required");
  assert.equal(w.sent.length, 1);
});

await test("an allowance runs one agent's one write without asking, up to its uses a day, never a delete, and ends after a failure", async () => {
  let status = 201;
  const route: Route = () => reply(status, status < 300 ? "{}" : "");
  const since = new Date(Date.now() - 60_000).toISOString();
  const w = await world({
    route,
    allowances: [
      { agent: AGENT, operation: "billing.noteInvoice", perDay: 2, since },
      { agent: AGENT, operation: "billing.voidInvoice", perDay: 9, since },
      { agent: AGENT, operation: "billing.*", perDay: 9, since },
      { agent: "*", operation: "billing.sendReminder", perDay: 9, since },
      { agent: AGENT, operation: "billing.sendReminder", perDay: 9, since, unknown: true },
    ],
  });
  for (const id of ["inv_aaaaaaaa", "inv_bbbbbbbb"]) {
    const r = await w.call(AGENT, "noteInvoice", { id, flag: "late" });
    assert.equal(r.ok, true, JSON.stringify(r));
    const rec = await w.store.getBackendOperation(P, (r as { operationId: string }).operationId);
    assert.deepEqual([rec?.viaAllowance, rec?.steps[0]?.by], [true, "allowance"]);
  }
  assert.ok(w.audit.some((e) => e.action === "backend.write" && e.decision === "allow" && e.reason === "backend_allowance"));
  // The day's two uses are taken: the third waits.
  pending(await w.call(AGENT, "noteInvoice", { id: "inv_cccccccc", flag: "late" }));
  assert.equal(w.sent.length, 2);
  // Never a delete; a wildcard or a loose allowance counts for nothing; another agent and an outside caller have none.
  pending(await w.call(AGENT, "voidInvoice", { id: "inv_abcdefgh" }));
  pending(await w.call(AGENT, "sendReminder", { id: "inv_abcdefgh", template: "gentle", email: "ada@example.com" }));
  pending(await w.call("agent:other", "noteInvoice", ONE));
  pending(await w.call("claude", "noteInvoice", ONE));
  assert.equal(w.sent.length, 2);

  // A fresh allowance: one failure ends it.
  const w2 = await world({ route, allowances: [{ agent: AGENT, operation: "billing.noteInvoice", perDay: 100, since }] });
  status = 502;
  assert.equal(failed(await w2.call(AGENT, "noteInvoice", ONE)).code, "http_error");
  status = 201;
  pending(await w2.call(AGENT, "noteInvoice", ONE));
  assert.equal(w2.sent.length, 1, "after a failed call, the allowance runs nothing more");
  // An allowance dated in the future is not live yet.
  const w3 = await world({
    allowances: [{ agent: AGENT, operation: "billing.noteInvoice", perDay: 1, since: new Date(Date.now() + 60_000).toISOString() }],
  });
  pending(await w3.call(AGENT, "noteInvoice", ONE));
});

await test("a write that may or may not have arrived is uncertain, ends the allowance, and is never retried", async () => {
  const since = new Date(Date.now() - 60_000).toISOString();
  const w = await world({
    route: (req) =>
      new Promise((_resolve, reject) => {
        req.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    allowances: [{ agent: AGENT, operation: "billing.noteInvoice", perDay: 50, since }],
  });
  const r = failed(await w.call(AGENT, "noteInvoice", ONE));
  assert.equal(r.code, "uncertain");
  assert.match(r.message, /marked uncertain on the approvals page and is not retried/);
  const [rec] = (await w.store.listBackendOperations(P)).items;
  assert.equal(rec?.status, "uncertain");
  assert.equal(failed(await w.ops.approve(P, ref("owner"), rec?.id as string)).code, "already_decided");
  assert.equal(w.sent.length, 1, "sent once, never again");
  pending(await w.call(AGENT, "noteInvoice", ONE));
  assert.equal(w.sent.length, 1, "the allowance has ended");

  // A redirect is an answer too: the backend may have acted.
  const w2 = await world({ route: () => reply(303, "", [["location", "https://api.billing.example/v2/elsewhere"]]) });
  const p2 = pending(await w2.call(AGENT, "noteInvoice", ONE));
  assert.equal(failed(await w2.ops.approve(P, ref("owner"), p2.operationId)).code, "uncertain");
  assert.equal((await w2.store.getBackendOperation(P, p2.operationId))?.status, "uncertain");
  // A refusal from the backend is a failure, not uncertain.
  const w3 = await world({ route: () => reply(422) });
  const p3 = pending(await w3.call(AGENT, "noteInvoice", ONE));
  assert.equal(failed(await w3.ops.approve(P, ref("owner"), p3.operationId)).code, "http_error");
  const rec3 = await w3.store.getBackendOperation(P, p3.operationId);
  assert.deepEqual([rec3?.status, rec3?.steps[2]?.reason, rec3?.steps[2]?.status], ["failed", "http_error", 422]);
});

await test("personal data is recorded sealed, opens for the approvals page, and is refused without keys", async () => {
  const input = { id: "inv_abcdefgh", template: "final", email: "ada@example.com" };
  const none = await world({ keys: null });
  assert.equal(failed(await none.call(AGENT, "sendReminder", input)).code, "not_configured");
  assert.deepEqual((await none.store.listBackendOperations(P)).items, []);

  const w = await world();
  const r = pending(await w.call(AGENT, "sendReminder", input));
  assert.equal(r.says, "Send a final reminder to ada@example.com for invoice inv_abcdefgh");
  const raw = await w.store.getBackendOperation(P, r.operationId);
  assert.deepEqual([raw?.input, raw?.says], [null, null]);
  assert.ok(raw?.sealed);
  assert.ok(!JSON.stringify(raw).includes("ada@example.com"), "the address is not in the record in the clear");
  const seen = await w.ops.get(P, ref("viewer"), r.operationId);
  assert.equal(seen.ok && seen.operation.says, r.says);
  assert.equal((await w.ops.approve(P, ref("owner"), r.operationId)).ok, true);
  assert.equal(JSON.parse(new TextDecoder().decode(w.sent[0]?.body as Uint8Array)).email, "ada@example.com");

  // Another site's keys do not open it: the sentence reads as null, and approving it is refused.
  const other = connectorOperations({
    connectors: [defineConnector(def)],
    store: w.store,
    guard: { fetchFor: () => async () => assert.fail("nothing is sent") },
    policy: people().policy,
    audit: async () => {},
    keys: await ephemeralKeys(),
  });
  const again = pending(await w.call(AGENT, "sendReminder", input));
  const unread = await other.get(P, ref("viewer"), again.operationId);
  assert.equal(unread.ok && unread.operation.says, null);
  assert.equal(failed(await other.approve(P, ref("owner"), again.operationId)).code, "not_configured");
});

await test("the list and one operation, for whoever may read the site; the credential appears nowhere", async () => {
  const w = await world();
  const a = pending(await w.call(AGENT, "noteInvoice", ONE));
  await w.ops.approve(P, ref("owner"), a.operationId);
  pending(await w.call(AGENT, "voidInvoice", { id: "inv_abcdefgh" }));
  const all = await w.ops.list(P, ref("viewer"));
  assert.deepEqual(all.ok && all.items.map((o) => [o.operation, o.status, o.says]), [
    ["billing.voidInvoice", "pending", "Void invoice inv_abcdefgh"],
    ["billing.noteInvoice", "succeeded", "Flag invoice inv_abcdefgh as late"],
  ]);
  const open = await w.ops.list(P, ref("viewer"), { status: "pending" });
  assert.equal(open.ok && open.items.length, 1);
  assert.equal(failed(await w.ops.list(P, ref("nobody"))).code, "denied");
  assert.equal(failed(await w.ops.get(P, ref("viewer"), "no-such-operation")).code, "not_found");
  noSecret([all, open, w.audit, await w.store.listBackendOperations(P)]);
});

await test("B1-5b: mayDecide gives the approvals page's buttons as approve() and reject() decide them, and keeps nothing", async () => {
  const w = await world();
  const write = pending(await w.call(AGENT, "noteInvoice", ONE));
  const del = pending(await w.call(AGENT, "voidInvoice", { id: "inv_abcdefgh" }));
  const items = (await w.ops.list(P, ref("owner"))) as { ok: true; items: { id: string; kind: "write" | "delete"; status: "pending" }[] };
  const owner = await w.ops.mayDecide(P, ref("owner"), items.items);
  assert.equal(owner.get(write.operationId), "approve");
  assert.equal(owner.get(del.operationId), "step_up", "a delete: reject now, approve after step-up");
  for (const who of ["editor", "viewer", AGENT, "claude", "nobody"])
    assert.equal((await w.ops.mayDecide(P, ref(who), items.items)).size, 0, `${who} has no buttons`);
  // Decided again on every call: step-up now, then a frozen site.
  (w.ctx.get("owner") as PolicyContext).stepUp = true;
  assert.equal((await w.ops.mayDecide(P, ref("owner"), items.items)).get(del.operationId), "approve");
  (w.ctx.get("owner") as PolicyContext).projectFrozen = true;
  assert.equal((await w.ops.mayDecide(P, ref("owner"), items.items)).size, 0);
  // Only pending operations have buttons.
  (w.ctx.get("owner") as PolicyContext).projectFrozen = false;
  await w.ops.reject(P, ref("owner"), write.operationId);
  const after = (await w.ops.list(P, ref("owner"))) as typeof items;
  assert.equal((await w.ops.mayDecide(P, ref("owner"), after.items)).has(write.operationId), false);
  assert.equal(w.sent.length, 0, "deciding the buttons sends nothing");
});

await test("B1-5b: a key provider with no key refuses a personal-data write, recording nothing", async () => {
  const noKey: KeyProvider = {
    current: async () => {
      throw new KeyError("No records key.");
    },
    byId: async () => {
      throw new KeyError("No records key.");
    },
  };
  const w = await world({ keys: noKey });
  const r = failed(await w.call(AGENT, "sendReminder", { id: "inv_abcdefgh", template: "gentle", email: "jane@example.org" }));
  assert.equal(r.code, "not_configured");
  assert.match(r.message, /Set ENID_RECORDS_KEY/);
  assert.ok(!r.message.includes("jane@example.org"), "the input is not quoted");
  assert.equal((await w.store.listBackendOperations(P)).items.length, 0, "nothing recorded");
});

console.log(`\n${passed} tests passed`);
