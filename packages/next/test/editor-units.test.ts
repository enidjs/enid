/**
 * The site editor's pure parts: forms from prop schemas, the rich-text text format, and the
 * draft's operation merging and page reading (docs/proposals/2026-12-03-site-editor-plan.md, part 1).
 * Run: tsx test/editor-units.test.ts
 */
import assert from "node:assert/strict";
import {
  applyOperations,
  buildComposites,
  createRegistry,
  RichText,
  type Finding,
  type Graph,
  type GraphNode,
  type Instance,
  type Operation,
  type RichTextDoc,
} from "@enidjs/core";
import { PRIMITIVES } from "@enidjs/react";
import { starterGraph } from "@enidjs/starter-marketing";
import { fieldName, fieldsOf, groupFields, inputValue, labelOf, optionLabel, parseProps } from "../src/editor-forms";
import { docToText, textToDoc } from "../src/editor-richtext";
import { changeLines, dateWords, instanceName, partName, plainDescription, warningText } from "../src/editor-words";
import { freshId, idsIn, locate, mergeOps, pagesOf, withFreshIds } from "../src/editor-draft";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const seed = starterGraph({ demo: true });
const nodes = Object.entries(seed).map(([id, n]) => ({ id, type: n.type, data: n.data }));
const registry = buildComposites(createRegistry(PRIMITIVES), nodes).registry;
const def = (ref: string) => {
  const d = registry.get(ref);
  assert.ok(d, `${ref} is registered`);
  return d;
};
const form = (values: Record<string, string>) => new URLSearchParams(Object.entries(values).map(([k, v]) => [fieldName(k), v]));

/* ---------- words ---------- */

const siteGraph = new Map(nodes.map((n) => [n.id, { type: n.type, data: n.data }])) as unknown as Graph;
const named = (ref: string) => partName(ref, def(ref));

test("a part is named from what its component is, never as an id", () => {
  assert.equal(named("marketing.hero@1"), "Headline and photo");
  assert.equal(named("marketing.cta@1"), "Message with a button");
  assert.equal(named("marketing.faq-item@1"), "Question and answer");
  assert.equal(named("text@1"), "Text");
  assert.equal(partName("acme.opening-hours@2", null), "Opening hours", "an unknown component keeps its own name, as words");
  assert.equal(instanceName({ id: "f", component: "box@1", props: { as: "footer" } }, registry), "Footer");
  assert.equal(instanceName({ id: "f", component: "box@1", props: {} }, registry), "Box");
  assert.equal(
    plainDescription("Prices, and marketing.service items. See e.g. a.b", registry),
    "Prices, and “Service” items. See e.g. a.b",
  );
});

test("changes read as sentences, and one change is one line", () => {
  const known = { after: siteGraph, before: siteGraph, registry };
  const page = (siteGraph.get("home")?.data as { title: string }).title;
  const set = (prop: string, value: unknown): Operation =>
    ({ op: "setProp", nodeId: "home", instanceId: "hero", prop, value }) as Operation;
  assert.deepEqual(changeLines([set("headline", "Open late"), set("primaryHref", "/faq"), set("image", "/a.png")], known), [
    `Headline changed to “Open late”, in Headline and photo on “${page}”`,
    `Where the main button leads changed to “/faq”, in Headline and photo on “${page}”`,
    `Photo changed, in Headline and photo on “${page}”`,
  ]);
  const made = [
    { op: "createNode", nodeId: "about", type: "page", data: { title: "About us", slots: {} } },
    { op: "createNode", nodeId: "route:/about", type: "route", data: { page: "about" } },
  ] as unknown as Operation[];
  assert.deepEqual(changeLines(made, known), ["New page “About us” at /about"]);
  const gone = [{ op: "removeInstance", nodeId: "home", instanceId: "hero" }] as Operation[];
  assert.match(changeLines(gone, { ...known, after: new Map() })[0] ?? "", /^Headline and photo \(.+\) removed from “.+”$/);
  assert.deepEqual(changeLines([], known), []);
});

test("an operation the editor has no words for is still listed", () => {
  const other = [{ op: "setField", nodeId: "nowhere", path: ["x"], value: 1 }] as unknown as Operation[];
  const said = changeLines(other, { after: siteGraph, before: siteGraph, registry });
  assert.equal(said.length, 1);
  assert.match(said[0] ?? "", /nowhere/);
});

test("a warning is said for an owner; one the editor does not know is shown as written", () => {
  const known = { after: siteGraph, registry };
  const finding = (code: string, nodeId?: string) => ({ level: "warning", code, message: "as written", nodeId }) as unknown as Finding;
  assert.match(warningText(finding("visual.review"), known), /^This changes how your pages look\. Preview/);
  assert.match(warningText(finding("seo.title", "home"), known), /10 to 60 characters/);
  assert.equal(warningText(finding("something.new", "home"), known), "as written");
  assert.equal(warningText(finding("seo.title", "nowhere"), known), "as written");
});

test("dates are UTC, in words, with the year when it is another one", () => {
  const now = new Date("2026-12-25T12:00:00Z");
  assert.equal(dateWords("2026-12-25T09:05:00.000Z", now), "25 December, 09:05 UTC");
  assert.equal(dateWords("2025-01-02T23:59:00.000Z", now), "2 January 2025, 23:59 UTC");
  assert.equal(dateWords("not a date", now), "not a date");
});

/* ---------- forms ---------- */

test("words and photos come first, and every field is in exactly one group", () => {
  for (const ref of registry.refs()) {
    const fields = fieldsOf(def(ref));
    const { main, layout } = groupFields(fields);
    assert.deepEqual([...main, ...layout].map((f) => f.name).sort(), fields.map((f) => f.name).sort(), ref);
    assert.ok(!layout.some((f) => f.required), `${ref}: a field that must be filled in is never folded away`);
  }
  assert.equal(groupFields(fieldsOf(def("box@1"))).main.length, 0);
  assert.equal(groupFields(fieldsOf(def("text@1"))).main[0]?.name, "text");
});

test("choices read as words", () => {
  assert.equal(optionLabel("sm"), "Small");
  assert.equal(optionLabel("map-pin"), "Map pin");
  assert.equal(optionLabel("constructor"), "Constructor", "an inherited name is not a label");
});

test("labels read as words", () => {
  assert.equal(labelOf("primaryHref"), "Where the main button leads");
  assert.equal(labelOf("imageAlt"), "Photo description (read aloud to people who cannot see it)");
  assert.equal(labelOf("alt"), "Photo description (read aloud to people who cannot see it)");
  assert.equal(labelOf("columnsMd"), "Columns (tablets and larger)");
});

test("a composite's fields: text, image, link, with its own limits", () => {
  const fields = fieldsOf(def("marketing.hero@1"));
  const by = Object.fromEntries(fields.map((f) => [f.name, f]));
  assert.deepEqual(
    fields.map((f) => f.name),
    ["headline", "subhead", "image", "imageAlt", "primaryLabel", "primaryHref", "secondaryLabel", "secondaryHref"],
  );
  assert.equal(by.headline?.kind, "text");
  assert.equal(by.headline?.max, 120);
  assert.equal(by.subhead?.kind, "longtext");
  assert.equal(by.image?.kind, "image");
  assert.equal(by.primaryHref?.kind, "link");
});

test("enums, defaults and optional fields of a composite", () => {
  const by = Object.fromEntries(fieldsOf(def("marketing.service@1")).map((f) => [f.name, f]));
  assert.equal(by.icon?.kind, "enum");
  assert.ok((by.icon?.options ?? []).length > 3);
  assert.equal(by.linkLabel?.required, false);
  assert.equal(by.linkLabel?.default, "Learn more");
});

test("primitives: every field kind", () => {
  const kinds = (ref: string) => Object.fromEntries(fieldsOf(def(ref)).map((f) => [f.name, f]));
  const grid = kinds("grid@1");
  assert.equal(grid.columns?.kind, "number");
  assert.equal(grid.columns?.min, 1);
  assert.equal(grid.columns?.max, 12);
  assert.equal(grid.columns?.integer, true);
  assert.equal(grid.columns?.required, false);
  assert.equal(kinds("stack@1").wrap?.kind, "boolean");
  assert.equal(kinds("richtext@1").doc?.kind, "richtext");
  assert.equal(kinds("richtext@1").doc?.required, true);
  assert.equal(kinds("link@1").href?.kind, "link");
  assert.equal(kinds("image@1").src?.kind, "image");
  assert.equal(kinds("text@1").text?.kind, "longtext");
  assert.equal(kinds("box@1").as?.kind, "enum");
});

test("parseProps: values parsed, empty optional fields left out, the rest kept", () => {
  const d = def("button@1");
  const r = parseProps(d, fieldsOf(d), form({ label: "  Call us  ", href: "", variant: "secondary", size: "lg" }), {
    label: "Old",
    href: "/old",
  });
  assert.deepEqual(r.errors, {});
  assert.deepEqual(r.props, { label: "Call us", variant: "secondary", size: "lg" });
});

test("parseProps refuses a javascript: link through the component's own schema", () => {
  const d = def("button@1");
  for (const href of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    " javascript:alert(1)",
    "data:text/html,<script>",
    "//evil.example/x",
  ]) {
    const r = parseProps(d, fieldsOf(d), form({ label: "Go", href, variant: "primary", size: "md" }), {});
    assert.ok(r.errors.href, `refused ${href}`);
  }
  const ok = parseProps(d, fieldsOf(d), form({ label: "Go", href: "/contact", variant: "primary", size: "md" }), {});
  assert.deepEqual(ok.errors, {});
});

test("parseProps: an enum value outside its options, a number that is not one, an overlong text", () => {
  const g = def("grid@1");
  assert.ok(parseProps(g, fieldsOf(g), form({ columns: "two" }), {}).errors.columns);
  assert.ok(parseProps(g, fieldsOf(g), form({ columns: "13" }), {}).errors.columns);
  assert.ok(parseProps(g, fieldsOf(g), form({ columns: "1.5" }), {}).errors.columns);
  assert.deepEqual(parseProps(g, fieldsOf(g), form({ columns: "3" }), {}).props, { columns: 3 });
  const b = def("box@1");
  assert.ok(parseProps(b, fieldsOf(b), form({ as: "script" }), {}).errors.as);
  const h = def("marketing.hero@1");
  const long = parseProps(h, fieldsOf(h), form({ headline: "x".repeat(121) }), {});
  assert.ok(long.errors.headline);
});

test("parseProps: a checkbox is on only when it posts true; an unknown prop fails the strict schema", () => {
  const s = def("stack@1");
  assert.deepEqual(parseProps(s, fieldsOf(s), form({ wrap: "true", direction: "vertical" }), {}).props, {
    wrap: true,
    direction: "vertical",
  });
  assert.deepEqual(parseProps(s, fieldsOf(s), form({ direction: "vertical" }), {}).props, { direction: "vertical" });
  assert.deepEqual(parseProps(s, fieldsOf(s), form({ direction: "vertical" }), { wrap: true }).props, {
    wrap: false,
    direction: "vertical",
  });
  const r = parseProps(s, fieldsOf(s), form({ direction: "vertical" }), { onclick: "x" });
  assert.ok(Object.keys(r.errors).length > 0, "an unknown prop is refused");
});

test("parseProps: rich text goes through the sanitizer schema", () => {
  const d = def("richtext@1");
  const good = parseProps(d, fieldsOf(d), form({ doc: "## Hi\n\nSee [us](/contact)." }), {});
  assert.deepEqual(good.errors, {});
  assert.equal(RichText.safeParse(good.props.doc).success, true);
  const bad = parseProps(d, fieldsOf(d), form({ doc: "Click [here](javascript:alert(1))." }), {});
  assert.ok(bad.errors.doc, "a javascript: link inside rich text is refused");
});

test("parseProps: rich text sent back as the form showed it stays the document it was", () => {
  const d = def("richtext@1");
  // Code holding a backtick: the text format cannot show it.
  const lossy = RichText.parse({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "a`b", marks: [{ type: "code" }] }] }],
  });
  const f = fieldsOf(d)[0] as Parameters<typeof inputValue>[0];
  const shown = inputValue(f, lossy);
  assert.equal(shown.lossless, false);
  const same = parseProps(d, fieldsOf(d), form({ doc: shown.text }), { doc: lossy });
  assert.deepEqual(same.props.doc, lossy, "unchanged, it is kept as it was");
  const changed = parseProps(d, fieldsOf(d), form({ doc: `${shown.text} more` }), { doc: lossy });
  assert.notDeepEqual(changed.props.doc, lossy, "changed, it is the new text");
});

test("inputValue shows rich text as its text format, and flags what it cannot show", () => {
  const f = fieldsOf(def("richtext@1"))[0];
  assert.ok(f);
  const doc: RichTextDoc = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Hello", marks: [{ type: "bold" }] }] }],
  };
  assert.deepEqual(inputValue(f, doc), { text: "**Hello**", lossless: true });
  assert.deepEqual(inputValue(f, { type: "doc", content: [{ type: "html", html: "<b>x</b>" }] }), { text: "", lossless: false });
  assert.deepEqual(inputValue(f, undefined), { text: "", lossless: true });
});

/* ---------- rich text ---------- */

const ok = (text: string) => {
  const doc = textToDoc(text);
  const parsed = RichText.safeParse(doc);
  assert.ok(parsed.success, `parses: ${JSON.stringify(text)}`);
  return doc;
};

test("text format: blocks", () => {
  const doc = ok("## Title\n\nFirst line\nsecond line\n\n- one\n- two\n  more\n\n1. a\n2. b\n\n> quoted\n>\n> ## inner");
  assert.deepEqual(
    doc.content.map((b) => b.type),
    ["heading", "paragraph", "list", "list", "quote"],
  );
  const para = doc.content[1];
  assert.ok(para?.type === "paragraph");
  assert.deepEqual(
    para.content.map((r) => r.type),
    ["text", "break", "text"],
  );
  const list = doc.content[2];
  assert.ok(list?.type === "list" && !list.ordered && list.items.length === 2);
  const ordered = doc.content[3];
  assert.ok(ordered?.type === "list" && ordered.ordered);
  const quote = doc.content[4];
  assert.ok(quote?.type === "quote");
  assert.deepEqual(
    quote.content.map((b) => b.type),
    ["paragraph", "heading"],
  );
});

test("text format: marks and escapes", () => {
  const doc = ok("**bold** *it* `co*de` [link **b**](/x) \\*not\\* a\\[1\\]");
  const para = doc.content[0];
  assert.ok(para?.type === "paragraph");
  const runs = para.content.flatMap((r) => (r.type === "text" ? [r] : []));
  assert.deepEqual(runs[0], { type: "text", text: "bold", marks: [{ type: "bold" }] });
  assert.ok(runs.some((r) => r.text === "co*de" && r.marks?.[0]?.type === "code"));
  assert.ok(runs.some((r) => r.text === "b" && r.marks?.some((m) => m.type === "link") && r.marks.some((m) => m.type === "bold")));
  assert.ok(runs.some((r) => r.text.includes("*not* a[1]")));
});

test("text format: unknown formatting stays as text, never markup", () => {
  for (const text of [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "# h1 is not allowed",
    "##### too deep",
    "[x](javascript:1",
  ]) {
    const doc = ok(text);
    const json = JSON.stringify(doc);
    assert.ok(!/"type":"(html|raw|script)"/.test(json));
    const para = doc.content[0];
    assert.ok(para?.type === "paragraph", `stays a paragraph: ${text}`);
  }
});

test("text format: a javascript: link builds a document the schema refuses", () => {
  for (const href of ["javascript:alert(1)", "vbscript:x", "data:text/html,x"]) {
    const doc = textToDoc(`[x](${href})`);
    assert.equal(RichText.safeParse(doc).success, false, href);
  }
});

test("text format: long text is split into runs the schema allows", () => {
  const doc = ok("y".repeat(25_000));
  const para = doc.content[0];
  assert.ok(para?.type === "paragraph");
  assert.equal(para.content.length, 3);
});

test("round trips: text to document to text", () => {
  for (const text of [
    "Plain.",
    "## Heading\n\nA paragraph with **bold**, *italic*, `code`, and [a link](https://example.com).",
    "- one\n- two\n  continued",
    "1. first\n2. second",
    "> a quote\n>\n> - with a list",
    "Escaped \\*stars\\* and \\[brackets\\] and a back\\\\slash.",
    "\\## not a heading\n\\- not a list",
  ]) {
    const doc = ok(text);
    const back = docToText(doc);
    assert.equal(back.lossless, true, `lossless: ${text}`);
    assert.deepEqual(textToDoc(back.text), doc, `same document: ${text}`);
  }
});

test("round trips: a document the format cannot show is flagged", () => {
  const twoParas: RichTextDoc = {
    type: "doc",
    content: [
      {
        type: "list",
        ordered: false,
        items: [
          {
            type: "listItem",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "a" }] },
              { type: "paragraph", content: [{ type: "text", text: "b" }] },
            ],
          },
        ],
      },
    ],
  };
  assert.equal(docToText(twoParas).lossless, false);
  const tick: RichTextDoc = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "a`b", marks: [{ type: "code" }] }] }],
  };
  assert.equal(docToText(tick).lossless, false);
});

/* ---------- the draft ---------- */

const set = (instanceId: string, prop: string, value: string): Operation => ({ op: "setProp", nodeId: "home", instanceId, prop, value });

test("mergeOps: a later edit of the same prop or field replaces the earlier one", () => {
  const merged = mergeOps(
    [set("hero", "headline", "A"), { op: "setField", nodeId: "home", path: ["title"], value: "T1" }],
    [set("hero", "headline", "B"), set("hero", "subhead", "S"), { op: "setField", nodeId: "home", path: ["title"], value: "T2" }],
  );
  assert.deepEqual(merged, [
    set("hero", "headline", "B"),
    set("hero", "subhead", "S"),
    { op: "setField", nodeId: "home", path: ["title"], value: "T2" },
  ]);
});

/** A small page to replay operations on, the way the service applies a change set. */
const box = (id: string, children?: Instance[]): Instance =>
  children ? { id, component: "box@1", props: {}, slots: { children } } : { id, component: "box@1", props: {} };
const smallSite = (): Graph =>
  new Map<string, GraphNode>([
    ["p", { type: "page", data: { title: "P", slots: { main: [box("a"), box("b"), box("c")] } } }],
    ["old", { type: "page", data: { title: "Old", slots: { main: [] } } }],
    ["route:/x", { type: "route", data: { page: "old" } }],
  ]);
const add = (id: string, index: number, parentId: string | null = null, inst: Instance = box(id)): Operation => ({
  op: "addInstance",
  nodeId: "p",
  parentId,
  slot: parentId ? "children" : "main",
  index,
  instance: inst,
});
const remove = (id: string): Operation => ({ op: "removeInstance", nodeId: "p", instanceId: id });
/** Saves one at a time, as the editor does: each save's operations are made against the site the draft leaves. */
const saves = (...steps: Operation[][]) => steps.reduce<Operation[]>((draft, step) => mergeOps(draft, step), []);
const replay = (ops: readonly Operation[]) => {
  const r = applyOperations(smallSite(), ops);
  assert.ok(r.ok, `the draft applies: ${JSON.stringify(r)}`);
  return r.graph;
};
const mainIds = (g: Graph) => ((g.get("p")?.data.slots as Record<string, Instance[]>).main ?? []).map((i) => i.id);

test("mergeOps: removing an instance is appended, so what came before still replays", () => {
  const merged = saves(
    [add("sec", 3)],
    [add("item", 0, "sec")],
    [{ ...set("item", "title", "x"), nodeId: "p" } as Operation],
    [remove("sec")],
  );
  assert.deepEqual(merged.at(-1), remove("sec"));
  assert.deepEqual(mainIds(replay(merged)), ["a", "b", "c"]);
});

test("mergeOps: clearing a field of an added section keeps the order of later additions", () => {
  // Add A at 3 and B at 4, then clear a field of A: a removal and an add at A's index, appended.
  const merged = saves([add("A", 3)], [add("B", 4)], [remove("A"), add("A", 3)]);
  assert.deepEqual(mainIds(replay(merged)), ["a", "b", "c", "A", "B"]);
});

test("mergeOps: removing a replaced section that carries an item added inside it leaves nothing pointing at it", () => {
  // X added, then replaced carrying a child c1 (clearing a field), an item added under c1, then X removed.
  const merged = saves([add("X", 3)], [remove("X"), add("X", 3, null, box("X", [box("c1")]))], [add("item", 0, "c1")], [remove("X")]);
  assert.deepEqual(mainIds(replay(merged)), ["a", "b", "c"]);
  // And the draft still takes more saves.
  assert.deepEqual(mainIds(replay(mergeOps(merged, [add("Y", 0)]))), ["Y", "a", "b", "c"]);
});

test("mergeOps: deleting a node the draft created drops it from its creation on, and keeps an earlier delete of the same id", () => {
  const created = mergeOps(
    [
      { op: "createNode", nodeId: "about-2", type: "page", data: { title: "A", slots: { main: [] } } },
      { op: "setField", nodeId: "about-2", path: ["title"], value: "B" },
    ],
    [{ op: "deleteNode", nodeId: "about-2" }],
  );
  assert.deepEqual(created, []);
  // Delete the published page at /x, add a new page at /x, then delete the new one: /x stays deleted.
  const merged = saves(
    [
      { op: "deleteNode", nodeId: "route:/x" },
      { op: "deleteNode", nodeId: "old" },
    ],
    [
      { op: "createNode", nodeId: "new", type: "page", data: { title: "New", slots: { main: [] } } },
      { op: "createNode", nodeId: "route:/x", type: "route", data: { page: "new" } },
    ],
    [
      { op: "deleteNode", nodeId: "route:/x" },
      { op: "deleteNode", nodeId: "new" },
    ],
  );
  assert.deepEqual(merged, [
    { op: "deleteNode", nodeId: "route:/x" },
    { op: "deleteNode", nodeId: "old" },
  ]);
  const g = replay(merged);
  assert.equal(g.has("route:/x"), false);
  assert.equal(g.has("old"), false);
});

const graph: Graph = new Map(nodes.map((n) => [n.id, { type: n.type, data: n.data }]));

test("pagesOf: every page with its paths, home first", () => {
  const pages = pagesOf(graph);
  assert.ok(pages.length > 1);
  assert.ok(pages[0]?.paths.includes("/"));
  for (const p of pages) assert.ok(typeof p.title === "string" && p.title.length > 0);
});

test("locate and idsIn find instances in nested slots", () => {
  const home = pagesOf(graph)[0];
  assert.ok(home);
  const ids = idsIn(home.slots);
  assert.ok(ids.size > 2);
  for (const id of ids) {
    const at = locate(home.slots, id);
    assert.ok(at && at.inst.id === id);
    assert.equal(at.trail[at.trail.length - 1]?.id, id);
  }
  assert.equal(locate(home.slots, "no-such-instance"), null);
});

test("freshId and withFreshIds give unused, valid ids", () => {
  const taken = new Set(["hero"]);
  const id = freshId("Hero Section!", taken);
  assert.match(id, /^hero-section-[a-z0-9]{4}$/);
  const tree: Instance[] = [
    { id: "a", component: "box@1", props: {}, slots: { children: [{ id: "b", component: "text@1", props: { text: "x" } }] } },
  ];
  const copy = withFreshIds(tree, new Set(["a", "b"]));
  assert.notEqual(copy[0]?.id, "a");
  assert.notEqual(copy[0]?.slots?.children?.[0]?.id, "b");
  assert.equal(copy[0]?.slots?.children?.[0]?.props.text, "x");
});

console.log(`\n${passed} passed`);
