/**
 * Rich text (BUILD_PLAN M1-5; SPEC §7; threat T-05). Security-critical: the rich-text sanitizer.
 *
 * Rich text is a structured document, never HTML. Its strict schema is the sanitizer: an
 * allowlist of node types (paragraph, heading, list, list item, quote, text, line break) and
 * marks (bold, italic, code, link). Anything else is rejected, never dropped. Link targets must
 * pass SafeUrl. Size and nesting are capped (T-30).
 */
import { z } from "zod";
import { SafeUrl } from "./components";

export const RICH_TEXT_LIMITS = {
  /** Nesting of blocks: a list in a quote in a list item counts three. */
  maxDepth: 6,
  /** Every node in the document, text runs included. */
  maxNodes: 2_000,
  /** Characters of text across the document. */
  maxTextLength: 50_000,
} as const;

const Mark = z.discriminatedUnion("type", [
  z.object({ type: z.literal("bold") }).strict(),
  z.object({ type: z.literal("italic") }).strict(),
  z.object({ type: z.literal("code") }).strict(),
  z.object({ type: z.literal("link"), href: SafeUrl }).strict(),
]);

const TextRun = z
  .object({
    type: z.literal("text"),
    text: z.string().min(1).max(10_000),
    marks: z
      .array(Mark)
      .max(4)
      .refine((marks) => new Set(marks.map((m) => m.type)).size === marks.length, "Each mark may appear once on a text run.")
      .optional(),
  })
  .strict();

const Inline = z.discriminatedUnion("type", [TextRun, z.object({ type: z.literal("break") }).strict()]);
const Inlines = z.array(Inline).max(500);

export type RichTextMark = z.infer<typeof Mark>;
export type RichTextInline = z.infer<typeof Inline>;
export type RichTextBlock =
  | { type: "paragraph"; content: RichTextInline[] }
  | { type: "heading"; level: 2 | 3 | 4; content: RichTextInline[] }
  | { type: "list"; ordered: boolean; items: { type: "listItem"; content: RichTextBlock[] }[] }
  | { type: "quote"; content: RichTextBlock[] };
export interface RichTextDoc {
  type: "doc";
  content: RichTextBlock[];
}

const Block: z.ZodType<RichTextBlock> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("paragraph"), content: Inlines }).strict(),
    z.object({ type: z.literal("heading"), level: z.union([z.literal(2), z.literal(3), z.literal(4)]), content: Inlines }).strict(),
    z
      .object({
        type: z.literal("list"),
        ordered: z.boolean(),
        items: z
          .array(z.object({ type: z.literal("listItem"), content: z.array(Block).min(1).max(50) }).strict())
          .min(1)
          .max(200),
      })
      .strict(),
    z.object({ type: z.literal("quote"), content: z.array(Block).min(1).max(50) }).strict(),
  ]),
);

/** Counts nodes, text, and nesting, for the limits. Runs after the shape is known to be valid. */
function measure(doc: RichTextDoc): { nodes: number; text: number; depth: number } {
  let nodes = 1;
  let text = 0;
  let depth = 0;
  const inlines = (list: RichTextInline[]) => {
    for (const i of list) {
      nodes++;
      if (i.type === "text") text += i.text.length;
    }
  };
  const blocks = (list: RichTextBlock[], level: number) => {
    depth = Math.max(depth, level);
    for (const b of list) {
      nodes++;
      if (b.type === "paragraph" || b.type === "heading") inlines(b.content);
      else if (b.type === "quote") blocks(b.content, level + 1);
      else
        for (const item of b.items) {
          nodes++;
          blocks(item.content, level + 1);
        }
    }
  };
  blocks(doc.content, 1);
  return { nodes, text, depth };
}

/** A rich-text document. Use this as the prop type wherever formatted text is needed. */
export const RichText: z.ZodType<RichTextDoc> = z
  .object({ type: z.literal("doc"), content: z.array(Block).max(500) })
  .strict()
  .superRefine((doc, ctx) => {
    const m = measure(doc);
    if (m.depth > RICH_TEXT_LIMITS.maxDepth) {
      ctx.addIssue({
        code: "custom",
        message: `Rich text is nested ${m.depth} levels deep; the limit is ${RICH_TEXT_LIMITS.maxDepth}. Flatten the lists and quotes.`,
      });
    }
    if (m.nodes > RICH_TEXT_LIMITS.maxNodes) {
      ctx.addIssue({
        code: "custom",
        message: `Rich text has ${m.nodes} nodes; the limit is ${RICH_TEXT_LIMITS.maxNodes}. Split it into several blocks.`,
      });
    }
    if (m.text > RICH_TEXT_LIMITS.maxTextLength) {
      ctx.addIssue({
        code: "custom",
        message: `Rich text has ${m.text} characters; the limit is ${RICH_TEXT_LIMITS.maxTextLength}. Split it into several blocks.`,
      });
    }
  });
