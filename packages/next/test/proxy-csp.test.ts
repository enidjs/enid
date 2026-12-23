/**
 * The page policy from the proxy. In development only: 'unsafe-eval' in script-src, where React
 * needs it for its error stacks (without it every page shows a false "eval() is not supported"
 * error), and inline styles in style-src, which Next's dev tools inject without a nonce. Strict in
 * production, in tests, and when NODE_ENV is unset. The site editor and Enid Auth's pages keep their
 * own policies.
 * Security-critical (threat T-05). Run: tsx test/proxy-csp.test.ts
 */
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { pageFor } from "@enidjs/auth";
import { enidProxy } from "../src/proxy";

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
const csp = (path = "/") => enidProxy()(new NextRequest(`https://www.example.com${path}`)).headers.get("content-security-policy") ?? "";
const scriptSrc = (policy: string) => policy.split("; ").find((d) => d.startsWith("script-src")) ?? "";

await test("production, test, and an unset NODE_ENV: no 'unsafe-eval' on any page", () => {
  for (const NODE_ENV of ["production", "test", undefined]) {
    withEnv({ NODE_ENV }, () => {
      for (const path of ["/", "/about", "/todos/42"]) {
        const policy = csp(path);
        assert.match(policy, /script-src 'nonce-[A-Za-z0-9+/]+=*' 'strict-dynamic'/, `${NODE_ENV} ${path}`);
        assert.doesNotMatch(policy, /unsafe-eval|unsafe-inline/, `${NODE_ENV} ${path}`);
      }
    });
  }
});

await test("development: 'unsafe-eval' in script-src (React), inline styles in style-src (Next's dev tools), nothing else", () => {
  withEnv({ NODE_ENV: "development" }, () => {
    const policy = csp("/");
    assert.match(scriptSrc(policy), /^script-src 'nonce-[A-Za-z0-9+/]+=*' 'strict-dynamic' 'unsafe-eval'$/);
    assert.equal(
      policy.split("; ").find((d) => d.startsWith("style-src")),
      "style-src 'self' 'unsafe-inline'",
    );
    assert.equal(policy.match(/unsafe-eval/g)?.length, 1);
    assert.equal(policy.match(/unsafe-inline/g)?.length, 1);
  });
});

await test("the site editor sends its own policy in every environment (the proxy sets none there)", () => {
  for (const NODE_ENV of ["production", "development"]) {
    withEnv({ NODE_ENV }, () => assert.equal(csp("/_enid/edit"), "", NODE_ENV));
  }
});

await test("Enid Auth's pages send their own policy too, which lets their one script run and nothing else", async () => {
  const PAGES = ["/_enid/sign-in", "/_enid/sign-in/email", "/_enid/sign-in/enroll", "/_enid/account"];
  for (const NODE_ENV of ["production", "development"])
    withEnv({ NODE_ENV }, () => {
      for (const path of PAGES) assert.equal(csp(path), "", `${NODE_ENV} ${path}: the proxy sets no policy over the page's own`);
      // Only those pages: every address beside them has the page policy.
      for (const path of ["/_enid/sign-in-help", "/_enid/accounts", "/_enid/account/more", "/sign-in", "/account", "/_enid/approvals"])
        assert.match(csp(path), /script-src 'nonce-/, `${NODE_ENV} ${path}`);
    });
  for (const path of PAGES) {
    const page = pageFor(new Request(`https://www.example.com${path}`), { siteName: "Example", email: true });
    assert.ok(page, path);
    const own = page.headers.get("content-security-policy") ?? "";
    assert.match(own, /^default-src 'none'; script-src 'self'; /, path);
    assert.match(own, /frame-ancestors 'none'/, path);
    assert.doesNotMatch(own, /unsafe-|nonce-|strict-dynamic|https?:/, path);
    const scripts = [...(await page.text()).matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]);
    assert.deepEqual(scripts, [' src="/_enid/auth/client.js"'], `${path}: one script, from this site`);
  }
});

console.log(`\n${passed} checks passed`);
