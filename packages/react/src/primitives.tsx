/**
 * The first primitives (BUILD_PLAN M1-4; SPEC §7): box, stack, text, image, link, button, and
 * richtext (M1-5), which renders a sanitized rich-text document (core/richtext.ts), and
 * disclosure, a section that opens and closes (details and summary, no script).
 *
 * Security (T-05, AGENTS.md rule 12): every prop is an enum, PlainText, SafeUrl/ImageUrl, a
 * boolean, or a bounded number. There is no class, style, HTML, or event-handler prop; styling
 * comes from fixed class names chosen by enum values, and text is always rendered as text.
 */
import { createElement, type ReactNode } from "react";
import { z } from "zod";
import {
  CollectionNameSchema,
  defineComponent,
  ImageUrl,
  ParamBinding,
  RecordReturn,
  PlainText,
  RichText,
  SafeUrl,
  type ComponentDef,
  type RichTextBlock,
  type RichTextDoc,
  type RichTextInline,
} from "@enidjs/core";
import { form } from "./forms";
import { calculator } from "./calculators";
import { fact } from "./facts";
import { embed } from "./embed";
import { testimonial } from "./testimonials";
import { list, record } from "./records";
import { ICON_NAMES, ICONS } from "./icons";

const Space = z.enum(["none", "xs", "sm", "md", "lg", "xl"]);
const Align = z.enum(["start", "center", "end", "stretch"]);
const Span = z.number().int().min(1).max(12);

/** Fixed class names only: "enid-box enid-padding-md". Values are enum members, never free text. */
const cls = (base: string, mods: Record<string, string | boolean | undefined>) =>
  [
    `enid-${base}`,
    ...Object.entries(mods)
      .filter(([, v]) => v !== undefined && v !== false)
      .map(([k, v]) => (v === true ? `enid-${k}` : `enid-${k}-${v}`)),
  ].join(" ");

const children = (slots: Readonly<Record<string, unknown>>) => (slots.children ?? null) as ReactNode;

export const box = defineComponent({
  id: "box",
  version: 1,
  props: z.object({
    as: z.enum(["div", "section", "article", "header", "footer", "main", "aside", "nav"]).default("div"),
    padding: Space.optional(),
    background: z.enum(["none", "surface", "muted", "accent"]).optional(),
    /** "content" centers it at the theme's content width; "narrow" at about 60% of that. */
    width: z.enum(["full", "content", "narrow"]).optional(),
    /** A border in the theme's border colour and radius. */
    border: z.boolean().optional(),
    /** Corners in the theme's radius, without a border: a card on a background. */
    rounded: z.boolean().optional(),
    /** In a grid: how many of its columns this box spans, at most the grid's columns at that width. */
    span: Span.optional(),
    /** The span from 768px wide. */
    spanMd: Span.optional(),
    /** The span from 1024px wide. */
    spanLg: Span.optional(),
    /** "mobile" shows it only under 768px wide, "desktop" only from 768px: a menu for each. */
    showOn: z.enum(["all", "mobile", "desktop"]).optional(),
  }),
  slots: ["children"],
  render: (p, slots) =>
    createElement(
      p.as,
      {
        className: cls("box", {
          padding: p.padding,
          background: p.background,
          width: p.width === "full" ? undefined : p.width,
          border: p.border,
          rounded: p.rounded,
          span: p.span?.toString(),
          "span-md": p.spanMd?.toString(),
          "span-lg": p.spanLg?.toString(),
          "show-on": p.showOn === "all" ? undefined : p.showOn,
        }),
      },
      children(slots),
    ),
});

export const stack = defineComponent({
  id: "stack",
  version: 1,
  props: z.object({
    direction: z.enum(["vertical", "horizontal"]).default("vertical"),
    gap: Space.optional(),
    align: Align.optional(),
    justify: z.enum(["start", "center", "end", "between"]).optional(),
    wrap: z.boolean().optional(),
  }),
  slots: ["children"],
  render: (p, slots) =>
    createElement(
      "div",
      { className: cls("stack", { direction: p.direction, gap: p.gap, align: p.align, justify: p.justify, wrap: p.wrap }) },
      children(slots),
    ),
});

export const text = defineComponent({
  id: "text",
  version: 1,
  props: z.object({
    text: PlainText(10_000),
    as: z.enum(["p", "span", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "em", "small"]).default("p"),
    /** "display" is a large fluid headline (about 44 to 88px) in the heading font. */
    size: z.enum(["sm", "md", "lg", "xl", "2xl", "display"]).optional(),
    weight: z.enum(["regular", "medium", "bold"]).optional(),
    align: z.enum(["start", "center", "end"]).optional(),
    /** "muted" uses the theme's secondary text colour. */
    tone: z.enum(["default", "muted"]).optional(),
    /**
     * "eyebrow": a small, uppercase, spaced-out label over a section, in the secondary colour.
     * "pill": a short label in a rounded outline; put several in a horizontal stack with wrap.
     */
    variant: z.enum(["plain", "eyebrow", "pill"]).optional(),
  }),
  render: (p) =>
    createElement(
      p.as,
      {
        className: cls("text", {
          variant: p.variant === "plain" ? undefined : p.variant,
          size: p.size,
          weight: p.weight,
          align: p.align,
          tone: p.tone === "default" ? undefined : p.tone,
        }),
      },
      p.text,
    ),
});

export const disclosure = defineComponent({
  id: "disclosure",
  version: 1,
  props: z.object({
    /** The line that is always shown and opens the rest: a question, or "Menu". */
    summary: PlainText(500),
    /** Open when the page loads. */
    open: z.boolean().optional(),
    /** "line": a rule under it, for a list such as FAQs. "card": a box with the theme's radius. "plain": neither, for a menu. */
    variant: z.enum(["line", "card", "plain"]).default("line"),
  }),
  slots: ["children"],
  // <details> and <summary>: the browser opens and closes it and tells assistive technology
  // whether it is open. The marker is drawn by CSS and hidden from screen readers.
  render: (p, slots) =>
    createElement(
      "details",
      { className: cls("disclosure", { variant: p.variant }), ...(p.open ? { open: true } : {}) },
      createElement(
        "summary",
        { className: "enid-disclosure-summary" },
        createElement("span", { className: "enid-disclosure-label" }, p.summary),
        createElement("span", { className: "enid-disclosure-marker", "aria-hidden": "true" }),
      ),
      createElement("div", { className: "enid-disclosure-body" }, children(slots)),
    ),
});

export const grid = defineComponent({
  id: "grid",
  version: 1,
  props: z.object({
    /** Columns on small screens. */
    columns: z.number().int().min(1).max(12).default(1),
    /** Columns from 768px wide. */
    columnsMd: z.number().int().min(1).max(12).optional(),
    /** Columns from 1024px wide. */
    columnsLg: z.number().int().min(1).max(12).optional(),
    gap: Space.optional(),
    align: Align.optional(),
  }),
  slots: ["children"],
  render: (p, slots) =>
    createElement(
      "div",
      {
        className: cls("grid", {
          columns: String(p.columns),
          "columns-md": p.columnsMd?.toString(),
          "columns-lg": p.columnsLg?.toString(),
          gap: p.gap,
          align: p.align,
        }),
      },
      children(slots),
    ),
});

/** Field names: letters, digits, and underscores, starting with a letter. */
const FieldName = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, "Use letters, digits, and underscores, starting with a letter (at most 64).");

export const input = defineComponent({
  id: "input",
  version: 1,
  props: z.object({
    /** The field's name in the submitted data. */
    name: FieldName,
    /** Always shown; the field has no placeholder-only label. */
    label: PlainText(200),
    type: z.enum(["text", "email", "tel", "number", "url", "date", "textarea"]).default("text"),
    required: z.boolean().optional(),
    placeholder: PlainText(200).optional(),
    /** Shown under the field. */
    help: PlainText(500).optional(),
    autocomplete: z
      .enum([
        "off",
        "name",
        "given-name",
        "family-name",
        "email",
        "tel",
        "organization",
        "street-address",
        "postal-code",
        "address-level2",
        "address-level1",
        "country",
      ])
      .optional(),
    /** Visible lines, for type "textarea". */
    rows: z.number().int().min(2).max(20).optional(),
  }),
  render: (p) => {
    const common = {
      name: p.name,
      className: "enid-input-control",
      required: p.required ?? false,
      ...(p.placeholder !== undefined ? { placeholder: p.placeholder } : {}),
      ...(p.autocomplete !== undefined ? { autoComplete: p.autocomplete } : {}),
    };
    const control =
      p.type === "textarea"
        ? createElement("textarea", { ...common, rows: p.rows ?? 4 })
        : createElement("input", { ...common, type: p.type });
    // The control sits inside its <label>, so the label names it without an id.
    return createElement(
      "label",
      { className: "enid-input" },
      createElement(
        "span",
        { className: "enid-input-label" },
        p.label,
        p.required ? createElement("span", { className: "enid-input-required" }, " (required)") : null,
      ),
      control,
      p.help !== undefined ? createElement("span", { className: "enid-input-help" }, p.help) : null,
    );
  },
});

export const icon = defineComponent({
  id: "icon",
  version: 1,
  props: z.object({
    /** One of the built-in icons (ICON_NAMES). The graph names an icon; it never supplies SVG. */
    name: z.enum(ICON_NAMES),
    size: z.enum(["sm", "md", "lg", "xl"]).optional(),
    tone: z.enum(["default", "accent", "muted"]).optional(),
    /** For an icon that means something on its own. Without it the icon is decorative and hidden from screen readers. */
    label: PlainText(200).optional(),
  }),
  render: (p) =>
    createElement(
      "svg",
      {
        xmlns: "http://www.w3.org/2000/svg",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        className: cls("icon", { size: p.size, tone: p.tone === "default" ? undefined : p.tone }),
        focusable: "false",
        ...(p.label ? { role: "img", "aria-label": p.label } : { "aria-hidden": "true" }),
      },
      ...ICONS[p.name].map(([tag, attrs], i) => createElement(tag, { key: i, ...attrs })),
    ),
});

export const image = defineComponent({
  id: "image",
  version: 1,
  props: z.object({
    src: ImageUrl,
    /** Required. Use "" only for a purely decorative image. */
    alt: PlainText(500),
    width: z.number().int().min(1).max(4096).optional(),
    height: z.number().int().min(1).max(4096).optional(),
    fit: z.enum(["cover", "contain"]).optional(),
    loading: z.enum(["lazy", "eager"]).default("lazy"),
  }),
  render: (p) =>
    createElement("img", {
      src: p.src,
      alt: p.alt,
      width: p.width,
      height: p.height,
      loading: p.loading,
      decoding: "async",
      className: cls("image", { fit: p.fit }),
    }),
});

export const link = defineComponent({
  id: "link",
  version: 1,
  props: z.object({
    href: SafeUrl,
    text: PlainText(500).optional(),
    /** Opens in a new tab, always with rel="noopener noreferrer". */
    newTab: z.boolean().optional(),
  }),
  slots: ["children"],
  render: (p, slots) =>
    createElement(
      "a",
      { href: p.href, className: cls("link", {}), ...(p.newTab ? { target: "_blank", rel: "noopener noreferrer" } : {}) },
      children(slots) ?? p.text ?? null,
    ),
});

export const button = defineComponent({
  id: "button",
  version: 1,
  props: z.object({
    label: PlainText(200),
    /** With href it renders a link styled as a button. Actions bind in M1-7, never through a handler prop. */
    href: SafeUrl.optional(),
    variant: z.enum(["primary", "secondary", "ghost"]).default("primary"),
    size: z.enum(["sm", "md", "lg"]).default("md"),
    /**
     * "archive" (Track A2): archives one of the signed-in visitor's own records, by a plain form post
     * the host renders. Needs collection and record ({ "$param": "id" }); then is where to go after.
     */
    action: z.literal("archive").optional(),
    collection: CollectionNameSchema.optional(),
    record: ParamBinding.optional(),
    then: RecordReturn.optional(),
  }),
  render: (p) => {
    const className = cls("button", { variant: p.variant, size: p.size });
    // An action button needs a host that serves records; without one it does nothing.
    if (p.action) return createElement("button", { type: "button", className, disabled: true }, p.label);
    return p.href
      ? createElement("a", { href: p.href, className }, p.label)
      : createElement("button", { type: "button", className }, p.label);
  },
});

/* ---------- rich text ---------- */

/** One text run: the text, wrapped in its marks. Text is always a text node. */
function renderInline(node: RichTextInline, key: number): ReactNode {
  if (node.type === "break") return createElement("br", { key });
  let out: ReactNode = node.text;
  for (const mark of node.marks ?? []) {
    if (mark.type === "code") out = createElement("code", null, out);
    else if (mark.type === "italic") out = createElement("em", null, out);
    else if (mark.type === "bold") out = createElement("strong", null, out);
    else out = createElement("a", { href: mark.href, className: "enid-link" }, out);
  }
  return createElement("span", { key }, out);
}

function renderBlock(block: RichTextBlock, key: number): ReactNode {
  switch (block.type) {
    case "paragraph":
      return createElement("p", { key }, block.content.map(renderInline));
    case "heading":
      return createElement(`h${block.level}`, { key }, block.content.map(renderInline));
    case "quote":
      return createElement("blockquote", { key }, block.content.map(renderBlock));
    case "list":
      return createElement(
        block.ordered ? "ol" : "ul",
        { key },
        block.items.map((item, i) => createElement("li", { key: i }, item.content.map(renderBlock))),
      );
  }
}

export const richtext = defineComponent({
  id: "richtext",
  version: 1,
  props: z.object({
    /** A structured document (core RichText), never HTML. */
    doc: RichText,
    size: z.enum(["sm", "md", "lg"]).optional(),
  }),
  render: (p: { doc: RichTextDoc; size?: "sm" | "md" | "lg" }) =>
    createElement("div", { className: cls("richtext", { size: p.size }) }, p.doc.content.map(renderBlock)),
});

/** Every primitive, ready for createRegistry. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each definition has its own prop type
export const PRIMITIVES: readonly ComponentDef<any>[] = [
  box,
  stack,
  grid,
  text,
  image,
  link,
  button,
  input,
  icon,
  richtext,
  disclosure,
  form,
  calculator,
  fact,
  embed,
  testimonial,
  list,
  record,
];
