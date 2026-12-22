/**
 * Validation step 2, deterministic quality (BUILD_PLAN M4-4): each check alone, as warnings with a
 * fix, and the page budget against policy:quality.
 * Run: tsx src/quality.test.ts
 */
import assert from "node:assert/strict";
import {
  expandComposites,
  expandPage,
  MAX_EXPANDED_CHARS,
  MAX_EXPANDED_NODES,
  MAX_EXPANSION,
  pageQualityFindings,
  QualityPolicy,
  QUALITY_DEFAULTS,
  seoLintFindings,
  pageRemovalFindings,
} from "./quality";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const codes = (data: unknown, policy = {}) => pageQualityFindings("home", data, policy).map((f) => f.code);
const inst = (id: string, component: string, props: Record<string, unknown>, slots?: Record<string, unknown[]>) => ({
  id,
  component,
  props,
  ...(slots ? { slots } : {}),
});
const doc = (...blocks: unknown[]) => inst("t", "richtext@1", { doc: { type: "doc", content: blocks } });
const text = (t: string, marks?: unknown[]) => ({ type: "text", text: t, ...(marks ? { marks } : {}) });

test("a clean page has no findings, and every finding is a warning at step quality", () => {
  const page = {
    title: "Roof repair in Leeds",
    slots: {
      main: [
        inst("img", "image@1", { src: "/a.png", alt: "A repaired slate roof" }),
        doc(
          { type: "heading", level: 2, content: [text("Prices")] },
          { type: "paragraph", content: [text("See our prices", [{ type: "link", href: "/prices" }])] },
        ),
      ],
    },
  };
  assert.deepEqual(codes(page), []);
  const found = pageQualityFindings("home", { slots: { main: [inst("i", "image@1", { src: "/a.png", alt: " " })] } });
  assert.equal(found.length, 1);
  for (const f of found) assert.deepEqual([f.level, f.step, f.nodeId, f.instanceId], ["warning", "quality", "home", "i"]);
});

test("accessibility: missing alt text, a skipped heading level, and link text that says nothing", () => {
  assert.deepEqual(codes({ slots: { main: [inst("i", "image@1", { src: "/a.png", alt: " " })] } }), ["a11y.alt"]);
  assert.deepEqual(codes({ slots: { main: [inst("i", "image@1", { src: "/a.png" })] } }), ["a11y.alt"], "no alt at all");
  assert.deepEqual(codes({ slots: { main: [inst("i", "image@1", { src: "/a.png", alt: "" })] } }), [], "an empty alt is decorative");
  assert.deepEqual(codes({ slots: { main: [inst("v", "embed@1", { src: "/v", provider: "youtube" })] } }), [], "not an image");
  // text@1 sets its heading level with `as`, and reads in order with rich text.
  const h = (id: string, as: string) => inst(id, "text@1", { text: "x", as });
  assert.deepEqual(codes({ slots: { main: [h("a", "h2"), doc({ type: "heading", level: 3, content: [] })] } }), []);
  assert.deepEqual(codes({ slots: { main: [h("a", "h2"), h("b", "h4")] } }), ["a11y.heading_order"]);
  assert.deepEqual(
    codes({ slots: { main: [inst("l", "link@1", { href: "/x", text: "Learn more" })] } }),
    ["a11y.link_text"],
    "link@1 text",
  );
  assert.deepEqual(codes({ slots: { main: [doc({ type: "heading", level: 3, content: [text("x")] })] } }), ["a11y.heading_order"]);
  assert.deepEqual(
    codes({ slots: { main: [doc({ type: "heading", level: 2, content: [] }, { type: "heading", level: 3, content: [] })] } }),
    [],
  );
  for (const words of ["Click here", "here", "Read more…", "LEARN MORE"])
    assert.deepEqual(
      codes({ slots: { main: [doc({ type: "paragraph", content: [text(words, [{ type: "link", href: "/x" }])] })] } }),
      ["a11y.link_text"],
      words,
    );
  assert.deepEqual(codes({ slots: { main: [inst("b", "button@1", { href: "/x", label: "click here" })] } }), ["a11y.link_text"]);
  assert.deepEqual(codes({ slots: { main: [inst("b", "button@1", { href: "/x", label: "Book a survey" })] } }), []);
});

test("leftover artifacts: placeholder words, template braces, and example domains", () => {
  for (const value of ["Lorem ipsum dolor sit amet", "Price: TODO", "Opening hours TBD", "Hello {{name}}", "Your [placeholder] here"])
    assert.deepEqual(codes({ title: value }), ["artifact.text"], value);
  assert.deepEqual(codes({ title: "Todo lists for roofers" }), [], "a word, not a marker");
  assert.deepEqual(codes({ slots: { main: [inst("b", "button@1", { href: "https://www.example.com/x", label: "Our prices" })] } }), [
    "artifact.example_link",
  ]);
  assert.deepEqual(codes({ slots: { main: [inst("b", "button@1", { href: "https://example.company.co/x", label: "Our prices" })] } }), []);
});

test("every finding names its instance, so a second TODO elsewhere is a second finding", () => {
  const f = pageQualityFindings("home", {
    title: "Roofs",
    slots: {
      main: [inst("hero", "button@1", { href: "/q", label: "TODO" }), inst("box2", "button@1", { href: "/r", label: "TODO: prices" })],
    },
  });
  assert.deepEqual(
    f.map((x) => [x.code, x.instanceId]),
    [
      ["artifact.text", "hero"],
      ["artifact.text", "box2"],
    ],
  );
  assert.match(f[0]?.message ?? "", /Instance "hero" on "home" still holds a TODO in label/);
});

test("a composite's parts are named as parts: an instance with the same id is not the same place", () => {
  const resolve = (ref: string) =>
    ref === "site.hero@1" ? { tree: [inst("subhead", "text@1", { text: { $prop: "subhead" } })], defaults: {} } : undefined;
  const part = pageQualityFindings(
    "home",
    expandComposites({ slots: { main: [inst("hero", "site.hero@1", { subhead: "TODO" })] } }, resolve),
  );
  const lookalike = pageQualityFindings("home", { slots: { main: [inst("hero/subhead", "text@1", { text: "TODO" })] } });
  assert.equal(part[0]?.instanceId, lookalike[0]?.instanceId, "the same id");
  assert.notEqual(part[0]?.message, lookalike[0]?.message, "but not the same place in words");
  assert.match(part[0]?.message ?? "", /^Part "subhead" of instance "hero" on "home"/);
});

test("outlets are filled in place: headings read in the order they show", () => {
  const resolve = (ref: string) =>
    ref === "site.section@1"
      ? { tree: [inst("h", "text@1", { text: "Services", as: "h2" }), inst("o", "outlet@1", { slot: "items" })], defaults: {} }
      : undefined;
  const page = { slots: { main: [inst("s", "site.section@1", {}, { items: [inst("i1", "text@1", { text: "Drains", as: "h3" })] })] } };
  assert.deepEqual(codes(expandComposites(page, resolve)), [], "h2 then the item's h3");
});

test("the page budget: images, embeds, and depth, against defaults or policy:quality", () => {
  const images = Array.from({ length: QUALITY_DEFAULTS.maxImages + 1 }, (_, i) => inst(`i${i}`, "image@1", { src: `/${i}.png`, alt: "x" }));
  assert.deepEqual(codes({ slots: { main: images } }), ["budget.images"]);
  assert.deepEqual(codes({ slots: { main: images } }, { maxImages: 100 }), []);
  const embeds = Array.from({ length: 6 }, (_, i) => inst(`e${i}`, "embed@1", { provider: "youtube", id: "x" }));
  assert.deepEqual(codes({ slots: { main: embeds } }), ["budget.embeds"]);
  let deep: unknown = inst("leaf", "box@1", {});
  for (let i = 0; i < 13; i++) deep = inst(`b${i}`, "box@1", {}, { main: [deep] });
  assert.deepEqual(codes({ slots: { main: [deep] } }), ["budget.depth"]);
  assert.equal(QualityPolicy.safeParse({ maxImages: 5, other: 1 }).success, false, "unknown keys are refused");
});

test("SEO lint: title and description lengths, and duplicates with another indexed page", () => {
  const good = {
    title: "Roof repair in Leeds",
    seo: { description: "Slate and tile roof repairs across Leeds, with a written quote in two days." },
  };
  assert.deepEqual(seoLintFindings("home", good, []), []);
  const lint = (data: unknown, others: { id: string; data: unknown }[] = []) => seoLintFindings("home", data, others).map((f) => f.code);
  assert.deepEqual(lint({ title: "Home" }), ["seo.title", "seo.description"]);
  assert.deepEqual(lint(good, [{ id: "about", data: good }]), ["seo.duplicate_title", "seo.duplicate_description"]);
  assert.deepEqual(lint(good, [{ id: "about", data: { ...good, noindex: true } }]), [], "a page not indexed is not a duplicate");
  assert.deepEqual(lint({ ...good, noindex: true, title: "x" }), [], "a page not indexed is not linted");
});

test("text that reads more than one way is a warning, once per place: bidi controls, and words in two scripts", () => {
  const page = (t: string, title = "Home") => ({ title, slots: { main: [inst("t", "text@1", { text: t })] } });
  assert.deepEqual(codes(page("Call Jоe today")), ["text.unclear"]);
  assert.deepEqual(codes(page("Price ‮$9")), ["text.unclear"]);
  assert.deepEqual(codes(page("Call Jоe or Mаry")), ["text.unclear", "text.unclear"], "each word is its own place");
  for (const t of ["Лучший сантехник в городе", "Kayıt formu açık", "Vitamin B and the α form", "ООО Ромашка"])
    assert.deepEqual(codes(page(t, "Главная")), [], t);
});

test("expansion stops, and says so, past its limits: nesting deeper than MAX_EXPANSION, or too many pieces", () => {
  // A composite that places itself never ends.
  const loop = (ref: string) => (ref === "site.loop@1" ? { tree: [inst("again", "site.loop@1", {})], defaults: {} } : undefined);
  const deep = expandPage({ slots: { main: [inst("l", "site.loop@1", {})] } }, loop);
  assert.match(deep.problem ?? "", new RegExp(`nest more than ${MAX_EXPANSION} deep`));
  // As render.tsx: composites 33 levels deep (depth 0 to 32) expand; one more is refused.
  const chain = (n: number) => (ref: string) => {
    const at = /^site\.c(\d+)@1$/.exec(ref);
    if (!at) return undefined;
    const i = Number(at[1]);
    return { tree: i < n ? [inst(`c${i + 1}`, `site.c${i + 1}@1`, {})] : [inst("t", "text@1", { text: "end" })], defaults: {} };
  };
  assert.equal(expandPage({ slots: { main: [inst("c0", "site.c0@1", {})] } }, chain(32)).problem, undefined, "depth 32 renders");
  assert.match(expandPage({ slots: { main: [inst("c0", "site.c0@1", {})] } }, chain(33)).problem ?? "", /nest more than/);
  // 400 instances of a 200-part composite: more pieces than a page may check.
  const wide = (ref: string) =>
    ref === "site.wide@1"
      ? { tree: Array.from({ length: 200 }, (_, i) => inst(`p${i}`, "text@1", { text: `Part ${i}` })), defaults: {} }
      : undefined;
  const many = expandPage({ slots: { main: Array.from({ length: 400 }, (_, i) => inst(`w${i}`, "site.wide@1", {})) } }, wide);
  assert.match(many.problem ?? "", new RegExp(`more than ${MAX_EXPANDED_NODES} pieces`));
  // Outlets count each copy of the children they place: 2000 outlets of 100 children is 200000.
  const outlets = (ref: string) =>
    ref === "site.copies@1"
      ? { tree: Array.from({ length: 2000 }, (_, i) => inst(`o${i}`, "outlet@1", { slot: "items" })), defaults: {} }
      : undefined;
  const kids = Array.from({ length: 100 }, (_, i) => inst(`k${i}`, "text@1", { text: `Child ${i}` }));
  const t = performance.now();
  const copied = expandPage({ slots: { main: [inst("c", "site.copies@1", {}, { items: kids })] } }, outlets);
  assert.match(copied.problem ?? "", /more than/);
  assert.ok(performance.now() - t < 1000, "refused quickly");
  // Text counts too: 2000 parts that each show a 20 KB default are 40 million characters.
  const heavy = (ref: string) =>
    ref === "site.heavy@1"
      ? {
          tree: Array.from({ length: 2000 }, (_, i) => inst(`h${i}`, "text@1", { text: { $prop: "t" } })),
          defaults: { t: "x".repeat(20_000) },
        }
      : undefined;
  const long = expandPage({ slots: { main: [inst("h", "site.heavy@1", {})] } }, heavy);
  assert.match(long.problem ?? "", new RegExp(`more than ${MAX_EXPANDED_CHARS} characters`));
  // Within the limits, no problem.
  const few = expandPage({ slots: { main: [inst("w", "site.wide@1", {})] } }, wide);
  assert.equal(few.problem, undefined);
});

test("text in a list is read for unclear text too", () => {
  const page = { title: "Home", slots: { main: [inst("l", "text@1", { items: ["Fast", "‮tsepaehc eht"] })] } };
  assert.deepEqual(codes(page), ["text.unclear"]);
});

test("a page left empty, or without most of what it had, is reported; an edit, a move, and an addition are not", () => {
  const box = (id: string, ...inside: unknown[]) => inst(id, "box@1", {}, inside.length ? { content: inside } : undefined);
  const page = (...main: unknown[]) => ({ slots: { main } });
  const found = (before: unknown, after: unknown) => pageRemovalFindings("home", before, after).map((f) => [f.level, f.code]);
  const four = page(box("a"), box("b"), box("c"), box("d"));
  assert.deepEqual(found(four, page()), [["warning", "page.emptied"]]);
  assert.deepEqual(found(four, {}), [["warning", "page.emptied"]]);
  assert.deepEqual(found(four, page(box("a"))), [["warning", "page.mostly_removed"]]);
  assert.deepEqual(found(four, page(box("a"), box("b"))), [], "half is not most");
  assert.deepEqual(found(four, page(box("wrap", box("a"), box("b"), box("c"), box("d")))), [], "moved, not removed");
  assert.deepEqual(found(four, page(box("w"), box("x"), box("y"), box("z"))), [["warning", "page.mostly_removed"]], "replaced");
  assert.deepEqual(found(page(box("wrap", box("a"), box("b"), box("c"))), page(box("wrap", box("a")))), [
    ["warning", "page.mostly_removed"],
  ]);
  assert.deepEqual(found({}, page(box("a"))), []);
  assert.deepEqual(found({}, {}), [], "it was empty already");
  assert.match(pageRemovalFindings("home", four, page(box("a")))[0]?.message ?? "", /3 of its 4 sections/);
});

console.log(`\n${passed} tests passed`);
