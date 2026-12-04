/**
 * The site editor's security tests (docs/proposals/2026-12-03-site-editor-plan.md, part 4):
 * - the XSS corpus over every screen: payloads in page titles, descriptions, props, items, rich
 *   text, a composite's description, a form's label, a lead, a change set's intent and findings, and
 *   the query string, rendered inert (rule 12);
 * - the authorization matrix for edit, publish, roll back, and leads over owner, admin, editor,
 *   viewer, an owner without a recent sign-in, signed out, and a bearer token: decide() decides;
 * - CSRF (the per-session token, Origin, Sec-Fetch-Site), strict keys, sizes, content types;
 * - headers on every response: a policy with no script, no framing, no caching.
 * Run: tsx test/editor-security.test.ts
 */
import assert from "node:assert/strict";
import { devAuth, devStore } from "@enidjs/server";
import { starterGraph, STARTER_EMBEDS } from "@enidjs/starter-marketing";
import type { Instance, JsonObject } from "@enidjs/core";
import { NextRequest } from "next/server";
import { createEnidApp } from "../src/app";
import { enidProxy } from "../src/proxy";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const PAYLOADS = [
  `<script>alert("enid-xss-1")</script>`,
  `"><img src=x onerror=alert("enid-xss-2")>`,
  `'><svg onload=alert('enid-xss-3')>`,
  `</textarea><script>alert(4)</script>`,
  `</style><script>alert(5)</script>`,
  `</title><script>alert(6)</script>`,
  `<a href="javascript:alert(7)">x</a>`,
  `<iframe srcdoc="<script>alert(8)</script>"></iframe>`,
  `{{constructor.constructor('alert(9)')()}}`,
  `&lt;script&gt;alert(10)&lt;/script&gt;`,
];
const ALL = PAYLOADS.join(" ");
const P0 = PAYLOADS[0] as string;
const P1 = PAYLOADS[1] as string;

/** A seed with a payload in every place a person, an agent, or a visitor can put text. */
function seed() {
  const g = starterGraph({ demo: true });
  const data = (id: string) => (g[id] as { data: JsonObject }).data as Record<string, unknown>;
  data("faq").title = ALL.slice(0, 200);
  data("faq").description = ALL.slice(0, 500);
  const main = (data("home").slots as Record<string, Instance[]>).main as Instance[];
  const hero = main.find((i) => i.id === "hero") as Instance;
  hero.props.headline = P1;
  hero.props.subhead = ALL.slice(0, 300);
  const services = main.find((i) => i.id === "services") as Instance;
  ((services.slots as Record<string, Instance[]>).items[0] as Instance).props.title = P0.slice(0, 80);
  const faqMain = (data("faq").slots as Record<string, Instance[]>).main as Instance[];
  faqMain.push({
    id: "xss-rich",
    component: "richtext@1",
    props: { doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: ALL }] }] } },
  });
  data("component:marketing.hero").description = P0;
  data("collection:leads").label = P1;
  return g;
}

const store = await devStore();
const users = [
  { id: "owner", role: "owner" as const, stepUp: true },
  { id: "admin", role: "admin" as const, stepUp: true },
  { id: "editor", role: "editor" as const },
  { id: "viewer", role: "viewer" as const },
  { id: "owner-nostep", role: "owner" as const },
];
const auth = devAuth({ users });
const P = "editor-security";
const app = createEnidApp({ projectId: P, storage: store, inline: false, initialGraph: seed, embeds: STARTER_EMBEDS, auth });
await app.ready;
const ORIGIN = "http://localhost:3000";
const TOKEN = "b".repeat(43);
const params = (path: string[]) => ({ params: Promise.resolve({ path }) });
const cookie = (who: string) => `enid_dev_user=${who}; __Host-enid-approvals=${TOKEN}`;
const get = (path: string, who: string | null = "owner", headers: Record<string, string> = {}) => {
  const url = new URL(path, ORIGIN);
  return app.GET(
    new Request(url, { headers: { ...(who ? { cookie: cookie(who) } : {}), ...headers } }),
    params(url.pathname.split("/").slice(2)),
  );
};
const text = async (path: string, who = "owner") => (await get(path, who)).text();
const draftOf = (body: string) => /name="draft" value="([^"]+)"/.exec(body)?.[1] ?? "none";
const post = async (
  verb: string,
  form: Record<string, string>,
  who: string | null = "owner",
  headers: Record<string, string> = {},
  raw?: string,
) => {
  const draft = form.draft ?? (who ? draftOf(await text("/_enid/edit", who)) : "none");
  return app.POST(
    new Request(`${ORIGIN}/_enid/edit/${verb}`, {
      method: "POST",
      headers: {
        ...(who ? { cookie: cookie(who) } : {}),
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: raw ?? new URLSearchParams({ csrf: TOKEN, draft, ...form }).toString(),
    }),
    params(["edit", verb]),
  );
};
const live = async () => (await store.getPublishedVersion(P, "production")) as string;
const heroForm = async (changes: Record<string, string> = {}) => {
  const home = (await store.readNode(P, await live(), "home"))?.data as { slots: Record<string, Instance[]> };
  const hero = home.slots.main?.find((i) => i.id === "hero") as Instance;
  const form: Record<string, string> = { page: "home", id: "hero" };
  for (const [k, v] of Object.entries(hero.props)) if (typeof v === "string") form[`p.${k}`] = v;
  for (const [k, v] of Object.entries(changes)) form[`p.${k}`] = v;
  return form;
};

/** A body is inert when its only tags are the editor's own: no script, frame, or SVG, no event handler, no script URL. */
function assertInert(body: string, where: string) {
  assert.ok(!/<script/i.test(body), `${where}: no script element`);
  assert.ok(!/<(iframe|svg|object|embed|base|meta http-equiv)/i.test(body), `${where}: no frame, SVG, object, or base`);
  assert.equal((body.match(/<style/gi) ?? []).length, 1, `${where}: only the editor's own style`);
  for (const tag of body.match(/<[a-z][^<>]*>/gi) ?? []) {
    // Attribute values are quoted with " and escaped, so a payload can only act outside the quotes.
    const outside = tag.replace(/"[^"]*"/g, '""');
    assert.ok(!/['`]/.test(outside), `${where}: an attribute not quoted with " in ${tag}`);
    assert.ok(!/\son[a-z]+\s*=/i.test(outside), `${where}: an event handler in ${tag}`);
    for (const m of tag.matchAll(/\s(href|src|action|formaction|srcdoc)="([^"]*)"/gi))
      assert.ok(!/^\s*(javascript|data|vbscript):/i.test(m[2] as string), `${where}: a script URL in ${tag}`);
  }
  assert.ok(
    !body.includes("&lt;script&gt;alert(10)") || body.includes("&amp;lt;script&amp;gt;alert(10)"),
    `${where}: entities are escaped again, never decoded`,
  );
}

/* ---------- the XSS corpus ---------- */

// The owner's draft and a change set waiting for approval, both carrying payloads (written by an agent, say).
const base = await live();
await store.createChangeSet({
  projectId: P,
  baseVersion: base,
  actor: { type: "user", id: "owner" },
  intent: `Site editor: ${ALL}`.slice(0, 500),
  ops: [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "subhead", value: P0 }],
  status: "approved",
  classification: { rung: 0, riskClass: "content", destructive: false, touched: ["home"] },
  findings: [{ level: "warning", step: "quality", code: "x", message: ALL }],
  tainted: false,
});
await store.createChangeSet({
  projectId: P,
  baseVersion: base,
  actor: { type: "user", id: "owner" },
  intent: `Site editor: ${P1}`,
  ops: [{ op: "setField", nodeId: "faq", path: ["description"], value: "x" }],
  status: "awaiting_approval",
  classification: { rung: 0, riskClass: "content", destructive: false, touched: ["faq"] },
  findings: [],
  tainted: false,
});
await store.insertRecord({
  projectId: P,
  collection: "leads",
  data: Object.fromEntries(PAYLOADS.map((p, i) => [`field${i}`, p])),
  pii: null,
  consent: null,
  source: "form:quote@1",
  idempotencyKey: "xss-lead",
  deleteAfter: null,
  jobs: [],
});

const itemId = "svc-water-heaters";
const SCREENS = [
  "/_enid/edit",
  "/_enid/edit/page?id=home",
  "/_enid/edit/page?id=faq",
  "/_enid/edit/section?page=home&id=hero",
  "/_enid/edit/section?page=home&id=services",
  `/_enid/edit/section?page=home&id=${itemId}`,
  "/_enid/edit/section?page=faq&id=xss-rich",
  "/_enid/edit/add?page=home&slot=main",
  "/_enid/edit/add?page=home&slot=main&component=marketing.hero%401",
  "/_enid/edit/add?page=home&parent=services&slot=items",
  "/_enid/edit/new-page",
  "/_enid/edit/theme",
  "/_enid/edit/publish",
  "/_enid/edit/leads?collection=leads",
  "/_enid/edit/confirm?action=remove&page=home&id=hero",
  "/_enid/edit/confirm?action=delete-page&page=faq",
  "/_enid/edit/confirm?action=discard",
];
/** Screens given a payload in the query string: it is never reflected. */
const REFLECT = `"><script>alert("enid-reflect")</script>`;
const REFLECTED = [
  `/_enid/edit/page?id=${encodeURIComponent(REFLECT)}`,
  `/_enid/edit/section?page=home&id=${encodeURIComponent(REFLECT)}`,
  `/_enid/edit/add?page=home&slot=main&component=${encodeURIComponent(REFLECT)}`,
  `/_enid/edit/add?page=home&slot=${encodeURIComponent(REFLECT)}`,
  `/_enid/edit/confirm?action=rollback&version=${encodeURIComponent(REFLECT)}`,
  `/_enid/edit/confirm?action=${encodeURIComponent(REFLECT)}`,
  `/_enid/edit/${encodeURIComponent(REFLECT)}`,
  `/_enid/edit/publish?done=${encodeURIComponent(REFLECT)}`,
  `/_enid/edit/leads?collection=${encodeURIComponent(REFLECT)}`,
];

await test("the XSS corpus: every screen renders every payload as text", async () => {
  const seen: Record<string, boolean> = {};
  for (const path of SCREENS) {
    const r = await get(path);
    const body = await r.text();
    assert.ok(r.status < 500, `${path}: ${r.status}`);
    assertInert(body, path);
    assert.ok(!body.includes(P0) && !body.includes(P1), `${path}: a payload appears unescaped`);
    seen[path] =
      body.includes("&lt;script&gt;alert(&quot;enid-xss-1&quot;)&lt;/script&gt;") || body.includes("&quot;&gt;&lt;img src=x onerror=");
  }
  // The payloads did reach the screens, as text.
  for (const path of [
    "/_enid/edit",
    "/_enid/edit/page?id=faq",
    "/_enid/edit/section?page=home&id=hero",
    "/_enid/edit/section?page=faq&id=xss-rich",
    "/_enid/edit/publish",
    "/_enid/edit/leads?collection=leads",
    "/_enid/edit/add?page=home&slot=main",
  ])
    assert.ok(seen[path], `${path} shows the payload as text`);
  for (const path of REFLECTED) {
    const body = await text(path);
    assertInert(body, path);
    assert.ok(!body.includes("enid-reflect"), `${path} reflects the query`);
  }
});

await test("the XSS corpus: a refused post shows the posted payload again, escaped, in its field", async () => {
  const r = await post("section-save", await heroForm({ headline: `${ALL}`.slice(0, 400) }));
  assert.equal(r.status, 400);
  const body = await r.text();
  assertInert(body, "refused section-save");
  assert.ok(body.includes("&lt;/textarea&gt;&lt;script&gt;") || body.includes("&quot;&gt;&lt;img"), "posted text shown escaped");
  const page = await post("page-new", { title: ALL.slice(0, 200), path: P0, template: "blank" });
  assert.equal(page.status, 400);
  assertInert(await page.text(), "refused page-new");
});

await test("the XSS corpus: payloads saved through the editor stay text on every screen", async () => {
  // Start from a clean draft, then save payloads through the forms themselves.
  assert.equal((await post("discard", {})).status, 303);
  const r = await post("page-new", { title: ALL.slice(0, 200), path: "/xss", template: "blank" });
  assert.equal(r.status, 303, await r.clone().text());
  const id = new URL(r.headers.get("location") as string, ORIGIN).searchParams.get("id") as string;
  const s = await post("section-save", await heroForm({ headline: P1, subhead: ALL.slice(0, 300) }));
  assert.equal(s.status, 303, await s.clone().text());
  for (const path of [
    "/_enid/edit",
    `/_enid/edit/page?id=${id}`,
    "/_enid/edit/section?page=home&id=hero",
    "/_enid/edit/publish",
    `/_enid/edit/confirm?action=delete-page&page=${id}`,
  ]) {
    const body = await text(path);
    assertInert(body, path);
    assert.ok(!body.includes(P0) && !body.includes(P1));
  }
  assert.equal((await post("discard", {})).status, 303);
});

/* ---------- headers ---------- */

await test("every response: a policy with no script, no framing, no caching; message pages too", async () => {
  const cases: [string, string | null, Record<string, string>][] = [
    ["/_enid/edit", "owner", {}],
    ["/_enid/edit/leads", "viewer", {}],
    ["/_enid/edit/nothing-here", "owner", {}],
    ["/_enid/edit", null, {}],
    ["/_enid/edit", null, { authorization: "Bearer x" }],
  ];
  for (const [path, who, headers] of cases) {
    const r = await get(path, who, headers);
    const csp = r.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/, path);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /form-action 'self'/);
    assert.ok(!/script-src/.test(csp), "no script source");
    assert.ok(!/unsafe-inline/.test(csp), "styles by nonce only");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assertInert(await r.text(), path);
  }
});

/* ---------- who may do what ---------- */

await test("who may open the editor: a signed-in person of any role; signed out, a token, or a bad nonce header is not trusted", async () => {
  for (const who of ["owner", "admin", "editor", "viewer", "owner-nostep"]) assert.equal((await get("/_enid/edit", who)).status, 200, who);
  assert.equal((await get("/_enid/edit", null)).status, 401);
  assert.equal((await get("/_enid/edit", "owner", { authorization: "Bearer agent-token" })).status, 403);
  assert.equal((await get("/_enid/edit", "nobody")).status, 401);
  const r = await get("/_enid/edit", "owner", { "x-nonce": `x' 'unsafe-inline` });
  assert.ok(!(r.headers.get("content-security-policy") ?? "").includes("unsafe-inline"), "a nonce header that is not a nonce is ignored");
});

await test("the matrix: edit a section", async () => {
  const want: Record<string, number> = { owner: 303, admin: 303, editor: 303, "owner-nostep": 303, viewer: 403 };
  for (const [who, status] of Object.entries(want)) {
    const r = await post("section-save", await heroForm({ headline: `Edited by ${who}` }), who);
    assert.equal(r.status, status, `${who}: ${r.status}`);
    if (status === 403) assert.match(await r.text(), /That was refused \(/);
  }
  assert.equal(
    (await post("section-save", await heroForm({ headline: "x" }), null)).status,
    403,
    "signed out, with no token cookie either",
  );
  const lapsed = await post("section-save", { ...(await heroForm({ headline: "x" })), draft: "none" }, null, {
    cookie: `__Host-enid-approvals=${TOKEN}`,
  });
  assert.equal(lapsed.status, 401, "a token cookie but no session: sign in");
  assert.equal(
    (await post("section-save", await heroForm({ headline: "x" }), "owner", { authorization: "Bearer agent-token" })).status,
    403,
    "a token",
  );
});

await test("the matrix: publish your own draft (owner, admin, editor); a viewer has none to publish", async () => {
  for (const who of ["editor", "admin", "owner"]) {
    // Each publishes their own draft, made against the version live now.
    await post("discard", {}, who);
    assert.equal((await post("section-save", await heroForm({ headline: `Published by ${who}` }), who)).status, 303, who);
    const r = await post("publish", {}, who);
    assert.equal(r.status, 303, `${who}: ${await r.clone().text()}`);
  }
  assert.equal((await post("publish", {}, "viewer")).status, 409);
});

await test("the matrix: roll back (owner, admin; not an editor or a viewer)", async () => {
  const history = await text("/_enid/edit/publish");
  const versions = [...history.matchAll(/action=rollback&amp;version=([^"&]+)/g)].map((m) => decodeURIComponent(m[1] as string));
  assert.ok(versions.length >= 2);
  const before = await live();
  for (const who of ["editor", "viewer"]) {
    const r = await post("rollback", { version: versions[0] as string }, who);
    assert.equal(r.status, 403, who);
    assert.match(await r.text(), /That was refused \(/);
    assert.equal(await live(), before);
  }
  assert.equal((await post("rollback", { version: versions[0] as string }, "admin")).status, 303);
  assert.equal(await live(), versions[0]);
  // Rolling back needs the rollback capability, not a recent sign-in.
  assert.equal((await post("rollback", { version: versions[0] as string }, "owner-nostep")).status, 303);
  assert.equal((await post("rollback", { version: before }, "owner")).status, 303);
  assert.equal(await live(), before);
});

await test("the matrix: delete a page is destructive: what decide() asks of each role", async () => {
  const results: Record<string, string> = {};
  for (const who of ["editor", "owner-nostep", "viewer"]) {
    await post("discard", {}, who);
    const r = await post("page-delete", { page: "glossary" }, who);
    results[who] = r.status === 303 ? (r.headers.get("location") ?? "") : `${r.status}`;
  }
  assert.match(results.editor as string, /done=waiting/, "an editor's delete waits for approval");
  assert.equal(results.viewer, "403");
  assert.match(results["owner-nostep"] as string, /done=saved/, "an owner may delete a page without a recent sign-in: it is below rung 3");
});

await test("the matrix: leads (owner, admin, editor read them; a viewer is refused)", async () => {
  for (const who of ["owner", "admin", "editor"]) assert.equal((await get("/_enid/edit/leads?collection=leads", who)).status, 200, who);
  assert.equal((await get("/_enid/edit/leads?collection=leads", "viewer")).status, 403);
});

await test("signed out goes to the AuthAdapter's sign-in URL", async () => {
  // No editor action is rung 3 or higher, so decide() asks no one here for step-up; a refusal for it
  // would carry this same URL (the refusal sentence reads auth.stepUpUrl).
  const stepUpApp = createEnidApp({
    projectId: "editor-stepup",
    storage: store,
    inline: false,
    initialGraph: () => starterGraph({ demo: true }),
    embeds: STARTER_EMBEDS,
    auth: { ...auth, authenticate: auth.authenticate, stepUpUrl: () => "/sign-in?again=1" },
  });
  await stepUpApp.ready;
  const r = await stepUpApp.GET(new Request(`${ORIGIN}/_enid/edit`, { headers: { cookie: cookie("owner") } }), params(["edit"]));
  assert.equal(r.status, 200);
  const anon = await stepUpApp.GET(new Request(`${ORIGIN}/_enid/edit`), params(["edit"]));
  assert.equal(anon.status, 303, "signed out goes to sign in");
  assert.equal(anon.headers.get("location"), "/sign-in?again=1");
});

/* ---------- CSRF, keys, sizes ---------- */

await test("CSRF: no token, a wrong token, another Origin, a cross-site fetch, or no browser signals are refused", async () => {
  const form = await heroForm({ headline: "csrf" });
  const draft = draftOf(await text("/_enid/edit"));
  const cases: [Record<string, string>, Record<string, string>][] = [
    [{ ...form, draft }, {}],
    [{ ...form, draft, csrf: "c".repeat(43) }, {}],
    [
      { ...form, draft, csrf: TOKEN },
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    ],
    [{ ...form, draft, csrf: TOKEN }, { "sec-fetch-site": "cross-site" }],
    [{ ...form, draft, csrf: TOKEN }, { origin: "https://evil.example" }],
  ];
  for (const [fields, headers] of cases) {
    const r = await post("section-save", {}, "owner", headers, new URLSearchParams(fields).toString());
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  const bare = await app.POST(
    new Request(`${ORIGIN}/_enid/edit/section-save`, {
      method: "POST",
      headers: { cookie: cookie("owner"), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...form, draft, csrf: TOKEN }).toString(),
    }),
    params(["edit", "section-save"]),
  );
  assert.equal(bare.status, 403, "no Origin and no Sec-Fetch-Site");
  assert.equal(draftOf(await text("/_enid/edit")), draft, "nothing was saved");
});

await test("strict keys, sizes, and content types on every post", async () => {
  const verbs: [string, Record<string, string>][] = [
    ["page-save", { page: "faq", title: "x", description: "", path: "/faq" }],
    ["page-new", { title: "x", path: "/x2", template: "blank" }],
    ["page-delete", { page: "terms" }],
    ["section-move", { page: "home", id: "how", dir: "up", back: "/_enid/edit/page?id=home" }],
    ["section-remove", { page: "home", id: "how" }],
    ["publish", {}],
    ["discard", {}],
    ["rollback", { version: "v" }],
    ["preview", {}],
    ["ask", { task: "x" }],
  ];
  for (const [verb, form] of verbs) {
    const r = await post(verb, { ...form, injected: "1" });
    assert.equal(r.status, 400, `${verb} with an unknown key`);
  }
  const big = await post("page-save", { page: "faq", title: "x".repeat(300 * 1024), description: "", path: "/faq" });
  assert.equal(big.status, 413);
  const json = await post("page-save", {}, "owner", { "content-type": "application/json" }, JSON.stringify({ page: "faq" }));
  assert.equal(json.status, 415);
  assert.equal((await post("no-such-verb", {})).status, 404);
  assert.equal((await post("page-save/extra", {})).status, 404);
});

await test("a back link is never taken from the request unless it is an editor screen", async () => {
  await post("discard", {});
  const r = await post("section-move", { page: "home", id: "how", dir: "up", back: "https://evil.example/" });
  assert.equal(r.status, 303);
  assert.match(r.headers.get("location") ?? "", /^\/_enid\/edit\/page\?id=home&done=/);
  const s = await post("section-move", { page: "home", id: "how", dir: "down", back: "//evil.example/_enid/edit/page?id=home" });
  assert.match(s.headers.get("location") ?? "", /^\/_enid\/edit\/page\?id=home&done=/);
  await post("discard", {});
});

await test("restart takes only the person's own conflicted editor change", async () => {
  const waiting = await store.createChangeSet({
    projectId: P,
    baseVersion: await live(),
    actor: { type: "user", id: "editor" },
    intent: "Site editor: someone else's",
    ops: [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "headline", value: "theirs" }],
    status: "approved",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: ["home"] },
    findings: [],
    tainted: false,
  });
  await post("discard", {});
  const r = await post("restart", { from: waiting });
  assert.equal(r.status, 404);
});

await test("the proxy leaves the editor's own policy in place, and sets the page policy everywhere else", async () => {
  const proxy = enidProxy({ embeds: STARTER_EMBEDS });
  for (const path of ["/_enid/edit", "/_enid/edit/page", "/_enid/edit/section"])
    assert.equal(proxy(new NextRequest(`http://localhost${path}`)).headers.get("content-security-policy"), null, path);
  for (const path of ["/", "/_enid/editor", "/_enid/edited", "/_enid/approvals", "/_enid/preview"])
    assert.match(
      proxy(new NextRequest(`http://localhost${path}`)).headers.get("content-security-policy") ?? "",
      /script-src 'nonce-/,
      path,
    );
  // What the editor sends in its place: no script at all.
  const r = await get("/_enid/edit");
  assert.match(r.headers.get("content-security-policy") ?? "", /^default-src 'none';/);
  assert.doesNotMatch(r.headers.get("content-security-policy") ?? "", /script-src/);
});

console.log(`\n${passed} passed`);
