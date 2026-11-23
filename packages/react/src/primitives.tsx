/**
 * The first primitives (BUILD_PLAN M1-4; SPEC §7): box, stack, text, image, link, button, and
 * richtext (M1-5), which renders a sanitized rich-text document (core/richtext.ts).
 *
 * Security (T-05, AGENTS.md rule 12): every prop is an enum, PlainText, SafeUrl/ImageUrl, a
 * boolean, or a bounded number. There is no class, style, HTML, or event-handler prop; styling
 * comes from fixed class names chosen by enum values, and text is always rendered as text.
 */
import { createElement, type ReactNode } from "react";
import { z } from "zod";
import {
  defineComponent,
  ImageUrl,
  PlainText,
  RichText,
  SafeUrl,
  type ComponentDef,
  type RichTextBlock,
  type RichTextDoc,
  type RichTextInline,
} from "@enidjs/core";

const Space = z.enum(["none", "xs", "sm", "md", "lg", "xl"]);
const Align = z.enum(["start", "center", "end", "stretch"]);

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
  }),
  slots: ["children"],
  render: (p, slots) => createElement(p.as, { className: cls("box", { padding: p.padding, background: p.background }) }, children(slots)),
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
    size: z.enum(["sm", "md", "lg", "xl", "2xl"]).optional(),
    weight: z.enum(["regular", "medium", "bold"]).optional(),
    align: z.enum(["start", "center", "end"]).optional(),
  }),
  render: (p) => createElement(p.as, { className: cls("text", { size: p.size, weight: p.weight, align: p.align }) }, p.text),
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
  }),
  render: (p) => {
    const className = cls("button", { variant: p.variant, size: p.size });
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
export const PRIMITIVES: readonly ComponentDef<any>[] = [box, stack, text, image, link, button, richtext];
