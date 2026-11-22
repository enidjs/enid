/**
 * Tests for the rich-text sanitizer (BUILD_PLAN M1-5, T-05, T-30).
 * Run: npx tsx src/richtext.test.ts
 */
import assert from "node:assert/strict";
import { RICH_TEXT_LIMITS, RichText } from "./richtext";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const p = (text: string, marks?: unknown[]) => ({
  type: "paragraph",
  content: [marks ? { type: "text", text, marks } : { type: "text", text }],
});
const doc = (...content: unknown[]) => ({ type: "doc", content });
const accepts = (d: unknown) => assert.ok(RichText.safeParse(d).success, JSON.stringify(d).slice(0, 120));
const refuses = (d: unknown, message?: RegExp) => {
  const r = RichText.safeParse(d);
  assert.equal(r.success, false, `accepted: ${JSON.stringify(d).slice(0, 120)}`);
  if (message && !r.success) assert.match(r.error.issues.map((i) => i.message).join(" | "), message);
};

test("a document of paragraphs, headings, lists, quotes, breaks, and marks is accepted", () => {
  accepts(doc());
  accepts(
    doc(
      { type: "heading", level: 2, content: [{ type: "text", text: "Title" }] },
      p("Plain"),
      { type: "paragraph", content: [{ type: "text", text: "a" }, { type: "break" }, { type: "text", text: "b" }] },
      p("Bold link", [{ type: "bold" }, { type: "italic" }, { type: "code" }, { type: "link", href: "/pricing" }]),
      {
        type: "list",
        ordered: true,
        items: [
          { type: "listItem", content: [p("one")] },
          { type: "listItem", content: [p("two")] },
        ],
      },
      { type: "quote", content: [p("quoted")] },
    ),
  );
});

test("node types outside the allowlist are refused, never dropped", () => {
  for (const node of [
    { type: "html", html: "<script>alert(1)</script>" },
    { type: "script", content: [] },
    { type: "image", src: "/a.jpg" },
    { type: "iframe", src: "https://example.com" },
    { type: "heading", level: 1, content: [] },
    { type: "heading", level: 5, content: [] },
  ]) {
    refuses(doc(node));
  }
  refuses({ type: "doc", content: [{ type: "paragraph", content: [{ type: "html", html: "<b>x</b>" }] }] });
  refuses({ type: "fragment", content: [] });
  refuses("<p>html is not rich text</p>");
});

test("unknown keys are refused at every level", () => {
  refuses({ type: "doc", content: [], html: "<script>" });
  refuses(doc({ type: "paragraph", content: [], style: "color:red" }));
  refuses(doc({ type: "paragraph", content: [{ type: "text", text: "x", onclick: "alert(1)" }] }));
  refuses(doc(p("x", [{ type: "link", href: "/a", target: "_blank" }])));
  refuses(doc(p("x", [{ type: "bold", class: "evil" }])));
});

test("marks: only bold, italic, code, and link; each at most once; links must be safe URLs", () => {
  refuses(doc(p("x", [{ type: "underline" }])));
  refuses(doc(p("x", [{ type: "style", css: "x" }])));
  refuses(doc(p("x", [{ type: "bold" }, { type: "bold" }])), /Each mark may appear once/);
  for (const href of [
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,x",
    "//evil.example",
    "vbscript:x",
    "http://example.com",
  ]) {
    refuses(doc(p("x", [{ type: "link", href }])), /This URL is refused/);
  }
  accepts(doc(p("x", [{ type: "link", href: "https://example.com" }])));
  accepts(doc(p("x", [{ type: "link", href: "mailto:a@example.com" }])));
});

test("text runs are non-empty plain strings; script-looking text is just text", () => {
  refuses(doc({ type: "paragraph", content: [{ type: "text", text: "" }] }));
  refuses(doc({ type: "paragraph", content: [{ type: "text", text: 5 }] }));
  accepts(doc(p("<script>alert(1)</script>")));
});

test("nesting, node count, and text length are capped", () => {
  let nested: unknown = p("deep");
  for (let i = 0; i < RICH_TEXT_LIMITS.maxDepth; i++) nested = { type: "quote", content: [nested] };
  refuses(doc(nested), /nested 7 levels deep; the limit is 6/);
  let ok: unknown = p("deep");
  for (let i = 0; i < RICH_TEXT_LIMITS.maxDepth - 1; i++) ok = { type: "quote", content: [ok] };
  accepts(doc(ok));

  const runs = Array.from({ length: 400 }, () => ({ type: "text", text: "x" }));
  refuses(doc(...Array.from({ length: 5 }, () => ({ type: "paragraph", content: runs }))), /nodes; the limit is 2000/);

  const long = Array.from({ length: 6 }, () => p("y".repeat(10_000)));
  refuses(doc(...long), /characters; the limit is 50000/);
});

console.log(`\n${passed} tests passed`);
