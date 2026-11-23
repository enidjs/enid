/**
 * The first primitives: rendering and registry validation (BUILD_PLAN M1-4).
 * Run: tsx test/primitives.test.tsx
 */
import assert from "node:assert/strict";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRegistry, validateTree, type ComponentDef, type Instance } from "@enidjs/core";
import { box, button, image, link, PRIMITIVES, stack, text } from "../src/index";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

/** Parses props with the component's schema (applying defaults), then renders to HTML. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any primitive
const html = (def: ComponentDef<any>, props: Record<string, unknown>, slots: Record<string, unknown> = {}) =>
  renderToStaticMarkup(def.render(def.props.parse(props), slots) as ReactElement);

test("the primitives register as box@1, button@1, image@1, link@1, richtext@1, stack@1, text@1", () => {
  assert.deepEqual(createRegistry(PRIMITIVES).refs(), ["box@1", "button@1", "image@1", "link@1", "richtext@1", "stack@1", "text@1"]);
});

test("text renders as text, never as HTML", () => {
  assert.equal(
    html(text, { text: "Hello <b>world</b> & friends" }),
    '<p class="enid-text">Hello &lt;b&gt;world&lt;/b&gt; &amp; friends</p>',
  );
  assert.equal(
    html(text, { text: "Title", as: "h1", size: "2xl", weight: "bold" }),
    '<h1 class="enid-text enid-size-2xl enid-weight-bold">Title</h1>',
  );
});

test("box and stack render their children slot", () => {
  const child = <span>child</span>;
  assert.equal(
    html(box, { as: "section", padding: "md" }, { children: child }),
    '<section class="enid-box enid-padding-md"><span>child</span></section>',
  );
  assert.equal(
    html(stack, { direction: "horizontal", gap: "sm", wrap: true }, { children: child }),
    '<div class="enid-stack enid-direction-horizontal enid-gap-sm enid-wrap"><span>child</span></div>',
  );
  assert.equal(html(box, {}), '<div class="enid-box"></div>');
});

test("image renders lazily with required alt text", () => {
  assert.equal(
    html(image, { src: "/media/a.jpg", alt: "A dog", width: 640, height: 480, fit: "cover" }),
    '<img src="/media/a.jpg" alt="A dog" width="640" height="480" loading="lazy" decoding="async" class="enid-image enid-fit-cover"/>',
  );
  assert.equal(image.props.safeParse({ src: "/a.jpg" }).success, false, "alt is required");
});

test("link opens a new tab only with noopener noreferrer, and can wrap children", () => {
  assert.equal(html(link, { href: "/pricing", text: "Pricing" }), '<a href="/pricing" class="enid-link">Pricing</a>');
  assert.equal(
    html(link, { href: "https://example.com", text: "Out", newTab: true }),
    '<a href="https://example.com" class="enid-link" target="_blank" rel="noopener noreferrer">Out</a>',
  );
  assert.equal(html(link, { href: "#top" }, { children: <span>Top</span> }), '<a href="#top" class="enid-link"><span>Top</span></a>');
});

test("button is a real button, or a link styled as one", () => {
  assert.equal(
    html(button, { label: "Send" }),
    '<button type="button" class="enid-button enid-variant-primary enid-size-md">Send</button>',
  );
  assert.equal(
    html(button, { label: "Book", href: "/book", variant: "ghost", size: "lg" }),
    '<a href="/book" class="enid-button enid-variant-ghost enid-size-lg">Book</a>',
  );
});

test("a page tree of primitives validates; class, style, handler, and HTML props do not exist", () => {
  const registry = createRegistry(PRIMITIVES);
  const t = (id: string, props: Record<string, unknown>): Instance => ({ id, component: "text@1", props });
  const page: Record<string, Instance[]> = {
    main: [
      {
        id: "hero",
        component: "box@1",
        props: { as: "section" },
        slots: { children: [t("h", { text: "Hi", as: "h1" }), { id: "cta", component: "button@1", props: { label: "Go", href: "/go" } }] },
      },
    ],
  };
  assert.deepEqual(validateTree(registry, page), []);
  const bad = validateTree(registry, {
    main: [
      {
        id: "a",
        component: "text@1",
        props: { text: "x", className: "evil", style: "x", onClick: "alert(1)", dangerouslySetInnerHTML: { __html: "<b>" } },
      },
      { id: "b", component: "text@1", props: { text: "x" }, slots: { children: [t("c", { text: "y" })] } },
      { id: "d", component: "link@1", props: { href: "javascript:alert(1)" } },
    ],
  });
  assert.deepEqual(
    bad.map((f) => `${f.instanceId}:${f.code}`),
    ["a:prop.unknown", "a:prop.unknown", "a:prop.unknown", "a:prop.unknown", "b:slot.unknown", "d:prop.invalid"],
  );
});

console.log(`\n${passed} tests passed`);
