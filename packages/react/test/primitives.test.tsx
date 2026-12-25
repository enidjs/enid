/**
 * The first primitives: rendering and registry validation (BUILD_PLAN M1-4).
 * Run: tsx test/primitives.test.tsx
 */
import assert from "node:assert/strict";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRegistry, validateTree, type ComponentDef, type Instance } from "@enidjs/core";
import {
  BASE_CSS,
  box,
  button,
  disclosure,
  embed,
  embedSrc,
  embedFrame,
  EMBED_SANDBOX,
  renderTestimonial,
  grid,
  icon,
  ICON_NAMES,
  image,
  input,
  link,
  list,
  PRIMITIVES,
  record,
  renderArchiveButton,
  renderRecordDetail,
  renderRecordForm,
  renderRecordList,
  renderRecordsBlocked,
  recordValueText,
  stack,
  text,
} from "../src/index";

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

test("the primitives register as box, button, calculator, disclosure, embed, fact, form, grid, icon, image, input, link, list, record, richtext, stack, testimonial, text (all @1)", () => {
  assert.deepEqual(createRegistry(PRIMITIVES).refs(), [
    "box@1",
    "button@1",
    "calculator@1",
    "disclosure@1",
    "embed@1",
    "fact@1",
    "form@1",
    "grid@1",
    "icon@1",
    "image@1",
    "input@1",
    "link@1",
    "list@1",
    "record@1",
    "richtext@1",
    "stack@1",
    "testimonial@1",
    "text@1",
  ]);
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

/* ---------- M3-1: grid, input, icon, and the base stylesheet ---------- */

test("grid: responsive columns as fixed classes", () => {
  assert.equal(
    html(grid, { columns: 1, columnsMd: 2, columnsLg: 3, gap: "md" }, { children: "x" }),
    '<div class="enid-grid enid-columns-1 enid-columns-md-2 enid-columns-lg-3 enid-gap-md">x</div>',
  );
  assert.equal(grid.props.safeParse({ columns: 13 }).success, false, "at most 12 columns");
  assert.equal(grid.props.safeParse({ columns: 2.5 }).success, false, "whole columns only");
});

test("input: the control sits inside its visible label; textarea; required; help", () => {
  assert.equal(
    html(input, { name: "email", label: "Email", type: "email", required: true, autocomplete: "email", help: "We reply within a day." }),
    '<label class="enid-input"><span class="enid-input-label">Email<span class="enid-input-required"> (required)</span></span><input class="enid-input-control" required="" autoComplete="email" type="email" name="email"/><span class="enid-input-help">We reply within a day.</span></label>',
  );
  assert.match(
    html(input, { name: "message", label: "Message", type: "textarea", rows: 6 }),
    /<textarea name="message" class="enid-input-control" rows="6"><\/textarea>/,
  );
  for (const name of ["1abc", "a-b", "a b", "a".repeat(65), ""])
    assert.equal(input.props.safeParse({ name, label: "x" }).success, false, `field name ${name}`);
  assert.equal(input.props.safeParse({ name: "a", label: "x", type: "password" }).success, false, "no password fields");
  assert.equal(input.props.safeParse({ name: "a" }).success, false, "a label is required");
});

test("icon: built-in shapes only; decorative unless labelled", () => {
  const decorative = html(icon, { name: "check" });
  assert.match(decorative, /^<svg [^>]*aria-hidden="true"[^>]*><path d="M20 6 9 17l-5-5"><\/path><\/svg>$/);
  assert.match(html(icon, { name: "phone", label: "Phone", tone: "accent", size: "lg" }), /role="img" aria-label="Phone"/);
  assert.match(html(icon, { name: "phone", size: "lg", tone: "accent" }), /class="enid-icon enid-size-lg enid-tone-accent"/);
  assert.equal(ICON_NAMES.length, 24);
  for (const name of ["<script>", "../x", "javascript:alert(1)", "not-an-icon"])
    assert.equal(icon.props.safeParse({ name }).success, false, name);
});

test("box and text: width, border, and tone", () => {
  assert.equal(
    html(box, { width: "content", border: true }, { children: "x" }),
    '<div class="enid-box enid-width-content enid-border">x</div>',
  );
  assert.equal(html(box, { width: "full" }, { children: "x" }), '<div class="enid-box">x</div>');
  assert.equal(html(text, { text: "x", tone: "muted" }), '<p class="enid-text enid-tone-muted">x</p>');
});

/* ---------- marketing layouts: display text, eyebrows, pills, spans, disclosure ---------- */

test("text: the display size, and the eyebrow and pill variants, as fixed classes", () => {
  assert.equal(html(text, { text: "Big", as: "h1", size: "display" }), '<h1 class="enid-text enid-size-display">Big</h1>');
  assert.equal(html(text, { text: "Features", variant: "eyebrow" }), '<p class="enid-text enid-variant-eyebrow">Features</p>');
  assert.equal(html(text, { text: "SEO", as: "span", variant: "pill" }), '<span class="enid-text enid-variant-pill">SEO</span>');
  assert.equal(html(text, { text: "x", variant: "plain" }), '<p class="enid-text">x</p>', "plain adds nothing");
  for (const bad of [{ variant: "badge" }, { variant: "<b>" }, { size: "3xl" }, { size: "88px" }])
    assert.equal(text.props.safeParse({ text: "x", ...bad }).success, false, JSON.stringify(bad));
});

test("box: rounded corners, a span in its grid at each width, and showOn", () => {
  assert.equal(
    html(box, { background: "surface", rounded: true, span: 1, spanMd: 2, spanLg: 3 }, { children: "x" }),
    '<div class="enid-box enid-background-surface enid-rounded enid-span-1 enid-span-md-2 enid-span-lg-3">x</div>',
  );
  assert.equal(html(box, { showOn: "mobile" }, { children: "x" }), '<div class="enid-box enid-show-on-mobile">x</div>');
  assert.equal(html(box, { showOn: "all" }, { children: "x" }), '<div class="enid-box">x</div>');
  for (const bad of [{ span: 0 }, { span: 13 }, { spanMd: 1.5 }, { spanLg: "2" }, { showOn: "tablet" }])
    assert.equal(box.props.safeParse(bad).success, false, JSON.stringify(bad));
  // A span never exceeds the grid's columns at that width: it is capped by the inherited --enid-columns.
  assert.match(BASE_CSS, /\.enid-box\.enid-span-2\{grid-column:span min\(2,var\(--enid-columns,1\)\)\}/);
  assert.match(BASE_CSS, /@media \(min-width:1024px\)\{[^@]*\.enid-box\.enid-span-lg-12\{/);
  assert.match(BASE_CSS, /@media \(min-width:768px\)\{\.enid-box\.enid-show-on-mobile\{display:none\}\}/);
});

test("disclosure@1: details and summary, no script; a decorative marker; open by default only when asked", () => {
  assert.equal(
    html(disclosure, { summary: "Do you work weekends?" }, { children: "Yes." }),
    '<details class="enid-disclosure enid-variant-line"><summary class="enid-disclosure-summary"><span class="enid-disclosure-label">Do you work weekends?</span><span class="enid-disclosure-marker" aria-hidden="true"></span></summary><div class="enid-disclosure-body">Yes.</div></details>',
  );
  assert.match(
    html(disclosure, { summary: "Menu", open: true, variant: "card" }, { children: "x" }),
    /^<details class="enid-disclosure enid-variant-card" open="">/,
  );
  assert.equal(html(disclosure, { summary: "<b>x</b>" }).includes("&lt;b&gt;x&lt;/b&gt;"), true, "the summary is text");
  assert.equal(disclosure.props.safeParse({}).success, false, "a summary is required");
  assert.match(html(disclosure, { summary: "Menu", variant: "plain" }), /^<details class="enid-disclosure enid-variant-plain">/);
  assert.equal(disclosure.props.safeParse({ summary: "x", variant: "drawer" }).success, false);
  assert.deepEqual(disclosure.slots, ["children"]);
});

test("the base stylesheet has a rule for every class any primitive emits", () => {
  // Render each primitive across its enum props, collect the classes, and look each one up.
  const classes = new Set<string>();
  const collect = (markup: string) => {
    for (const m of markup.matchAll(/class="([^"]+)"/g)) for (const c of (m[1] ?? "").split(" ")) classes.add(c);
  };
  for (const def of PRIMITIVES) {
    const shape = (def.props as unknown as { shape: Record<string, unknown> }).shape as Record<
      string,
      { def?: { type?: string }; options?: unknown; unwrap?: () => unknown }
    >;
    const base = {
      text: "x",
      label: "x",
      name: "n",
      href: "/",
      src: "/i.png",
      alt: "",
      doc: { type: "doc", content: [] },
      form: "form:contact",
      tool: "tool:loan",
      fact: "apr.min",
      testimonial: "testimonial:a",
      summary: "x",
      collection: "todos",
      mine: true,
      primary: { $field: "title" },
      id: { $param: "id" },
      fields: [{ field: "title" }],
    } as Record<string, unknown>;
    const props = Object.fromEntries(Object.entries(base).filter(([k]) => k in shape));
    if (def.id === "icon") props.name = "check";
    if (def.id === "embed") Object.assign(props, { provider: "youtube", id: "dQw4w9WgXcQ", title: "x" });
    collect(html(def, props, { children: "x" }));
    for (const [key, field] of Object.entries(shape)) {
      let f = field as unknown as { options?: readonly string[]; unwrap?: () => unknown; def?: { innerType?: unknown } };
      for (let i = 0; i < 3 && !f.options && f.unwrap; i++) f = f.unwrap() as typeof f;
      if (Array.isArray(f.options) && def.id !== "icon" && def.id !== "embed")
        for (const option of f.options) collect(html(def, { ...props, [key]: option }, { children: "x" }));
    }
  }
  // The hosts' markup for records (Track A2).
  const markup = (node: ReactNode) => renderToStaticMarkup(node as ReactElement);
  collect(
    markup(
      renderRecordList({
        collection: "todos",
        title: "T",
        empty: "none",
        items: [{ id: "a", href: "/a", primary: "p", secondary: ["s"] }],
      }),
    ),
  );
  collect(markup(renderRecordList({ collection: "todos", items: [], empty: "none" })));
  collect(markup(renderRecordDetail({ collection: "todos", id: "a", title: "T", fields: [{ label: "L", value: "V" }] })));
  collect(markup(renderRecordDetail({ missing: "gone" })));
  collect(markup(renderRecordsBlocked("list", { kind: "signin", signInUrl: "/_enid/sign-in" })));
  collect(markup(renderRecordsBlocked("form", { kind: "unavailable", text: "x" })));
  collect(
    markup(
      renderArchiveButton({
        action: "/_enid/records/archive",
        csrf: "t",
        collection: "todos",
        recordId: "a",
        returnPath: "/",
        label: "Archive",
        variant: "secondary",
        size: "sm",
      }),
    ),
  );
  collect(
    markup(
      renderRecordForm({
        formId: "form:todo",
        action: "/_enid/records/create",
        csrf: "t",
        mode: "create",
        key: "k",
        fields: [],
        submitLabel: "Add",
        returnPath: "/",
      }),
    ),
  );
  collect(html(grid, { columns: 3, columnsMd: 4, columnsLg: 6 }, { children: "x" }));
  collect(html(box, { border: true, rounded: true, span: 12, spanMd: 6, spanLg: 1 }, { children: "x" }));
  collect(html(disclosure, { summary: "x", open: true }, { children: "x" }));
  collect(html(stack, { wrap: true }, { children: "x" }));
  const missing = [...classes].filter((c) => !new RegExp(`\\.${c.replace(/[-]/g, "\\-")}(?![\\w-])`).test(BASE_CSS));
  assert.deepEqual(missing, [], "classes with no rule in BASE_CSS");
  assert.ok(classes.size > 40, `checked ${classes.size} classes`);
});

test("embed@1: the player address is built from the provider and id, never taken from the graph", () => {
  assert.equal(embedSrc("youtube", "dQw4w9WgXcQ", 30), "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=30");
  assert.equal(embedSrc("youtube", "dQw4w9WgXcQ"), "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
  assert.equal(embedSrc("vimeo", "76979871"), "https://player.vimeo.com/video/76979871");
  assert.equal(embedSrc("vimeo", "76979871", 90), "https://player.vimeo.com/video/76979871#t=90s");
  // The player frame, as a click loads it: exactly these attributes.
  const out = renderToStaticMarkup(embedFrame(embedSrc("youtube", "dQw4w9WgXcQ"), "How we fix a leak"));
  assert.match(out, /^<iframe /);
  for (const attr of [
    'src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"',
    'title="How we fix a leak"',
    'loading="lazy"',
    'sandbox="allow-scripts allow-same-origin allow-presentation"',
    'referrerPolicy="strict-origin-when-cross-origin"',
    'allow="encrypted-media; picture-in-picture; fullscreen"',
    'allowfullscreen=""',
  ])
    assert.ok(out.toLowerCase().includes(attr.toLowerCase()), `${attr} in ${out}`);
  assert.equal(EMBED_SANDBOX, "allow-scripts allow-same-origin allow-presentation");
  assert.match(BASE_CSS, /\.enid-embed\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9/, "a fixed 16:9 box, so the layout does not shift");
});

test("testimonial@1: a quote and the name the person chose, as text; the host renders it from the record", () => {
  const markup = (t: Parameters<typeof renderTestimonial>[0]) => renderToStaticMarkup(renderTestimonial(t) as ReactElement);
  assert.equal(
    markup({ quote: "Fixed in an hour.", displayName: "Maria G.", location: "Austin" }),
    '<figure class="enid-testimonial"><blockquote class="enid-testimonial-quote"><p class="enid-text">Fixed in an hour.</p></blockquote><figcaption class="enid-testimonial-name">Maria G., Austin</figcaption></figure>',
  );
  assert.match(markup({ quote: "x", displayName: "Bo" }), /<figcaption class="enid-testimonial-name">Bo<\/figcaption>/);
  assert.match(BASE_CSS, /\.enid-testimonial\s*\{/);
});

test("embed@1 (A3.8): the page carries a click-to-load placeholder named by the title, and nothing from the player's host", () => {
  const out = html(embed, { provider: "youtube", id: "dQw4w9WgXcQ", title: "How we fix a leak" });
  assert.equal(
    out,
    '<div class="enid-embed"><button type="button" class="enid-embed-play"><span class="enid-embed-icon" aria-hidden="true"></span><span class="enid-embed-title">How we fix a leak</span></button></div>',
    "a button whose only text is the title: its accessible name",
  );
  assert.doesNotMatch(out, /iframe|youtube|vimeo|https?:/i, "no frame and no address of the player's host until it is pressed");
  const withPoster = html(embed, { provider: "vimeo", id: "76979871", title: "Our van", poster: "/media/van.jpg" });
  assert.match(
    withPoster,
    /<button type="button" class="enid-embed-play"><img src="\/media\/van.jpg" alt="" loading="lazy" decoding="async" class="enid-embed-poster"\/><span class="enid-embed-icon" aria-hidden="true"><\/span><span class="enid-embed-title">Our van<\/span><\/button>/,
    'the site\'s own poster, decorative (alt=""): the title names the button',
  );
  assert.doesNotMatch(withPoster, /vimeo/i);
  assert.equal(embed.props.safeParse({ provider: "youtube", id: "dQw4w9WgXcQ", title: "x", poster: "javascript:alert(1)" }).success, false);
  assert.match(BASE_CSS, /\.enid-embed-play\s*\{[^}]*position:absolute;inset:0/, "the button fills the 16:9 box");
});

test("embed@1: ids are checked per provider, a title is required, and nothing else is accepted", () => {
  const strictEmbed = (embed.props as unknown as { strict(): { safeParse(v: unknown): { success: boolean } } }).strict();
  const ok = (p: Record<string, unknown>) => embed.props.safeParse(p).success;
  assert.ok(ok({ provider: "youtube", id: "dQw4w9WgXcQ", title: "A video" }));
  assert.ok(ok({ provider: "vimeo", id: "76979871", title: "A video", start: 86400 }));
  const issue = (p: Record<string, unknown>) => embed.props.safeParse(p).error?.issues[0]?.message ?? "";
  assert.match(issue({ provider: "youtube", id: "76979871", title: "x" }), /YouTube video ids are 11 characters/);
  assert.match(issue({ provider: "vimeo", id: "dQw4w9WgXcQ", title: "x" }), /Vimeo video ids are digits/);
  for (const bad of [
    { provider: "youtube", id: "dQw4w9WgXcQ" },
    { provider: "youtube", id: "dQw4w9WgXcQ", title: "" },
    { provider: "dailymotion", id: "x8abc", title: "x" },
    { provider: "youtube", id: 'dQw4w9WgXc"', title: "x" },
    { provider: "youtube", id: "dQw4w9WgXcQ", title: "x", start: -1 },
    { provider: "youtube", id: "dQw4w9WgXcQ", title: "x", start: 86401 },
    { provider: "youtube", id: "dQw4w9WgXcQ", title: "x", src: "https://evil.example/" },
  ])
    assert.equal(strictEmbed.safeParse(bad).success, false, JSON.stringify(bad));
});

test("list@1 and record@1 (Track A2): strict props, bindings as plain objects, links only as /path/:id", () => {
  const ok = { collection: "todos", mine: true, primary: { $field: "title" } };
  assert.ok(list.props.safeParse({ ...ok, link: "/todos/:id", secondary: [{ $field: "due" }], where: { done: false } }).success);
  assert.equal(list.props.safeParse({ ...ok, mine: false }).success, false, "only the visitor's own records");
  assert.equal(list.props.safeParse({ ...ok, link: "javascript:alert(1)" }).success, false);
  assert.equal(list.props.safeParse({ ...ok, link: "//evil.example/:id" }).success, false);
  assert.equal(list.props.safeParse({ ...ok, link: "/todos/:slug" }).success, false, "a record link names :id only");
  assert.equal(list.props.safeParse({ ...ok, primary: { $field: "title", $eval: "x" } }).success, false, "a binding is exactly one key");
  assert.equal(list.props.safeParse({ ...ok, primary: "title" }).success, false);
  assert.equal(list.props.safeParse({ ...ok, collection: "Todos!" }).success, false);
  assert.ok(list.props.safeParse({ ...ok, where: { ticket: { $param: "id" } } }).success, "the records that belong to this page's record");
  assert.equal(list.props.safeParse({ ...ok, where: { ticket: { $param: "id", or: 1 } } }).success, false);
  const r = { collection: "todos", id: { $param: "id" }, fields: [{ field: "title" }] };
  assert.ok(record.props.safeParse(r).success);
  assert.equal(record.props.safeParse({ ...r, id: "1234" }).success, false, "the id comes from the route, never a literal");
  assert.equal(record.props.safeParse({ ...r, fields: [] }).success, false);
  assert.equal(record.props.safeParse({ ...r, fields: [{ field: "title", html: "<b>" }] }).success, false);
  assert.ok(
    button.props.safeParse({ label: "Archive", action: "archive", collection: "todos", record: { $param: "id" }, then: "/todos" }).success,
  );
  assert.equal(button.props.safeParse({ label: "x", action: "delete" }).success, false);
  // Outside a host that serves records: a notice, and an action button that does nothing.
  assert.match(html(list, ok), /not available here/);
  assert.equal(
    html(button, { label: "Archive", action: "archive" }),
    '<button type="button" class="enid-button enid-variant-primary enid-size-md" disabled="">Archive</button>',
  );
});

test("records render visitor input as text only: no markup, no script, no URL from a record", () => {
  const evil = "<img src=x onerror=alert(1)><script>alert(2)</script>\"'&";
  const out = (node: ReactNode) => renderToStaticMarkup(node as ReactElement);
  const listed = out(
    renderRecordList({ collection: "todos", items: [{ id: "a1", href: "/todos/a1", primary: evil, secondary: [evil] }], empty: "none" }),
  );
  assert.doesNotMatch(listed, /<img|<script/);
  assert.match(listed, /&lt;img src=x onerror=alert\(1\)&gt;&lt;script&gt;/);
  assert.match(listed, /href="\/todos\/a1"/);
  const detail = out(renderRecordDetail({ collection: "todos", id: "a1", title: evil, fields: [{ label: evil, value: evil }] }));
  assert.doesNotMatch(detail, /<img|<script/);
  const formed = out(
    renderRecordForm({
      formId: "form:todo",
      action: "/_enid/records/update",
      csrf: "tok",
      mode: "update",
      recordId: "a1",
      fields: [{ name: "title", label: "Title", type: "text", required: true, value: evil }],
      submitLabel: "Save",
      returnPath: "/todos",
    }),
  );
  assert.doesNotMatch(formed, /<img|<script/);
  assert.match(formed, /name="csrf" value="tok"/);
  assert.match(formed, /name="id" value="a1"/);
  assert.match(formed, /value="&lt;img src=x onerror=alert\(1\)&gt;&lt;script&gt;alert\(2\)&lt;\/script&gt;&quot;&#x27;&amp;"/);
  const archive = out(
    renderArchiveButton({
      action: "/_enid/records/archive",
      csrf: "tok",
      collection: "todos",
      recordId: "a1",
      returnPath: "/todos",
      label: evil,
      variant: "secondary",
      size: "sm",
    }),
  );
  assert.doesNotMatch(archive, /<img|<script/);
  assert.match(archive, /action="\/_enid\/records\/archive" method="post"/);
  assert.match(out(renderRecordsBlocked("list", { kind: "signin", signInUrl: null })), /Sign in to see your own/);
});

await test("a record's value reads as the form shows it: a choice by its label, true as Yes", () => {
  const urgency = { type: "enum" as const, options: [{ value: "asap", label: "As soon as you can" }] };
  assert.equal(recordValueText("asap", urgency), "As soon as you can");
  assert.equal(recordValueText("gone", urgency), "gone", "a choice that is no longer an option is shown as stored");
  assert.equal(recordValueText("asap"), "asap", "no definition: as stored");
  assert.equal(recordValueText("asap", { type: "text" }), "asap");
  assert.deepEqual(
    [recordValueText(true), recordValueText(3), recordValueText(undefined, urgency), recordValueText({})],
    ["Yes", "3", "", ""],
  );
});

await test("a page fills in a form's field from its address (R4): sent hidden, escaped, and only by a route's parameter", () => {
  const props = PRIMITIVES.find((p) => p.id === "form")?.props;
  assert.ok(props);
  const ok = (set: unknown) => props.safeParse({ form: "form:reply", owner: "visitor", set }).success;
  assert.equal(ok({ ticket: { $param: "id" } }), true);
  for (const bad of [{ ticket: "typed" }, { ticket: { $param: "id", x: 1 } }, { ticket: { $field: "id" } }, { "a b": { $param: "id" } }])
    assert.equal(ok(bad), false, JSON.stringify(bad));
  const sent = renderToStaticMarkup(
    renderRecordForm({
      formId: "form:reply",
      action: "/x",
      csrf: "c",
      mode: "create",
      key: "k",
      fields: [{ name: "ticket", label: "Ticket", type: "reference", required: true, value: '"><script>1</script>', fixed: true }],
      submitLabel: "Send",
      returnPath: "/",
    }) as ReactElement,
  );
  assert.match(sent, /<input type="hidden" name="ticket" value="&quot;&gt;&lt;script&gt;/);
  assert.ok(!sent.includes("<label"), "nothing to fill in");
});

console.log(`\n${passed} tests passed`);
