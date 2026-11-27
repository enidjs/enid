/**
 * Validation ladder step 2, deterministic quality (SPEC §5.3; BUILD_PLAN M4-4). Pure checks on one
 * page's data, run on the pages a change set touches. Every finding is a warning with a fix
 * instruction: a person's change is never held by one, and an agent's waits for a person (decide()'s
 * hasWarnings).
 *
 * - Accessibility: an image with empty alt text, headings that skip a level, link text that does
 *   not say where it goes. (Theme contrast is checked with the theme.)
 * - Leftover template artifacts: placeholder words, template braces, links to example domains.
 * - The page budget: images, embeds, and component tree depth, against `policy:quality`.
 * - SEO lint: the daily scanner's title and description rules, and duplicates across the site.
 *
 * Pages are walked like the SEO scanner walks them: every object in the page's data, in order.
 * Spelling is not checked yet (the design's E3), and declared asset bytes wait until assets carry
 * their size.
 */
import { z } from "zod";
import type { Finding, Id } from "./contracts";

export const QUALITY_POLICY_ID = "policy:quality";

/** The page budget a site may set in `policy:quality`; unknown keys are refused. */
export const QualityPolicy = z
  .object({
    maxImages: z.number().int().min(1).max(1000).optional(),
    maxEmbeds: z.number().int().min(0).max(100).optional(),
    maxDepth: z.number().int().min(1).max(64).optional(),
  })
  .strict();
export type QualityPolicy = z.infer<typeof QualityPolicy>;
export const QUALITY_DEFAULTS: Required<QualityPolicy> = { maxImages: 40, maxEmbeds: 5, maxDepth: 12 };

const warn = (nodeId: Id, code: string, message: string): Finding => ({ level: "warning", step: "quality", code, nodeId, message });

type Visit = (o: Record<string, unknown>, depth: number) => void;
/** Every object in the value, depth first, in order; depth counts nested instances (objects with a component). */
function walk(value: unknown, visit: Visit, depth = 0): void {
  if (Array.isArray(value)) for (const v of value) walk(v, visit, depth);
  else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    const d = typeof o.component === "string" ? depth + 1 : depth;
    visit(o, d);
    for (const v of Object.values(o)) walk(v, visit, d);
  }
}

/** Link text that does not say where it goes. */
const VAGUE_LINK_TEXT = new Set(["click here", "here", "read more", "more", "learn more", "this", "link", "this link"]);
const normalText = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

const ARTIFACTS: { re: RegExp; what: string }[] = [
  { re: /lorem ipsum/i, what: "placeholder text (lorem ipsum)" },
  { re: /\bTODO\b/, what: "a TODO" },
  { re: /\bTBD\b/, what: "a TBD" },
  { re: /\{\{|\}\}/, what: "template braces ({{ or }})" },
  { re: /\[placeholder\]/i, what: "a [placeholder]" },
];
const EXAMPLE_LINK = /^(https?:)?\/\/([a-z0-9-]+\.)*example\.(com|org|net)(?=[/:?#]|$)/i;

/** Accessibility, leftover artifacts, and the page budget, for one page. */
export function pageQualityFindings(nodeId: Id, data: unknown, policy: QualityPolicy = {}): Finding[] {
  const limits = { ...QUALITY_DEFAULTS, ...policy };
  const out: Finding[] = [];
  let images = 0;
  let embeds = 0;
  let deepest = 0;
  let lastHeading = 1; // a page's title is its h1
  const seen = new Set<string>();
  const once = (f: Finding) => {
    const k = `${f.code}|${f.message}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(f);
    }
  };
  walk(data, (o, depth) => {
    if (depth > deepest) deepest = depth;
    if (typeof o.component === "string" && /^embed[@.]/.test(o.component)) embeds++;
    if (typeof o.src === "string") {
      images++;
      if ("alt" in o && (typeof o.alt !== "string" || o.alt.trim() === ""))
        once(warn(nodeId, "a11y.alt", `An image on "${nodeId}" (${o.src.slice(0, 60)}) has no alt text. Describe what it shows in alt.`));
    }
    if (o.type === "heading" && typeof o.level === "number") {
      if (o.level > lastHeading + 1)
        once(
          warn(
            nodeId,
            "a11y.heading_order",
            `"${nodeId}" has a level ${o.level} heading after a level ${lastHeading} one. Use level ${lastHeading + 1}, so headings do not skip a level.`,
          ),
        );
      lastHeading = o.level;
    }
    // A link's words: a rich-text run with a link mark, or a component's label beside its href.
    const marks = Array.isArray(o.marks) ? (o.marks as { type?: unknown }[]) : [];
    const linkText =
      marks.some((m) => m?.type === "link") && typeof o.text === "string"
        ? o.text
        : typeof o.href === "string" && typeof o.label === "string"
          ? o.label
          : null;
    if (linkText !== null && VAGUE_LINK_TEXT.has(normalText(linkText)))
      once(
        warn(
          nodeId,
          "a11y.link_text",
          `A link on "${nodeId}" says "${linkText}". Say where it goes, for example "See our roofing prices".`,
        ),
      );
    for (const [key, v] of Object.entries(o)) {
      if (typeof v !== "string") continue;
      if (key === "href" && EXAMPLE_LINK.test(v.trim()))
        once(
          warn(
            nodeId,
            "artifact.example_link",
            `A link on "${nodeId}" goes to ${v.slice(0, 80)}, a placeholder domain. Point it at the real page.`,
          ),
        );
      for (const a of ARTIFACTS)
        if (a.re.test(v))
          once(warn(nodeId, "artifact.text", `"${nodeId}" still holds ${a.what} in ${key}. Replace it with the real words.`));
    }
  });
  if (images > limits.maxImages)
    out.push(
      warn(
        nodeId,
        "budget.images",
        `"${nodeId}" has ${images} images; the page budget is ${limits.maxImages}. Remove some, or raise maxImages in ${QUALITY_POLICY_ID}.`,
      ),
    );
  if (embeds > limits.maxEmbeds)
    out.push(
      warn(
        nodeId,
        "budget.embeds",
        `"${nodeId}" has ${embeds} embeds; the page budget is ${limits.maxEmbeds}. Each one loads another site: remove some, or raise maxEmbeds in ${QUALITY_POLICY_ID}.`,
      ),
    );
  if (deepest > limits.maxDepth)
    out.push(
      warn(
        nodeId,
        "budget.depth",
        `"${nodeId}" nests components ${deepest} deep; the page budget is ${limits.maxDepth}. Flatten its sections, or raise maxDepth in ${QUALITY_POLICY_ID}.`,
      ),
    );
  return out;
}

/** A page's title and description as search shows them: its seo fields, or its own. */
function shownMeta(data: unknown): { title: string; description: string } {
  const d = (data ?? {}) as { title?: unknown; description?: unknown; seo?: { title?: unknown; description?: unknown } };
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return { title: str(d.seo?.title) || str(d.title), description: str(d.seo?.description) || str(d.description) };
}

/**
 * The SEO scanner's rules for one changed page: a title of 10 to 60 characters, a description of 50
 * to 160, neither shared with another page. `others` are the site's other indexed pages.
 */
export function seoLintFindings(nodeId: Id, data: unknown, others: readonly { id: Id; data: unknown }[]): Finding[] {
  if ((data as { noindex?: unknown } | null)?.noindex === true) return [];
  const out: Finding[] = [];
  const { title, description } = shownMeta(data);
  if (!title) out.push(warn(nodeId, "seo.title", `"${nodeId}" has no title. Give it one of 10 to 60 characters (seo.title).`));
  else if (title.length < 10 || title.length > 60)
    out.push(warn(nodeId, "seo.title", `"${nodeId}"'s title is ${title.length} characters; 10 to 60 show well in search results.`));
  if (!description)
    out.push(
      warn(
        nodeId,
        "seo.description",
        `"${nodeId}" has no description. Add seo.description, 50 to 160 characters, saying what the page offers.`,
      ),
    );
  else if (description.length < 50 || description.length > 160)
    out.push(
      warn(
        nodeId,
        "seo.description",
        `"${nodeId}"'s description is ${description.length} characters; 50 to 160 show well in search results.`,
      ),
    );
  for (const o of others) {
    if (o.id === nodeId || (o.data as { noindex?: unknown } | null)?.noindex === true) continue;
    const m = shownMeta(o.data);
    if (title && m.title === title)
      out.push(warn(nodeId, "seo.duplicate_title", `"${nodeId}" shares its title "${title}" with "${o.id}". Give each page its own.`));
    if (description && m.description === description)
      out.push(warn(nodeId, "seo.duplicate_description", `"${nodeId}" shares its description with "${o.id}". Give each page its own.`));
  }
  return out;
}
