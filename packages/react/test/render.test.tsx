/**
 * Renderer, rich-text rendering, and Content-Security-Policy (BUILD_PLAN M1-5; T-05).
 * Run: tsx --tsconfig tsconfig.test.json test/render.test.tsx
 */
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildComposites, createRegistry, OUTLET, type Instance } from "@enidjs/core";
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

test("development only: 'unsafe-eval' in script-src and inline styles in style-src; otherwise neither", () => {
  const nonce = createNonce();
  const directives = (csp: string) => Object.fromEntries(csp.split("; ").map((d) => [d.split(" ")[0], d]));
  const strict = contentSecurityPolicy({ nonce });
  for (const csp of [strict, contentSecurityPolicy({ nonce, development: false })]) {
    assert.doesNotMatch(csp, /unsafe-eval|unsafe-inline/);
    assert.equal(directives(csp)["style-src"], `style-src 'self' 'nonce-${nonce}'`);
  }
  const dev = contentSecurityPolicy({ nonce, development: true });
  const d = directives(dev);
  assert.equal(d["script-src"], `script-src 'nonce-${nonce}' 'strict-dynamic' 'unsafe-eval'`, "scripts still need the nonce");
  assert.equal(d["style-src"], "style-src 'self' 'unsafe-inline'", "no nonce, which would cancel 'unsafe-inline'");
  assert.equal(dev.match(/unsafe-eval/g)?.length, 1, "only script-src");
  assert.equal(dev.match(/unsafe-inline/g)?.length, 1, "only style-src");
  // Everything else is the same as the strict policy.
  for (const [name, value] of Object.entries(directives(strict)))
    if (name !== "script-src" && name !== "style-src") assert.equal(d[name], value, name);
  // Only the boolean true turns it on (a value from an untyped caller is not enough).
  assert.doesNotMatch(contentSecurityPolicy({ nonce, development: "true" as unknown as boolean }), /unsafe-eval|unsafe-inline/);
});

test("frames: none by default; with embeds, only the allowed players' hosts", () => {
  const nonce = createNonce();
  const frame = (embeds?: readonly ("youtube" | "vimeo")[]) =>
    contentSecurityPolicy({ nonce, ...(embeds ? { embeds } : {}) })
      .split("; ")
      .find((d) => d.startsWith("frame-src"));
  assert.equal(frame(), "frame-src 'none'");
  assert.equal(frame([]), "frame-src 'none'");
  assert.equal(frame(["youtube"]), "frame-src https://www.youtube-nocookie.com");
  assert.equal(frame(["vimeo", "youtube"]), "frame-src https://www.youtube-nocookie.com https://player.vimeo.com");
  assert.throws(() => contentSecurityPolicy({ nonce, embeds: ["evil" as "youtube"] }), /Use youtube, vimeo/);
});

test("an embed renders only for a provider the site allows", () => {
  const video = (provider: string, id: string) => ({
    main: [{ id: "v", component: "embed@1", props: { provider, id, title: "Our work" } }],
  });
  const refused = compileTree(registry, video("youtube", "dQw4w9WgXcQ"), policy, "test");
  assert.equal(refused.ok, false);
  assert.deepEqual(!refused.ok && refused.findings.map((f) => f.message), [
    'Instance "v" (embed@1) uses youtube, which this site does not allow. Add it to embeds in createEnidApp and enidProxy.',
  ]);
  const allowed = compileTree(registry, video("youtube", "dQw4w9WgXcQ"), { ...policy, embeds: ["youtube"] }, "test");
  assert.equal(allowed.ok, true);
  assert.equal(compileTree(registry, video("vimeo", "76979871"), { ...policy, embeds: ["youtube"] }, "test").ok, false);
});

test("an embed's poster (A3.8) loads only from this site or its image hosts, like any image", () => {
  const video = (poster: string) => ({
    main: [{ id: "v", component: "embed@1", props: { provider: "youtube", id: "dQw4w9WgXcQ", title: "Our work", poster } }],
  });
  const site = { ...policy, embeds: ["youtube"] as const };
  assert.equal(compileTree(registry, video("/media/van.jpg"), site, "test").ok, true);
  // Not the player's own thumbnail host: it is not in img-src, and the rules for frames are unchanged.
  const refused = compileTree(registry, video("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"), site, "test");
  assert.equal(refused.ok, false);
  assert.match(!refused.ok ? (refused.findings[0]?.message ?? "") : "", /i\.ytimg\.com/);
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

/* ---------------- composites (M3-1) ---------------- */

const card = {
  id: "component:card",
  type: "component" as const,
  data: {
    name: "site.card",
    version: 1,
    props: {
      title: { type: "text", max: 120 },
      level: { type: "enum", options: ["h2", "h3"], default: "h2" },
      pic: { type: "image" },
    },
    accepts: ["children"],
    slots: {
      root: [
        i(
          "frame",
          "box@1",
          { padding: "md", border: true },
          {
            children: [
              i("heading", "text@1", { text: { $prop: "title" }, as: { $prop: "level" } }),
              i("photo", "image@1", { src: { $prop: "pic" }, alt: "" }),
              i("body", OUTLET, { slot: "children" }),
            ],
          },
        ),
      ],
    },
  },
};
const deck = {
  id: "component:deck",
  type: "component" as const,
  data: {
    name: "site.deck",
    version: 1,
    props: { first: { type: "text", max: 100 } },
    slots: {
      root: [i("grid", "grid@1", { columns: 2 }, { children: [i("one", "site.card@1", { title: { $prop: "first" }, pic: "/deck.jpg" })] })],
    },
  },
};
const withCards = buildComposites(registry, [card, deck]);
const cmarkup = (slots: Record<string, Instance[]>) =>
  renderToStaticMarkup(createElement("div", null, renderTree(withCards.registry, slots, policy).main ?? null));

test("a composite renders as its tree: bindings filled, defaults applied, outlets replaced by the page's children", () => {
  assert.deepEqual(withCards.findings, []);
  const html = cmarkup({
    main: [i("c1", "site.card@1", { title: "Plans", pic: "/p.jpg" }, { children: [i("t", "text@1", { text: "From the page" })] })],
  });
  assert.equal(
    html,
    '<div><div class="enid-box enid-padding-md enid-border"><h2 class="enid-text">Plans</h2><img src="/p.jpg" alt="" loading="lazy" decoding="async" class="enid-image"/><p class="enid-text">From the page</p></div></div>',
  );
  assert.match(cmarkup({ main: [i("c1", "site.card@1", { title: "x", level: "h3", pic: "/p.jpg" })] }), /<h3 class="enid-text">x<\/h3>/);
});

test("composites nest, and inner ids are namespaced under the instance so keys stay unique", () => {
  const compiled = compileTree(
    withCards.registry,
    { main: [i("d", "site.deck@1", { first: "One" }), i("e", "site.deck@1", { first: "Two" })] },
    policy,
  );
  assert.ok(compiled.ok);
  const ids: string[] = [];
  const walk = (nodes: readonly { id: string; slots: Readonly<Record<string, readonly unknown[]>> }[]) => {
    for (const n of nodes) {
      ids.push(n.id);
      for (const list of Object.values(n.slots)) walk(list as never);
    }
  };
  walk(compiled.plan.main as never);
  assert.ok(ids.includes("d/grid") && ids.includes("d/one/frame") && ids.includes("e/one/heading"), ids.join(" "));
  assert.equal(new Set(ids).size, ids.length, "every id is unique");
});

test("a composite cannot render what its parts refuse: image hosts are checked inside it", () => {
  const off = compileTree(
    withCards.registry,
    { main: [i("c1", "site.card@1", { title: "x", pic: "https://evil.example/p.jpg" })] },
    policy,
  );
  assert.ok(!off.ok && off.findings[0]?.code === "url.host" && off.findings[0]?.instanceId === "c1/photo");
  const ok = compileTree(
    withCards.registry,
    { main: [i("c1", "site.card@1", { title: "x", pic: "https://cdn.example.com/p.jpg" })] },
    policy,
  );
  assert.ok(ok.ok);
});

test("a composite left out of the registry is an unknown component: refused, nothing rendered", () => {
  const broken = buildComposites(registry, [{ ...card, data: { ...card.data, props: {} } }]);
  assert.ok(broken.findings.length > 0);
  const r = compileTree(broken.registry, { main: [i("c1", "site.card@1", { title: "x", pic: "/p.jpg" })] }, policy);
  assert.ok(!r.ok && r.findings[0]?.code === "component.unknown");
  assert.throws(() => renderTree(broken.registry, { main: [i("c1", "site.card@1", { title: "x", pic: "/p.jpg" })] }, policy), RenderError);
});

console.log(`\n${passed} tests passed`);
