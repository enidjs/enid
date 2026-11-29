/**
 * Cross-site request protection (BUILD_PLAN M2-5; threat T-06; acceptance A2.5).
 * Run: tsx test/csrf.test.ts
 */
import assert from "node:assert/strict";
import { APPROVALS_COOKIE, checkCrossSite, checkFormPost, checkFormToken, CSRF_COOKIE, CSRF_HEADER, newCsrfToken } from "../src/index";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const SITE = "https://site.example";
const token = newCsrfToken();
const req = (headers: Record<string, string>, method = "POST", url = `${SITE}/_enid/rollback`) => new Request(url, { method, headers });
const reason = (r: ReturnType<typeof checkCrossSite>) => (r.ok ? "ok" : r.reason);
/** What a page of this site sends: same origin, its cookies, and the token echoed. */
const ours = { origin: SITE, "sec-fetch-site": "same-origin", cookie: `session=abc; ${CSRF_COOKIE}=${token}`, [CSRF_HEADER]: token };

test("tokens are 32 random bytes in base64url, different every time", () => {
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(newCsrfToken(), newCsrfToken());
});

test("a request from this site's own page, with the token echoed, passes", () => {
  assert.equal(reason(checkCrossSite(req(ours))), "ok");
});

test("a cross-site request with the victim's cookies is refused, however it is dressed", () => {
  const cookie = ours.cookie;
  assert.equal(reason(checkCrossSite(req({ cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" }))), "cross_site");
  assert.equal(
    reason(checkCrossSite(req({ cookie, origin: "https://evil.example" }))),
    "origin_mismatch",
    "an old browser without Sec-Fetch-Site",
  );
  assert.equal(reason(checkCrossSite(req({ cookie, origin: "null" }))), "origin_mismatch", "a sandboxed frame or data: page");
  assert.equal(reason(checkCrossSite(req({ cookie, "sec-fetch-site": "same-site", origin: "https://blog.site.example" }))), "cross_site");
  assert.equal(reason(checkCrossSite(req({ cookie }))), "origin_missing");
  assert.equal(reason(checkCrossSite(req({ cookie, origin: "http://site.example" }))), "origin_mismatch", "plain http on the same host");
  assert.equal(
    reason(checkCrossSite(req({ cookie, origin: "https://site.example.evil.example" }))),
    "origin_mismatch",
    "a look-alike host",
  );
});

test("a same-origin request with cookies needs the per-session token, matching exactly", () => {
  const base = { origin: SITE, "sec-fetch-site": "same-origin" };
  assert.equal(reason(checkCrossSite(req({ ...base, cookie: `session=abc; ${CSRF_COOKIE}=${token}` }))), "csrf_token", "no header");
  assert.equal(reason(checkCrossSite(req({ ...base, cookie: "session=abc", [CSRF_HEADER]: token }))), "csrf_token", "no cookie");
  assert.equal(
    reason(checkCrossSite(req({ ...base, cookie: `${CSRF_COOKIE}=${token}`, [CSRF_HEADER]: newCsrfToken() }))),
    "csrf_token",
    "another token",
  );
  assert.equal(reason(checkCrossSite(req({ ...base, cookie: `${CSRF_COOKIE}=x`, [CSRF_HEADER]: "x" }))), "csrf_token", "a short token");
  assert.match(
    (checkCrossSite(req({ ...base, cookie: "s=1" })) as { message: string }).message,
    new RegExp(`Send the value of the ${CSRF_COOKIE} cookie in the ${CSRF_HEADER} header`),
  );
});

test("safe methods are not checked; requests with no browser markers are left to authentication", () => {
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    assert.equal(reason(checkCrossSite(req({ cookie: ours.cookie, origin: "https://evil.example" }, method))), "ok");
  }
  assert.equal(reason(checkCrossSite(req({ authorization: "Bearer t" }))), "ok", "the CLI or MCP with a bearer token");
  assert.equal(reason(checkCrossSite(req({}))), "ok", "server to server, no ambient credentials");
  assert.equal(
    reason(checkCrossSite(req({ origin: SITE, "sec-fetch-site": "same-origin" }))),
    "ok",
    "a same-origin visitor with no cookies",
  );
});

test("the origin is compared with the host the browser addressed, behind proxies too", () => {
  assert.equal(reason(checkCrossSite(req(ours, "POST", "http://site.example/_enid/rollback"))), "ok", "TLS ends at a proxy");
  const internal = "http://localhost:3000/_enid/rollback";
  assert.equal(reason(checkCrossSite(req(ours, "POST", internal))), "origin_mismatch", "the app sees only its internal address");
  assert.equal(reason(checkCrossSite(req({ ...ours, "x-forwarded-host": "site.example" }, "POST", internal))), "ok");
  assert.equal(
    reason(
      checkCrossSite(
        req({ ...ours, origin: "http://site.example", "x-forwarded-host": "site.example" }, "POST", "https://x/_enid/rollback"),
      ),
    ),
    "origin_mismatch",
    "plain http is refused when the server is on https",
  );
});

test("listed origins are allowed, others are not", () => {
  const admin = { ...ours, origin: "https://admin.example", "sec-fetch-site": "same-origin" };
  assert.equal(reason(checkCrossSite(req(admin))), "origin_mismatch");
  assert.equal(reason(checkCrossSite(req(admin), { allowedOrigins: ["https://admin.example"] })), "ok");
});

test("plain HTML forms (M3-2): no header token, but only from this site's own pages", () => {
  const form = (h: Record<string, string>) => {
    const r = checkFormPost(req(h));
    return r.ok ? "ok" : r.reason;
  };
  const cookie = `${CSRF_COOKIE}=${"a".repeat(43)}; enid_form_x=draft`;
  assert.equal(
    form({ cookie, origin: "https://site.example", "sec-fetch-site": "same-origin" }),
    "ok",
    "the site's own page, with cookies and no header",
  );
  assert.equal(form({ cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" }), "cross_site");
  assert.equal(form({ cookie, origin: "https://evil.example" }), "origin_mismatch");
  assert.equal(form({ cookie, origin: "null" }), "origin_mismatch");
  assert.equal(form({ cookie }), "origin_missing");
  assert.equal(form({ cookie, "sec-fetch-site": "same-site", origin: "https://blog.site.example" }), "cross_site");
  assert.equal(form({}), "ok", "no browser signals at all");
});

test("the approvals page's forms (M4-5): its own cookie and the field must match, from this site, in a browser", () => {
  const t = newCsrfToken();
  const check = (h: Record<string, string>, field: string | null = t) => {
    const r = checkFormToken(req(h, "POST", `${SITE}/_enid/approvals/x/approve`), field);
    return r.ok ? "ok" : r.reason;
  };
  const cookie = `session=abc; ${APPROVALS_COOKIE}=${t}`;
  const browser = { cookie, origin: SITE, "sec-fetch-site": "same-origin" };
  assert.equal(check(browser), "ok");
  assert.equal(check({ cookie }), "origin_missing", "a post with no browser signals is refused here, unlike checkFormPost");
  assert.equal(check({ cookie, "sec-fetch-site": "same-origin" }), "origin_missing", "Sec-Fetch-Site without an Origin");
  assert.equal(check({ ...browser, origin: "null" }), "origin_mismatch");
  assert.equal(check({ ...browser, origin: "https://evil.example", "sec-fetch-site": "cross-site" }), "cross_site");
  assert.equal(check(browser, null), "csrf_token", "no field");
  assert.equal(check(browser, newCsrfToken()), "csrf_token", "a field that is not the cookie's");
  assert.equal(
    check({ ...browser, cookie: `${CSRF_COOKIE}=${t}` }),
    "csrf_token",
    "the shared script cookie does not stand in for the page's",
  );
  assert.equal(check({ ...browser, cookie: `${APPROVALS_COOKIE}=short` }, "short"), "csrf_token", "a cookie that is not a token");
});

console.log(`\n${passed} tests passed`);
