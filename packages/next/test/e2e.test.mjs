/**
 * End to end through Next.js (BUILD_PLAN M1-6): build the test app first, then this starts it
 * with `next start` and checks pages, the CSP nonce, headers, the /_enid handlers, and preview.
 * Also A3.4 (an agent's section type, live after approval, no build) and T-25 (the public lists).
 * Run: next build test/app && node test/e2e.test.mjs
 */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { fetch, setTimeout, URLSearchParams } = globalThis; // Node 24 web globals
const cwd = fileURLToPath(new URL("..", import.meta.url));
const port = 40000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${port}`;
// Through the package manager's bin shim, the way an app runs `next`.
const server = spawn("node_modules/.bin/next", ["start", "test/app", "-p", String(port), "-H", "127.0.0.1"], {
  cwd,
  // A provider key is set (M4-1), so every page, form, and ask below runs with the gateway built; nothing here may call it.
  env: {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: "1",
    ENID_RESOURCE: base,
    ENID_ANTHROPIC_API_KEY: "sk-ant-e2e-not-a-real-key-0123456789",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const get = (path, headers = {}) => fetch(base + path, { headers, redirect: "manual" });
const nonceOf = (res) => /'nonce-([A-Za-z0-9+/=]+)'/.exec(res.headers.get("content-security-policy") ?? "")?.[1];

try {
  for (let i = 0; ; i++) {
    try {
      if ((await get("/_enid/health")).ok) break;
    } catch {
      /* not up yet */
    }
    if (i > 100) throw new Error(`next start did not come up:\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }

  const home = await get("/");
  const html = await home.text();
  assert.equal(home.status, 200);
  assert.match(
    html,
    /<section class="enid-box"><h1 class="enid-text">Welcome to Enid<\/h1><img src="https:\/\/cdn\.example\.com\/hero\.jpg" alt="Hero"/,
  );
  assert.match(html, /<title>Home \| Enid Test<\/title>/);
  assert.match(html, /<meta name="description" content="The Enid test site"\/>/);
  assert.match(html, /<span class="enid-badge">Built from components\/<\/span>/, "a component from components/ renders");
  ok("the catch-all page renders the published version's page tree and metadata, including a component from components/");

  const nonce = nonceOf(home);
  assert.ok(nonce, "the response carries a Content-Security-Policy with a nonce");
  assert.match(home.headers.get("content-security-policy") ?? "", /img-src 'self' https:\/\/cdn\.example\.com/);
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  assert.ok(scripts.length > 0, "Next.js emitted scripts");
  for (const s of scripts) assert.ok(s.includes(`nonce="${nonce}"`), `script without this response's nonce: ${s.slice(0, 80)}`);
  assert.notEqual(nonceOf(await get("/")), nonce, "each response gets a fresh nonce");
  ok(`every Next.js script carries the response's nonce (${scripts.length} scripts), and each response gets a new one`);

  assert.equal(home.headers.get("x-content-type-options"), "nosniff");
  assert.equal(home.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(home.headers.get("x-frame-options"), "DENY");
  assert.equal(home.headers.get("x-powered-by"), null);
  ok("security headers are set and X-Powered-By is not");

  assert.match(await (await get("/pricing")).text(), /<strong>&lt;b&gt;Plans&lt;\/b&gt;<\/strong>/);
  const slash = await get("/pricing/");
  assert.equal(slash.status, 308);
  assert.equal(slash.headers.get("location"), "/pricing");
  assert.equal((await get("/does-not-exist")).status, 404);
  ok("a second page renders rich text as text; a trailing slash redirects; an unknown path is a 404");

  assert.match(
    await (await get("/about")).text(),
    /<div class="enid-box enid-padding-md enid-background-muted"><h2 class="enid-text">Who we are<\/h2><p class="enid-text">A small team\.<\/p><\/div>/,
  );
  ok("a composite from the published version renders as its tree: bindings, defaults, and the page's children in its outlet");

  const health = await get("/_enid/health");
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.equal(health.headers.get("x-robots-tag"), "noindex");
  assert.equal((await get("/_enid/nope")).status, 404);
  ok("handlers are mounted under /_enid, uncached and noindex");

  // Theme tokens (M3-1): the page links the stylesheet of the version it rendered.
  const link = /<link rel="stylesheet" href="(\/_enid\/theme\.css\?v=v-published)"/.exec(html);
  assert.ok(link, "the page links the theme stylesheet for its version");
  // As a browser asks for it: a compressed body without its Content-Encoding header (Next drops a
  // route handler's) would arrive as bytes, not CSS, and fail the match below.
  const sheet = await get(link[1], { "accept-encoding": "gzip, br" });
  assert.equal(sheet.status, 200);
  assert.match(sheet.headers.get("content-type") ?? "", /^text\/css/);
  assert.equal(sheet.headers.get("cache-control"), "public, max-age=31536000, immutable", "a version's stylesheet never changes");
  const css = await sheet.text();
  assert.match(css, /^:root\{[^}]*--enid-color-accent:#047857;/, "the published theme's tokens");
  assert.match(css, /\.enid-box\.enid-padding-md\{/, "and the primitives' rules");
  const unpublished = await get("/_enid/theme.css?v=v-draft");
  assert.match(await unpublished.text(), /--enid-color-accent:#047857;/, "?v= never selects an unpublished version");
  assert.equal(unpublished.headers.get("cache-control"), "public, max-age=60");
  ok("the theme stylesheet: linked per version, served from /_enid/theme.css, immutable per version, never an unpublished one");

  // Bundled fonts: served by this site at /_enid/fonts/, the URLs its stylesheet names, and nothing else.
  assert.doesNotMatch(css, /@font-face/, "a theme with system fonts declares no font file");
  assert.match(home.headers.get("content-security-policy") ?? "", /font-src 'self'(;|$)/);
  const owner = { "x-test-user": "owner" };
  const opened = await get("/_enid/preview?version=v-marketing&path=/marketing", owner);
  const previewing = {
    ...owner,
    cookie: opened.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  };
  const marketingSheet = await (await get("/_enid/theme.css", previewing)).text();
  const fontUrls = [...marketingSheet.matchAll(/url\((fonts\/[a-z0-9.-]+\.woff2\?v=[0-9a-f]{16})\)/g)].map((m) => `/_enid/${m[1]}`);
  assert.equal(fontUrls.length, 5, marketingSheet.slice(0, 600));
  for (const url of fontUrls) {
    const font = await get(url);
    assert.equal(font.status, 200, url);
    assert.equal(font.headers.get("content-type"), "font/woff2");
    assert.equal(font.headers.get("cache-control"), "public, max-age=31536000, immutable", "a hashed font URL never changes");
    assert.equal(font.headers.get("x-content-type-options"), "nosniff");
    assert.equal(
      Buffer.from(await font.arrayBuffer())
        .subarray(0, 4)
        .toString("latin1"),
      "wOF2",
    );
  }
  assert.equal((await get("/_enid/fonts/open-runde-400.woff2")).headers.get("cache-control"), "public, max-age=3600");
  for (const bad of [
    "/_enid/fonts/nope.woff2",
    "/_enid/fonts/%2e%2e%2ftheme.css",
    "/_enid/fonts/..%2ftheme.css",
    "/_enid/fonts/toString",
    "/_enid/fonts/__proto__",
  ])
    assert.equal((await get(bad)).status, 404, bad);
  ok("bundled fonts: same origin under font-src 'self', woff2, immutable per hash; any other name is 404");

  /* Forms (M3-2): a two-step form, as a browser without JavaScript posts it. */
  const contactPage = await (await get("/contact")).text();
  const formTag = /<form [^>]*class="enid-form-body"[^>]*>/.exec(contactPage)?.[0] ?? "";
  assert.match(formTag, /action="\/_enid\/forms\/form%3Acontact"/);
  assert.match(formTag, /method="post"/);
  assert.match(contactPage, /<input [^>]*name="_v"[^>]*value="v-published"/);
  assert.match(contactPage, /name="_hp"/, "the honeypot");
  assert.match(/<select [^>]*name="kind"[^>]*>/.exec(contactPage)?.[0] ?? "", /required=""/);
  const formKey = /<input [^>]*name="_key"[^>]*value="([A-Za-z0-9_-]{16,64})"/.exec(contactPage)?.[1];
  assert.ok(formKey, "a key for one submission");
  const postForm = (fields, headers = {}, id = "form%3Acontact") =>
    fetch(`${base}/_enid/forms/${id}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: base, "sec-fetch-site": "same-origin", ...headers },
      body: new URLSearchParams(fields),
    });
  const step1 = await postForm({
    _v: "v-published",
    _key: formKey,
    _step: "about",
    _return: "/contact",
    _action: "next",
    kind: "question",
  });
  assert.equal(step1.status, 303, await step1.clone().text());
  assert.equal(step1.headers.get("location"), "/contact#enid-form-form%3Acontact");
  const draftSet = step1.headers.getSetCookie().find((c) => c.startsWith("enid_form_"));
  assert.ok(draftSet, "a draft cookie");
  assert.match(draftSet, /HttpOnly/i);
  assert.match(draftSet, /SameSite=lax/i);
  const visitor = { cookie: draftSet.split(";")[0] };
  const second = await (await get("/contact", visitor)).text();
  assert.match(second, /Step 2/);
  assert.match(second, /About you/, "a question skips the budget step");
  assert.match(second, /You may reply to me about this message\./, "the last step asks for consent");
  const filled = { _step: "you", _return: "/contact", _action: "next", _final: "1", name: "Ada", email: "ada@example.com" };
  assert.equal((await postForm(filled, visitor)).status, 303);
  assert.match(await (await get("/contact", visitor)).text(), /Tick the box to agree before sending\./);
  assert.equal((await postForm({ ...filled, _consent: "on" }, visitor)).status, 303);
  assert.match(await (await get("/contact", visitor)).text(), /Thanks, we got your message\./);
  assert.equal(
    (await postForm({ kind: "quote" }, { origin: "https://evil.example", "sec-fetch-site": "cross-site", ...visitor })).status,
    403,
  );
  assert.equal(
    (await postForm({ kind: "quote" }, { origin: "https://evil.example", ...visitor })).status,
    403,
    "old browser, foreign Origin",
  );
  assert.equal((await postForm({ kind: "quote" }, { "content-type": "application/json" })).status, 415);
  assert.equal((await postForm({ kind: "quote" }, {}, "form%3Anope")).status, 404);
  ok("forms: a two-step form posts without JavaScript, branches, keeps a draft by cookie, asks for consent, and refuses cross-site posts");

  /* M3-7: metadata, canonical URLs, structured data, the sitemap, and robots.txt. */
  const roof = await (await get("/services/roofing")).text();
  assert.match(roof, /<title>Roof repair \| Enid Test<\/title>/, "the title through the site's template");
  assert.match(roof, new RegExp(`<link rel="canonical" href="${base}/services/roofing"/>`));
  assert.match(roof, /<meta property="og:title" content="Roof repair \| Enid Test"\/>/);
  assert.match(roof, /<meta property="og:site_name" content="Enid Test"\/>/);
  assert.match(roof, /<meta name="description" content="Roof repair in Austin\."\/>/);
  const blocks = [...roof.matchAll(/<script type="application\/ld\+json" nonce="[^"]+">([^<]*)<\/script>/g)].map((m) => JSON.parse(m[1]));
  assert.deepEqual(
    blocks.map((b) => b["@type"]),
    ["WebSite", "LocalBusiness", "WebPage", "BreadcrumbList", "Service"],
    "every block carries the nonce and parses",
  );
  assert.equal(blocks[4].name, "Roof </script><script>alert(1)</script>", "the hostile name is kept as data");
  assert.doesNotMatch(roof, /<script>alert\(1\)/, "and never becomes markup");
  assert.deepEqual(
    blocks[3].itemListElement.map((i) => i.name),
    ["Home", "Roof repair"],
    "breadcrumbs from the pages above that exist",
  );
  const sitemap = await (await get("/sitemap.xml")).text();
  assert.match(sitemap, new RegExp(`<loc>${base}/services/roofing</loc>`));
  assert.match(sitemap, new RegExp(`<loc>${base}/</loc>`));
  assert.doesNotMatch(sitemap, /\/rates<|\/old-loan<|_enid/, "no noindex pages, redirects, or handlers");
  const robotsTxt = await (await get("/robots.txt")).text();
  assert.match(robotsTxt, /Disallow: \/_enid\//);
  assert.match(robotsTxt, new RegExp(`Sitemap: ${base}/sitemap.xml`));
  ok("M3-7: titles through the template, canonical and Open Graph tags, escaped JSON-LD with the nonce, the sitemap, and robots.txt");

  /* M3-6 (T-31): an upload is re-made and stored, and served only once a published version has its asset node. */
  const sameSite = (who) => ({ "x-test-user": who, origin: base, "sec-fetch-site": "same-origin", "x-enid-csrf": "1" });
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const upload = (who, body) =>
    fetch(`${base}/_enid/api/uploads`, { method: "POST", headers: { ...sameSite(who), "content-type": "image/png" }, body });
  assert.equal((await upload("viewer", PNG)).status, 403, "a viewer may not upload");
  const svg = await upload("editor", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'));
  assert.equal(svg.status, 415);
  assert.match((await svg.json()).error, /SVG, HTML, or XML/);
  const up = await upload("editor", PNG);
  assert.equal(up.status, 201, await up.clone().text());
  const file = await up.json();
  assert.match(file.url, /^\/_enid\/assets\/[0-9a-f]{64}\.png$/);
  assert.equal((await get(file.url)).status, 404, "stored is not published");
  const propose = async (ops) =>
    fetch(`${base}/_enid/api/change-sets`, {
      method: "POST",
      headers: { ...sameSite("owner"), "content-type": "application/json" },
      body: JSON.stringify({ intent: "photo", ops }),
    });
  const photoPage = (src) => [
    {
      op: "createNode",
      nodeId: "photo",
      type: "page",
      data: { title: "Photo", slots: { main: [{ id: "img", component: "image@1", props: { src, alt: "A dot" } }] } },
    },
    { op: "createNode", nodeId: "route:/photo", type: "route", data: { page: "photo" } },
  ];
  const unknown = await propose(photoPage(`/_enid/assets/${"0".repeat(64)}.png`));
  assert.equal(unknown.status, 422);
  assert.equal((await unknown.json()).findings[0].code, "asset.unknown", "a page cannot link to a file the version does not have");
  const cs = await (await propose([file.asset, ...photoPage(file.url)])).json();
  assert.equal(cs.status, "approved", JSON.stringify(cs));
  const pub = await fetch(`${base}/_enid/api/change-sets/${cs.id}/publish`, {
    method: "POST",
    headers: { ...sameSite("owner"), "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(pub.status, 200, await pub.clone().text());
  const served = await get(file.url);
  assert.equal(served.status, 200);
  assert.deepEqual(
    ["content-type", "x-content-type-options", "content-security-policy", "cross-origin-resource-policy", "cache-control"].map((h) =>
      served.headers.get(h),
    ),
    ["image/png", "nosniff", "default-src 'none'; sandbox", "same-site", "public, max-age=31536000, immutable"],
  );
  assert.ok(
    Buffer.from(await served.arrayBuffer())
      .subarray(0, 8)
      .equals(PNG.subarray(0, 8)),
  );
  assert.match(await (await get("/photo")).text(), new RegExp(`<img [^>]*src="${file.url}"`));
  assert.equal((await get(file.url.replace(".png", ".jpg"))).status, 404, "the wrong extension is not served");
  // Back to the seeded version for the checks below; the file is no longer in the published version.
  const back = await fetch(`${base}/_enid/api/rollback`, {
    method: "POST",
    headers: { ...sameSite("owner"), "content-type": "application/json" },
    body: JSON.stringify({ version: "v-published", env: "production" }),
  });
  assert.equal(back.status, 200, await back.clone().text());
  assert.equal((await get(file.url)).status, 404, "after a rollback without its asset node, the file is not served");
  ok("M3-6: uploads are re-made, refused when scripted, and served only once a published version has their asset node");

  /* M3-6 (T-32): redirects go only to this site or an allowed host, checked again on every request. */
  const old = await fetch(`${base}/old-loan`, { redirect: "manual" });
  assert.deepEqual([old.status, old.headers.get("location")], [308, "/loan"]);
  const shop = await fetch(`${base}/shop`, { redirect: "manual" });
  assert.deepEqual([shop.status, shop.headers.get("location")], [307, "https://shop.example.com/cart"]);
  const evil = await fetch(`${base}/evil`, { redirect: "manual" });
  assert.equal(evil.status, 404, "a target this deployment does not allow is never followed, even if it is in the graph");
  assert.equal(evil.headers.get("location"), null);
  ok("M3-6: redirect nodes send visitors to this site (308) or an allowed host (307), and a disallowed target is a 404");

  /* M3-5: fact@1 shows approved facts only; a combination page that asks for noindex gets it. */
  const ratesHtml = await (await get("/rates")).text();
  assert.match(ratesHtml, /<p class="enid-text enid-fact">Rates start at 5\.99% APR for qualified borrowers\.<\/p>/);
  assert.doesNotMatch(ratesHtml, /Zero percent forever/, "a draft fact never reaches the page");
  assert.match(ratesHtml, /<meta name="robots" content="noindex, follow"\/>/);
  assert.doesNotMatch(await (await get("/loan")).text(), /name="robots"/, "other pages are indexed");
  ok("M3-5: fact@1 renders approved facts as text and nothing else; a thin combination page is noindex but followed");

  const reviews = await get("/reviews");
  const reviewsHtml = await reviews.text();
  assert.equal(reviews.status, 200, "a page whose testimonial's record is gone still renders");
  assert.match(
    reviewsHtml,
    /<figure class="enid-testimonial"><blockquote class="enid-testimonial-quote"><p class="enid-text">They fixed our heater the same day\.<\/p><\/blockquote><figcaption class="enid-testimonial-name">Maria G\., Austin<\/figcaption><\/figure>/,
  );
  assert.equal((reviewsHtml.match(/enid-testimonial"/g) ?? []).length, 1, "only the consented testimonial shows");
  assert.ok(!reviewsHtml.includes("This must never be shown"), "a record without consent to publish is never shown");
  const reviewsMd = await (await get("/reviews.md")).text();
  assert.ok(!reviewsMd.includes("They fixed our heater"), "the front door reads only the graph, never a record's words");
  ok("M3-14: testimonial@1 shows a consented record's words as text, and nothing for a record without consent or one that is gone");

  /* M3-4: a calculator computes on the server from the query string; no JavaScript. */
  const loanPage = await (await get("/loan")).text();
  assert.match(loanPage, /<form [^>]*action="\/loan#enid-calc-tool:loan" method="get"/, "a plain GET form to this page");
  assert.match(loanPage, /name="tool:loan\.amount"[^>]*value="250000"/);
  assert.match(loanPage, /Monthly payment<\/span><strong class="enid-calc-value">\$1,580\.17</, "the defaults compute at once");
  assert.doesNotMatch(loanPage, /Monthly rate/, "hidden steps are not shown");
  const q = (o) => "/loan?" + new URLSearchParams(Object.entries(o).map(([k, v]) => [`tool:loan.${k}`, v]));
  assert.match(await (await get(q({ amount: "200,000", rate: "6.5", years: "15" }))).text(), /\$1,742\.21</);
  const badLoan = await (await get(q({ amount: "<script>alert(1)</script>", rate: "6.5", years: "30" }))).text();
  assert.match(badLoan, /Enter a number, like 1250 or 1,250\.50\./);
  assert.doesNotMatch(badLoan, /<script>alert/, "what the visitor typed comes back escaped");
  assert.doesNotMatch(badLoan, /enid-calc-value/, "no result while an input is wrong");
  assert.match(await (await get(q({ amount: "500", rate: "6.5", years: "30" }))).text(), /Enter 1,000 or more\./);
  ok("M3-4: a calculator computes on the server from a plain GET form: defaults at once, results for the query, errors for bad input");

  /* M3-3: the submission is stored with its personal fields sealed and its delivery job, delivered after the response. */
  assert.equal((await get("/_enid/api/records?collection=leads")).status, 401, "records need a session");
  assert.equal((await get("/_enid/api/records?collection=leads", { "x-test-user": "viewer" })).status, 403, "a viewer may not read leads");
  const listed = await (await get("/_enid/api/records?collection=leads", { "x-test-user": "editor" })).json();
  const ada = listed.records.find((r) => r.fields.email === "ada@example.com");
  assert.ok(ada, JSON.stringify(listed));
  assert.deepEqual([ada.fields.name, ada.fields.kind, ada.personal], ["Ada", "question", "opened"]);
  let sent = false;
  for (let i = 0; i < 50 && !sent; i++) {
    const { jobs } = await (await get("/_enid/api/outbox", { "x-test-user": "editor" })).json();
    sent = jobs.some((j) => j.recordId === ada.id && j.kind === "lead.notify" && j.status === "sent");
    if (!sent) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(sent, "the delivery job ran after the response");
  assert.equal((await get("/_enid/api/outbox?status=lost", { "x-test-user": "editor" })).status, 400);
  const retry = await fetch(`${base}/_enid/api/outbox/00000000-0000-4000-8000-000000000000/retry`, {
    method: "POST",
    headers: { "x-test-user": "editor", origin: base, "sec-fetch-site": "same-origin", "x-enid-csrf": "1" },
  });
  assert.equal(retry.status, 409, await retry.clone().text());
  ok("M3-3: a submission is stored sealed with its delivery job, delivered after the response, and readable with leads.read only");

  const operatorPost = (path, body, user) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-user": user,
        origin: base,
        "sec-fetch-site": "same-origin",
        "x-enid-csrf": "1",
      },
      body: JSON.stringify(body),
    });
  assert.equal((await get("/_enid/api/budgets")).status, 401, "budgets need a session");
  const viewed = await get("/_enid/api/budgets", { "x-test-user": "viewer" });
  assert.equal(viewed.status, 200);
  assert.ok(Array.isArray((await viewed.json()).limits));
  const monthly = { scope: "project", period: "month", limitUsd: 20 };
  assert.equal((await operatorPost("/_enid/api/budgets", monthly, "editor")).status, 403, "an editor may not set a budget");
  assert.notEqual((await operatorPost("/_enid/api/budgets", monthly, "owner-stale")).status, 200, "an owner must have signed in recently");
  assert.equal((await operatorPost("/_enid/api/budgets", { ...monthly, limitUsd: -5 }, "owner")).status, 400);
  assert.equal((await operatorPost("/_enid/api/budgets", { ...monthly, extra: 1 }, "owner")).status, 400);
  const setLimit = await operatorPost("/_enid/api/budgets", monthly, "owner");
  assert.equal(setLimit.status, 200, await setLimit.clone().text());
  const afterSet = await setLimit.json();
  assert.ok(afterSet.limits.some((l) => l.scope === "project" && l.period === "month" && l.limitUsd === 20 && l.setBy === "user:olive"));
  assert.ok(afterSet.periods.some((p) => p.scope === "project" && p.period === "month" && p.limitUsd === 20));
  const runs = await get("/_enid/api/runs?status=waiting_approval", { "x-test-user": "viewer" });
  assert.equal(runs.status, 200);
  assert.ok(Array.isArray((await runs.json()).runs));
  assert.equal((await get("/_enid/api/runs?status=lost", { "x-test-user": "viewer" })).status, 400);
  assert.equal((await operatorPost("/_enid/api/runs/00000000-0000-4000-8000-000000000000/approve", {}, "owner")).status, 409);
  assert.equal((await operatorPost("/_enid/api/runs/not-a-run/cancel", {}, "owner")).status, 400);
  assert.equal((await operatorPost("/_enid/api/runs/00000000-0000-4000-8000-000000000000/approve", {}, "editor")).status, 403);
  ok(
    "M3-10: budgets are read by anyone signed in and set only by an owner with step-up; runs are listed and decided over the operator API",
  );

  const call = (key) =>
    fetch(`${base}/_enid/api/actions/site.echo`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ input: { message: "hi" } }),
    });
  const first = await call("e2e-key-0000-0001");
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { output: { echoed: "hi" } });
  assert.equal((await call("e2e-key-0000-0001")).headers.get("idempotent-replayed"), "true");
  assert.equal((await call("short")).status, 400);
  ok("POST /_enid/api/actions/<id> runs an action through the shared runner, with idempotent replay");
  const greeted = await fetch(`${base}/_enid/api/actions/site.greet`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "e2e-greet-0000-0001" },
    body: JSON.stringify({ input: { name: "Ada" } }),
  });
  assert.deepEqual(await greeted.json(), { output: { greeting: "Hello, Ada." } });
  ok("an action from actions/ runs through the same runner, exposed as it declares");

  const who = { "x-test-user": "editor" };
  assert.equal((await get("/_enid/preview?version=v-draft&path=/")).status, 403, "preview is denied without a session");
  assert.equal((await get("/_enid/preview?version=v-draft&path=/", { "x-test-user": "viewer" })).status, 403, "a viewer may not preview");
  assert.equal((await get("/_enid/preview?version=v-nope&path=/", who)).status, 404);
  assert.equal((await get("/_enid/preview?version=v-draft&path=//evil.example", who)).status, 400);
  const enable = await get("/_enid/preview?version=v-draft&path=/", who);
  assert.equal(enable.status, 307);
  assert.equal(enable.headers.get("location"), "/");
  const setCookies = enable.headers.getSetCookie();
  const cookies = setCookies.map((c) => c.split(";")[0]);
  // Sealed for this site and this previewer (N2), never a plain version id.
  assert.ok(
    cookies.some((c) => /^enid_preview_version=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(c)),
    JSON.stringify(cookies),
  );
  assert.ok(cookies.some((c) => c.startsWith("__prerender_bypass=")));
  assert.match(setCookies.find((c) => c.startsWith("enid_preview_version")) ?? "", /Max-Age=28800;.*HttpOnly; SameSite=Lax/i);
  ok(
    "preview needs an owner, admin, or editor (via the AuthAdapter), a known version, and a same-site path; it sets draft mode and the version cookie",
  );

  // The preview is the session's: the same session must make each request.
  const jar = { cookie: cookies.join("; "), ...who };
  const draft = await (await get("/", jar)).text();
  assert.match(draft, /Draft headline/);
  assert.match(draft, /<meta name="robots" content="noindex, nofollow"\/>/);
  assert.match(draft, /This is a preview\./, "a person's preview says so, at the page's own address");
  assert.match(draft, /href="\/_enid\/preview\/exit"/, "and how to leave it");
  assert.equal((await get("/pricing", jar)).status, 404, "the draft version has no pricing page: one version per request");
  const publicPage = await (await get("/")).text();
  assert.match(publicPage, /Welcome to Enid/, "visitors without the cookies still see the published version");
  assert.doesNotMatch(publicPage, /This is a preview\./, "and no preview bar");
  const draftSheet = await get("/_enid/theme.css?v=v-draft", jar);
  assert.match(await draftSheet.text(), /--enid-color-accent:#b91c1c;/, "in preview the stylesheet is the draft's theme");
  assert.equal(draftSheet.headers.get("cache-control"), "private, no-store");

  /* N2: draft mode's bypass cookie is the same on every site of one build; it opens nothing alone. */
  const bypass = cookies.find((c) => c.startsWith("__prerender_bypass="));
  const sealed = cookies.find((c) => c.startsWith("enid_preview_version="));
  const published = async (headers, why) => assert.match(await (await get("/", headers)).text(), /Welcome to Enid/, why);
  await published({ cookie: cookies.join("; ") }, "the cookies copied to a browser without the session that opened the preview");
  await published({ cookie: cookies.join("; "), "x-test-user": "owner" }, "another person's session, even an owner's");
  await published({ cookie: `${bypass}; enid_preview_version=v-draft`, ...who }, "a forged plain version id");
  const [payload, mac] = sealed.slice("enid_preview_version=".length).split(".");
  const flipped = `${payload.slice(0, -1)}${payload.endsWith("A") ? "B" : "A"}.${mac}`;
  await published({ cookie: `${bypass}; enid_preview_version=${flipped}`, ...who }, "a changed byte");
  // Another site on the same build (the other project here, served by the same next start): its
  // preview cookie, with this build's bypass cookie, shows nothing here.
  const otherVersion = (await (await get("/other-enid/api/versions", { "x-test-user": "owner" })).json()).versions[0].id;
  const otherEnable = await get(`/other-enid/preview?version=${otherVersion}&path=/`, who);
  assert.equal(otherEnable.status, 307, await otherEnable.clone().text());
  const otherCookies = otherEnable.headers.getSetCookie().map((c) => c.split(";")[0]);
  assert.ok(otherCookies.includes(bypass), "one build: the other site's bypass cookie is the same as this site's");
  const otherSealed = otherCookies.find((c) => c.startsWith("enid_preview_version="));
  await published({ cookie: `${bypass}; ${otherSealed}`, ...who }, "the other site's preview cookie");
  // Where a response can set cookies, a preview that no longer holds is cleared.
  const staleSheet = await get("/_enid/theme.css", { cookie: `${bypass}; ${otherSealed}`, ...who });
  assert.doesNotMatch(await staleSheet.text(), /#b91c1c/);
  assert.ok(
    staleSheet.headers.getSetCookie().some((c) => /^enid_preview_version=;/.test(c)),
    `a stale preview cookie is cleared: ${JSON.stringify(staleSheet.headers.getSetCookie())}`,
  );
  // ... never in a response a shared cache may keep: anyone can send a junk cookie, and a cached
  // Set-Cookie would end real previews.
  assert.equal(staleSheet.headers.get("cache-control"), "private, no-store");
  const publishedVersion = /\/_enid\/theme\.css\?v=([^"&]+)/.exec(await (await get("/")).text())?.[1];
  assert.ok(publishedVersion, "the page links the published version's stylesheet");
  const junk = await get(`/_enid/theme.css?v=${publishedVersion}`, { cookie: "enid_preview_version=junk" });
  assert.equal(junk.headers.get("cache-control"), "private, no-store", "a junk preview cookie, no bypass cookie");
  assert.match((await get(`/_enid/theme.css?v=${publishedVersion}`)).headers.get("cache-control") ?? "", /^public/);
  // A Host header that cannot make a URL does not break the page, with a preview cookie or without.
  const withHost = (host, cookie) =>
    new Promise((resolve, reject) => {
      const r = httpRequest({ host: "127.0.0.1", port, path: "/", headers: { host, ...(cookie ? { cookie, ...who } : {}) } }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      r.on("error", reject);
      r.end();
    });
  for (const cookie of [undefined, cookies.join("; ")]) {
    const odd = await withHost(`x@127.0.0.1:${port}`, cookie);
    assert.equal(odd.status, 200, `Host x@..., ${cookie ? "with" : "without"} a preview cookie`);
    assert.match(odd.body, /Welcome to Enid/);
  }
  ok(
    "N2: a preview needs this site's sealed cookie and the session that opened it; a copy, a forgery, or another site's cookie shows the published site",
  );

  const exit = await get("/_enid/preview/exit", jar);
  assert.equal(exit.status, 307);
  const cleared = exit.headers.getSetCookie();
  assert.ok(
    cleared.some((c) => /^enid_preview_version=;/.test(c) && /max-age=0|expires=thu, 01 jan 1970/i.test(c)),
    `the preview cookie is cleared: ${JSON.stringify(cleared)}`,
  );
  ok("in preview the whole request reads the draft version, noindex; others still see the published one; exit clears it");

  /* Drift (M2-6, A2.6): v-drift uses carousel@1, which this deployment does not provide. */
  assert.equal((await get("/_enid/api/check")).status, 401, "check needs a session");
  const live = await get("/_enid/api/check", { "x-test-user": "viewer" });
  assert.equal(live.status, 200);
  const liveBody = await live.json();
  assert.deepEqual([liveBody.version, liveBody.ok, liveBody.findings], ["v-published", true, []]);
  assert.ok(liveBody.host.components.includes("text@1"), "the host manifest lists the registered components");
  assert.ok(liveBody.host.components.includes("test.badge@1"), "including those from components/");
  assert.ok(liveBody.host.actions.includes("site.greet"), "and the actions from actions/");
  assert.deepEqual(liveBody.host.agents, ["greeter@1.0.0"], "and the agents declared in agents/");
  const drift = await (await get("/_enid/api/check?version=v-drift", { "x-test-user": "viewer" })).json();
  assert.equal(drift.ok, false);
  assert.deepEqual(
    drift.findings.map((f) => [f.nodeId, f.instanceId, f.code]),
    [
      ["agent:old", undefined, "agent.unknown"],
      ["home", "c", "component.unknown"],
    ],
  );
  assert.equal((await get("/_enid/api/check?version=v-nope", { "x-test-user": "viewer" })).status, 404);
  assert.equal((await get("/_enid/api/check?version=", { "x-test-user": "viewer" })).status, 400);
  const driftPreview = await get("/_enid/preview?version=v-drift&path=/", who);
  assert.equal(driftPreview.status, 409, "preview refuses a version that does not validate here");
  assert.deepEqual(
    (await driftPreview.json()).findings.map((f) => f.code),
    ["agent.unknown", "component.unknown"],
  );
  const driftRollback = await fetch(`${base}/_enid/api/rollback`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": "owner" },
    body: JSON.stringify({ version: "v-drift", env: "production" }),
  });
  assert.equal(driftRollback.status, 409);
  assert.equal((await driftRollback.json()).code, "version.drift");
  assert.match(await (await get("/")).text(), /Welcome to Enid/, "production still serves the published version");
  ok("A2.6: a version referencing a missing component fails the check, preview, and rollback; it is never rendered");

  /* Session security (M2-5, A2.5): the proxy issues the per-session token; mutations check it. */
  const issued = home.headers.getSetCookie().find((c) => c.startsWith("__Host-enid-csrf="));
  assert.ok(issued, "a page response sets the per-session token");
  assert.match(issued, /^__Host-enid-csrf=[A-Za-z0-9_-]{43}; Path=\/; Secure; SameSite=strict$/i);
  const csrf = issued.split(";")[0].split("=")[1];
  const again = await get("/", { cookie: `__Host-enid-csrf=${csrf}` });
  assert.ok(!again.headers.getSetCookie().some((c) => c.startsWith("__Host-enid-csrf=")), "an existing token is kept");

  const mutations = [
    ["/_enid/api/owner/token", { scopes: ["graph.read"] }],
    ["/_enid/api/actions/site.echo", { input: { message: "hi" } }],
    ["/_enid/api/actions/site.publish-headline", { input: { text: "Pwned" } }],
    ["/_enid/api/rollback", { version: "v-draft", env: "production" }],
    ["/_enid/api/freeze", { frozen: true }],
    ["/_enid/api/outbox/00000000-0000-4000-8000-000000000000/retry", {}],
    ["/_enid/api/budgets", { scope: "project", period: "month", limitUsd: 999 }],
    ["/_enid/api/runs/00000000-0000-4000-8000-000000000000/approve", {}],
    ["/_enid/api/checks/run", {}],
    ["/_enid/api/uploads", {}],
    ["/_enid/not-a-route", {}],
  ];
  const send = (path, body, headers) =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `csrf-${Math.random().toString(36).slice(2)}-key`, ...headers },
      body: JSON.stringify(body),
    });
  const session = `test_user=owner; __Host-enid-csrf=${csrf}`;
  const attacks = {
    "cross-site form or fetch": { cookie: session, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    "old browser, foreign Origin": { cookie: session, origin: "https://evil.example" },
    "sibling subdomain": { cookie: session, origin: "https://blog.127.0.0.1.example", "sec-fetch-site": "same-site" },
    "no Origin": { cookie: session },
    "same origin, no token": { cookie: "test_user=owner", origin: base, "sec-fetch-site": "same-origin" },
    "same origin, wrong token": { cookie: session, origin: base, "sec-fetch-site": "same-origin", "x-enid-csrf": "A".repeat(43) },
  };
  for (const [path, body] of mutations) {
    for (const [name, headers] of Object.entries(attacks)) {
      const res = await send(path, body, headers);
      assert.equal(res.status, 403, `${name} -> POST ${path}`);
      assert.match((await res.json()).reason, /^(cross_site|origin_mismatch|origin_missing|csrf_token)$/);
    }
  }
  assert.match(await (await get("/")).text(), /Welcome to Enid/, "no attack changed the site");
  assert.deepEqual(await (await get("/_enid/api/freeze", { "x-test-user": "viewer" })).json(), { frozen: false });
  const fromOurPage = { cookie: session, origin: base, "sec-fetch-site": "same-origin", "x-enid-csrf": csrf };
  const echoed = await send("/_enid/api/actions/site.echo", { input: { message: "ok" } }, fromOurPage);
  assert.equal(echoed.status, 200, `the site's own page, with the token echoed, gets through: ${await echoed.clone().text()}`);
  ok(
    `A2.5: ${mutations.length * Object.keys(attacks).length} cross-site requests on every mutation route are refused; the site's own page passes`,
  );

  /* Freeze (M2-5, A2.7 for the API) and the step-up hook. */
  const as = (who) => ({ "x-test-user": who });
  assert.equal((await send("/_enid/api/freeze", { frozen: true }, as("editor"))).status, 403, "an editor may not freeze");
  assert.equal((await send("/_enid/api/freeze", { frozen: true, extra: 1 }, as("owner"))).status, 400, "unknown keys are refused");
  const frozen = await send("/_enid/api/freeze", { frozen: true }, as("owner-stale"));
  assert.deepEqual(await frozen.json(), { frozen: true, changed: true }, "freezing needs no step-up");
  const edit = await send("/_enid/api/actions/site.publish-headline", { input: { text: "While frozen" } }, as("editor"));
  assert.equal(edit.status, 403);
  assert.equal((await edit.json()).reason, "project_frozen");
  const frozenRollback = await send("/_enid/api/rollback", { version: "v-draft", env: "production" }, as("owner"));
  assert.equal(frozenRollback.status, 403);
  assert.equal((await frozenRollback.json()).reason, "project_frozen");
  assert.deepEqual(await (await get("/_enid/api/freeze", as("viewer"))).json(), { frozen: true });
  assert.match(await (await get("/")).text(), /Welcome to Enid/, "the site still serves while frozen");
  const stale = await send("/_enid/api/freeze", { frozen: false }, as("owner-stale"));
  assert.equal(stale.status, 403);
  const staleBody = await stale.json();
  assert.equal(staleBody.reason, "step_up_required");
  assert.equal(staleBody.stepUp, "/sign-in?step-up=1", "the refusal says where to re-authenticate");
  assert.deepEqual(await (await send("/_enid/api/freeze", { frozen: false }, as("owner"))).json(), { frozen: false, changed: true });
  assert.equal((await send("/_enid/api/actions/site.publish-headline", { input: { text: "Welcome to Enid" } }, as("editor"))).status, 200);
  ok(
    "A2.7: a frozen project refuses edits and rollback through the API while it keeps serving; unfreezing needs step-up and says where to get it",
  );

  /* Operator tokens and MCP (M2-4, A2.4, T-07). */
  const bearer = (token) => ({ authorization: `Bearer ${token}` });
  const mint = await send("/_enid/api/tokens", { scopes: ["graph.read", "policy.manage"], label: "e2e", ttlSeconds: 600 }, as("owner"));
  assert.equal(mint.status, 201);
  const minted = await mint.json();
  assert.match(minted.token, /^enid_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([minted.scopes, minted.audience, minted.projectId], [["graph.read", "policy.manage"], base, "test-site"]);
  const tok = bearer(minted.token);
  assert.equal(
    (await send("/_enid/api/tokens", { scopes: ["pages.write"] }, as("viewer"))).status,
    403,
    "a viewer cannot delegate a write",
  );
  assert.equal((await send("/_enid/api/tokens", { scopes: ["graph.read"], audience: "x" }, as("owner"))).status, 400, "strict input");
  assert.equal((await send("/_enid/api/tokens", { scopes: ["graph.read"] }, tok)).status, 403, "a token cannot mint a token");
  const mine = await (await get("/_enid/api/tokens", as("owner"))).json();
  assert.ok(mine.tokens.some((t) => t.id === minted.id) && !JSON.stringify(mine).includes(minted.token), "listed without the token");

  assert.equal((await get("/_enid/api/versions", tok)).status, 200, "a token works on the operator API");
  assert.deepEqual(await (await get("/_enid/api/freeze", tok)).json(), { frozen: false });
  const badToken = await get("/_enid/api/versions", bearer("enid_" + "A".repeat(43)));
  assert.equal(badToken.status, 401);
  const challenge = badToken.headers.get("www-authenticate") ?? "";
  assert.match(challenge, /^Bearer /);
  assert.match(challenge, new RegExp(`resource_metadata="${base}/.well-known/oauth-protected-resource/_enid/mcp"`));
  assert.match(challenge, /error="invalid_token"/);
  assert.equal((await get(`/_enid/api/versions?access_token=${minted.token}`)).status, 401, "never read from the URL");
  const echoWithBadToken = await send("/_enid/api/actions/site.echo", { input: { message: "x" } }, bearer("nope"));
  assert.equal(echoWithBadToken.status, 401, "a bad token is refused, never downgraded to anonymous");
  assert.equal((await send("/_enid/api/rollback", { version: "v-draft" }, tok)).status, 403, "the token has no rollback scope");

  // A2.4: a token for one project is refused by another project on the same deployment.
  const other = await get("/other-enid/api/versions", tok);
  assert.equal(other.status, 401);
  assert.match(other.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
  assert.match((await other.json()).error, /another project/);
  const otherMint = await (await send("/other-enid/api/tokens", { scopes: ["graph.read"] }, as("owner"))).json();
  assert.equal((await get("/_enid/api/versions", bearer(otherMint.token))).status, 401, "and the other way round");
  assert.equal((await get("/other-enid/api/versions", bearer(otherMint.token))).status, 200);
  ok("operator tokens: minted by a session within its grants, used as Bearer, refused when bad, from a URL, or on another project");

  // N2: a preview opened with a token (enid preview --visual) lasts while the token does.
  // Opening a preview with a token needs pages.write, as a session's does (audit 4): graph.read alone opens nothing.
  const readOnly = await (await send("/_enid/api/tokens", { scopes: ["graph.read"], ttlSeconds: 600 }, as("editor"))).json();
  assert.equal((await get("/_enid/preview?version=v-draft&path=/", bearer(readOnly.token))).status, 403, "a graph.read token");
  const previewToken = await (
    await send("/_enid/api/tokens", { scopes: ["graph.read", "pages.write"], ttlSeconds: 600 }, as("editor"))
  ).json();
  const byToken = await get("/_enid/preview?version=v-draft&path=/", bearer(previewToken.token));
  assert.equal(byToken.status, 307, await byToken.clone().text());
  const tokenJar = {
    cookie: byToken.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  };
  const tokenDraft = await (await get("/", tokenJar)).text();
  assert.match(tokenDraft, /Draft headline/, "the token's preview, by its cookies alone");
  assert.doesNotMatch(tokenDraft, /This is a preview\./, "a token's preview is for screenshots, so it shows the page alone");
  const previewRevoked = await send("/_enid/api/tokens/revoke", { id: previewToken.id }, as("editor"));
  assert.equal(previewRevoked.status, 200, await previewRevoked.clone().text());
  assert.match(await (await get("/", tokenJar)).text(), /Welcome to Enid/, "revoking the token ends its preview at once");
  ok("N2: a token's preview needs pages.write and ends when the token is revoked");

  assert.equal((await get("/_enid/api/checks")).status, 401, "monitor runs need a session");
  assert.equal((await operatorPost("/_enid/api/checks/run", {}, "viewer")).status, 403, "a viewer may not run the monitor");
  const ran = await operatorPost("/_enid/api/checks/run", {}, "editor");
  assert.equal(ran.status, 200, await ran.clone().text());
  const { runs: ranRuns } = await ran.json();
  assert.deepEqual(
    ranRuns.map((r) => r.source),
    ["monitor", "seo"],
  );
  const monitorRun = ranRuns[0];
  assert.ok(monitorRun.passed > 0, "the monitor checked something");
  assert.ok(
    monitorRun.results.some((r) => r.kind === "contract" && r.target === "action:site.echo" && r.ok),
    "the echo action's contract tests pass",
  );
  assert.ok(
    monitorRun.results.some((r) => r.kind === "page" && r.target.startsWith("render:")),
    "pages were rendered in process",
  );
  const monitorList = await (await get("/_enid/api/checks?source=monitor", { "x-test-user": "viewer" })).json();
  assert.ok(monitorList.runs.length >= 1);
  const metricsResponse = await get("/_enid/api/actions/metrics?hours=24", { "x-test-user": "viewer" });
  assert.equal(metricsResponse.status, 200);
  const metrics = await metricsResponse.json();
  assert.ok(
    metrics.actions.some((m) => m.action === "site.echo" && m.calls >= 1),
    JSON.stringify(metrics),
  );
  ok("M3-11: the API Monitor and SEO scanner run over the operator API; action telemetry is recorded and read");

  assert.equal((await get("/_enid/api/reports")).status, 401, "reports need a session");
  const reportList = await get("/_enid/api/reports", { "x-test-user": "viewer" });
  assert.equal(reportList.status, 200);
  assert.ok(Array.isArray((await reportList.json()).reports));
  const previewMd = await get("/_enid/api/reports/preview?format=md", { "x-test-user": "viewer" });
  assert.equal(previewMd.status, 200, await previewMd.clone().text());
  assert.match(previewMd.headers.get("content-type") ?? "", /text\/markdown/);
  assert.match(await previewMd.text(), /^# Week of \d{4}-\d{2}-\d{2}\n[\s\S]*## Actions/);
  const previewJson = await (await get("/_enid/api/reports/preview", { "x-test-user": "viewer" })).json();
  assert.ok(previewJson.week && previewJson.checks && previewJson.spend, JSON.stringify(previewJson).slice(0, 200));
  assert.equal((await get("/_enid/api/reports/2026-11-17", { "x-test-user": "viewer" })).status, 400, "not a Monday");
  assert.equal((await get("/_enid/api/reports/2020-01-06", { "x-test-user": "viewer" })).status, 404, "no report stored for that week");
  ok("M3-12: weekly reports are listed, previewed as JSON or Markdown, and read by week over the operator API");

  const prm = await get("/.well-known/oauth-protected-resource/_enid/mcp");
  assert.equal(prm.status, 200);
  const metadata = await prm.json();
  assert.equal(metadata.resource, `${base}/_enid/mcp`);
  assert.deepEqual(metadata.bearer_methods_supported, ["header"]);
  assert.ok(metadata.scopes_supported.includes("graph.read"));

  const rpc = (path, method, params = {}, headers = {}, modern = true) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(modern
          ? { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(params.name ? { "mcp-name": params.name } : {}) }
          : {}),
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method,
        params: modern
          ? {
              _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
              ...params,
            }
          : params,
      }),
    });
  const anonymousMcp = await rpc("/_enid/mcp", "tools/list");
  assert.equal(anonymousMcp.status, 401);
  assert.match(anonymousMcp.headers.get("www-authenticate") ?? "", /resource_metadata=/);
  assert.equal((await rpc("/_enid/mcp", "tools/list", {}, as("owner"))).status, 401, "a session does not open the operator endpoint");
  const opList = await (await rpc("/_enid/mcp", "tools/list", {}, tok)).json();
  const opNames = opList.result.tools.map((t) => t.name);
  assert.ok(
    ["enid.history", "enid.check", "enid.rollback", "enid.freeze", "action.site.publish-headline"].every((n) => opNames.includes(n)),
  );
  const status = await (await rpc("/_enid/mcp", "tools/call", { name: "enid.freeze_status", arguments: {} }, tok)).json();
  assert.deepEqual(status.result.structuredContent, { frozen: false });
  const rollbackTool = await (
    await rpc("/_enid/mcp", "tools/call", { name: "enid.rollback", arguments: { version: "v-draft" } }, tok)
  ).json();
  assert.equal(rollbackTool.result.isError, true, "the token's scopes apply on MCP too");
  const legacyInit = await (
    await rpc(
      "/_enid/mcp",
      "initialize",
      { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "1" } },
      tok,
      false,
    )
  ).json();
  assert.equal(legacyInit.result.protocolVersion, "2025-11-25");

  const pubList = await (await rpc("/_enid/mcp/public", "tools/list")).json();
  assert.deepEqual(
    pubList.result.tools.map((t) => t.name),
    ["ask", "action.site.echo", "action.site.greet"],
  );
  const pubCall = await (
    await rpc("/_enid/mcp/public", "tools/call", { name: "action.site.echo", arguments: { message: "hello" } })
  ).json();
  assert.deepEqual(pubCall.result.structuredContent, { output: { echoed: "hello" } });
  const pubOp = await (await rpc("/_enid/mcp/public", "tools/call", { name: "enid.freeze", arguments: { frozen: true } })).json();
  assert.equal(pubOp.error.code, -32602, "no operator tool on the public endpoint");
  assert.equal((await get("/_enid/mcp")).status, 405);
  /* The token-only owner sign-in (M3-14): the secret in its header mints an owner token; nothing else does. */
  const OWNER_SECRET = "test-owner-secret-for-e2e-only-0123456789";
  const ownerMint = (secret, from = "192.0.2.50") =>
    fetch(base + "/_enid/api/owner/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": from,
        ...(secret === null ? {} : { "x-enid-owner-secret": secret }),
      },
      body: JSON.stringify({ scopes: ["graph.read"], ttlSeconds: 300 }),
    });
  const wrongOwner = await ownerMint("not-the-secret");
  assert.equal(wrongOwner.status, 401);
  assert.equal(wrongOwner.headers.get("cache-control"), "no-store");
  assert.ok(!(await wrongOwner.text()).includes(OWNER_SECRET));
  assert.equal((await ownerMint(null)).status, 401);
  const rightOwner = await ownerMint(OWNER_SECRET);
  assert.equal(rightOwner.status, 201);
  const ownerBody = await rightOwner.json();
  assert.match(ownerBody.token, /^enid_/);
  assert.deepEqual(ownerBody.scopes, ["graph.read"]);
  let ownerLimited = null;
  for (let i = 0; i < 11 && !ownerLimited; i++) {
    const r = await ownerMint("guess", "192.0.2.51");
    if (r.status === 429) ownerLimited = r;
  }
  assert.ok(ownerLimited && Number(ownerLimited.headers.get("retry-after")) >= 1, "guessing is limited per address");
  ok("M3-14: the owner sign-in mints an owner token only for the secret, says nothing more when it is wrong, and limits guessing");

  ok("A2.4: the operator MCP needs a token and offers platform tools under its scopes; the public MCP lists only anonymous actions");

  /* The front door (M3-13): llms.txt, Markdown pages, the card and catalog, ask, rate limits, visits. */
  const llms = await get("/llms.txt");
  const llmsText = await llms.text();
  assert.equal(llms.status, 200);
  assert.match(llms.headers.get("content-type") ?? "", /^text\/markdown/);
  assert.match(llms.headers.get("cache-control") ?? "", /public, max-age=300/);
  assert.match(llmsText, /^# Enid Test\n\n> The Enid test site\.\n/);
  assert.ok(llmsText.includes(`(${base}/pricing.md)`), llmsText);
  assert.ok(llmsText.includes(`(${base}/services/roofing.md): Roof repair in Austin.`), llmsText);
  assert.ok(!llmsText.includes("/rates.md"), "a noindex page is not listed");
  const etag = llms.headers.get("etag");
  assert.ok(etag, "llms.txt carries an ETag for the published version");
  assert.equal((await get("/llms.txt", { "if-none-match": etag })).status, 304);
  const md = await get("/services/roofing.md");
  assert.equal(md.status, 200);
  assert.match(md.headers.get("x-robots-tag") ?? "", /noindex/);
  assert.equal(md.headers.get("link"), `<${base}/services/roofing>; rel="canonical"`);
  const mdText = await md.text();
  assert.match(mdText, /^# Roof repair\n\nRoof repair in Austin\.\n\nRoofs\n$/);
  assert.match(await (await get("/index.md")).text(), /^# Home\n/);
  assert.equal((await get("/rates.md")).status, 404, "a noindex page has no Markdown version");
  assert.equal((await get("/nowhere.md")).status, 404);
  const homeHtml = await (await get("/")).text();
  assert.ok(homeHtml.includes(`<link rel="alternate" type="text/markdown" href="${base}/index.md"/>`), "a page links its Markdown version");
  const card = await (await get("/.well-known/agent-card.json")).json();
  assert.equal(card.name, "Enid Test");
  assert.deepEqual(
    card.skills.map((k) => k.id),
    ["ask", "action.site.echo", "action.site.greet"],
  );
  // T-25: the card and the public MCP endpoint offer the same anonymous actions, and nothing private.
  assert.deepEqual(
    card.skills.map((k) => k.id),
    pubList.result.tools.map((t) => t.name),
  );
  for (const hidden of ["action.site.publish-headline", "action.site.partner"])
    assert.ok(!card.skills.some((k) => k.id === hidden), `${hidden} (private or identified) is never offered to anonymous callers`);
  const catalog = await (await get("/.well-known/ai-catalog.json")).json();
  assert.equal(catalog.agents[0].card, `${base}/.well-known/agent-card.json`);
  ok(
    "the front door serves llms.txt, every indexed page as Markdown with its canonical page, the agent card, and the AI catalog, cached per version",
  );

  const asked = await (await get(`/_enid/ask?q=${encodeURIComponent("Do you do roof repair in Austin?")}`)).json();
  assert.equal(asked.answered, true, JSON.stringify(asked));
  assert.equal(asked.usedModel, false);
  assert.equal(asked.sources[0].url, `${base}/services/roofing`);
  const unanswered = await (
    await fetch(base + "/_enid/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "What is the capital of France? Mail me at jo@example.com" }),
    })
  ).json();
  assert.equal(unanswered.answered, false);
  assert.deepEqual(unanswered.sources, []);
  assert.equal((await get("/_enid/ask")).status, 400);
  const extraKey = await fetch(base + "/_enid/ask", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ question: "hours", other: 1 }),
  });
  assert.equal(extraKey.status, 400, "unknown keys are rejected");
  const mcpAsk = await (
    await rpc("/_enid/mcp/public", "tools/call", { name: "ask", arguments: { question: "Do you do roof repair in Austin?" } })
  ).json();
  assert.equal(mcpAsk.result.structuredContent.sources[0].url, `${base}/services/roofing`);
  ok("A3.6: ask answers from the published pages with quoted sources and no model, over HTTP and the public MCP, and does not guess");

  const flood = { "x-forwarded-for": "203.0.113.77" };
  let limited = null;
  for (let i = 0; i < 31 && !limited; i++) {
    const r = await get("/_enid/ask?q=hours", flood);
    if (r.status === 429) limited = r;
  }
  assert.ok(limited, "the 31st question in a minute from one address is refused");
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal((await get("/_enid/ask?q=hours", { "x-forwarded-for": "203.0.113.78" })).status, 200, "another address is not limited");
  // A made-up first entry does not make a new address: the site reads the entry its one proxy wrote, the last.
  for (const made of ["10.9.9.1", "10.9.9.2", "10.9.9.3"])
    assert.equal(
      (await get("/_enid/ask?q=hours", { "x-forwarded-for": `${made}, 203.0.113.77` })).status,
      429,
      "a spoofed first entry is ignored",
    );
  const week = (() => {
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
  })();
  const weekly = await (await get(`/_enid/api/reports/preview?week=${week}`, as("owner"))).json();
  assert.ok(weekly.visitors.total >= 40, JSON.stringify(weekly.visitors));
  assert.ok(weekly.visitors.bySurface.markdown >= 3 && weekly.visitors.bySurface.catalog >= 4 && weekly.visitors.bySurface.mcp >= 1);
  const gap = weekly.visitors.unanswered.find((u) => u.question.startsWith("What is the capital of France?"));
  assert.equal(gap?.question, "What is the capital of France? Mail me at [email]", "questions are stored redacted");
  ok("ask and the public MCP are rate limited per address with Retry-After; every hit is a visit, and the weekly report shows them");

  const revoked = await send("/_enid/api/tokens/revoke", { id: minted.id }, as("owner"));
  assert.deepEqual(await revoked.json(), { revoked: true });
  const afterRevoke = await get("/_enid/api/versions", tok);
  assert.equal(afterRevoke.status, 401);
  assert.match((await afterRevoke.json()).error, /revoked/);
  assert.equal((await rpc("/_enid/mcp", "tools/list", {}, tok)).status, 401);
  ok("a revoked token stops working on the API and on MCP at once");

  /* The enid CLI against this site (M2-1), and A2.7 through the API, the CLI, and MCP. */
  const scopes = ["graph.read", "pages.write", "publish", "rollback", "policy.manage"];
  const cliToken = (await (await send("/_enid/api/tokens", { scopes, label: "cli" }, as("owner"))).json()).token;
  const work = mkdtempSync(join(tmpdir(), "enid-e2e-"));
  const cliBin = fileURLToPath(new URL("../../cli/bin/enid.mjs", import.meta.url));
  const enid = (...args) => {
    const r = spawnSync(process.execPath, [cliBin, ...args], {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, ENID_URL: base, ENID_TOKEN: cliToken },
    });
    assert.ok(!`${r.stdout}${r.stderr}`.includes(cliToken), "the CLI never prints the token");
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  try {
    const query = enid("graph", "query", "--type", "page");
    assert.equal(query.code, 0, query.err);
    assert.match(query.out, /^page\thome$/m);
    assert.match(enid("graph", "inspect", "route:/").out, /"page": "home"/);
    assert.equal(enid("pull", "g").code, 0);
    const homeFile = join(work, "g", "page", "home.json");
    const home = JSON.parse(readFileSync(homeFile, "utf8"));
    const findInstance = (list, id) => {
      for (const i of list ?? []) {
        if (i.id === id) return i;
        for (const kids of Object.values(i.slots ?? {})) {
          const hit = findInstance(kids, id);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    findInstance(home.data.slots.main, "h").props.text = "From the CLI";
    writeFileSync(homeFile, JSON.stringify(home, null, 2));

    const pushed = enid("push", "g", "--intent", "Headline from the CLI");
    assert.equal(pushed.code, 0, pushed.err);
    const csId = /Change set (\S+): approved/.exec(pushed.out)?.[1];
    assert.ok(csId, pushed.out);
    const preview = enid("preview", csId);
    assert.equal(preview.code, 0, preview.err);
    const previewUrl = new URL(preview.out.split("\n")[0]);
    assert.equal(
      (await get(previewUrl.pathname + previewUrl.search, as("editor"))).status,
      307,
      "the preview link works for a signed-in editor",
    );
    assert.match(await (await get("/")).text(), /Welcome to Enid/, "previewing published nothing");
    const published = enid("publish", csId);
    assert.equal(published.code, 0, published.err);
    assert.match(await (await get("/")).text(), /From the CLI/);
    assert.match(enid("history").out, /Headline from the CLI/);
    const check = enid("check", "--json");
    assert.deepEqual([check.code, JSON.parse(check.out).ok], [0, true]);
    assert.equal(enid("check", "--version", "v-drift").code, 1, "check exits 1 on drift");
    const versions = (await (await get("/_enid/api/versions", as("owner"))).json()).versions;
    const diff = enid("graph", "diff", "v-published", versions[0].id); // the newest two are this change set's preview and its publish
    assert.match(diff.out, /setProp\thome#h/);
    ok("enid CLI: query, inspect, pull, edit, push, preview, publish, history, check, and diff against a live site");

    /* M3-8: the tick runs due work, only with its secret; enid worker drives it. */
    const TICK = "test-tick-secret-for-e2e-only-0123456789";
    const tick = (headers = {}) => fetch(`${base}/_enid/tick`, { method: "POST", headers });
    assert.equal((await tick()).status, 401, "no secret");
    assert.equal((await tick({ "x-enid-tick-secret": "wrong" })).status, 401);
    assert.equal(
      (await tick({ cookie: "test_user=owner", origin: base, "sec-fetch-site": "same-origin", "x-enid-csrf": "1" })).status,
      401,
      "a signed-in session is not a tick",
    );
    const ticked = await tick({ "x-enid-tick-secret": TICK });
    assert.equal(ticked.status, 200);
    const body = await ticked.json();
    assert.ok(body.outbox && typeof body.outbox.sent === "number", "the outbox ran");
    assert.ok(["ran", "claimed"].includes(body.tasks.find((t) => t.task === "heartbeat")?.status), JSON.stringify(body.tasks));
    const again = await (await tick({ "x-enid-tick-secret": TICK })).json();
    const slotNow = again.tasks.find((t) => t.task === "heartbeat");
    assert.ok(
      slotNow.slot === body.tasks.find((t) => t.task === "heartbeat").slot ? slotNow.status === "claimed" : true,
      "one run per slot",
    );
    const workerRun = spawnSync(process.execPath, [cliBin, "worker", "--once"], {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, ENID_URL: base, ENID_TICK_SECRET: TICK },
    });
    assert.equal(workerRun.status, 0, workerRun.stderr);
    assert.match(workerRun.stdout, /^tick: delivered \d+, failed \d+, dead \d+; /);
    assert.ok(!workerRun.stdout.includes(TICK) && !workerRun.stderr.includes(TICK), "the worker never prints the secret");
    const noSecret = spawnSync(process.execPath, [cliBin, "worker", "--once"], {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, ENID_URL: base, ENID_TICK_SECRET: "" },
    });
    assert.equal(noSecret.status, 2);
    assert.match(noSecret.stderr, /Set ENID_TICK_SECRET/);
    ok("M3-8: POST /_enid/tick runs the outbox and each slot once, only with the tick secret; enid worker --once drives it");

    // A2.7: a frozen project refuses publish through the API, the CLI, and MCP.
    findInstance(home.data.slots.main, "h").props.text = "While frozen";
    writeFileSync(homeFile, JSON.stringify(home, null, 2));
    assert.equal(enid("pull", "g2").code, 0);
    const g2File = join(work, "g2", "page", "home.json");
    const g2 = JSON.parse(readFileSync(g2File, "utf8"));
    findInstance(g2.data.slots.main, "h").props.text = "While frozen";
    writeFileSync(g2File, JSON.stringify(g2, null, 2));
    const pending = /Change set (\S+): approved/.exec(enid("push", "g2", "--intent", "Before the freeze").out)?.[1];
    assert.ok(pending);
    assert.equal(enid("freeze").code, 0);
    const cliPublish = enid("publish", pending);
    assert.deepEqual([cliPublish.code, /project_frozen/.test(cliPublish.err)], [1, true]);
    const apiPublish = await send(`/_enid/api/change-sets/${pending}/publish`, {}, bearer(cliToken));
    assert.deepEqual([apiPublish.status, (await apiPublish.json()).reason], [403, "project_frozen"]);
    const mcpPublish = await (
      await rpc("/_enid/mcp", "tools/call", { name: "enid.publish", arguments: { changeSet: pending } }, bearer(cliToken))
    ).json();
    assert.equal(mcpPublish.result.isError, true);
    assert.match(mcpPublish.result.content[0].text, /project_frozen/);
    assert.equal(enid("push", "g", "--intent", "During the freeze").code, 1, "nothing new can be proposed either");
    assert.match(await (await get("/")).text(), /From the CLI/, "nothing was published");
    assert.match(enid("unfreeze").err, /step_up_required/, "a token cannot unfreeze");
    assert.deepEqual(await (await send("/_enid/api/freeze", { frozen: false }, as("owner"))).json(), { frozen: false, changed: true });
    assert.equal(enid("publish", pending).code, 0, "after the freeze, the approved change publishes");
    assert.match(await (await get("/")).text(), /While frozen/);
    ok("A2.7: a frozen project refuses publish through the API, the CLI, and MCP; it publishes once unfrozen");

    const rolled = enid("rollback", versions[0].id);
    assert.equal(rolled.code, 0, rolled.err);
    assert.match(await (await get("/")).text(), /From the CLI/);
    ok("enid rollback restores an earlier version");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  /* A3.4: an agent creates a new section type from primitives; after a person's approval it is live, with no build. */
  {
    const { statSync } = await import("node:fs");
    const buildId = new URL("app/.next/BUILD_ID", import.meta.url);
    const before = { pid: server.pid, built: statSync(buildId).mtimeMs };
    const asAgent = { "x-test-user": "agent-designer", origin: base, "sec-fetch-site": "same-origin", "x-enid-csrf": "1" };
    // Only the composite can make this wait: it goes onto an existing page, with no new route.
    const designed = await fetch(`${base}/_enid/api/change-sets`, {
      method: "POST",
      headers: { ...asAgent, "content-type": "application/json" },
      body: JSON.stringify({
        intent: "A launch banner section, on the home page",
        ops: [
          {
            op: "createNode",
            nodeId: "component:e2e.banner",
            type: "component",
            data: {
              name: "e2e.banner",
              version: 1,
              props: { headline: { type: "text", max: 100 } },
              slots: {
                root: [
                  {
                    id: "banner",
                    component: "box@1",
                    props: { as: "section" },
                    slots: { children: [{ id: "banner-h", component: "text@1", props: { text: { $prop: "headline" }, as: "h2" } }] },
                  },
                ],
              },
            },
          },
          {
            op: "addInstance",
            nodeId: "home",
            parentId: null,
            slot: "main",
            index: 0,
            instance: { id: "launch-banner", component: "e2e.banner@1", props: { headline: "Now open in Austin" } },
          },
        ],
      }),
    });
    assert.equal(designed.status, 201, await designed.clone().text());
    const banner = await designed.json();
    assert.equal(banner.status, "awaiting_approval", JSON.stringify(banner));
    assert.equal(banner.reason, "never_automatic", "a composite is rung 5: an agent's change waits for a person at any autonomy level");
    const shows = async () => /<h2[^>]*>Now open in Austin<\/h2>/.test(await (await get("/")).text());
    assert.equal(await shows(), false, "nothing is live before the approval");
    const decide = (path) =>
      fetch(`${base}/_enid/api/change-sets/${banner.id}/${path}`, {
        method: "POST",
        headers: { ...sameSite("owner"), "content-type": "application/json" },
        body: "{}",
      });
    const approved = await decide("approve");
    assert.equal(approved.status, 200, await approved.clone().text());
    assert.equal(await shows(), false, "approved is not published");
    const live = await decide("publish");
    assert.equal(live.status, 200, await live.clone().text());
    assert.equal(await shows(), true, "the new section type renders");
    assert.deepEqual(
      { pid: server.pid, built: statSync(buildId).mtimeMs, running: server.exitCode === null },
      { ...before, running: true },
      "the same server process, and no new build",
    );
    ok("A3.4: an agent creates a section type from primitives and, after a person's approval, it is live with no build");
  }
} finally {
  server.kill("SIGTERM");
  // Leave no build output behind for linters and formatters to trip over.
  rmSync(new URL("app/.next", import.meta.url), { recursive: true, force: true });
}

console.log(`\n${passed} checks passed`);
