/**
 * The page policy from the proxy. In development only: 'unsafe-eval' in script-src, where React
 * needs it for its error stacks (without it every page shows a false "eval() is not supported"
 * error), and inline styles in style-src, which Next's dev tools inject without a nonce. Strict in
 * production, in tests, and when NODE_ENV is unset. The site editor keeps its own policy.
 * Security-critical (threat T-05). Run: tsx test/proxy-csp.test.ts
 */
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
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
    assert.equal(policy.split("; ").find((d) => d.startsWith("style-src")), "style-src 'self' 'unsafe-inline'");
    assert.equal(policy.match(/unsafe-eval/g)?.length, 1);
    assert.equal(policy.match(/unsafe-inline/g)?.length, 1);
  });
});

await test("the site editor sends its own policy in every environment (the proxy sets none there)", () => {
  for (const NODE_ENV of ["production", "development"]) {
    withEnv({ NODE_ENV }, () => assert.equal(csp("/_enid/edit"), "", NODE_ENV));
  }
});

console.log(`\n${passed} checks passed`);
