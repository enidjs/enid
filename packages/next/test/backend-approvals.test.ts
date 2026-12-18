/**
 * Backend writes on the approvals page (BUILD_PLAN B1-5b; proposal §4.4; threats T-47, T-51;
 * security-critical): a write waiting for a person is shown in its operation's sentence, as text;
 * only the owner or an admin has buttons, and the connector service decides every post again; a
 * delete needs step-up to approve; a decided write is never decided twice; writes whose outcome is
 * unknown are shown; the posts need the page's token, this site's Origin, and exactly their fields.
 * createEnidApp refuses connectors whose hosts or secrets it was not given.
 * Run: ENID_DEV=1 tsx test/backend-approvals.test.ts
 */
import assert from "node:assert/strict";
import { defineConnector, type BackendOperationStore, type NewBackendOperation } from "@enidjs/core";
import { devAuth, devStore, memoryBackendOperations } from "@enidjs/server";
import { starterGraph, STARTER_EMBEDS } from "@enidjs/starter-marketing";
import { z } from "zod";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "backend-approvals";
const ORIGIN = "http://localhost:3000";
const TOKEN = "a".repeat(43);
const INV = z.string().regex(/^inv_[a-z0-9]{8}$/);
// A host under .invalid never resolves (RFC 6761): a write approved here is refused by the guard before it is sent.
const HOST = "billing.example.invalid";
const billing = defineConnector({
  name: "billing",
  description: "Invoices from the billing system.",
  url: `https://${HOST}/v2`,
  operations: {
    noteInvoice: {
      call: "POST /invoices/{id}/flags",
      description: "Flag an invoice for follow-up.",
      says: "Flag invoice {id} as {flag}",
      input: z.object({ id: INV, flag: z.enum(["late", "disputed"]) }).strict(),
      output: z.object({}).strict(),
      dataClasses: ["business"],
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
});

// A storage that keeps backend operations, as the Postgres adapter does, so the test can put writes in it.
// Its clock stamps each step, as the database's does; a test moves it back to make a write that started long ago.
let storeClock: number | null = null;
const backend: BackendOperationStore = memoryBackendOperations(() => new Date(storeClock ?? Date.now()));
const store = Object.assign(await devStore(), backend);
const app = createEnidApp({
  projectId: P,
  storage: store,
  auth: devAuth({
    users: [
      { id: "owner", role: "owner" },
      { id: "fresh", role: "owner", stepUp: true },
      { id: "admin", role: "admin" },
      { id: "editor", role: "editor" },
      { id: "viewer", role: "viewer" },
    ],
  }),
  inline: false,
  initialGraph: () => starterGraph({ demo: true }),
  embeds: STARTER_EMBEDS,
  connectors: [billing],
  egress: { allow: [HOST] },
});
await app.ready;

let n = 0;
async function waiting(over: Partial<NewBackendOperation> = {}): Promise<string> {
  const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  await backend.insertBackendOperation({
    id,
    projectId: P,
    connector: "billing",
    operation: "noteInvoice",
    kind: "write",
    input: { id: "inv_abcdefgh", flag: "late" },
    says: "Flag invoice inv_abcdefgh as late",
    sealed: null,
    actor: { type: "agent", id: "agent:site-manager" },
    runId: null,
    tainted: false,
    idempotencyKey: null,
    viaAllowance: false,
    createdAt: new Date().toISOString(),
    ...over,
  });
  return id;
}
const status = async (id: string) => (await backend.getBackendOperation(P, id))?.status;
const params = (path: string[]) => ({ params: Promise.resolve({ path }) });
const page = async (who: string, query = "") =>
  (
    await app.GET(
      new Request(`${ORIGIN}/_enid/approvals${query}`, { headers: { cookie: `enid_dev_user=${who}; __Host-enid-approvals=${TOKEN}` } }),
      params(["approvals"]),
    )
  ).text();
const post = (id: string, verb: string, form: Record<string, string>, who = "owner", headers: Record<string, string> = {}) =>
  app.POST(
    new Request(`${ORIGIN}/_enid/approvals/backend/${id}/${verb}`, {
      method: "POST",
      headers: {
        cookie: `enid_dev_user=${who}; __Host-enid-approvals=${TOKEN}`,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(form).toString(),
    }),
    params(["approvals", "backend", id, verb]),
  );

await test("createEnidApp refuses connectors whose hosts are not on egress.allow, or whose secret is not declared", async () => {
  const signed = defineConnector({
    name: "crm",
    description: "Contacts.",
    url: "https://api.crm.example/v1",
    signIn: { bearer: "crm.token" },
    operations: {
      ping: {
        call: "GET /ping",
        description: "Ping.",
        input: z.object({}).strict(),
        output: z.object({}).strict(),
        dataClasses: ["business"],
      },
    },
  });
  const make = (extra: Record<string, unknown>) => () =>
    createEnidApp({ projectId: "x", storage: store, inline: false, connectors: [signed], ...extra });
  assert.throws(make({}), /Connector "crm" calls api\.crm\.example, which egress\.allow does not list/);
  assert.throws(make({ egress: { allow: ["api.crm.example"] } }), /signs in with the secret "crm\.token", which secrets does not declare/);
  assert.doesNotThrow(
    make({ egress: { allow: ["*.crm.example"] }, secrets: { "crm.token": { env: "CRM_TOKEN", hosts: ["api.crm.example"] } } }),
  );
  // The guard's own matching: a port, and case.
  const ported = defineConnector({
    name: "crm",
    description: "Contacts.",
    url: "https://api.crm.example:8443/v1",
    operations: {
      ping: {
        call: "GET /ping",
        description: "Ping.",
        input: z.object({}).strict(),
        output: z.object({}).strict(),
        dataClasses: ["business"],
      },
    },
  });
  assert.doesNotThrow(() =>
    createEnidApp({ projectId: "z", storage: store, inline: false, connectors: [ported], egress: { allow: ["API.crm.example:8443"] } }),
  );
  assert.equal(createEnidApp({ projectId: "y", storage: store, inline: false }).connectors, null, "no connectors, no service");
  assert.ok(app.connectors, "the service is app.connectors");
});

await test("an agent's call is refused without a grant: nothing waits and nothing is sent (B1.2)", async () => {
  const r = await app.connectors?.call(P, { type: "agent", id: "agent:site-manager" }, "billing", "noteInvoice", {
    id: "inv_abcdefgh",
    flag: "late",
  });
  assert.equal(r && !r.ok ? r.code : "", "denied");
  assert.equal((await backend.listBackendOperations(P)).items.length, 0);
});

await test("a waiting write shows in its sentence, as text, with what approving does; only an owner or admin has buttons", async () => {
  const id = await waiting({
    says: `Flag invoice <img src=x onerror="alert(1)"> as late`,
    input: { id: "</p><script>x()</script>" },
    tainted: true,
  });
  const body = await page("owner");
  assert.ok(body.includes("<h2>Backend writes</h2>"));
  assert.ok(!body.includes("<img src=x") && !body.includes("<script>x()"), "nothing from the operation is markup");
  assert.ok(body.includes("Flag invoice &lt;img src=x onerror=&quot;alert(1)&quot;&gt; as late"));
  assert.match(body, /Approving sends this to the backend once\. Enid cannot undo it\./);
  assert.match(body, /Asked for by a run that read untrusted content/);
  assert.ok(body.includes(`action="/_enid/approvals/backend/${id}/approve"`) && body.includes("Approve and send"));
  assert.ok(body.includes(`action="/_enid/approvals/backend/${id}/reject"`));
  assert.ok((await page("admin")).includes("Approve and send"), "an admin decides too");
  for (const who of ["editor", "viewer"]) {
    const b = await page(who);
    assert.ok(b.includes("Flag invoice &lt;img"), `${who} may look`);
    assert.ok(!b.includes(`/_enid/approvals/backend/${id}/`), `${who} has no buttons`);
    assert.match(b, /only the site's owner or an admin decides a backend write/);
  }
  assert.equal((await post(id, "reject", { csrf: TOKEN })).status, 303);
});

await test("the posts need the page's token and this site's Origin, refuse a token, and take exactly their fields", async () => {
  const id = await waiting();
  assert.equal((await post(id, "approve", {})).status, 403, "no token field");
  assert.equal((await post(id, "approve", { csrf: "b".repeat(43) })).status, 403, "a token that does not match the cookie");
  assert.equal(
    (await post(id, "approve", { csrf: TOKEN }, "owner", { origin: "https://evil.example", "sec-fetch-site": "cross-site" })).status,
    403,
  );
  assert.equal((await post(id, "approve", { csrf: TOKEN }, "owner", { authorization: "Bearer agent-token" })).status, 403);
  assert.equal((await post(id, "approve", { csrf: TOKEN, reason: "x" })).status, 400, "approve sends no reason");
  assert.equal((await post(id, "reject", { csrf: TOKEN, reason: "a", kind: "wrong" })).status, 400, "reject sends no kind");
  assert.equal((await post(id, "resend", { csrf: TOKEN })).status, 404);
  assert.equal(await status(id), "pending", "nothing changed");
  for (const who of ["editor", "viewer"]) {
    const r = await post(id, "approve", { csrf: TOKEN }, who);
    assert.equal(r.status, 403, who);
    assert.match(await r.text(), /Only the site&#39;s owner or an admin decides a backend write/);
  }
  assert.equal(await status(id), "pending", "decide() refused them");
  assert.equal((await post(id, "reject", { csrf: TOKEN })).status, 303);
});

await test("a rejected write is never sent and is not decided twice", async () => {
  const id = await waiting();
  const r = await post(id, "reject", { csrf: TOKEN, reason: "  not this one‮  " });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/_enid/approvals?done=backend_rejected");
  const rec = await backend.getBackendOperation(P, id);
  assert.equal(rec?.status, "rejected");
  assert.equal(rec?.steps.find((s) => s.step === "rejected")?.reason, "not this one", "one plain line");
  assert.equal((await post(id, "approve", { csrf: TOKEN })).status, 409, "a rejected write cannot then be approved");
  assert.equal(await status(id), "rejected");
  assert.match(await page("owner", "?backend=not-a-cursor"), /not one this page gave/, "a made-up place in the list is refused");
  assert.match(
    await page("owner", "?done=backend_rejected"),
    /Rejected\. It was not sent, and any allowance the agent had for it has ended\./,
  );
});

await test("approving sends the write once; when the backend cannot be reached it ends failed, and is never sent again", async () => {
  const id = await waiting();
  const r = await post(id, "approve", { csrf: TOKEN });
  assert.equal(r.status, 502);
  assert.match(await r.text(), /could not be resolved/);
  const rec = await backend.getBackendOperation(P, id);
  assert.deepEqual(
    rec?.steps.map((s) => s.step),
    ["approved", "started", "failed"],
  );
  assert.equal((await post(id, "approve", { csrf: TOKEN })).status, 409, "decided once");
});

await test("a delete needs step-up to approve, and none to reject", async () => {
  const del = { operation: "voidInvoice", kind: "delete", input: { id: "inv_abcdefgh" }, says: "Void invoice inv_abcdefgh" } as const;
  const id = await waiting(del);
  const body = await page("owner");
  assert.match(body, /Approving sends this delete to the backend once\. Enid cannot undo it\./);
  assert.match(body, /Approving a delete needs step-up: sign in again first\./);
  assert.ok(body.includes("Approve and delete"));
  const r = await post(id, "approve", { csrf: TOKEN });
  assert.equal(r.status, 403);
  assert.match(await r.text(), /Approving a delete needs step-up/);
  assert.equal(await status(id), "pending");
  assert.ok(!(await page("fresh")).includes("needs step-up: sign in again first"), "after step-up, no note");
  assert.equal(
    (await post(id, "approve", { csrf: TOKEN }, "fresh")).status,
    502,
    "approved with step-up, and sent (the host does not resolve)",
  );
  assert.equal(await status(id), "failed");
  const other = await waiting(del);
  assert.equal((await post(other, "reject", { csrf: TOKEN })).status, 303, "rejecting sends nothing, so needs no step-up");
});

await test("writes whose outcome is unknown are shown; a sealed one that does not open says so, and is never sent", async () => {
  const unsure = await waiting({ says: "Flag invoice inv_unsure00 as late" });
  for (const step of ["approved", "started", "uncertain"] as const)
    await backend.appendBackendStep(P, {
      operationId: unsure,
      step,
      by: "user:owner",
      reason: step === "uncertain" ? "uncertain:timeout" : null,
      status: null,
      at: new Date().toISOString(),
    });
  // Started ten minutes ago and never ended (its process stopped mid-call); one started just now is still running.
  const stalled = await waiting({ says: "Flag invoice inv_stall000 as late" });
  storeClock = Date.now() - 10 * 60_000;
  for (const step of ["approved", "started"] as const)
    await backend.appendBackendStep(P, { operationId: stalled, step, by: "user:owner", reason: null, status: null, at: "" });
  storeClock = null;
  const running = await waiting({ says: "Flag invoice inv_running0 as late" });
  for (const step of ["approved", "started"] as const)
    await backend.appendBackendStep(P, { operationId: running, step, by: "user:owner", reason: null, status: null, at: "" });
  const sealed = await waiting({ input: null, says: null, sealed: { ciphertext: "AAAA", keyId: "gone" } });
  const body = await page("owner");
  assert.match(body, /Flag invoice inv_stall000 as late<\/p>\s*<p class="meta">[^<]*started \S+ and never ended/);
  assert.ok(!body.includes("inv_running0"), "a write still within its timeout is not shown as unknown");
  assert.match(body, /<h2>Backend writes whose outcome is unknown<\/h2>/);
  assert.match(body, /Flag invoice inv_unsure00 as late/);
  assert.match(body, /uncertain since \S+ \(uncertain:timeout\)/);
  assert.match(body, /It may or may not have reached the backend\. Check there; Enid does not repeat it\./);
  assert.match(body, /billing\.noteInvoice: its sealed record does not open \(its key is gone\)\. Reject it, and ask again\./);
  const r = await post(sealed, "approve", { csrf: TOKEN });
  assert.equal(r.status, 503, "a sealed input that does not open is never sent");
  assert.equal(await status(sealed), "pending");
});

await test("review: backend writes that cannot be read leave the change sets on the page; a place the store refuses is a 400", async () => {
  const broken = Object.assign(await devStore(), memoryBackendOperations(), {
    listBackendOperations: async () => {
      throw new Error("That cursor is not one this list returned.");
    },
  });
  const other = createEnidApp({
    projectId: "broken",
    storage: broken,
    auth: devAuth({ users: [{ id: "owner", role: "owner" }] }),
    inline: false,
    initialGraph: () => starterGraph({ demo: true }),
    embeds: STARTER_EMBEDS,
    connectors: [billing],
    egress: { allow: [HOST] },
  });
  await other.ready;
  const open = (query: string) =>
    other.GET(
      new Request(`${ORIGIN}/_enid/approvals${query}`, { headers: { cookie: `enid_dev_user=owner; __Host-enid-approvals=${TOKEN}` } }),
      params(["approvals"]),
    );
  const r = await open("");
  assert.equal(r.status, 200);
  const body = await r.text();
  assert.match(body, /Backend writes could not be read just now/);
  assert.match(body, /Nothing is waiting for a person\./, "the change sets are still listed");
  // Shaped like a cursor, but not one the store accepts.
  const shaped = Buffer.from("2026-12-16T08:00:00.000Z|not-a-uuid").toString("hex");
  assert.equal((await open(`?backend=${shaped}`)).status, 400);
});

console.log(`\n${passed} tests passed`);
