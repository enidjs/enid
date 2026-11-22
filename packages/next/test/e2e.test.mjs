/**
 * End to end through Next.js (BUILD_PLAN M1-6): build the test app first, then this starts it
 * with `next start` and checks pages, the CSP nonce, headers, the /_enid handlers, and preview.
 * Run: next build test/app && node test/e2e.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { fetch, setTimeout } = globalThis; // Node 24 web globals
const cwd = fileURLToPath(new URL("..", import.meta.url));
const port = 40000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${port}`;
// Through the package manager's bin shim, the way an app runs `next`.
const server = spawn("node_modules/.bin/next", ["start", "test/app", "-p", String(port), "-H", "127.0.0.1"], {
  cwd,
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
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
  assert.match(html, /<title>Home<\/title>/);
  assert.match(html, /<meta name="description" content="The Enid test site"\/>/);
  ok("the catch-all page renders the published version's page tree and metadata");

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

  const health = await get("/_enid/health");
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.equal(health.headers.get("x-robots-tag"), "noindex");
  assert.equal((await get("/_enid/nope")).status, 404);
  ok("handlers are mounted under /_enid, uncached and noindex");

  const call = (key) =>
    fetch(`${base}/_enid/actions/site.echo`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ input: { message: "hi" } }),
    });
  const first = await call("e2e-key-0000-0001");
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { output: { echoed: "hi" } });
  assert.equal((await call("e2e-key-0000-0001")).headers.get("idempotent-replayed"), "true");
  assert.equal((await call("short")).status, 400);
  ok("POST /_enid/actions/<id> runs an action through the shared runner, with idempotent replay");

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
  assert.ok(cookies.some((c) => c.startsWith("enid_preview_version=v-draft")));
  assert.ok(cookies.some((c) => c.startsWith("__prerender_bypass=")));
  assert.match(setCookies.find((c) => c.startsWith("enid_preview_version")) ?? "", /HttpOnly; SameSite=Lax/i);
  ok(
    "preview needs an owner, admin, or editor (via the AuthAdapter), a known version, and a same-site path; it sets draft mode and the version cookie",
  );

  const jar = { cookie: cookies.join("; ") };
  const draft = await (await get("/", jar)).text();
  assert.match(draft, /Draft headline/);
  assert.match(draft, /<meta name="robots" content="noindex, nofollow"\/>/);
  assert.equal((await get("/pricing", jar)).status, 404, "the draft version has no pricing page: one version per request");
  assert.match(await (await get("/")).text(), /Welcome to Enid/, "visitors without the cookies still see the published version");
  const exit = await get("/_enid/preview/exit", jar);
  assert.equal(exit.status, 307);
  const cleared = exit.headers.getSetCookie();
  assert.ok(
    cleared.some((c) => /^enid_preview_version=;/.test(c) && /max-age=0|expires=thu, 01 jan 1970/i.test(c)),
    `the preview cookie is cleared: ${JSON.stringify(cleared)}`,
  );
  ok("in preview the whole request reads the draft version, noindex; others still see the published one; exit clears it");

  /* Drift (M2-6, A2.6): v-drift uses carousel@1, which this deployment does not provide. */
  assert.equal((await get("/_enid/check")).status, 401, "check needs a session");
  const live = await get("/_enid/check", { "x-test-user": "viewer" });
  assert.equal(live.status, 200);
  const liveBody = await live.json();
  assert.deepEqual([liveBody.version, liveBody.ok, liveBody.findings], ["v-published", true, []]);
  assert.ok(liveBody.host.components.includes("text@1"), "the host manifest lists the registered components");
  const drift = await (await get("/_enid/check?version=v-drift", { "x-test-user": "viewer" })).json();
  assert.equal(drift.ok, false);
  assert.deepEqual(
    drift.findings.map((f) => [f.nodeId, f.instanceId, f.code]),
    [["home", "c", "component.unknown"]],
  );
  assert.equal((await get("/_enid/check?version=v-nope", { "x-test-user": "viewer" })).status, 404);
  assert.equal((await get("/_enid/check?version=", { "x-test-user": "viewer" })).status, 400);
  const driftPreview = await get("/_enid/preview?version=v-drift&path=/", who);
  assert.equal(driftPreview.status, 409, "preview refuses a version that does not validate here");
  assert.equal((await driftPreview.json()).findings[0]?.code, "component.unknown");
  const driftRollback = await fetch(`${base}/_enid/rollback`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": "owner" },
    body: JSON.stringify({ version: "v-drift", env: "production" }),
  });
  assert.equal(driftRollback.status, 409);
  assert.equal((await driftRollback.json()).code, "version.drift");
  assert.match(await (await get("/")).text(), /Welcome to Enid/, "production still serves the published version");
  ok("A2.6: a version referencing a missing component fails the check, preview, and rollback; it is never rendered");
} finally {
  server.kill("SIGTERM");
  // Leave no build output behind for linters and formatters to trip over.
  rmSync(new URL("app/.next", import.meta.url), { recursive: true, force: true });
}

console.log(`\n${passed} checks passed`);
