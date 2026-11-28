/**
 * Validation ladder step 2, deterministic quality (SPEC §5.3; BUILD_PLAN M4-4). Pure checks on one
 * page's data, run on the pages a change set touches. Every finding is a warning with a fix
 * instruction: a person's change is never held by one, and an agent's waits for a person (decide()'s
 * hasWarnings).
 *
 * - Accessibility: an image@ instance with no alt text (an empty alt is allowed: it marks the image
 *   decorative), headings that skip a level (rich-text headings and text@1 set `as` h1 to h6), and
 *   link text that does not say where it goes (a link run in rich text, or a `label` or `text`
 *   beside an `href`). Theme contrast is checked with the theme.
 * - Leftover template artifacts: placeholder words, template braces, links to example domains.
 * - The page budget: images, embeds, and component tree depth, against `policy:quality`.
 * - SEO lint: the daily scanner's title and description rules, and duplicates across the site.
 *
 * Composites are checked as they render: each composite instance's tree is expanded under it with
 * its props bound (expandComposites), so the starter's hero is checked for its image's alt text.
 * Every finding names where it is: `instanceId` is the instance (an instance inside a composite is
 * "<outer>/<inner>"), and the message names the prop. Spelling is not checked yet (the design's E3),
 * and declared asset bytes wait until assets carry their size.
 */
import { z } from "zod";
import { bindProps } from "./composites";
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

/* ------------------------------------------------------------------------------------------ */
/* Composites, expanded as they render                                                        */
/* ------------------------------------------------------------------------------------------ */

/** A composite's tree and its props' defaults, by "id@version"; undefined for anything else. */
export type CompositeResolver = (ref: string) => { tree: readonly unknown[]; defaults: Readonly<Record<string, unknown>> } | undefined;

/** The slot a composite's expanded tree is put in, for the checks only (never rendered or stored). */
export const EXPANDED_SLOT = "$expanded";
/** Composites nest at most this deep before expansion stops (structural validation limits them further). */
const MAX_EXPANSION = 16;

type Obj = Record<string, unknown>;
const isInstance = (v: unknown): v is Obj & { id: string; component: string } =>
  !!v && typeof v === "object" && typeof (v as Obj).id === "string" && typeof (v as Obj).component === "string";

/** An inner instance of a composite, bound to its values, with ids under the outer instance's. */
function bindInner(inner: unknown, values: Readonly<Record<string, unknown>>, prefix: string): unknown {
  if (!isInstance(inner)) return inner;
  const slots = inner.slots && typeof inner.slots === "object" ? (inner.slots as Record<string, unknown>) : undefined;
  return {
    ...inner,
    id: `${prefix}/${inner.id}`,
    props: bindProps((inner.props ?? {}) as Record<string, unknown>, values),
    ...(slots
      ? {
          slots: Object.fromEntries(
            Object.entries(slots).map(([k, v]) => [k, Array.isArray(v) ? v.map((c) => bindInner(c, values, prefix)) : v]),
          ),
        }
      : {}),
  };
}

/**
 * A copy of a page's data with each composite instance's tree expanded under it: its props bound,
 * with the composite's defaults under the instance's own, in the slot EXPANDED_SLOT. Only for
 * checking; nothing is written back.
 */
export function expandComposites(value: unknown, resolve: CompositeResolver, depth = 0): unknown {
  if (Array.isArray(value)) return value.map((v) => expandComposites(v, resolve, depth));
  if (!value || typeof value !== "object") return value;
  const o = value as Obj;
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) out[k] = expandComposites(v, resolve, depth);
  if (isInstance(o) && depth < MAX_EXPANSION) {
    const c = resolve(o.component);
    if (c) {
      const values = { ...c.defaults, ...((o.props ?? {}) as Record<string, unknown>) };
      const tree = c.tree.map((inner) => bindInner(inner, values, o.id));
      out.slots = { ...((out.slots ?? {}) as Obj), [EXPANDED_SLOT]: expandComposites(tree, resolve, depth + 1) };
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* The checks                                                                                 */
/* ------------------------------------------------------------------------------------------ */

const warn = (nodeId: Id, code: string, message: string, instanceId?: string): Finding => ({
  level: "warning",
  step: "quality",
  code,
  nodeId,
  message,
  ...(instanceId ? { instanceId } : {}),
});

type Visit = (o: Obj, depth: number, at: string | undefined) => void;
/**
 * Every object in the value, depth first, in order. depth counts nested instances; `at` is the
 * nearest instance's id, so a finding says where it is.
 */
function walk(value: unknown, visit: Visit, depth = 0, at?: string): void {
  if (Array.isArray(value)) for (const v of value) walk(v, visit, depth, at);
  else if (value && typeof value === "object") {
    const o = value as Obj;
    const inst = isInstance(o);
    const d = inst ? depth + 1 : depth;
    const here = inst ? o.id : at;
    visit(o, d, here);
    for (const v of Object.values(o)) walk(v, visit, d, here);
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

/** Where a finding is, in words: the instance, or the page itself. */
const where = (nodeId: Id, at: string | undefined) => (at ? `Instance "${at}" on "${nodeId}"` : `"${nodeId}"`);

/**
 * Accessibility, leftover artifacts, and the page budget, for one page. Pass the page's data after
 * expandComposites, so composites are checked as they render.
 */
export function pageQualityFindings(nodeId: Id, data: unknown, policy: QualityPolicy = {}): Finding[] {
  const limits = { ...QUALITY_DEFAULTS, ...policy };
  const out: Finding[] = [];
  let images = 0;
  let embeds = 0;
  let deepest = 0;
  let lastHeading = 1; // a page's title is its h1
  const seen = new Set<string>();
  const once = (f: Finding) => {
    const k = `${f.code}|${f.instanceId ?? ""}|${f.message}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(f);
    }
  };
  const heading = (level: number, at: string | undefined) => {
    if (level > lastHeading + 1)
      once(
        warn(
          nodeId,
          "a11y.heading_order",
          `${where(nodeId, at)} is a level ${level} heading after a level ${lastHeading} one. Use level ${lastHeading + 1}, so headings do not skip a level.`,
          at,
        ),
      );
    lastHeading = level;
  };
  walk(data, (o, depth, at) => {
    if (depth > deepest) deepest = depth;
    const props = isInstance(o) && o.props && typeof o.props === "object" ? (o.props as Obj) : undefined;
    if (props && isInstance(o)) {
      if (/^embed[@.]/.test(o.component)) embeds++;
      if (/^image@/.test(o.component)) {
        images++;
        const alt = props.alt;
        // An empty alt marks a decorative image; no alt, or only spaces, is a mistake.
        if (typeof alt !== "string" || (alt !== "" && alt.trim() === ""))
          once(
            warn(
              nodeId,
              "a11y.alt",
              `${where(nodeId, at)} is an image with no alt text. Describe what it shows in alt, or set alt to "" if it is decorative.`,
              at,
            ),
          );
      }
      const as = typeof props.as === "string" ? /^h([1-6])$/.exec(props.as) : null;
      if (/^text@/.test(o.component) && as) heading(Number(as[1]), at);
      // A link's words: its label or text beside its href (button@1, link@1).
      if (typeof props.href === "string") {
        const words = typeof props.label === "string" ? props.label : typeof props.text === "string" ? props.text : null;
        if (words !== null && VAGUE_LINK_TEXT.has(normalText(words)))
          once(
            warn(
              nodeId,
              "a11y.link_text",
              `${where(nodeId, at)} is a link that says "${words}". Say where it goes, for example "See our roofing prices".`,
              at,
            ),
          );
      }
    }
    if (o.type === "heading" && typeof o.level === "number") heading(o.level, at);
    // A rich-text run with a link mark.
    const marks = Array.isArray(o.marks) ? (o.marks as { type?: unknown }[]) : [];
    if (marks.some((m) => m?.type === "link") && typeof o.text === "string" && VAGUE_LINK_TEXT.has(normalText(o.text)))
      once(
        warn(
          nodeId,
          "a11y.link_text",
          `${where(nodeId, at)} has a link that says "${o.text}". Say where it goes, for example "See our roofing prices".`,
          at,
        ),
      );
    for (const [key, v] of Object.entries(o)) {
      if (typeof v !== "string") continue;
      if (key === "href" && EXAMPLE_LINK.test(v.trim()))
        once(
          warn(
            nodeId,
            "artifact.example_link",
            `${where(nodeId, at)} links to ${v.slice(0, 80)} in ${key}, a placeholder domain. Point it at the real page.`,
            at,
          ),
        );
      for (const a of ARTIFACTS)
        if (a.re.test(v))
          once(warn(nodeId, "artifact.text", `${where(nodeId, at)} still holds ${a.what} in ${key}. Replace it with the real words.`, at));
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
