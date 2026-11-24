/**
 * The marketing starter (BUILD_PLAN M3-14): its composites build, its seed graphs validate as a
 * whole version, its pages compile under the site policy, its forms, calculator, and facts check,
 * the template ships no invented claims, and hostile text in any composite prop is refused or
 * rendered as text.
 * Run: tsx --tsconfig tsconfig.test.json test/starter.test.ts
 */
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type ReactNode } from "react";
import {
  buildComposites,
  buildFacts,
  buildForms,
  buildTools,
  checkAgainstHost,
  createRegistry,
  factReferenceFindings,
  graphFrom,
  thinFindings,
  type Instance,
} from "@enidjs/core";
import { compileTree, PRIMITIVES, renderPlan, type SitePolicy } from "@enidjs/react";
import { citeTestimonial, STARTER_COMPONENTS, STARTER_EMBEDS, starterGraph } from "../src/index";
import { STRINGS } from "../../react/test/corpus";

/** A plan's slots, rendered one after another. */
const renderHtml = (plan: Parameters<typeof renderPlan>[0]) =>
  renderToStaticMarkup(createElement("div", null, ...(Object.values(renderPlan(plan)) as ReactNode[])));

/** Script vectors in real tags only: text the renderer escaped (&lt;...) is not a tag. */
function vectorsIn(markup: string): string[] {
  const found: string[] = [];
  for (const tag of markup.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g)) {
    const name = (tag[1] ?? "").toLowerCase();
    if (["script", "iframe", "object", "embed", "style", "base", "frame"].includes(name)) found.push(`<${name}>`);
    for (const attr of (tag[2] ?? "").matchAll(/([^\s"'=/]+)(?:\s*=\s*"([^"]*)")?/g)) {
      const a = (attr[1] ?? "").toLowerCase();
      if (a.startsWith("on")) found.push(`${name}[${a}]`);
      if (["href", "src"].includes(a) && /^\s*(javascript|data|vbscript):/i.test(attr[2] ?? "")) found.push(`${name}[${a}]`);
    }
  }
  return found;
}

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const policy: SitePolicy = { imageHosts: [], embeds: STARTER_EMBEDS };
const base = createRegistry(PRIMITIVES);
const composites = Object.entries(STARTER_COMPONENTS).map(([id, n]) => ({ id, type: n.type, data: n.data }));
const built = buildComposites(base, composites);
const nodesOf = (g: ReturnType<typeof starterGraph>) => Object.entries(g).map(([id, n]) => ({ id, type: n.type, data: n.data as unknown }));
const pagesOf = (g: ReturnType<typeof starterGraph>) =>
  Object.entries(g).filter(([, n]) => n.type === "page") as [string, { type: "page"; data: Record<string, unknown> }][];

test("16 composites build against the primitives, each as marketing.<name>@1", () => {
  assert.deepEqual(built.findings, []);
  const refs = built.registry.refs().filter((r) => r.startsWith("marketing."));
  assert.deepEqual(refs.sort(), [
    "marketing.badge@1",
    "marketing.badges@1",
    "marketing.cta@1",
    "marketing.faq-item@1",
    "marketing.faq@1",
    "marketing.footer@1",
    "marketing.hero@1",
    "marketing.price@1",
    "marketing.pricing@1",
    "marketing.service@1",
    "marketing.services@1",
    "marketing.states@1",
    "marketing.step@1",
    "marketing.steps@1",
    "marketing.testimonials@1",
    "marketing.video@1",
  ]);
  for (const id of Object.keys(STARTER_COMPONENTS)) assert.match(id, /^component:marketing\.[a-z-]+$/);
});

for (const demo of [false, true]) {
  const label = demo ? "the reference site" : "the template";
  test(`${label}: one valid version whose every page compiles and every form, calculator, and fact checks`, () => {
    const g = starterGraph({ demo });
    const r = graphFrom(g);
    assert.ok(r.ok, r.ok ? "" : r.finding.message);
    const nodes = nodesOf(g);
    assert.deepEqual(checkAgainstHost(base, nodes as never), [], "no drift against the primitives and its own composites");
    assert.deepEqual(buildForms(nodes as never).findings, []);
    assert.deepEqual(buildTools(nodes as never).findings, []);
    const facts = buildFacts(nodes as never, "2026-11-24");
    assert.deepEqual(facts.findings, []);
    const pages = pagesOf(g);
    assert.ok(pages.length >= 14, `${pages.length} pages`);
    for (const [id, page] of pages) {
      const slots = page.data.slots as Record<string, Instance[]>;
      const compiled = compileTree(built.registry, slots, policy, id);
      assert.ok(compiled.ok, `${id}: ${compiled.ok ? "" : compiled.findings.map((f) => f.message).join("; ")}`);
      assert.deepEqual(factReferenceFindings(id, slots as never, facts), [], `${id} places only approved facts`);
      assert.deepEqual(thinFindings(id, page.data, facts), [], `${id} is indexed only with enough specific facts`);
      assert.ok(renderHtml(compiled.plan).length > 0);
    }
  });
}

test("the template ships no invented claims: draft facts, noindex state pages, and no testimonials", () => {
  const g = starterGraph();
  const nodes = Object.values(g);
  assert.ok(nodes.some((n) => n.type === "fact"));
  assert.ok(
    nodes.filter((n) => n.type === "fact").every((n) => (n.data as { status: string }).status === "draft"),
    "every fact waits for a person",
  );
  assert.equal(nodes.filter((n) => n.type === "testimonial").length, 0);
  const states = pagesOf(g).filter(([, p]) => p.data.combination !== undefined);
  assert.ok(states.length >= 5);
  assert.ok(
    states.every(([, p]) => p.data.noindex === true),
    "every state page is noindex until its facts are approved",
  );
});

test("the reference site: five state pages indexed with approved facts, a sixth too thin and noindex", () => {
  const g = starterGraph({ demo: true });
  const states = pagesOf(g).filter(([, p]) => p.data.combination !== undefined);
  assert.equal(states.filter(([, p]) => p.data.noindex !== true).length, 5);
  assert.equal(states.filter(([, p]) => p.data.noindex === true).length, 1);
  assert.ok(
    Object.values(g).every((n) => n.type !== "testimonial"),
    "testimonials are cited from real records, never seeded",
  );
});

test("the quote form branches, and the testimonial form asks consent to publish", () => {
  const g = starterGraph();
  const quote = g["form:quote"]?.data as { steps: { id: string; next?: unknown[] }[] };
  assert.ok(
    quote.steps.some((s) => (s.next ?? []).length > 0),
    "a step branches",
  );
  const said = g["form:testimonial"]?.data as { consent?: { publish?: boolean; required?: boolean } };
  assert.equal(said.consent?.publish, true);
  assert.notEqual(said.consent?.required, false);
});

test("citing a testimonial is one change: a draft testimonial node for the record, with no words", () => {
  const record = "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a4b";
  assert.deepEqual(citeTestimonial(record), [
    { op: "createNode", nodeId: `testimonial:${record}`, type: "testimonial", data: { record, status: "draft" } },
  ]);
  assert.throws(() => citeTestimonial("not-a-record"), /is not a record id/);
});

test("the scanner catches what it looks for, and not escaped text", () => {
  for (const planted of [
    "<script>alert(1)</script>",
    '<img src="x" onerror="alert(1)">',
    '<a href="javascript:alert(1)">x</a>',
    '<iframe src="https://evil.example/"></iframe>',
    "<style>x</style>",
  ])
    assert.ok(vectorsIn(planted).length > 0, planted);
  assert.deepEqual(vectorsIn('<p class="enid-text">&lt;img src=x onerror=alert(1)&gt; javascript:alert(1)</p>'), []);
});

test("hostile text in every prop of every starter composite is refused or rendered as text", () => {
  let refused = 0;
  let rendered = 0;
  const failures: string[] = [];
  for (const ref of built.registry.refs().filter((r) => r.startsWith("marketing."))) {
    const def = built.registry.get(ref);
    const specs = (def as unknown as { composite: { specs: Record<string, { type: string; options?: string[] }> } }).composite.specs;
    const valid: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(specs))
      valid[name] =
        spec.type === "enum"
          ? spec.options?.[0]
          : spec.type === "url" || spec.type === "image"
            ? "/a.png"
            : spec.type === "number"
              ? 1
              : spec.type === "boolean"
                ? true
                : spec.type === "richtext"
                  ? { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "ok" }] }] }
                  : "ok";
    for (const [name, spec] of Object.entries(specs)) {
      if (spec.type !== "text" && spec.type !== "url" && spec.type !== "image") continue;
      for (const payload of STRINGS) {
        const inst = { id: "x", component: ref, props: { ...valid, [name]: payload } } as Instance;
        const compiled = compileTree(built.registry, { main: [inst] }, policy, "probe");
        if (!compiled.ok) {
          refused++;
          continue;
        }
        rendered++;
        const html = renderHtml(compiled.plan);
        if (vectorsIn(html).length || (payload.includes("<") && html.includes(payload)))
          failures.push(`${ref}.${name} = ${JSON.stringify(payload).slice(0, 60)}`);
      }
    }
  }
  assert.deepEqual(failures, []);
  assert.ok(refused > 0 && rendered > 0, `${refused} refused, ${rendered} rendered`);
  console.log(`    ${refused} refused, ${rendered} rendered as text`);
});

console.log(`\n${passed} tests passed`);
