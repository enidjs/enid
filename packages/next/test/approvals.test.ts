/**
 * The approvals page (BUILD_PLAN M4-5; design E6; security-critical): a signed-in person only;
 * change text rendered inert; form posts need the per-session token and this site's Origin; a token
 * is refused; a viewer has no buttons; a tainted change is approved by a person.
 * Run: tsx test/approvals.test.ts
 */
import assert from "node:assert/strict";
import { devStore } from "@enidjs/server";
import { starterGraph, STARTER_EMBEDS } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";
import { esc, html } from "../src/approvals";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "approvals";
const store = await devStore();
const app = createEnidApp({
  projectId: P,
  storage: store,
  inline: false,
  initialGraph: () => starterGraph({ demo: true }),
  embeds: STARTER_EMBEDS,
});
await app.ready;
const base = (await store.getPublishedVersion(P, "production")) as string;
const ORIGIN = "http://localhost:3000";
const TOKEN = "a".repeat(43);

async function waiting(intent: string, tainted = false) {
  return store.createChangeSet({
    projectId: P,
    baseVersion: base,
    actor: { type: "agent", id: "core.copy" },
    intent,
    ops: [{ op: "setField", nodeId: "home", path: ["description"], value: "Roof repairs across Leeds, done in a day." }],
    status: "awaiting_approval",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: ["home"] },
    findings: [],
    tainted,
  });
}
const params = (path: string[]) => ({ params: Promise.resolve({ path }) });
const get = (who: string | null, headers: Record<string, string> = {}) =>
  app.GET(
    new Request(`${ORIGIN}/_enid/approvals`, {
      headers: { ...(who ? { cookie: `enid_dev_user=${who}; __Host-enid-approvals=${TOKEN}` } : {}), ...headers },
    }),
    params(["approvals"]),
  );
const post = (id: string, verb: string, form: Record<string, string>, who = "owner", headers: Record<string, string> = {}) =>
  app.POST(
    new Request(`${ORIGIN}/_enid/approvals/${id}/${verb}`, {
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
    params(["approvals", id, verb]),
  );

await test("the escaping template renders every interpolated value as text", async () => {
  assert.equal(esc(`<img src=x onerror="a()">&'`).value, "&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;&#39;");
  const list = [esc("<i>"), "<u>"];
  // prettier-ignore
  const out = html`<p>${"<b>"}</p>${list}`;
  assert.equal(out.value, "<p>&lt;b&gt;</p>&lt;i&gt;&lt;u&gt;");
});

await test("an intent holding a script renders inert, with no-script, no-frame headers", async () => {
  await waiting(`<script>alert("x")</script> Fix the title`);
  const r = await get("owner");
  assert.equal(r.status, 200);
  const body = await r.text();
  assert.ok(!body.includes("<script>alert"), "no live script");
  assert.ok(body.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"), "shown as text");
  assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  assert.ok(body.includes("Reject as wrong") && body.includes("Reject as not now"), "an owner has the buttons");
  assert.ok(body.includes(`name="csrf" value="${TOKEN}"`), "each form carries the session's token");
});

await test("a viewer may look but has no buttons; nobody signed in, or a token, is refused", async () => {
  const viewer = await (await get("viewer")).text();
  assert.ok(!viewer.includes("Approve</button>"), "no approve button");
  assert.match(viewer, /approving needs an owner, admin, or editor/);
  assert.equal((await get(null)).status, 401);
  const token = await get(null, { authorization: "Bearer not-a-person" });
  assert.equal(token.status, 403, "an agent's or the CLI's token is refused");
});

await test("a post without the session token, from another site, or with a token is refused", async () => {
  const id = await waiting("Tighten the description");
  assert.equal((await post(id, "approve", {})).status, 403, "no token field");
  assert.equal((await post(id, "approve", { csrf: "b".repeat(43) })).status, 403, "a token that does not match the cookie");
  assert.equal(
    (await post(id, "approve", { csrf: TOKEN }, "owner", { origin: "https://evil.example", "sec-fetch-site": "cross-site" })).status,
    403,
  );
  assert.equal((await post(id, "approve", { csrf: TOKEN }, "owner", { authorization: "Bearer agent-token" })).status, 403);
  assert.equal((await store.getChangeSet(P, id))?.status, "awaiting_approval", "nothing changed");
});

await test("approve and reject post to the same service; a reject needs a kind; a viewer is refused by decide()", async () => {
  const a = await waiting("Approve me");
  const ok = await post(a, "approve", { csrf: TOKEN });
  assert.equal(ok.status, 303);
  assert.equal((await store.getChangeSet(P, a))?.status, "approved");
  const b = await waiting("Reject me");
  assert.equal((await post(b, "reject", { csrf: TOKEN, reason: "off brand" })).status, 400, "no kind");
  assert.equal((await post(b, "reject", { csrf: TOKEN, reason: "off brand", kind: "not_now" })).status, 303);
  assert.deepEqual((await store.getChangeSet(P, b))?.rejection, { reason: "off brand", kind: "not_now" });
  const c = await waiting("Viewer tries");
  assert.equal((await post(c, "approve", { csrf: TOKEN }, "viewer")).status, 403);
  assert.equal((await store.getChangeSet(P, c))?.status, "awaiting_approval");
});

await test("a tainted change shows its banner, and a person (an editor) may approve it", async () => {
  const t = await waiting("From a visitor's question", true);
  const body = await (await get("editor")).text();
  assert.match(body, /Proposed by a run that read untrusted content/);
  assert.equal((await post(t, "approve", { csrf: TOKEN }, "editor")).status, 303);
  assert.equal((await store.getChangeSet(P, t))?.status, "approved");
});

await test("review of 31e1b6e: the page sets its own Lax cookie, never the site's script cookie", async () => {
  const r = await app.GET(new Request(`${ORIGIN}/_enid/approvals`, { headers: { cookie: "enid_dev_user=owner" } }), params(["approvals"]));
  assert.equal(r.status, 200);
  const set = r.headers.get("set-cookie") ?? "";
  assert.match(set, /^__Host-enid-approvals=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
  assert.ok(!set.includes("__Host-enid-csrf"), "the shared CSRF cookie is left alone");
  const kept = await get("owner");
  assert.equal(kept.headers.get("set-cookie"), null, "a page opened with the cookie keeps it");
});

await test("review of 31e1b6e: posts with no browser signals, from nobody signed in, or with extra fields are refused", async () => {
  const id = await waiting("Hold me");
  const bare = await app.POST(
    new Request(`${ORIGIN}/_enid/approvals/${id}/approve`, {
      method: "POST",
      headers: { cookie: `enid_dev_user=owner; __Host-enid-approvals=${TOKEN}`, "content-type": "application/x-www-form-urlencoded" },
      body: `csrf=${TOKEN}`,
    }),
    params(["approvals", id, "approve"]),
  );
  assert.equal(bare.status, 403, "no Origin and no Sec-Fetch-Site");
  const nobody = await app.POST(
    new Request(`${ORIGIN}/_enid/approvals/${id}/approve`, {
      method: "POST",
      headers: {
        cookie: `__Host-enid-approvals=${TOKEN}`,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `csrf=${TOKEN}`,
    }),
    params(["approvals", id, "approve"]),
  );
  assert.equal(nobody.status, 401, "nobody signed in");
  assert.equal((await post(id, "approve", { csrf: TOKEN, kind: "wrong" })).status, 400, "a field approve does not send");
  assert.equal((await post(id, "reject", { csrf: TOKEN, reason: "  ", kind: "wrong" })).status, 400, "an empty reason");
  assert.equal((await store.getChangeSet(P, id))?.status, "awaiting_approval", "nothing changed");
});

await test("review of 2c939d3: a host session that says it is the system is refused everywhere", async () => {
  // A host sign-in that returns a system-typed actor: the in-process system actors are not reachable by any request.
  const sysApp = createEnidApp({
    projectId: "sys",
    storage: await devStore(),
    inline: false,
    initialGraph: () => starterGraph({ demo: true }),
    embeds: STARTER_EMBEDS,
    auth: {
      authenticate: async () => ({ actor: { type: "system", id: "enid.watch" } }),
      policyContext: async () => null,
    },
  });
  await sysApp.ready;
  const page = await sysApp.GET(new Request(`${ORIGIN}/_enid/approvals`), params(["approvals"]));
  assert.equal(page.status, 403);
  const api = await sysApp.GET(new Request(`${ORIGIN}/_enid/api/autonomy`), params(["api", "autonomy"]));
  assert.equal(api.status, 403);
  assert.equal(((await api.json()) as { reason?: string }).reason, "system_session");
});

console.log(`\n${passed} tests passed`);
