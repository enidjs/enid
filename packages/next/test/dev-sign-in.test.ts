/**
 * Development sign-in (/_enid/dev-sign-in; security: auth). It exists only in development, with
 * createEnidApp's own devAuth: a 404 in production, with the host's own sign-in, outside
 * development mode, and when development mode is turned off after the app started. The page has no
 * script; its posts need the page's form token and this site's Origin; only a listed user may be
 * chosen; where it sends you next is a path on this site only. The sign-in screens link to it.
 * Run: ENID_DEV=1 tsx test/dev-sign-in.test.ts
 */
import assert from "node:assert/strict";
import { memoryIdentityStore } from "@enidjs/auth";
import { devAuth, devStore } from "@enidjs/server";
import { starterGraph, STARTER_EMBEDS } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";
import { safeNext } from "../src/dev-sign-in";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

assert.equal(process.env.ENID_DEV, "1", "run with ENID_DEV=1 (pnpm test sets it)");
const ORIGIN = "http://localhost:3000";
const TOKEN = "t".repeat(43);
type App = ReturnType<typeof createEnidApp>;
const params = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });

const P = "devsignin";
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

const get = (a: App, path: string, cookie?: string) =>
  a.GET(
    new Request(`${ORIGIN}${path}`, { headers: cookie ? { cookie } : {} }),
    params(new URL(`${ORIGIN}${path}`).pathname.slice("/_enid/".length)),
  );
/** A form post as a browser on this site sends it; a header set to null is left out. */
const post = (a: App, form: Record<string, string> | string, headers: Record<string, string | null> = {}) => {
  const all: Record<string, string | null> = {
    cookie: `__Host-enid-approvals=${TOKEN}`,
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    "content-type": "application/x-www-form-urlencoded",
    ...headers,
  };
  return a.POST(
    new Request(`${ORIGIN}/_enid/dev-sign-in`, {
      method: "POST",
      headers: Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => e[1] !== null)),
      body: typeof form === "string" ? form : new URLSearchParams(form).toString(),
    }),
    params("dev-sign-in"),
  );
};
const signsIn = (r: Response) => /enid_dev_user=[^;]/.test(r.headers.get("set-cookie") ?? "");

await test("the page lists owner, editor, and viewer as buttons of one form post, with no script", async () => {
  const r = await get(app, "/_enid/dev-sign-in");
  assert.equal(r.status, 200);
  const csp = r.headers.get("content-security-policy") ?? "";
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /form-action 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /script-src/, "no script source is allowed");
  assert.equal(r.headers.get("cache-control"), "no-store");
  const body = await r.text();
  assert.doesNotMatch(body, /<script/i, "no inline script");
  assert.match(body, /<form method="post" action="\/_enid\/dev-sign-in">/);
  for (const id of ["owner", "editor", "viewer"]) assert.match(body, new RegExp(`name="user" value="${id}"`), id);
  assert.match(body, /Not signed in/);
  assert.match(body, /<h1>Who do you want to be on this test site\?<\/h1>/);
  assert.match(body, /value="owner" class="main"[\s\S]*value="editor"[\s\S]*value="viewer"/, "the owner first, as the main choice");
  const [first = "", technical = ""] = body.split("<details>");
  assert.match(first, /Anyone who can open this page can become the owner/, "the warning is in plain sight");
  assert.ok(!first.includes("ENID_DEV") && technical.includes("ENID_DEV=1") && technical.includes("ENID_DEV_HOSTS"));
  // The page's form token: a new HttpOnly __Host- cookie, echoed in a hidden field.
  const set = r.headers.get("set-cookie") ?? "";
  const token = /__Host-enid-approvals=([A-Za-z0-9_-]{43});/.exec(set)?.[1];
  assert.ok(token, set);
  assert.match(set, /HttpOnly/);
  assert.match(body, new RegExp(`name="csrf" value="${token}"`));
});

await test("choosing a user sets the enid_dev_user cookie (HttpOnly, Lax), which devAuth signs in", async () => {
  const r = await post(app, { csrf: TOKEN, user: "owner" });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/_enid/dev-sign-in");
  assert.equal(r.headers.get("set-cookie"), "enid_dev_user=owner; Path=/; HttpOnly; SameSite=Lax");
  const page = await (await get(app, "/_enid/dev-sign-in", "enid_dev_user=owner")).text();
  assert.match(page, /Signed in as owner/);
  assert.match(page, /name="signout" value="1"/);
  // The cookie it set is the one devAuth reads: the editor opens for that person.
  assert.equal((await get(app, "/_enid/edit", `enid_dev_user=owner; __Host-enid-approvals=${TOKEN}`)).status, 200);
});

await test("next sends you back to a path on this site, and only there", async () => {
  const back = await post(app, { csrf: TOKEN, user: "editor", next: "/_enid/edit?page=home" });
  assert.equal(back.status, 303);
  assert.equal(back.headers.get("location"), "/_enid/edit?page=home");
  for (const next of ["//evil.example/x", "https://evil.example", "/\\evil.example", "javascript:alert(1)", "edit", "/\tx", " /x"]) {
    const r = await post(app, { csrf: TOKEN, user: "owner", next });
    assert.equal(r.status, 400, next);
    assert.ok(!signsIn(r), `no sign-in for next=${next}`);
    assert.equal(r.headers.get("location"), null);
  }
  assert.equal(safeNext("/a/../b?x=1"), "/b?x=1");
  assert.equal(safeNext("/%2F%2Fevil.example"), "/%2F%2Fevil.example", "an encoded slash stays a path on this site");
  // A next on the page is kept only when it is such a path, and it is text, never markup.
  const evil = await (await get(app, `/_enid/dev-sign-in?next=${encodeURIComponent("//evil.example")}`)).text();
  assert.doesNotMatch(evil, /name="next"/);
  assert.doesNotMatch(evil, /evil\.example/);
  const quoted = await (await get(app, `/_enid/dev-sign-in?next=${encodeURIComponent('/x"><script>alert(1)</script>')}`)).text();
  assert.doesNotMatch(quoted, /<script/i);
  assert.match(quoted, /name="next" value="\/x%22%3E%3Cscript%3Ealert\(1\)%3C\/script%3E"/);
});

await test("a post without the page's token, or from another site, signs nobody in", async () => {
  const cases: [string, Record<string, string>, Record<string, string | null>][] = [
    ["no token", { user: "owner" }, {}],
    ["wrong token", { csrf: "u".repeat(43), user: "owner" }, {}],
    ["no token cookie", { csrf: TOKEN, user: "owner" }, { cookie: null }],
    ["another origin", { csrf: TOKEN, user: "owner" }, { origin: "https://evil.example" }],
    ["cross-site", { csrf: TOKEN, user: "owner" }, { "sec-fetch-site": "cross-site" }],
    ["no browser signals", { csrf: TOKEN, user: "owner" }, { origin: null, "sec-fetch-site": null }],
  ];
  for (const [name, form, headers] of cases) {
    const r = await post(app, form, headers);
    assert.equal(r.status, 403, name);
    assert.ok(!signsIn(r), `${name}: no sign-in`);
    assert.doesNotMatch(await r.text(), /<script/i);
  }
});

await test("only a listed user, and only the form's own fields, once each", async () => {
  for (const form of [
    { csrf: TOKEN, user: "admin" },
    { csrf: TOKEN, user: "mallory" },
    { csrf: TOKEN, user: "" },
    { csrf: TOKEN },
    { csrf: TOKEN, user: "owner", role: "owner" },
    `csrf=${TOKEN}&user=viewer&user=owner`,
    { csrf: TOKEN, signout: "1", user: "owner" },
    { csrf: TOKEN, signout: "yes" },
  ]) {
    const r = await post(app, form);
    assert.equal(r.status, 400, JSON.stringify(form));
    assert.ok(!signsIn(r), JSON.stringify(form));
  }
  const big = await post(app, { csrf: TOKEN, user: "owner", next: `/${"x".repeat(9000)}` });
  assert.equal(big.status, 413);
  assert.ok(!signsIn(big));
});

await test("signing out clears the cookie", async () => {
  const r = await post(app, { csrf: TOKEN, signout: "1" }, { cookie: `enid_dev_user=owner; __Host-enid-approvals=${TOKEN}` });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("set-cookie"), "enid_dev_user=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
});

await test("the sign-in screens point to it: the editor and approvals link, an unsigned preview link goes through it", async () => {
  const editor = await get(app, "/_enid/edit");
  assert.equal(editor.status, 401);
  assert.match(await editor.text(), /href="\/_enid\/dev-sign-in\?next=%2F_enid%2Fedit"/);
  const approvals = await get(app, "/_enid/approvals");
  assert.equal(approvals.status, 401);
  assert.match(await approvals.text(), /href="\/_enid\/dev-sign-in\?next=%2F_enid%2Fapprovals"/);
  const link = `/_enid/preview?version=${base}&path=%2F`;
  const preview = await get(app, link);
  assert.equal(preview.status, 303);
  assert.equal(preview.headers.get("location"), `/_enid/dev-sign-in?next=${encodeURIComponent(link)}`);
  // A signed-in viewer is still refused, as before, and told where to switch.
  const viewer = await get(app, link, "enid_dev_user=viewer");
  assert.equal(viewer.status, 403);
  assert.match(((await viewer.json()) as { error: string }).error, /\/_enid\/dev-sign-in\?next=/);
});

await test("development mode turned off after start: a 404, and the screens no longer point to it", async () => {
  const saved = process.env.ENID_DEV;
  delete process.env.ENID_DEV;
  try {
    assert.equal((await get(app, "/_enid/dev-sign-in")).status, 404);
    const r = await post(app, { csrf: TOKEN, user: "owner" });
    assert.equal(r.status, 404);
    assert.ok(!signsIn(r));
    assert.doesNotMatch(await (await get(app, "/_enid/approvals")).text(), /dev-sign-in/);
    assert.doesNotMatch(await (await get(app, "/_enid/edit")).text(), /dev-sign-in/);
    assert.equal((await get(app, `/_enid/preview?version=${base}&path=%2F`)).status, 403, "refused as before: no redirect");
  } finally {
    process.env.ENID_DEV = saved;
  }
});

await test("on any address but this machine, nothing of development answers: no page, no sign-in, no owner, no token", async () => {
  const at = (host: string, forwarded?: string) => ({ host, ...(forwarded ? { "x-forwarded-host": forwarded } : {}) });
  const call = (path: string, headers: Record<string, string>, body?: string) => {
    const init = { headers: { cookie: `enid_dev_user=owner; __Host-enid-approvals=${TOKEN}; __Host-enid-csrf=${TOKEN}`, ...headers } };
    const to = params(new URL(`${ORIGIN}${path}`).pathname.slice("/_enid/".length));
    return body === undefined
      ? app.GET(new Request(`${ORIGIN}${path}`, init), to)
      : app.POST(new Request(`${ORIGIN}${path}`, { ...init, method: "POST", body }), to);
  };
  const mint = (headers: Record<string, string>) =>
    call(
      "/_enid/api/tokens",
      {
        "content-type": "application/json",
        "x-enid-csrf": TOKEN,
        origin: `http://${headers["x-forwarded-host"] ?? headers.host}`,
        ...headers,
      },
      JSON.stringify({ scopes: ["graph.read", "publish"], label: "t" }),
    );
  for (const where of [
    at("evil.example"),
    at("192.168.1.20:3000"),
    at("evil.example", "localhost:3000"),
    at("localhost:3000", "evil.example"),
  ]) {
    const name = JSON.stringify(where);
    const page = await call("/_enid/dev-sign-in", where);
    assert.equal(page.status, 403, name);
    const text = await page.text();
    assert.match(text, /ENID_DEV_HOSTS/, "it says how to allow the address");
    assert.doesNotMatch(text, /name="user"/, name);
    const origin = `http://${"x-forwarded-host" in where ? where["x-forwarded-host"] : where.host}`;
    const posted = await post(app, { csrf: TOKEN, user: "owner" }, { ...where, origin });
    assert.equal(posted.status, 403, name);
    assert.ok(!signsIn(posted), name);
    assert.equal((await mint(where)).status, 401, `${name}: no token`);
    for (const path of ["/_enid/edit", "/_enid/approvals"]) assert.equal((await call(path, where)).status, 401, `${name}: ${path}`);
    assert.notEqual((await call(`/_enid/preview?version=${base}&path=%2F`, where)).status, 307, `${name}: no preview`);
    assert.equal((await call("/_enid/health", where)).status, 200, "the site itself still answers");
  }
  for (const where of [at("localhost:3000"), at("127.0.0.1:3000"), at("[::1]:3000"), at("site.localhost:3000", "site.localhost:3000")]) {
    assert.equal((await call("/_enid/dev-sign-in", where)).status, 200, where.host);
    assert.equal((await call("/_enid/edit", where)).status, 200, where.host);
    assert.equal((await mint(where)).status, 201, where.host);
  }
  process.env.ENID_DEV_HOSTS = "192.168.1.20";
  try {
    assert.equal((await call("/_enid/dev-sign-in", at("192.168.1.20:3000"))).status, 200, "allowed by name");
    assert.equal((await mint(at("192.168.1.20:3000"))).status, 201);
    assert.equal((await call("/_enid/dev-sign-in", at("evil.example"))).status, 403);
  } finally {
    delete process.env.ENID_DEV_HOSTS;
  }
});

const offEverywhere = async (a: App, name: string) => {
  const g = await get(a, "/_enid/dev-sign-in");
  assert.equal(g.status, 404, `${name}: GET`);
  assert.ok(!signsIn(g), name);
  const p = await post(a, { csrf: TOKEN, user: "owner" });
  assert.equal(p.status, 404, `${name}: POST`);
  assert.ok(!signsIn(p), name);
};
const ownAuth = () => devAuth({ users: [{ id: "owner", role: "owner" }] });

await test("a host with its own sign-in has no development sign-in, even in development", async () => {
  const own = createEnidApp({ projectId: "own", storage: await devStore(), inline: false, auth: ownAuth() });
  await own.ready;
  await offEverywhere(own, "the host's own auth");
});

await test("not development mode (no ENID_DEV): a 404", async () => {
  const saved = { ...process.env };
  delete process.env.ENID_DEV;
  try {
    const staging = createEnidApp({ projectId: "staging", storage: await devStore(), inline: false, auth: ownAuth() });
    await staging.ready;
    await offEverywhere(staging, "not development");
  } finally {
    process.env = saved;
  }
});

await test("production, even with ENID_DEV=1: a 404 for both methods", async () => {
  // The dev store refuses production: made before NODE_ENV is set, as a stand-in for PostgreSQL.
  const identity = memoryIdentityStore();
  const storage = Object.assign(await devStore(), { identity: () => identity });
  const storage2 = await devStore();
  const saved = { ...process.env };
  Object.assign(process.env, {
    NODE_ENV: "production",
    ENID_DEV: "1",
    ENID_OWNER_SECRET: "p".repeat(40),
    ENID_RESOURCE: ORIGIN,
    ENID_TRUSTED_PROXIES: "1",
  });
  try {
    const prod = createEnidApp({ projectId: "prod", storage, inline: false });
    await prod.ready;
    await offEverywhere(prod, "production with Enid Auth");
    assert.doesNotMatch(await (await get(prod, "/_enid/approvals")).text(), /dev-sign-in/);
    const hosted = createEnidApp({
      projectId: "prod2",
      storage: storage2,
      inline: false,
      auth: { authenticate: async () => null, policyContext: async () => null },
    });
    await hosted.ready;
    await offEverywhere(hosted, "production with the host's sign-in");
  } finally {
    process.env = saved;
  }
});

console.log(`\n${passed} dev sign-in tests passed`);
