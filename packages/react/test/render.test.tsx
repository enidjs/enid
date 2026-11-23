/**
 * Renderer, rich-text rendering, and Content-Security-Policy (BUILD_PLAN M1-5; T-05).
 * Run: tsx --tsconfig tsconfig.test.json test/render.test.tsx
 */
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRegistry, type Instance } from "@enidjs/core";
import {
  compileTree,
  contentSecurityPolicy,
  createNonce,
  CspError,
  PRIMITIVES,
  RenderError,
  renderPlan,
  renderTree,
  type SitePolicy,
} from "../src/index";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const registry = createRegistry(PRIMITIVES);
const policy: SitePolicy = { imageHosts: ["cdn.example.com"] };
const i = (id: string, component: string, props: Record<string, unknown> = {}, slots?: Record<string, Instance[]>): Instance =>
  slots ? { id, component, props, slots } : { id, component, props };
const markup = (slots: Record<string, Instance[]>, slot = "main") =>
  renderToStaticMarkup(createElement("div", null, renderTree(registry, slots, policy)[slot] ?? null));

/* ---------------- renderer ---------------- */

test("a valid page tree renders nested, with schema defaults applied", () => {
  const page = {
    main: [
      i(
        "hero",
        "box@1",
        { as: "section", padding: "lg" },
        {
          children: [i("title", "text@1", { text: "Welcome", as: "h1" }), i("cta", "button@1", { label: "Book", href: "/book" })],
        },
      ),
    ],
  };
  assert.equal(
    markup(page),
    '<div><section class="enid-box enid-padding-lg"><h1 class="enid-text">Welcome</h1><a href="/book" class="enid-button enid-variant-primary enid-size-md">Book</a></section></div>',
  );
});

test("every top-level slot renders separately, for the layout to place", () => {
  const out = renderTree(registry, { main: [i("a", "text@1", { text: "Main" })], footer: [i("b", "text@1", { text: "Foot" })] }, policy);
  assert.deepEqual(Object.keys(out).sort(), ["footer", "main"]);
  assert.equal(renderToStaticMarkup(createElement("div", null, out.footer)), '<div><p class="enid-text">Foot</p></div>');
});

test("a tree with any finding renders nothing and reports every finding", () => {
  const bad = { main: [i("ok", "text@1", { text: "fine" }), i("x", "marquee@1"), i("y", "text@1", { text: "t", onClick: "alert(1)" })] };
  const compiled = compileTree(registry, bad, policy, "home");
  assert.equal(compiled.ok, false);
  assert.deepEqual(!compiled.ok && compiled.findings.map((f) => `${f.nodeId}/${f.instanceId}:${f.code}`), [
    "home/x:component.unknown",
    "home/y:prop.unknown",
  ]);
  assert.throws(
    () => renderTree(registry, bad, policy),
    (e: Error) => e instanceof RenderError && e.findings.length === 2 && /nothing was rendered/.test(e.message),
  );
});

test("image URLs must be same-site or on the site's image hosts", () => {
  const img = (src: string) => ({ main: [i("img", "image@1", { src, alt: "x" })] });
  assert.ok(compileTree(registry, img("/media/a.jpg"), policy).ok);
  assert.ok(compileTree(registry, img("https://cdn.example.com/a.jpg"), policy).ok);
  const other = compileTree(registry, img("https://tracker.example.net/pixel.gif"), policy);
  assert.equal(other.ok, false);
  assert.match(
    !other.ok ? (other.findings[0]?.message ?? "") : "",
    /host tracker\.example\.net is not in the site's image hosts \(cdn\.example\.com\)/,
  );
  assert.equal(
    compileTree(registry, img("https://cdn.example.com/a.jpg"), { imageHosts: [] }).ok,
    false,
    "no image hosts means same-site only",
  );
  // A link to another site is fine: the allowlist is for resources the page loads.
  assert.ok(compileTree(registry, { main: [i("l", "link@1", { href: "https://elsewhere.example", text: "x" })] }, policy).ok);
});

test("a plan is frozen and renders the same every time", () => {
  const compiled = compileTree(registry, { main: [i("t", "text@1", { text: "x" })] }, policy);
  assert.ok(compiled.ok);
  assert.ok(Object.isFrozen(compiled.plan) && Object.isFrozen(compiled.plan.main) && Object.isFrozen(compiled.plan.main?.[0]?.props));
  const once = renderToStaticMarkup(createElement("div", null, renderPlan(compiled.plan).main));
  assert.equal(renderToStaticMarkup(createElement("div", null, renderPlan(compiled.plan).main)), once);
});

/* ---------------- rich text ---------------- */

test("rich text renders its structure, with text as text and safe links", () => {
  const doc = {
    type: "doc",
    content: [
      { type: "heading", level: 2, content: [{ type: "text", text: "Why <us>" }] },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Fast", marks: [{ type: "bold" }] },
          { type: "break" },
          { type: "text", text: "pricing", marks: [{ type: "link", href: "/pricing" }, { type: "italic" }] },
        ],
      },
      {
        type: "list",
        ordered: false,
        items: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] }],
      },
      { type: "quote", content: [{ type: "paragraph", content: [{ type: "text", text: "q" }] }] },
    ],
  };
  assert.equal(
    markup({ main: [i("rt", "richtext@1", { doc })] }),
    '<div><div class="enid-richtext"><h2><span>Why &lt;us&gt;</span></h2><p><span><strong>Fast</strong></span><br/><span><em><a href="/pricing" class="enid-link">pricing</a></em></span></p><ul><li><p><span>a</span></p></li></ul><blockquote><p><span>q</span></p></blockquote></div></div>',
  );
  assert.equal(
    compileTree(registry, { main: [i("rt", "richtext@1", { doc: { type: "doc", content: [{ type: "html", html: "<b>" }] } })] }, policy).ok,
    false,
  );
});

/* ---------------- Content-Security-Policy ---------------- */

test("each nonce is fresh, 128 bits, base64", () => {
  const nonces = new Set(Array.from({ length: 100 }, createNonce));
  assert.equal(nonces.size, 100);
  for (const n of nonces) assert.match(n, /^[A-Za-z0-9+/]{22}==$/);
});

test("the policy allows scripts only by nonce, and images only from the site and its image hosts", () => {
  const nonce = createNonce();
  const csp = contentSecurityPolicy({ nonce, imageHosts: policy.imageHosts, reportPath: "/_enid/csp-report" });
  const directives = Object.fromEntries(csp.split("; ").map((d) => [d.split(" ")[0], d]));
  assert.equal(directives["script-src"], `script-src 'nonce-${nonce}' 'strict-dynamic'`);
  assert.equal(directives["img-src"], "img-src 'self' https://cdn.example.com");
  assert.equal(directives["object-src"], "object-src 'none'");
  assert.equal(directives["base-uri"], "base-uri 'none'");
  assert.equal(directives["frame-ancestors"], "frame-ancestors 'none'");
  assert.equal(directives["report-uri"], "report-uri /_enid/csp-report");
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
});

test("nothing can inject a directive into the header", () => {
  const nonce = createNonce();
  for (const host of [
    "evil.example; script-src *",
    "evil.example 'unsafe-inline'",
    "https://cdn.example.com",
    "*.example.com",
    "CDN.example.com",
    "",
  ]) {
    assert.throws(() => contentSecurityPolicy({ nonce, imageHosts: [host] }), CspError, host);
  }
  for (const bad of ["", "abc", "x'; script-src *", "a".repeat(22) + " 'unsafe-inline'"]) {
    assert.throws(() => contentSecurityPolicy({ nonce: bad }), CspError, bad);
  }
  for (const path of ["https://evil.example/r", "/r; script-src *", "/r r"]) {
    assert.throws(() => contentSecurityPolicy({ nonce, reportPath: path }), CspError, path);
  }
});

console.log(`\n${passed} tests passed`);
