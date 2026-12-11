/**
 * XSS corpus against every prop of every primitive (threat T-05; BUILD_PLAN definition of done
 * item 6, and the first run of acceptance A1.5).
 *
 * For every payload in every prop (and in every slot), either the prop schema refuses it, or the
 * rendered HTML contains no script vector: no element or attribute a primitive does not emit, no
 * event handler, and no script URL, after decoding entities. This is a static check of server
 * markup; the browser run that counts script executions comes with the renderer's end-to-end
 * tests: packages/next/test/browser.test.mjs (M1-11).
 * Run: tsx --tsconfig tsconfig.test.json test/xss.test.tsx
 */
import assert from "node:assert/strict";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildComposites, createRegistry, type ComponentDef, type Instance } from "@enidjs/core";
import {
  compileTree,
  embed,
  embedFrame,
  embedSrc,
  EMBED_HOSTS,
  icon,
  ICONS,
  PRIMITIVES,
  renderCalculator,
  renderFact,
  renderForm,
  renderPlan,
  renderTestimonial,
} from "../src/index";
import { OTHER, STRINGS } from "./corpus";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

/* ---------------- the markup checker ---------------- */

/** Exactly the elements and attributes the primitives emit. Anything else is a vector. */
const ELEMENTS = new Set([
  ...["div", "section", "article", "header", "footer", "main", "aside", "nav", "p", "span", "h1", "h2", "h3", "h4", "h5", "h6"],
  ...["strong", "em", "small", "img", "a", "button", "ul", "ol", "li", "blockquote", "code", "br"],
  // testimonial@1 (M3-14): a quote with its caption.
  ...["figure", "figcaption"],
  // input@1 (M3-1): the control inside its label.
  ...["label", "input", "textarea"],
  // A form step (M3-2): its form, choices, and buttons.
  ...["form", "select", "option"],
  // disclosure@1: opens and closes with no script.
  ...["details", "summary"],
]);
const ATTRIBUTES = new Set([
  ...["class", "href", "src", "alt", "width", "height", "loading", "decoding", "target", "rel", "type"],
  ...["name", "required", "placeholder", "autocomplete", "rows"],
  // A form step (M3-2).
  ...["method", "action", "id", "for", "value", "checked", "selected", "tabindex", "formnovalidate"],
  ...["role", "aria-hidden", "aria-invalid", "aria-describedby"],
  // A calculator (M3-4): number bounds.
  ...["min", "max", "step"],
  // disclosure@1: open by default.
  "open",
]);

/**
 * icon@1 (M3-1) renders an SVG. SVG stays a vector in general; it is accepted only as a built-in
 * icon: an <svg> with exactly the icon primitive's attributes, holding only shapes whose
 * geometry is, attribute for attribute, one of the shapes in ICONS.
 */
const ICON_ELEMENTS = new Set(["svg", "path", "circle", "rect", "line", "polyline", "polygon", "ellipse"]);
const ICON_SVG_ATTRIBUTES = new Set([
  ...["xmlns", "viewbox", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "class", "focusable"],
  ...["role", "aria-label", "aria-hidden"],
]);
const ICON_SHAPES = new Set(
  Object.values(ICONS).flatMap((shapes) =>
    shapes.map(
      ([tag, attrs]) =>
        `${tag} ${Object.entries(attrs)
          .map(([k, v]) => `${k}="${v}"`)
          .join(" ")}`,
    ),
  ),
);
const URL_ATTRIBUTES = new Set(["href", "src", "action"]);

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#([0-9]+);?/g, (_, d: string) => String.fromCodePoint(Number.parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&colon;/gi, ":")
    .replace(/&amp;/g, "&");
}

/** embed@1's frame (M3-14), the only <iframe> allowed: exactly these attributes, an allowed player, the fixed sandbox. */
const EMBED_FRAME_ATTRIBUTES = ["allow", "allowfullscreen", "loading", "referrerpolicy", "sandbox", "src", "title"];
function isEmbedFrame(attrs: string): boolean {
  const parsed = [...attrs.matchAll(/([^\s"'=/]+)(?:\s*=\s*"([^"]*)")?/g)].map((a) => [(a[1] ?? "").toLowerCase(), a[2] ?? ""] as const);
  const names = parsed.map(([n]) => n).sort();
  const value = (n: string) => parsed.find(([k]) => k === n)?.[1] ?? "";
  return (
    JSON.stringify(names) === JSON.stringify(EMBED_FRAME_ATTRIBUTES) &&
    Object.values(EMBED_HOSTS).some((host) => decodeEntities(value("src")).startsWith(`${host}/`)) &&
    value("sandbox") === "allow-scripts allow-same-origin allow-presentation" &&
    value("loading") === "lazy" &&
    value("referrerpolicy") === "strict-origin-when-cross-origin"
  );
}

/** Every script vector in a piece of markup. */
function vectors(html: string): string[] {
  const found: string[] = [];
  let inIcon = false;
  for (const tag of html.matchAll(/<(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g)) {
    const closing = tag[1] === "/";
    const name = (tag[2] ?? "").toLowerCase();
    const attrs = (tag[3] ?? "").replace(/\/$/, "").trim();
    if (ICON_ELEMENTS.has(name)) {
      if (closing) {
        if (name === "svg") inIcon = false;
        continue;
      }
      if (name === "svg") {
        const names = [...attrs.matchAll(/([^\s"'=/]+)(?:\s*=\s*"([^"]*)")?/g)].map((a) => (a[1] ?? "").toLowerCase());
        const ok: boolean =
          names.every((a) => ICON_SVG_ATTRIBUTES.has(a)) &&
          /viewBox="0 0 24 24"/.test(attrs) &&
          /class="enid-icon[ "]/.test(attrs) &&
          !inIcon;
        if (!ok) found.push(`an <svg> that is not a built-in icon: ${attrs.slice(0, 80)}`);
        inIcon = ok;
      } else if (!inIcon || !ICON_SHAPES.has(`${name} ${attrs}`)) {
        found.push(`a <${name}> that is not a built-in icon shape: ${attrs.slice(0, 80)}`);
      }
      continue;
    }
    if (name === "iframe") {
      if (!closing && !isEmbedFrame(attrs)) found.push(`an <iframe> that is not embed@1's player frame: ${attrs.slice(0, 80)}`);
      continue;
    }
    if (!ELEMENTS.has(name)) found.push(`element <${name}>`);
    for (const attr of attrs.matchAll(/([^\s"'=/]+)(?:\s*=\s*"([^"]*)")?/g)) {
      const a = (attr[1] ?? "").toLowerCase();
      if (/^on/.test(a)) found.push(`event handler ${a}`);
      else if (!ATTRIBUTES.has(a)) found.push(`attribute ${a}`);
      if (URL_ATTRIBUTES.has(a)) {
        // Decode, then drop what browsers ignore in a scheme, before reading it.
        const url = decodeEntities(attr[2] ?? "")
          // eslint-disable-next-line no-control-regex -- browsers drop control characters in a URL scheme; strip them the same way before checking
          .replace(/[\u0000-\u0020\u007f-\u00a0\u2028\u2029\ufeff]/g, "")
          .toLowerCase();
        if (/^(javascript|data|vbscript):/.test(url)) found.push(`script URL in ${a}`);
        if (/^(\/\/|\/\\|\\\\)/.test(url)) found.push(`other-site URL in ${a}`);
      }
    }
  }
  if (/<!--|<!\[cdata\[/i.test(html)) found.push("comment or CDATA");
  return found;
}

test("the checker catches the vectors it is meant to catch", () => {
  const caught = (html: string) => assert.ok(vectors(html).length > 0, `missed: ${html}`);
  caught("<p>x</p><script>alert(1)</script>");
  caught('<img src="x" onerror="alert(1)"/>');
  caught('<a href="javascript:alert(1)">x</a>');
  caught('<a href="&#106;avascript:alert(1)">x</a>');
  caught('<a href=" java&#x09;script:alert(1)">x</a>');
  caught('<a href="data:text/html,x">x</a>');
  caught('<a href="//evil.example">x</a>');
  caught('<div style="x"></div>');
  caught("<svg></svg>");
  caught('<svg viewBox="0 0 24 24" class="enid-icon"><script>alert(1)</script></svg>');
  caught('<svg viewBox="0 0 24 24" class="enid-icon" onload="alert(1)"></svg>');
  caught('<svg viewBox="0 0 24 24" class="enid-icon"><path d="M0 0L9 9"></path></svg>');
  caught('<svg viewBox="0 0 24 24" class="enid-icon"><image href="x"></image></svg>');
  caught('<path d="M20 6 9 17l-5-5"></path>');
  assert.deepEqual(
    vectors(renderToStaticMarkup(createElement(() => icon.render(icon.props.parse({ name: "check", label: "Done" }), {}) as ReactElement))),
    [],
  );
  const frame = (attrs: string) => `<iframe ${attrs}></iframe>`;
  const good =
    'src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" title="x" loading="lazy" sandbox="allow-scripts allow-same-origin allow-presentation" referrerPolicy="strict-origin-when-cross-origin" allow="fullscreen" allowFullScreen=""';
  assert.deepEqual(vectors(frame(good)), [], "embed's own frame passes");
  caught(frame(good.replace("https://www.youtube-nocookie.com", "https://evil.example")));
  caught(frame(good.replace("https://www.youtube-nocookie.com/", "https://www.youtube-nocookie.com.evil.example/")));
  caught(frame(good.replace("allow-scripts allow-same-origin allow-presentation", "allow-scripts allow-same-origin allow-top-navigation")));
  caught(frame(`${good} onload="alert(1)"`));
  caught(frame(`${good} srcdoc="x"`));
  caught(frame('src="javascript:alert(1)"'));
  assert.deepEqual(vectors('<a href="/pricing" class="enid-link">&lt;script&gt;</a>'), []);
});

/* ---------------- the run ---------------- */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each primitive has its own props
type AnyDef = ComponentDef<any> & {
  props: { shape: Record<string, unknown>; strict(): { safeParse(v: unknown): { success: boolean; data?: unknown } } };
};

/** A valid set of props for each primitive, so each payload is tested in one prop at a time. */
const BASELINE: Record<string, Record<string, unknown>> = {
  box: {},
  stack: {},
  text: { text: "ok" },
  image: { src: "/a.jpg", alt: "ok" },
  link: { href: "/ok", text: "ok" },
  button: { label: "ok", href: "/ok" },
  grid: {},
  input: { name: "ok", label: "ok" },
  icon: { name: "check", label: "ok" },
  form: { form: "form:contact" },
  calculator: { tool: "tool:loan" },
  fact: { fact: "apr.min" },
  embed: { provider: "youtube", id: "dQw4w9WgXcQ", title: "ok" },
  testimonial: { testimonial: "testimonial:a" },
  disclosure: { summary: "ok" },
  list: { collection: "todos", mine: true, primary: { $field: "title" }, link: "/todos/:id" },
  record: { collection: "todos", id: { $param: "id" }, fields: [{ field: "title" }] },
  richtext: { doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "ok" }] }] } },
};

test("every payload in every prop of every primitive is refused or rendered without a script vector", () => {
  let refused = 0;
  let rendered = 0;
  const failures: string[] = [];
  for (const def of PRIMITIVES as AnyDef[]) {
    // A primitive without a valid baseline would have every payload refused for a missing prop, testing nothing.
    assert.ok(BASELINE[def.id], `${def.id} has a baseline in the corpus run: add one`);
    assert.ok(def.props.strict().safeParse(BASELINE[def.id]).success, `${def.id}: its baseline props are valid`);
  }
  for (const def of PRIMITIVES as AnyDef[]) {
    const props = Object.keys(def.props.shape);
    assert.ok(props.length > 0 || def.id === "box", `${def.id} has props to test`);
    for (const prop of props) {
      for (const payload of [...STRINGS, ...OTHER]) {
        const input = { ...BASELINE[def.id], [prop]: payload };
        const parsed = def.props.strict().safeParse(input);
        if (!parsed.success) {
          refused++;
          continue;
        }
        rendered++;
        const html = renderToStaticMarkup(def.render(parsed.data, {}) as ReactElement);
        const found = vectors(html);
        if (found.length) failures.push(`${def.id}.${prop} = ${JSON.stringify(payload).slice(0, 60)} -> ${found.join(", ")}`);
      }
    }
  }
  assert.deepEqual(failures, []);
  assert.ok(refused > 0 && rendered > 0, `both paths exercised: ${refused} refused, ${rendered} rendered`);
  console.log(`    ${refused} refused by the prop schema, ${rendered} rendered and checked`);
});

test("hostile text in a slot stays text", () => {
  for (const def of (PRIMITIVES as AnyDef[]).filter((d) => d.slots?.includes("children"))) {
    const parsed = def.props.strict().safeParse(BASELINE[def.id]);
    assert.ok(parsed.success);
    for (const payload of STRINGS) {
      const html = renderToStaticMarkup(def.render(parsed.data, { children: createElement("span", null, payload) }) as ReactElement);
      assert.deepEqual(vectors(html), [], `${def.id} children: ${payload.slice(0, 40)}`);
    }
  }
});

test("composites (M3-1): every payload in every prop of a composite is refused or rendered without a script vector", () => {
  // One composite with every prop type, bound into primitives, rendered through the composite path.
  const tree: Instance[] = [
    {
      id: "frame",
      component: "box@1",
      props: { background: { $prop: "tone" } },
      slots: {
        children: [
          { id: "h", component: "text@1", props: { text: { $prop: "title" }, as: "h2" } },
          { id: "go", component: "link@1", props: { href: { $prop: "href" }, text: { $prop: "label" } } },
          { id: "cta", component: "button@1", props: { label: { $prop: "label" }, href: { $prop: "href" } } },
          { id: "pic", component: "image@1", props: { src: { $prop: "pic" }, alt: { $prop: "label" } } },
          { id: "mark", component: "icon@1", props: { name: "check", label: { $prop: "label" } } },
          { id: "doc", component: "richtext@1", props: { doc: { $prop: "doc" } } },
        ],
      },
    },
  ];
  const built = buildComposites(createRegistry(PRIMITIVES), [
    {
      id: "component:everything",
      type: "component",
      data: {
        name: "xss.everything",
        version: 1,
        props: {
          title: { type: "text", max: 10_000 },
          label: { type: "text", max: 200 },
          href: { type: "url" },
          pic: { type: "image" },
          tone: { type: "enum", options: ["none", "surface", "muted", "accent"] },
          doc: { type: "richtext" },
        },
        slots: { root: tree },
      },
    },
  ]);
  assert.deepEqual(built.findings, [], "the composite is valid");
  const baseline: Record<string, unknown> = {
    title: "ok",
    label: "ok",
    href: "/ok",
    pic: "/a.jpg",
    tone: "none",
    doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "ok" }] }] },
  };
  let refused = 0;
  let rendered = 0;
  const failures: string[] = [];
  for (const prop of Object.keys(baseline)) {
    for (const payload of [...STRINGS, ...OTHER]) {
      const compiled = compileTree(
        built.registry,
        { main: [{ id: "x", component: "xss.everything@1", props: { ...baseline, [prop]: payload } }] },
        { imageHosts: [] },
      );
      if (!compiled.ok) {
        refused++;
        continue;
      }
      rendered++;
      const html = renderToStaticMarkup(createElement("div", null, renderPlan(compiled.plan).main as ReactElement));
      const found = vectors(html);
      if (found.length) failures.push(`xss.everything.${prop} = ${JSON.stringify(payload).slice(0, 60)} -> ${found.join(", ")}`);
    }
  }
  assert.deepEqual(failures, []);
  assert.ok(refused > 0 && rendered > 0, `both paths exercised: ${refused} refused, ${rendered} rendered`);
  console.log(`    ${refused} refused by the composite's schema, ${rendered} rendered through the composite and checked`);

  // A binding cannot reach an attribute a primitive does not declare.
  const sneaky = buildComposites(createRegistry(PRIMITIVES), [
    {
      id: "component:sneaky",
      type: "component",
      data: {
        name: "xss.sneaky",
        version: 1,
        props: { x: { type: "text", max: 50 } },
        slots: {
          root: [{ id: "t", component: "text@1", props: { text: "ok", onClick: { $prop: "x" }, dangerouslySetInnerHTML: { $prop: "x" } } }],
        },
      },
    },
  ]);
  assert.ok(sneaky.findings.length > 0 && sneaky.registry.get("xss.sneaky@1") === undefined, "unknown props on its parts are refused");
});

test("forms (M3-2): every payload in every string a form step shows is rendered without a script vector", () => {
  let checked = 0;
  const failures: string[] = [];
  for (const payload of STRINGS) {
    const views = [
      {
        formId: "form:quote",
        action: "/_enid/forms/form%3Aquote",
        title: payload,
        version: "v1",
        key: "k".repeat(24),
        step: { id: "contact", title: payload, description: payload, number: 2 },
        first: false,
        final: true,
        fields: [
          {
            name: "name",
            label: payload,
            type: "text" as const,
            required: true,
            help: payload,
            placeholder: payload,
            value: payload,
            error: payload,
          },
          { name: "note", label: payload, type: "longtext" as const, required: false, value: payload },
          {
            name: "kind",
            label: payload,
            type: "enum" as const,
            required: false,
            value: payload,
            options: [{ value: "a", label: payload }],
          },
          { name: "ok", label: payload, type: "boolean" as const, required: false, value: "on", error: payload },
          { name: "site", label: payload, type: "url" as const, required: false, value: payload },
        ],
        consent: { text: payload, required: true, error: payload },
        submitLabel: payload,
        notice: "changed" as const,
        done: null,
      },
      {
        formId: "form:quote",
        action: "/_enid/forms/form%3Aquote",
        version: "v1",
        key: "k".repeat(24),
        step: { id: "a", number: 1 },
        first: true,
        final: true,
        fields: [],
        submitLabel: "Send",
        notice: null,
        done: { message: payload },
      },
    ];
    for (const view of views) {
      checked++;
      const found = vectors(renderToStaticMarkup(createElement("div", null, renderForm(view, "/quote") as ReactElement)));
      if (found.length) failures.push(`${JSON.stringify(payload).slice(0, 60)} -> ${found.join(", ")}`);
    }
  }
  assert.deepEqual(failures, []);
  console.log(`    ${checked} form views rendered with hostile text in every string, and checked`);
});

test("calculators (M3-4): every payload in every string a calculator shows is rendered without a script vector", () => {
  let checked = 0;
  const failures: string[] = [];
  for (const payload of STRINGS) {
    const view = {
      toolId: "tool:loan",
      title: payload,
      description: payload,
      submitLabel: payload,
      inputs: [
        {
          name: "amount",
          param: "tool:loan.amount",
          type: "number" as const,
          label: payload,
          help: payload,
          value: payload,
          error: payload,
          min: 0,
          max: 10,
          step: 0.5,
          prefix: payload,
          suffix: payload,
        },
        {
          name: "term",
          param: "tool:loan.term",
          type: "enum" as const,
          label: payload,
          value: payload,
          options: [{ value: "a", label: payload }],
        },
        { name: "ok", param: "tool:loan.ok", type: "boolean" as const, label: payload, value: "on", error: payload },
      ],
      results: [{ name: "payment", label: payload, help: payload, display: payload }],
      error: payload,
    };
    checked++;
    const found = vectors(renderToStaticMarkup(createElement("div", null, renderCalculator(view, "/loan") as ReactElement)));
    if (found.length) failures.push(`${JSON.stringify(payload).slice(0, 60)} -> ${found.join(", ")}`);
  }
  assert.deepEqual(failures, []);
  console.log(`    ${checked} calculator views rendered with hostile text in every string, and checked`);
});

test("facts (M3-5): every payload as a fact's statement is rendered as text", () => {
  const failures: string[] = [];
  for (const payload of STRINGS)
    for (const as of ["p", "span"] as const) {
      const found = vectors(renderToStaticMarkup(createElement("div", null, renderFact(payload, as) as ReactElement)));
      if (found.length) failures.push(`${JSON.stringify(payload).slice(0, 60)} -> ${found.join(", ")}`);
    }
  assert.deepEqual(failures, []);
});

test("testimonials (M3-14): every payload in a record's quote, name, or place is rendered as text", () => {
  const failures: string[] = [];
  for (const payload of STRINGS)
    for (const t of [
      { quote: payload, displayName: "ok" },
      { quote: "ok", displayName: payload },
      { quote: "ok", displayName: "ok", location: payload },
    ]) {
      const found = vectors(renderToStaticMarkup(createElement("div", null, renderTestimonial(t) as ReactElement)));
      if (found.length) failures.push(`${JSON.stringify(t).slice(0, 80)} -> ${found.join(", ")}`);
    }
  assert.deepEqual(failures, []);
});

test("embed@1 (A3.8): the frame a click loads, for every payload the props accept, has exactly the player frame's attributes", () => {
  // The page carries the placeholder (checked with every other primitive above); pressing it renders
  // this frame in the browser, so it is checked here with the same payloads.
  let rendered = 0;
  for (const prop of ["id", "title", "start"])
    for (const payload of [...STRINGS, ...OTHER]) {
      const parsed = (embed as unknown as AnyDef).props.strict().safeParse({ ...BASELINE.embed, [prop]: payload });
      if (!parsed.success) continue;
      const p = parsed.data as { provider: "youtube" | "vimeo"; id: string; title: string; start?: number };
      const html = renderToStaticMarkup(embedFrame(embedSrc(p.provider, p.id, p.start), p.title));
      assert.deepEqual(vectors(html), [], `${prop} = ${JSON.stringify(payload).slice(0, 60)}: ${html.slice(0, 200)}`);
      assert.ok(isEmbedFrame(html.slice("<iframe ".length, html.indexOf(">"))), `the player frame: ${html.slice(0, 200)}`);
      rendered++;
    }
  assert.ok(rendered > 0, "some payloads were accepted, so the frame was checked");
});

test("URL props accept no payload that reads as script or another site", () => {
  for (const def of PRIMITIVES as AnyDef[]) {
    for (const prop of ["href", "src"].filter((p) => p in def.props.shape)) {
      const accepted = STRINGS.filter((s) => def.props.strict().safeParse({ ...BASELINE[def.id], [prop]: s }).success);
      assert.deepEqual(accepted, [], `${def.id}.${prop} accepted a corpus payload`);
    }
  }
});

/** Hostile structured documents: every payload in every text, href, node-type, and mark position. */
test("rich text: every payload in every position is refused or rendered without a script vector", () => {
  const def = (PRIMITIVES as AnyDef[]).find((d) => d.id === "richtext");
  assert.ok(def);
  const run = (text: string, href?: string) => ({ type: "text", text, ...(href === undefined ? {} : { marks: [{ type: "link", href }] }) });
  const docs: unknown[] = [];
  for (const s of STRINGS) {
    docs.push({ type: "doc", content: [{ type: "paragraph", content: [run(s)] }] });
    docs.push({ type: "doc", content: [{ type: "paragraph", content: [run("x", s)] }] });
    docs.push({ type: "doc", content: [{ type: "heading", level: 2, content: [run(s)] }] });
    docs.push({ type: "doc", content: [{ type: s, content: [] }] });
    docs.push({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: s }] }] }] });
  }
  docs.push({ type: "doc", content: [{ type: "html", html: "<script>alert(1)</script>" }] });
  docs.push({ type: "doc", content: [{ type: "paragraph", content: [], dangerouslySetInnerHTML: { __html: "<b>" } }] });
  let refused = 0;
  let rendered = 0;
  const failures: string[] = [];
  for (const doc of docs) {
    const parsed = def.props.strict().safeParse({ doc });
    if (!parsed.success) {
      refused++;
      continue;
    }
    rendered++;
    const found = vectors(renderToStaticMarkup(def.render(parsed.data, {}) as ReactElement));
    if (found.length) failures.push(`${JSON.stringify(doc).slice(0, 80)} -> ${found.join(", ")}`);
  }
  assert.deepEqual(failures, []);
  assert.ok(refused > 0 && rendered > 0, `both paths exercised: ${refused} refused, ${rendered} rendered`);
  console.log(`    ${refused} documents refused, ${rendered} rendered and checked`);
});

console.log(`\n${passed} tests passed`);
