/**
 * Enid's error screens (@enidjs/next/errors): visitors never see an error's message or stack (it
 * can hold paths, ids, or data), only a reference code; the developer panel shows the error only
 * when NODE_ENV is "development"; and an error's text always renders as text, never as markup.
 * Security-relevant (threat T-05, XSS). Run: tsx test/errors.test.ts
 */
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describeError, EnidError, EnidGlobalError, fixPrompt } from "../src/errors";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const withNodeEnv = <T>(value: string | undefined, fn: () => T): T => {
  const saved = process.env.NODE_ENV;
  if (value === undefined) Reflect.deleteProperty(process.env, "NODE_ENV");
  else (process.env as Record<string, string>).NODE_ENV = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) Reflect.deleteProperty(process.env, "NODE_ENV");
    else (process.env as Record<string, string>).NODE_ENV = saved;
  }
};
const secret = Object.assign(new Error("db password=hunter2 at /srv/app/lib/db.ts"), { digest: "4021337" });
const hostile = Object.assign(new Error(`<script>alert(1)</script><img src=x onerror=alert(2)>`), { digest: "99" });

await test("visitors (production, test, unset): a reference code, never the message or stack", () => {
  for (const env of ["production", "test", undefined]) {
    const html = withNodeEnv(env, () => renderToStaticMarkup(createElement(EnidError, { error: secret, retry: () => {} })));
    assert.match(html, /Something went wrong on this page/, String(env));
    assert.match(html, /Reference: 4021337/, String(env));
    assert.doesNotMatch(html, /hunter2|\/srv\/app|db\.ts|at Object|Copy prompt/, String(env));
  }
});

await test("the developer panel only in development, with the error, the route, and the agent prompt button", () => {
  const html = withNodeEnv("development", () => renderToStaticMarkup(createElement(EnidError, { error: secret, retry: () => {} })));
  assert.match(html, /This page hit an error/);
  assert.match(html, /hunter2/);
  assert.match(html, /Copy prompt for Claude Code/);
  assert.match(html, /\/_next\/mcp/);
});

await test("an error's text is text: no markup from it reaches the page, in either screen", () => {
  for (const env of ["development", "production"]) {
    const html = withNodeEnv(env, () => renderToStaticMarkup(createElement(EnidError, { error: hostile })));
    assert.doesNotMatch(html, /<script|<img/i, env); // escaped text such as &lt;img onerror=…&gt; is harmless
  }
  const dev = withNodeEnv("development", () => renderToStaticMarkup(createElement(EnidError, { error: hostile })));
  assert.match(dev, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

await test("no inline style attribute (the page's CSP blocks them); the theme comes from the site's own stylesheet", () => {
  for (const env of ["development", "production"]) {
    const html = withNodeEnv(env, () => renderToStaticMarkup(createElement(EnidGlobalError, { error: secret, retry: () => {} })));
    assert.doesNotMatch(html, /\sstyle=/, env);
    assert.match(html, /<link rel="stylesheet" href="\/_enid\/theme.css"/, env);
    assert.match(html, /^<html lang="en"><head><link rel="stylesheet" href="\/_enid\/theme.css"[^>]*><title>[^<]+<\/title><\/head><body>/, `${env}: its own html and body, the theme and title hoisted into head`);
  }
});

await test("Try again calls retry (Next 16.4+), or reset on older Next; without either, no button", () => {
  const without = withNodeEnv("production", () => renderToStaticMarkup(createElement(EnidError, { error: secret })));
  assert.doesNotMatch(without, /<button[^>]*>Try again/);
  const reset = withNodeEnv("production", () => renderToStaticMarkup(createElement(EnidError, { error: secret, reset: () => {} })));
  assert.match(reset, /<button[^>]*>Try again/);
});

await test("describeError and fixPrompt take anything thrown, and the prompt names the route and the tools", () => {
  assert.deepEqual(describeError("plain"), { name: "Error", message: "plain", frames: [] });
  assert.deepEqual(describeError(null), { name: "Error", message: "null", frames: [] });
  assert.equal(describeError(new TypeError("x")).name, "TypeError");
  assert.ok(describeError(new Error("x")).frames.length <= 6);
  const stacked = Object.assign(new Error("y"), {
    stack: [
      "Error: y",
      "    at resolveErrorDev (http://localhost:3000/_next/static/chunks/node_modules_next_dist_compiled_react-server-dom-turbopack_x.js:1:1)",
      "    at Pricing (webpack-internal:///./components/pricing.tsx:12:9)",
      "    at processFullStringRow (http://localhost:3000/_next/static/chunks/node_modules_next_dist_compiled_react-server-dom-turbopack_x.js:2:2)",
    ].join("\n"),
  });
  assert.deepEqual(describeError(stacked).frames, ["at Pricing (webpack-internal:///./components/pricing.tsx:12:9)"], "the app's own frames first");
  const onlyLibrary = Object.assign(new Error("z"), { stack: "Error: z\n    at a (node_modules/x.js:1:1)" });
  assert.deepEqual(describeError(onlyLibrary).frames, ["at a (node_modules/x.js:1:1)"], "library frames when there is nothing else");
  const prompt = fixPrompt(secret, "/pricing");
  assert.match(prompt, /^Fix this error in my Enid app \(built on Next\.js\)\./);
  assert.match(prompt, /Route: \/pricing/);
  assert.match(prompt, /^Error: db password/m, "a plain Error is named once");
  assert.match(fixPrompt(new TypeError("bad"), "/"), /^Error: TypeError: bad$/m);
  assert.match(prompt, /Digest: 4021337/);
  assert.match(prompt, /get_errors/);
  assert.match(prompt, /enid check/);
  assert.match(prompt, /Do not weaken a security rule/);
});

console.log(`\n${passed} checks passed`);
