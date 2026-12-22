/**
 * In a real browser (BUILD_PLAN M1-11), against `next start` of the test app:
 *
 * A1.5: every XSS corpus payload the platform accepts, rendered on /xss/<n>, executes no script.
 *   Executions are counted as dialogs (every payload calls alert). Content-Security-Policy
 *   violations count as failures too, since a violation means a vector reached the DOM and only
 *   the CSP stopped it. Handlers are provoked by dispatching events on every element.
 * A1.1 and A1.2: edit, publish, and see it live in under 10 s; roll back and see the old page in
 *   under 60 s, through the real /_enid handlers.
 * A2.5: a page on another origin cannot change the site with the victim's session, through any
 *   mutation route; the site's own page can, by echoing its per-session token.
 *
 * Run: next build test/app && node test/browser.test.mjs
 * Needs the browser once: npx playwright install chromium
 */
/* global window, document, Event, URLSearchParams -- used only inside page.evaluate callbacks, which run in the browser */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const { fetch, performance, setTimeout } = globalThis; // Node 24 web globals
const cwd = fileURLToPath(new URL("..", import.meta.url));
const port = 40000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${port}`;
// The checks in the browser leave this process's connections idle for about as long as Next.js keeps
// one (5 s); a request sent as it closes would be reset. So it keeps them for the whole run.
const server = spawn(
  "node_modules/.bin/next",
  ["start", "test/app", "-p", String(port), "-H", "127.0.0.1", "--keepAliveTimeout", "120000"],
  {
    cwd,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ENID_RESOURCE: base },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyFor = (name) => `browser-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const as = (who) => ({ "x-test-user": who });
const post = (path, body, headers = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

let browser;
let attacker;
try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/_enid/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (i > 100) throw new Error(`next start did not come up:\n${log}`);
    await sleep(200);
  }

  browser = await chromium.launch();
  const context = await browser.newContext();
  // Before any page script: record every CSP violation the page reports.
  await context.addInitScript(() => {
    window.__violations = [];
    document.addEventListener("securitypolicyviolation", (e) =>
      window.__violations.push(`${e.violatedDirective} ${e.blockedURI} ${e.sample ?? ""}`.trim()),
    );
  });
  const page = await context.newPage();
  const dialogs = [];
  page.on("dialog", async (d) => {
    dialogs.push(`${d.type()}: ${d.message()}`);
    await d.dismiss();
  });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));

  /** Loads a path and reports what ran: CSP violations and script vectors left in the DOM. */
  async function visit(path) {
    const res = await page.goto(base + path, { waitUntil: "load" });
    // embed@1 is click-to-load (A3.8): press every placeholder once React has hydrated it, so the
    // player frames its payloads make are in the DOM, and checked below like everything else.
    const placeholders = await page.locator(".enid-embed-play").count();
    if (placeholders) {
      await page.waitForFunction(
        () => [...document.querySelectorAll(".enid-embed-play")].every((b) => Object.keys(b).some((k) => k.startsWith("__reactProps"))),
        null,
        { timeout: 15_000 },
      );
      await page.evaluate(() => document.querySelectorAll(".enid-embed-play").forEach((b) => b.click()));
      await page.waitForFunction((n) => document.querySelectorAll(".enid-embed iframe").length === n, placeholders, { timeout: 15_000 });
    }
    // Provoke inline handlers a payload could have planted, without following any link.
    await page.evaluate(() => {
      const kinds = ["mouseover", "mouseenter", "focus", "focusin", "error", "load", "animationstart", "pointerover"];
      for (const el of document.querySelectorAll("body *")) {
        for (const kind of kinds) el.dispatchEvent(new Event(kind, { bubbles: false }));
      }
    });
    await sleep(50);
    const report = await page.evaluate(() => {
      const nonce = document.querySelector("script[nonce]")?.nonce;
      const found = [];
      for (const el of document.querySelectorAll("*")) {
        const name = el.tagName.toLowerCase();
        // embed@1 (M3-14) renders the only frame allowed: in its box, an allowed player, the fixed sandbox, these attributes.
        const embedFrame =
          name === "iframe" &&
          el.parentElement?.className === "enid-embed" &&
          ["https://www.youtube-nocookie.com/", "https://player.vimeo.com/"].some((h) => (el.getAttribute("src") ?? "").startsWith(h)) &&
          el.getAttribute("sandbox") === "allow-scripts allow-same-origin allow-presentation" &&
          el.getAttribute("loading") === "lazy" &&
          el.getAttribute("referrerpolicy") === "strict-origin-when-cross-origin" &&
          JSON.stringify(el.getAttributeNames().sort()) ===
            JSON.stringify(["allow", "allowfullscreen", "loading", "referrerpolicy", "sandbox", "src", "title"]);
        if (["iframe", "object", "embed", "frame", "base", "form"].includes(name) && !embedFrame) found.push(`element <${name}>`);
        if (name === "script" && el.nonce !== nonce) found.push("script without this response's nonce");
        for (const a of el.getAttributeNames()) {
          if (a.startsWith("on")) found.push(`${name}[${a}]`);
          if (["href", "src", "action", "formaction", "xlink:href"].includes(a)) {
            // eslint-disable-next-line no-control-regex -- browsers drop these in a URL scheme; strip them the same way
            const v = (el.getAttribute(a) ?? "").replace(/[\x00-\x20]/g, "").toLowerCase();
            if (/^(javascript|data|vbscript):/.test(v)) found.push(`${name}[${a}] = ${v.slice(0, 40)}`);
          }
        }
      }
      return {
        violations: window.__violations,
        vectors: found,
        instances: document.querySelectorAll('[class^="enid-"], [class*=" enid-"]').length,
        frames: document.querySelectorAll(".enid-embed iframe").length,
      };
    });
    return { status: res?.status(), ...report };
  }

  /* ---------------- A1.5: the XSS corpus in a real browser ---------------- */

  const baseline = await visit("/");
  assert.equal(baseline.status, 200);
  assert.deepEqual(baseline.violations, [], "the plain home page reports no CSP violations");

  // The detectors catch what they are meant to catch. Under the site's CSP a planted handler is
  // blocked and reported; without a CSP it runs and opens a dialog.
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<img src="/x.png" onerror="alert(1)">'));
  await page.waitForFunction(() => window.__violations.length > 0, null, { timeout: 5_000 });
  const planted = await page.evaluate(() => window.__violations);
  assert.ok(
    planted.some((v) => v.startsWith("script-src")),
    `the CSP reported the planted handler: ${planted.join(" | ")}`,
  );
  const bare = await browser.newPage(); // a document with no CSP
  const bareDialogs = [];
  bare.on("dialog", async (d) => {
    bareDialogs.push(`${d.type()}: ${d.message()}`);
    await d.dismiss();
  });
  await bare.setContent('<img src="data:," onerror="alert(1)">');
  for (let i = 0; i < 100 && bareDialogs.length === 0; i++) await sleep(20);
  await bare.close();
  assert.deepEqual(bareDialogs, ["alert: 1"], "an executed payload opens a dialog, and dialogs are counted");
  ok("the detectors catch a planted handler: a CSP violation under the site's policy, a dialog without one");

  let pages = 0;
  let instances = 0;
  let frames = 0;
  const failures = [];
  for (;;) {
    const r = await visit(`/xss/${pages}`);
    if (r.status === 404) break;
    assert.equal(r.status, 200, `/xss/${pages} renders`);
    if (r.violations.length) failures.push(`/xss/${pages} CSP: ${r.violations.join(" | ")}`);
    if (r.vectors.length) failures.push(`/xss/${pages} DOM: ${r.vectors.join(" | ")}`);
    instances += r.instances;
    frames += r.frames;
    pages++;
  }
  assert.ok(pages > 0 && instances > 200, `the corpus pages rendered (${pages} pages, ${instances} instances)`);
  assert.ok(frames > 0, "embed@1's player frames were loaded and checked, not only its placeholders");
  assert.deepEqual(dialogs, [], "no payload ran script");
  assert.deepEqual(failures, []);
  assert.deepEqual(pageErrors, [], "no page threw");
  ok(
    `A1.5: ${instances} hostile elements on ${pages} pages: 0 script executions, 0 CSP violations, 0 vectors in the DOM (${frames} player frames loaded by a click)`,
  );

  /* ---------------- A1.1 and A1.2: edit, publish, see it live; roll back ---------------- */

  const headline = () => page.locator("h1").first().textContent();
  /** Reloads until the home headline reads `text`; returns the milliseconds since `start`. */
  async function seeLive(text, start, limitMs) {
    for (;;) {
      await page.goto(`${base}/`, { waitUntil: "load" });
      if ((await headline()) === text) return performance.now() - start;
      if (performance.now() - start > limitMs) throw new Error(`"${text}" was not live within ${limitMs} ms; saw "${await headline()}"`);
      await sleep(100);
    }
  }

  await page.goto(`${base}/`);
  assert.equal(await headline(), "Welcome to Enid");

  const edit = (text, who) =>
    post("/_enid/api/actions/site.publish-headline", { input: { text } }, who ? { ...as(who), "idempotency-key": keyFor(who) } : {});
  assert.equal((await edit("Nope", "viewer")).status, 403, "a viewer may not edit");
  assert.equal((await edit("Nope")).status, 401, "anonymous may not edit");

  const editStart = performance.now();
  const published = await edit("Hello from the browser test", "editor");
  const publishBody = await published.json();
  assert.equal(published.status, 200, JSON.stringify(publishBody));
  assert.equal(publishBody.output.status, "published");
  const editMs = await seeLive("Hello from the browser test", editStart, 10_000);
  ok(`A1.1: an editor's edit is published and visible in the browser in ${editMs.toFixed(0)} ms (limit 10 s)`);

  const history = await fetch(`${base}/_enid/api/versions`, { headers: as("owner") });
  assert.equal(history.status, 200);
  const { versions } = await history.json();
  assert.equal(versions[0].id, publishBody.output.version, "newest first");
  assert.deepEqual(versions[0].liveIn, ["production"]);
  assert.equal(versions[0].intent, "Change the home headline");
  assert.ok(versions.some((v) => v.id === "v-published" && v.liveIn.length === 0));
  assert.equal((await fetch(`${base}/_enid/api/versions`)).status, 401, "history needs a session");

  const rollback = (who) => post("/_enid/api/rollback", { version: "v-published", env: "production" }, as(who));
  assert.equal((await rollback("editor")).status, 403, "an editor may not roll back");
  const rollbackStart = performance.now();
  const rolled = await rollback("owner");
  assert.equal(rolled.status, 200);
  const rolledBody = await rolled.json();
  assert.equal(rolledBody.from, publishBody.output.version);
  assert.equal(rolledBody.to, "v-published");
  const rollbackMs = await seeLive("Welcome to Enid", rollbackStart, 60_000);
  const after = await (await fetch(`${base}/_enid/api/versions`, { headers: as("owner") })).json();
  assert.deepEqual(after.versions.find((v) => v.id === "v-published")?.liveIn, ["production"]);
  ok(`A1.2: an owner rolls back and the old page is visible in the browser in ${rollbackMs.toFixed(0)} ms (limit 60 s)`);

  /* ---------------- A2.5: cross-site requests in a real browser ---------------- */

  // The victim is signed in. SameSite=None takes the first defence away, so the Origin and token
  // checks must hold on their own.
  const { hostname } = new URL(base);
  await context.addCookies([{ name: "test_user", value: "owner", domain: hostname, path: "/", sameSite: "None", secure: true }]);
  await page.goto(`${base}/`);
  const own = await page.evaluate(async () => {
    const token = document.cookie.match(/(?:^|; )__Host-enid-csrf=([^;]+)/)?.[1] ?? "";
    const res = await fetch("/_enid/api/freeze", {
      method: "POST",
      headers: { "content-type": "application/json", "x-enid-csrf": token },
      body: JSON.stringify({ frozen: true }),
    });
    return { status: res.status, body: await res.json(), token: token.length };
  });
  assert.equal(own.token, 43, "the proxy issued the per-session token to the browser");
  assert.equal(own.status, 200, `the site's own page may freeze with its session: ${JSON.stringify(own.body)}`);
  const unfreeze = await post("/_enid/api/freeze", { frozen: false }, as("owner"));
  assert.equal(unfreeze.status, 200);

  // An attacker's page on another site (localhost, against the site's 127.0.0.1) fires every
  // mutation route with the victim's cookies: as fetch, then as a form post.
  const attackerHtml = `<!doctype html><body><script>
    const target = ${JSON.stringify(base)};
    const routes = [
      ["/_enid/api/freeze", { frozen: true }],
      ["/_enid/api/rollback", { version: "v-draft", env: "production" }],
      ["/_enid/api/actions/site.publish-headline", { input: { text: "Pwned" } }],
      ["/_enid/api/actions/site.echo", { input: { message: "x" } }],
    ];
    window.done = Promise.all(routes.map(([path, body]) => fetch(target + path, {
      method: "POST", mode: "no-cors", credentials: "include",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify(body),
    }).catch(() => null)));
    const form = document.createElement("form");
    form.method = "POST"; form.action = target + "/_enid/api/freeze"; form.enctype = "text/plain";
    const field = document.createElement("input");
    field.name = '{"frozen":true,"x":"'; field.value = '"}';
    form.append(field); document.body.append(form);
    window.done.then(() => form.submit());
  </script></body>`;
  attacker = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(attackerHtml));
  await new Promise((r) => attacker.listen(0, "127.0.0.1", r));
  const evil = `http://localhost:${attacker.address().port}`;
  const refusals = [];
  page.on("response", (r) => {
    if (r.url().startsWith(`${base}/_enid/`) && r.request().method() === "POST") refusals.push(r.status());
  });
  await page.goto(`${evil}/`);
  await page.waitForURL(`${base}/_enid/api/freeze`, { timeout: 10_000 });
  await sleep(200);
  assert.ok(refusals.length >= 5 && refusals.every((s) => s === 403), `every cross-site POST was refused: ${refusals.join(", ")}`);
  assert.equal((await page.textContent("body")).includes("cross_site"), true, "the form post was refused as cross-site");
  const state = await (await fetch(`${base}/_enid/api/freeze`, { headers: as("viewer") })).json();
  assert.deepEqual(state, { frozen: false }, "the project is not frozen");
  await page.goto(`${base}/`);
  assert.equal(await headline(), "Welcome to Enid", "the headline is unchanged");
  ok(`A2.5: an attacker page fired ${refusals.length} cross-site POSTs with the victim's session; all refused, nothing changed`);

  /* ---------------- Track A2: two visitors, each with only their own records ---------------- */

  // Ann and Ben are signed-in visitors (Enid Auth customer accounts) in their own browsers. Each
  // adds a todo through the page's form, sees only their own on /todos, edits and archives it on
  // /todos/<id>, and cannot see, change or archive the other's, even by its URL.
  const visitorPage = async (name, sameSite = "Lax") => {
    const ctx = await browser.newContext();
    await ctx.addCookies([{ name: "test_visitor", value: name, domain: hostname, path: "/", sameSite, secure: sameSite === "None" }]);
    const p = await ctx.newPage();
    p.on("pageerror", (e) => pageErrors.push(String(e)));
    return { ctx, p };
  };
  const ann = await visitorPage("ann");
  const ben = await visitorPage("ben", "None");
  const addTodo = async (p, title) => {
    await p.goto(`${base}/todos`);
    await p.fill('.enid-record-form input[name="title"]', title);
    await p.click('.enid-record-form button[type="submit"]');
    await p.waitForURL(`${base}/todos`);
  };
  const benIds = async () => {
    await ben.p.goto(`${base}/todos`);
    return ben.p.$$eval(".enid-list-primary", (els) => els.map((e) => e.getAttribute("href")?.split("/").pop() ?? ""));
  };
  const titles = async (p) => {
    await p.goto(`${base}/todos`);
    return p.$$eval(".enid-list-primary", (els) => els.map((e) => e.textContent));
  };
  // Ann's form key, as her page rendered it: Ben will try it below.
  await ann.p.goto(`${base}/todos`);
  const annKey = await ann.p.getAttribute('.enid-record-form input[name="_key"]', "value");
  // A visitor's pages carry their records and session token: never stored by a cache.
  const pageCache = await ann.p.evaluate(async () => (await fetch("/todos")).headers.get("cache-control") ?? "");
  assert.match(pageCache, /private/, `visitor pages are private: ${pageCache}`);
  assert.match(pageCache, /no-store/, `visitor pages are not stored: ${pageCache}`);
  await ann.p.fill('.enid-record-form input[name="title"]', "Ann buys milk <b>now</b>");
  await ann.p.click('.enid-record-form button[type="submit"]');
  await ann.p.waitForURL(`${base}/todos`);
  await addTodo(ben.p, "Ben walks the dog");
  assert.deepEqual(await titles(ann.p), ["Ann buys milk <b>now</b>"], "Ann sees only hers, as text");
  assert.deepEqual(await titles(ben.p), ["Ben walks the dog"], "Ben sees only his");
  assert.equal(await ann.p.$(".enid-list-primary b"), null, "a record's text is never markup");

  // Ann opens hers (the param route), changes it, and sees the change.
  await ann.p.goto(`${base}/todos`);
  await ann.p.click(".enid-list-primary");
  await ann.p.waitForURL(/\/todos\/[0-9a-f-]{36}$/);
  const annUrl = ann.p.url();
  const annId = annUrl.split("/").pop();
  assert.equal(await ann.p.textContent(".enid-record-title"), "Ann buys milk <b>now</b>");
  await ann.p.fill('.enid-record-form input[name="title"]', "Ann buys oat milk");
  await ann.p.check('.enid-record-form input[name="done"]');
  await ann.p.click('.enid-record-form button[type="submit"]');
  await ann.p.waitForURL(annUrl);
  assert.equal(await ann.p.textContent(".enid-record-title"), "Ann buys oat milk");
  assert.match(await ann.p.textContent(".enid-record-fields"), /DoneYes/);

  // Ben opens Ann's URL: nothing of hers, no edit form, no archive button.
  await ben.p.goto(annUrl);
  assert.ok(await ben.p.$(".enid-record-missing"), "Ben is told it is not there");
  assert.equal(await ben.p.$(".enid-record-archive"), null);
  assert.equal(await ben.p.$('.enid-record-form input[name="title"]'), null);
  assert.doesNotMatch(await ben.p.content(), /oat milk/);
  // Ben posts to the records routes from the site's own page, with his own token: Ann's record does not change.
  const forged = await ben.p.evaluate(async (id) => {
    const csrf = document.cookie.match(/(?:^|; )__Host-enid-csrf=([^;]+)/)?.[1] ?? "";
    const post = (op, fields) =>
      fetch(`/_enid/records/${op}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf, ...fields }),
        redirect: "manual",
      }).then((r) => r.status);
    return [
      await post("archive", { collection: "todos", id, _return: "/todos" }),
      await post("update", { _form: "form:todo", id, title: "pwned", _return: "/todos" }),
      await post("archive", { collection: "todos", id, _return: "/todos", csrf: "x".repeat(43) }),
    ];
  }, annId);
  assert.deepEqual(forged, [404, 404, 403], "another visitor's record is not found; a wrong token is refused");
  assert.deepEqual(await titles(ann.p), ["Ann buys oat milk"], "Ann's record is unchanged");

  // Posts from a script with a visitor's cookies, this site's origin and their token.
  const jar = async (ctx) => (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  const tokenOf = async (ctx) => (await ctx.cookies()).find((c) => c.name === "__Host-enid-csrf")?.value ?? "";
  const recordPost = async (ctx, op, fields) =>
    fetch(`${base}/_enid/records/${op}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: base,
        "sec-fetch-site": "same-origin",
        ...(ctx ? { cookie: await jar(ctx) } : {}),
      },
      body: new URLSearchParams({ csrf: ctx ? await tokenOf(ctx) : "y".repeat(43), ...fields }),
    });
  // Ben reuses Ann's form key: he gets a record of his own; hers neither changes nor is found.
  assert.ok(annKey && annKey.length >= 16, "the form carries a key");
  const reused = await recordPost(ben.ctx, "create", { _form: "form:todo", _key: annKey, title: "Ben reuses a key", _return: "/todos" });
  assert.equal(reused.status, 303);
  assert.deepEqual(await titles(ben.p), ["Ben reuses a key", "Ben walks the dog"], "Ben's own new record");
  assert.deepEqual(await titles(ann.p), ["Ann buys oat milk"], "Ann's records are as they were");
  const reusedId = (await benIds())[0];
  // A return path off this site is not followed: it goes home instead.
  for (const evil of ["//evil.example/x", "https://evil.example/", "/\\evil.example"]) {
    const off = await recordPost(ben.ctx, "update", { _form: "form:todo", id: reusedId, title: "Ben reuses a key", _return: evil });
    assert.equal(off.status, 303, evil);
    assert.equal(off.headers.get("location"), "/", `not off-site: ${evil}`);
  }
  assert.equal((await recordPost(ben.ctx, "archive", { collection: "todos", id: reusedId, _return: "/todos" })).status, 303);
  assert.deepEqual(await titles(ben.p), ["Ben walks the dog"]);
  // Signed out: refused, whatever the token.
  const nobodyCtx = await browser.newContext();
  const nobodyPage = await nobodyCtx.newPage();
  await nobodyPage.goto(`${base}/todos`);
  const anonPost = await recordPost(nobodyCtx, "create", {
    _form: "form:todo",
    _key: "anonymous-key-00000",
    title: "x",
    _return: "/todos",
  });
  assert.equal(anonPost.status, 401, "a signed-out visitor stores nothing");
  await nobodyCtx.close();

  // From another site, with Ben's session (SameSite=None): refused before anything is read.
  const evilRecords = createServer((_req, res) =>
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><body><form method="POST" action="${base}/_enid/records/create">
      <input name="_form" value="form:todo"><input name="title" value="Planted"><input name="_key" value="planted-key-0000000000">
      </form><script>document.forms[0].submit()</script></body>`),
  );
  await new Promise((r) => evilRecords.listen(0, "127.0.0.1", r));
  await ben.p.goto(`http://localhost:${evilRecords.address().port}/`);
  await ben.p.waitForURL(`${base}/_enid/records/create`, { timeout: 10_000 });
  assert.match(await ben.p.textContent("body"), /another site/);
  evilRecords.close();
  assert.deepEqual(await titles(ben.p), ["Ben walks the dog"], "nothing was planted");

  // Ann archives hers: it leaves her list; Ben's is untouched.
  await ann.p.goto(annUrl);
  await ann.p.click(".enid-record-archive button");
  await ann.p.waitForURL(`${base}/todos`);
  assert.deepEqual(await titles(ann.p), []);
  assert.equal(await ann.p.textContent(".enid-list-empty"), "No todos yet.");
  assert.deepEqual(await titles(ben.p), ["Ben walks the dog"]);
  // Signed out: a notice to sign in, no records, no form.
  const nobody = await browser.newContext();
  const anon = await nobody.newPage();
  await anon.goto(`${base}/todos`);
  assert.match(await anon.textContent(".enid-list"), /Sign in to see your own/);
  assert.equal(await anon.$(".enid-record-form"), null);
  await nobody.close();
  await ann.ctx.close();
  await ben.ctx.close();
  ok("Track A2: two visitors each add, see, change and archive only their own records; forged and cross-site posts change nothing");

  /* M3-1: a theme change reviewed as a screenshot diff, through the CLI. */
  const minted = await (await post("/_enid/api/tokens", { scopes: ["graph.read", "pages.write"], label: "visual" }, as("owner"))).json();
  const bearer = { authorization: `Bearer ${minted.token}` };
  const proposed = await (
    await post(
      "/_enid/api/change-sets",
      {
        intent: "Warmer page background",
        ops: [{ op: "setField", nodeId: "theme", path: ["tokens", "color", "background"], value: "#fef3c7" }],
      },
      bearer,
    )
  ).json();
  assert.ok(proposed.id, JSON.stringify(proposed));
  assert.ok(
    proposed.findings.some((f) => f.code === "visual.review"),
    "a theme change asks for a visual review",
  );
  const out = mkdtempSync(join(tmpdir(), "enid-visual-"));
  const enid = (...args) =>
    spawnSync(process.execPath, [fileURLToPath(new URL("../../cli/bin/enid.mjs", import.meta.url)), ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ENID_URL: base, ENID_TOKEN: minted.token },
      timeout: 120_000,
    });
  const run = enid("preview", proposed.id, "--visual", "--paths", "/,/pricing", "--out", out, "--json");
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(
    report.pages.map((p) => p.path),
    ["/", "/pricing"],
  );
  for (const page of report.pages) {
    assert.ok(page.changed > 20, `${page.path}: a new background changes most of the page (${page.changed}%)`);
    assert.deepEqual(page.status, [200, 200]);
    for (const f of [page.before, page.after, page.diff])
      assert.ok(existsSync(f) && readFileSync(f).subarray(1, 4).toString() === "PNG", f);
  }
  assert.equal(
    enid("preview", proposed.id, "--visual", "--paths", "/", "--out", out, "--fail-over", "5").status,
    1,
    "--fail-over gates on it",
  );
  // The CLI runs outlast the server's keep-alive timeout, so a pooled connection may already be
  // closed by the server (undici UND_ERR_SOCKET); that is the transport, not the site. Retry once.
  const fetchFresh = async (url, init) => {
    try {
      return await fetch(url, init);
    } catch (e) {
      if (e?.cause?.code !== "UND_ERR_SOCKET") throw e;
      return fetch(url, init);
    }
  };
  const refused = await fetchFresh(`${base}/_enid/preview?version=${report.version}&path=/`, {
    headers: { authorization: "Bearer enid_not-a-real-token-at-all-000000000000000000" },
    redirect: "manual",
  });
  assert.equal(refused.status, 401, "a bad token opens no preview");
  rmSync(out, { recursive: true, force: true });
  ok(
    `enid preview --visual: a theme change set, every page shot live and at the preview and diffed (${report.pages.map((p) => `${p.path} ${p.changed}%`).join(", ")})`,
  );

  assert.deepEqual(dialogs, []);
  assert.deepEqual(pageErrors, []);
} finally {
  await browser?.close();
  attacker?.close();
  server.kill("SIGTERM");
  rmSync(new URL("app/.next", import.meta.url), { recursive: true, force: true });
}

console.log(`\n${passed} checks passed`);
