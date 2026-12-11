/**
 * Strict-Transport-Security from the proxy (production audit, December 2026): on by default when the
 * site is known to be served over HTTPS (production, and a public address that is https://), for
 * the site's own name only (no includeSubDomains: a custom domain's other names are not the site's
 * to bind); off elsewhere; configurable, with settings that cannot work refused at start.
 * Security-critical. Run: tsx test/proxy-hsts.test.ts
 */
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { enidProxy, hstsHeader } from "../src/proxy";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const withEnv = <T>(vars: Record<string, string | undefined>, fn: () => T): T => {
  const saved = { ...process.env };
  for (const [k, v] of Object.entries(vars))
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  try {
    return fn();
  } finally {
    process.env = saved;
  }
};
const sts = (proxy: ReturnType<typeof enidProxy>, path = "/") =>
  proxy(new NextRequest(`https://www.example.com${path}`)).headers.get("strict-transport-security");

await test("by default: a year, no includeSubDomains, only in production over an https:// address", () => {
  assert.equal(hstsHeader(undefined, "https://www.example.com", true), "max-age=31536000");
  assert.equal(hstsHeader(undefined, " HTTPS://www.example.com ", true), "max-age=31536000");
  assert.equal(hstsHeader(undefined, "http://www.example.com", true), null, "not over HTTPS");
  assert.equal(hstsHeader(undefined, undefined, true), null, "no address: not known");
  assert.equal(hstsHeader(undefined, "https://www.example.com", false), null, "not production");
  assert.doesNotMatch(hstsHeader(undefined, "https://www.example.com", true) ?? "", /includeSubDomains|preload/);
});

await test("configurable: off, always, or set; settings that cannot work are refused with what to change", () => {
  assert.equal(hstsHeader(false, "https://www.example.com", true), null);
  assert.equal(hstsHeader(true, undefined, false), "max-age=31536000");
  assert.equal(hstsHeader({ maxAge: 600 }, undefined, true), "max-age=600");
  assert.equal(hstsHeader({ includeSubDomains: true }, undefined, true), "max-age=31536000; includeSubDomains");
  assert.equal(
    hstsHeader({ maxAge: 63072000, includeSubDomains: true, preload: true }, undefined, true),
    "max-age=63072000; includeSubDomains; preload",
  );
  assert.throws(() => hstsHeader({ preload: true }, undefined, true), /preload needs includeSubDomains/);
  assert.throws(() => hstsHeader({ preload: true, includeSubDomains: true, maxAge: 600 }, undefined, true), /at least 31536000/);
  for (const maxAge of [-1, 1.5, Number.NaN, 63072001])
    assert.throws(() => hstsHeader({ maxAge }, undefined, true), /hsts\.maxAge .* whole seconds/, String(maxAge));
  assert.throws(() => hstsHeader({ maxage: 5 } as never, undefined, true), /unknown setting "maxage"/);
});

await test("the proxy sends it on pages, handlers, and uploaded files; reading resource or ENID_RESOURCE", () => {
  withEnv({ NODE_ENV: "production", ENID_RESOURCE: "https://www.example.com" }, () => {
    const proxy = enidProxy();
    for (const path of ["/", "/about", "/_enid/edit", "/_enid/assets/logo.png"]) assert.equal(sts(proxy, path), "max-age=31536000", path);
    assert.equal(sts(enidProxy({ hsts: false })), null, "off");
    assert.equal(sts(enidProxy({ hsts: { maxAge: 600 } })), "max-age=600");
    assert.equal(sts(enidProxy({ resource: "http://localhost:3000" })), null, "resource wins over ENID_RESOURCE");
  });
  withEnv({ NODE_ENV: "production", ENID_RESOURCE: undefined }, () => {
    assert.equal(sts(enidProxy()), null);
    assert.equal(sts(enidProxy({ resource: "https://www.example.com" })), "max-age=31536000");
  });
  withEnv({ NODE_ENV: "development", ENID_RESOURCE: "https://www.example.com" }, () => {
    assert.equal(sts(enidProxy()), null, "development, even with an https address");
  });
  withEnv({ NODE_ENV: "production", ENID_RESOURCE: "https://www.example.com" }, () => {
    // The rest of what the proxy sets is unchanged.
    const response = enidProxy()(new NextRequest("https://www.example.com/"));
    assert.match(response.headers.get("content-security-policy") ?? "", /nonce-/);
    assert.ok(response.cookies.get("__Host-enid-csrf"));
  });
  assert.throws(() => enidProxy({ hsts: { preload: true } }), /preload needs includeSubDomains/, "checked when the proxy is made");
});

await test("the session token (Track A2): a first page load carries it to its own render; other requests stay as sent", () => {
  const proxy = enidProxy();
  const forwarded = (r: Response) => r.headers.get("x-middleware-request-cookie");
  const get = proxy(new NextRequest("https://www.example.com/todos"));
  const set = get.cookies.get("__Host-enid-csrf")?.value ?? "";
  assert.match(set, /^[A-Za-z0-9_-]{43}$/, "the browser gets a token");
  assert.equal(forwarded(get), `__Host-enid-csrf=${set}`, "and the page rendered now sees the same one");
  const withJar = proxy(new NextRequest("https://www.example.com/todos", { headers: { cookie: "test=1" } }));
  assert.match(forwarded(withJar) ?? "", /^test=1; __Host-enid-csrf=[A-Za-z0-9_-]{43}$/);
  // A POST without cookies (the CLI, a bearer token) must stay cookie-less to the cross-site check.
  const post = proxy(new NextRequest("https://www.example.com/_enid/api/freeze", { method: "POST" }));
  assert.equal(forwarded(post), null);
  // A browser that has one keeps it.
  const kept = proxy(new NextRequest("https://www.example.com/", { headers: { cookie: `__Host-enid-csrf=${"a".repeat(43)}` } }));
  assert.equal(kept.cookies.get("__Host-enid-csrf"), undefined);
});

console.log(`\n${passed} tests passed`);
