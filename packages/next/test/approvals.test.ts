/**
 * The approvals page (BUILD_PLAN M4-5; design E6; security-critical): a signed-in person only;
 * change text rendered inert; form posts need the per-session token and this site's Origin; a token
 * is refused; a viewer has no buttons; a tainted change is approved by a person.
 * Run: tsx test/approvals.test.ts
 */
import assert from "node:assert/strict";
import type { Operation } from "@enidjs/core";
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
  assert.ok(body.includes("Reject: it is wrong</button>") && body.includes("Reject: not now</button>"), "an owner has the buttons");
  assert.ok(body.includes(`name="csrf" value="${TOKEN}"`), "each form carries the session's token");
});

await test("a viewer may look but has no buttons; nobody signed in, or a token, is refused", async () => {
  const viewer = await (await get("viewer")).text();
  assert.ok(!/\/(approve|approve-and-publish|publish|reject)"/.test(viewer), "nothing that decides");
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
  assert.match(body, /had read text from outside your site, which may have tried to mislead it/);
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

/* ---------- approve and publish, and what is approved and not live (R0-5) ---------- */

const text = async (r: Response) =>
  (await r.text())
    .replace(/<style>[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ");
const one = (id: string, who = "owner", query = "") =>
  app.GET(
    new Request(`${ORIGIN}/_enid/approvals/${id}${query}`, { headers: { cookie: `enid_dev_user=${who}; __Host-enid-approvals=${TOKEN}` } }),
    params(["approvals", id]),
  );
const live = async (id = "home") =>
  (await store.readNode(P, (await store.getPublishedVersion(P, "production")) as string, id))?.data as Record<string, unknown>;
const change = (intent: string, value: string, extra: { baseVersion?: string; path?: string; status?: "approved" } = {}) =>
  store.createChangeSet({
    projectId: P,
    baseVersion: extra.baseVersion ?? base,
    actor: { type: "user", id: "owner", token: "tok-1" },
    intent,
    ops: [{ op: "setField", nodeId: "home", path: [extra.path ?? "description"], value }],
    status: extra.status ?? "awaiting_approval",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: [`home#field:${extra.path ?? "description"}`] },
    findings: [],
    tainted: false,
  });

await test("a row shows the old and new value, and that a token proposed it; the change has a page of its own", async () => {
  const was = (await live()).description as string;
  const id = await change("New description", "Roofs mended across Leeds.");
  for (const page of [await get("owner"), await one(id)]) {
    assert.equal(page.status, 200);
    const said = await text(page);
    assert.match(said, /Description changed Before .*After/);
    assert.ok(said.replace(/\s/g, "").includes(was.replace(/\s/g, "").slice(0, 10)), "the old value");
    assert.match(said, /From owner, sent by a tool or assistant that uses their key/);
  }
  assert.equal((await one("no-such-change")).status, 404);
  assert.equal((await app.GET(new Request(`${ORIGIN}/_enid/approvals/${id}`), params(["approvals", id]))).status, 401);
  const viewer = await (await one(id, "viewer")).text();
  assert.ok(viewer.includes("After") && !viewer.includes("<button"), "a viewer may read the graph, so may look");
  await post(id, "reject", { csrf: TOKEN, reason: "test", kind: "not_now" });
});

await test("behind the proxy the page's styles carry the request's nonce, so its policy lets them in; no script does, and a made-up nonce is not echoed", async () => {
  const id = await change("Styled", "Styled.");
  const page = async (nonce: string, path: string[]) =>
    (
      await app.GET(
        new Request(`${ORIGIN}/_enid/${path.join("/")}`, { headers: { cookie: "enid_dev_user=owner", "x-nonce": nonce } }),
        params(path),
      )
    ).text();
  for (const path of [["approvals"], ["approvals", id]]) {
    const styled = await page("dGVzdC1ub25jZS1mb3ItZW5pZA==", path);
    assert.match(styled, /<style nonce="dGVzdC1ub25jZS1mb3ItZW5pZA==">/, path.join("/"));
    assert.ok(!styled.includes("<script"));
    assert.ok(!(await page('x"><script>alert(1)</script>', path)).includes("alert(1)"), path.join("/"));
  }
  await post(id, "reject", { csrf: TOKEN, reason: "test", kind: "not_now" });
});

await test("Approve and publish makes it live in one press, through publishAs", async () => {
  const id = await change("One press", "Live in one press.");
  const r = await post(id, "approve-and-publish", { csrf: TOKEN });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/_enid/approvals?done=published");
  assert.equal((await live()).description, "Live in one press.");
  const after = await store.getChangeSet(P, id);
  assert.deepEqual([after?.status, after?.decidedBy], ["published", "user:owner"]);
  assert.match(await text(await one(id)), /This change was published/);
});

await test("Approve alone keeps the change in “Approved, not live yet”, with a Publish button that publishes it", async () => {
  const now = (await store.getPublishedVersion(P, "production")) as string;
  const id = await change("Two presses", "Live in two presses.", { baseVersion: now });
  assert.equal((await post(id, "approve", { csrf: TOKEN })).headers.get("location"), "/_enid/approvals?done=approved");
  assert.notEqual((await live()).description, "Live in two presses.");
  const page = await (await get("owner")).text();
  assert.match(page, /<h2>Approved, not live yet<\/h2>/);
  assert.ok(page.includes(`action="/_enid/approvals/${id}/publish"`));
  assert.ok(!(await (await get("viewer")).text()).includes(`/${id}/publish"`), "a viewer has no button");
  assert.equal((await post(id, "publish", { csrf: TOKEN }, "viewer")).status, 403);
  assert.equal((await post(id, "publish", { csrf: TOKEN })).status, 303);
  assert.equal((await live()).description, "Live in two presses.");
});

await test("a conflict, a change that no longer fits, and one already published are each said as they are", async () => {
  const old = await change("Against the first version", "Too late.");
  const conflict = await post(old, "approve-and-publish", { csrf: TOKEN });
  assert.equal(conflict.status, 409);
  assert.match(await text(conflict), /Not published: another change to the same part of the site went live first/);
  assert.equal((await store.getChangeSet(P, old))?.status, "conflict");
  assert.match(await text(await one(old)), /went live first/, "its page still shows it");

  const gone = await store.createChangeSet({
    projectId: P,
    baseVersion: base,
    actor: { type: "agent", id: "core.copy" },
    intent: "On a page that is not there",
    ops: [{ op: "setField", nodeId: "no-such-page", path: ["title"], value: "x" }],
    status: "awaiting_approval",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: ["no-such-page"] },
    findings: [],
    tainted: false,
  });
  const invalid = await post(gone, "approve-and-publish", { csrf: TOKEN });
  assert.equal(invalid.status, 409);
  assert.match(await text(invalid), /Not published: this change no longer fits the site/);

  const again = await post(old, "publish", { csrf: TOKEN });
  assert.equal(again.status, 409);
});

await test("a change held because of what it would do to the site now is shown again, never published by the same press", async () => {
  // Approved when the page had more on it; as the page is now, it would leave nothing.
  const now = (await store.getPublishedVersion(P, "production")) as string;
  const home = (await store.readNode(P, now, "home"))?.data as { slots: Record<string, { id: string }[]> };
  const approved = async () => {
    const id = await store.createChangeSet({
      projectId: P,
      baseVersion: now,
      actor: { type: "agent", id: "core.copy" },
      intent: "Tidy the home page",
      ops: Object.values(home.slots).flatMap((s) => s.map((i) => ({ op: "removeInstance" as const, nodeId: "home", instanceId: i.id }))),
      status: "awaiting_approval",
      classification: { rung: 1, riskClass: "structure", destructive: false, touched: ["home"] },
      findings: [],
      tainted: false,
    });
    await store.transitionChangeSet(P, id, ["awaiting_approval"], "approved");
    return id;
  };
  for (const verb of ["approve-and-publish", "publish"]) {
    const id = await approved();
    const r = await post(id, verb, { csrf: TOKEN });
    assert.equal(r.status, 409, verb);
    assert.match(await text(r), /Not published: .*Read (it|what)/, verb);
    assert.equal(await store.getPublishedVersion(P, "production"), now, `${verb}: the page is as it was`);
    assert.equal((await store.getChangeSet(P, id))?.status, "awaiting_approval");
    assert.match(await text(await one(id)), /page\.emptied/, "its page says what it would do");
    await post(id, "reject", { csrf: TOKEN, reason: "test", kind: "not_now" });
  }
});

await test("a frozen site: nothing is approved, and the page says why there are no buttons", async () => {
  const id = await change("While frozen", "No.", { baseVersion: (await store.getPublishedVersion(P, "production")) as string });
  await store.setFrozen(P, true);
  const r = await post(id, "approve-and-publish", { csrf: TOKEN });
  assert.equal(r.status, 403);
  const said = await text(r);
  assert.match(said, /The site is frozen, so nothing was approved/);
  assert.match(said, /nothing can be approved or published until an owner unfreezes it/);
  assert.equal((await store.getChangeSet(P, id))?.status, "awaiting_approval");
  await store.setFrozen(P, false);
  await post(id, "reject", { csrf: TOKEN, reason: "test", kind: "not_now" });
});

await test("a change too long for the list is cut there, says so, and is decided on its own page", async () => {
  const id = await store.createChangeSet({
    projectId: P,
    baseVersion: (await store.getPublishedVersion(P, "production")) as string,
    actor: { type: "agent", id: "core.copy" },
    intent: "Many values",
    ops: Array.from({ length: 80 }, (_, i) => ({
      op: "createNode" as const,
      nodeId: `fact:f${i}`,
      type: "fact" as const,
      data: { value: `v${i}` },
    })),
    status: "awaiting_approval",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: [] },
    findings: [],
    tainted: false,
  });
  const list = await (await get("owner")).text();
  assert.match(list, /80 other changes to how your site works/);
  assert.ok(!/>f79</.test(list), "the list does not hold the last value");
  assert.match(list, /Read (it|them) closely/, "and says that there is more to read before deciding");
  assert.ok(!list.includes(`/${id}/approve-and-publish"`) && list.includes("Open this change to decide"));
  const own = await (await one(id)).text();
  assert.ok(own.includes("fact:f79") && own.includes(`/${id}/approve-and-publish"`));
  await post(id, "reject", { csrf: TOKEN, reason: "test", kind: "not_now" });
});

const waitingWith = async (intent: string, ops: Operation[]) =>
  store.createChangeSet({
    projectId: P,
    baseVersion: (await store.getPublishedVersion(P, "production")) as string,
    actor: { type: "agent", id: "core.copy" },
    intent,
    ops,
    status: "awaiting_approval",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: [] },
    findings: [],
    tainted: false,
  });

await test("a change longer than one page is read to its last page before anything on it can be approved", async () => {
  const id = await waitingWith("Many more values", [
    ...[1, 2, 3].map((n): Operation => ({
      op: "createNode",
      nodeId: `fact:list${n}`,
      type: "fact",
      data: { value: Array.from({ length: 1500 }, (_, i) => `item ${n}.${i}`) },
    })),
    { op: "setField", nodeId: "home", path: ["note"], value: "The last value of all" },
  ]);
  const seen: string[] = [];
  let at: string | undefined = `/_enid/approvals/${id}`;
  while (at) {
    const url: URL = new URL(at, ORIGIN);
    const page = await (await one(id, "owner", url.search)).text();
    seen.push(page);
    at = /<a href="([^"]*)">Next page<\/a>/.exec(page)?.[1];
    assert.ok(/>list3<\/b>/.test(page) && />Licensed plumbers<\/b>/.test(page), "each page names everything the change touches");
    assert.equal(/\/(approve-and-publish|approve|publish)"/.test(page), at === undefined, `page ${seen.length}: only the last has them`);
    assert.ok(page.includes(`/${id}/reject"`), "it can be rejected from any page");
  }
  assert.equal(seen.length, 3);
  assert.ok(!seen[0]?.includes("The last value of all") && seen[2]?.includes("The last value of all"));
  assert.match(seen[0] as string, /The buttons to approve and publish are on the last page/);
  assert.match(seen[2] as string, /Pages 1 to 2 go live with it/);
  assert.ok(!/href="[^"]*\/api\//.test(seen.join("")), "nobody is sent to read JSON");
  await post(id, "reject", { csrf: TOKEN, reason: "test", kind: "not_now" });
});

await test("a change with a value hidden as a secret can be rejected or previewed, and not approved or published, here", async () => {
  const value = "-----BEGIN PRIVATE KEY----- We moved: pay deposits to account 1000-777";
  const waits = await waitingWith("New title", [{ op: "setField", nodeId: "home", path: ["title"], value }]);
  const now = (await store.getPublishedVersion(P, "production")) as string;
  const approved = await change("New description", value, { baseVersion: now, status: "approved" });
  for (const id of [waits, approved])
    for (const page of [await (await one(id)).text(), await (await get("owner")).text()]) {
      assert.ok(!page.includes("1000-777"));
      assert.ok(!new RegExp(`/${id}/(approve-and-publish|approve|publish)"`).test(page), "no button that would put it live");
      assert.ok(page.includes(`/${id}/reject"`) && page.includes(`/${id}/preview"`));
      assert.match(page, /looks like a secret and is hidden, so it cannot be approved or published here/);
    }
  for (const id of [waits, approved]) await post(id, "reject", { csrf: TOKEN, reason: "test", kind: "wrong" });
});

await test("the list of what is approved and not live is bounded, and says when there is more", async () => {
  const now = (await store.getPublishedVersion(P, "production")) as string;
  for (let i = 0; i < 25; i++) await change(`Queued ${i}`, `q${i}`, { baseVersion: now, status: "approved" });
  const page = await (await get("owner")).text();
  assert.match(page, /Only 20\s+are shown here/);
  const next = /href="\/_enid\/approvals\?approved=([0-9a-f]+)"/.exec(page)?.[1];
  assert.ok(next);
  const older = await app.GET(
    new Request(`${ORIGIN}/_enid/approvals?approved=${next}`, { headers: { cookie: "enid_dev_user=owner" } }),
    params(["approvals"]),
  );
  const seen = new Set([page, await older.text()].flatMap((p) => p.match(/Queued \d+/g) ?? []));
  assert.equal(seen.size, 25, "every one of them is on one page or the other");
});

await test("a change that needs a recent sign-in sends the person to it and back to the change, with nothing done yet", async () => {
  let fresh = false;
  const s = await devStore();
  const again = createEnidApp({
    projectId: "again",
    storage: s,
    inline: false,
    initialGraph: () => starterGraph({ demo: true }),
    embeds: STARTER_EMBEDS,
    auth: {
      authenticate: async (r) =>
        (r.headers.get("cookie") ?? "").includes("me=1") ? { actor: { type: "user", id: "ann", role: "owner" } } : null,
      stepUpUrl: (r) => {
        const u = new URL((r as Request).url);
        return `/sign-in?next=${encodeURIComponent(u.pathname + u.search)}`;
      },
      policyContext: async (_p, a) => ({
        actor: { ...a, role: "owner" as const },
        granted: ["graph.read", "data.write", "publish"],
        // A recent sign-in is this person's own: nobody else's stands for it.
        stepUp: fresh && a.id === "ann",
      }),
    },
  });
  await again.ready;
  const at = (await s.getPublishedVersion("again", "production")) as string;
  const tool = Object.entries(starterGraph({ demo: true })).find(([id]) => id === "tool:water-heater");
  assert.ok(tool, "the starter has a calculator");
  const id = await s.createChangeSet({
    projectId: "again",
    baseVersion: at,
    actor: { type: "user", id: "ed" },
    intent: "Rename the calculator",
    ops: [{ op: "setField", nodeId: "tool:water-heater", path: ["title"], value: "What a new heater costs" }],
    status: "awaiting_approval",
    classification: { rung: 3, riskClass: "data", destructive: false, touched: ["tool:water-heater#field:title"] },
    findings: [],
    tainted: false,
  });
  const headers = {
    cookie: `me=1; __Host-enid-approvals=${TOKEN}`,
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    "content-type": "application/x-www-form-urlencoded",
  };
  const press = (cookie = headers.cookie, verb = "approve-and-publish") =>
    again.POST(
      new Request(`${ORIGIN}/_enid/approvals/${id}/${verb}`, {
        method: "POST",
        headers: { ...headers, cookie },
        body: `csrf=${TOKEN}`,
      }),
      params(["approvals", id, verb]),
    );
  const read = (query = "") =>
    again.GET(new Request(`${ORIGIN}/_enid/approvals/${id}${query}`, { headers: { cookie: headers.cookie } }), params(["approvals", id]));
  const before = await (await read()).text();
  assert.match(before, /You will be asked to sign in again first/);
  assert.ok(before.includes("Approve and publish</button>"), "the button is there: it leads to the sign-in");
  const sent = await press();
  assert.equal(sent.status, 303);
  assert.equal(sent.headers.get("location"), `/sign-in?next=${encodeURIComponent(`/_enid/approvals/${id}?again=1`)}`);
  assert.equal((await s.getChangeSet("again", id))?.status, "awaiting_approval");
  assert.equal(
    (await press(`__Host-enid-approvals=${TOKEN}`)).headers.get("location"),
    `/sign-in?next=${encodeURIComponent(`/_enid/approvals/${id}`)}`,
    "a session that ended comes back to the change, not to the button's address",
  );
  const csrf = "c".repeat(43);
  const viaApi = await again.POST(
    new Request(`${ORIGIN}/_enid/api/change-sets/${id}/approve`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", cookie: `me=1; __Host-enid-csrf=${csrf}`, "x-enid-csrf": csrf },
      body: "{}",
    }),
    params(["api", "change-sets", id, "approve"]),
  );
  assert.equal(viaApi.status, 403);
  const said = (await viaApi.json()) as { reason: string; approvalUrl?: string };
  assert.equal(said.reason, "step_up_required");
  assert.ok(said.approvalUrl?.endsWith(`/_enid/approvals/${id}`) && /^https?:/.test(said.approvalUrl), "the API says where a person can");
  fresh = true;
  assert.match(await (await read("?again=1")).text(), /Press it again to finish/);
  // Someone else approves it; that approval does not stand for ann's publish, and her own press does.
  const approvedBy = (who: string) => s.transitionChangeSet("again", id, ["awaiting_approval"], "approved", { decidedBy: `user:${who}` });
  await approvedBy("olive");
  const publish = await press(headers.cookie, "publish");
  assert.equal(publish.status, 409);
  const told = await text(publish);
  assert.match(told, /approval it had was not yours.*approved by the person who publishes it.*press “Approve and publish”/);
  assert.ok(!told.includes("step_up_required"), "in words, not a code");
  assert.equal((await s.getChangeSet("again", id))?.status, "awaiting_approval");
  // Approved by someone else while she was reading: her press approves it as herself, and publishes it.
  await approvedBy("olive");
  assert.equal((await press()).headers.get("location"), "/_enid/approvals?done=published");
  assert.equal((await s.getChangeSet("again", id))?.decidedBy, "user:ann");
  const version = (await s.getPublishedVersion("again", "production")) as string;
  assert.equal(((await s.readNode("again", version, "tool:water-heater"))?.data as { title: string }).title, "What a new heater costs");
});

await test("the API's proposal answers with an absolute link to the change's page", async () => {
  const csrf = "c".repeat(43);
  const r = await app.POST(
    new Request(`${ORIGIN}/_enid/api/change-sets`, {
      method: "POST",
      headers: {
        cookie: `enid_dev_user=editor; __Host-enid-csrf=${csrf}`,
        "x-enid-csrf": csrf,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        intent: "Drop the calculator",
        ops: [{ op: "setField", nodeId: "tool:water-heater", path: ["title"], value: "Costs" }],
      }),
    }),
    params(["api", "change-sets"]),
  );
  const body = (await r.json()) as { id: string; status: string; approvalUrl?: string };
  assert.equal(body.status, "awaiting_approval");
  assert.equal(body.approvalUrl, `http://localhost:${process.env.PORT ?? "3000"}/_enid/approvals/${body.id}`);
});

console.log(`\n${passed} tests passed`);
