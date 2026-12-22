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
 * - Removals (SPEC §9): a change that leaves a page with no sections, or takes most of it away.
 *
 * Composites are checked as they render: each composite instance is replaced by its tree, its props
 * bound and its outlets filled with the caller's children in place (expandComposites), so the
 * starter's hero is checked for its image's alt text, and headings read in the order they show.
 * Every finding names where it is: `instanceId` is the instance (a part of a composite is
 * "<outer>/<inner>", and its message says "Part <inner> of instance <outer>", so no page instance
 * can pass for one), and the message names the prop. Each occurrence is its own finding. Spelling is not checked yet (the design's E3),
 * and declared asset bytes wait until assets carry their size.
 */
import { z } from "zod";
import { bindProps, OUTLET } from "./composites";
import { unclearReasons } from "./facts";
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
/** Composites nest at most this deep as they render (react's render.tsx renders depth 32, not 33); deeper is refused. */
export const MAX_EXPANSION = 32;
/**
 * Pieces (instances, props, slot lists, and every other object or list) one page may expand into
 * before it is refused as too large to check: every copy is counted, a caller's children once for
 * each outlet that places them. With MAX_EXPANDED_CHARS, this bounds the work of checking a page.
 */
export const MAX_EXPANDED_NODES = 100_000;
const tooMany = `its composites expand into more than ${MAX_EXPANDED_NODES} pieces`;
/** Characters of text one page may expand into: each copy of a bound default counts. */
export const MAX_EXPANDED_CHARS = 2_000_000;
const tooLong = `its composites expand into more than ${MAX_EXPANDED_CHARS} characters of text`;
/** What an expansion has used, and why it stopped, if it did. */
interface Budget {
  parts: number;
  chars?: number;
  problem?: string;
}

type Obj = Record<string, unknown>;
const isInstance = (v: unknown): v is Obj & { id: string; component: string } =>
  !!v && typeof v === "object" && typeof (v as Obj).id === "string" && typeof (v as Obj).component === "string";

/**
 * A composite's inner instances, bound to its values: each keeps its place, with an id under the
 * outer instance's ("<outer>/<inner>") and marks that say it is a part of that instance ($part,
 * $of), so no page instance can pass for one. An outlet@1 is replaced, where it stands, by the
 * caller's children for its slot, as rendering does.
 */
function bindList(
  list: readonly unknown[],
  values: Readonly<Record<string, unknown>>,
  prefix: string,
  callerSlots: Obj,
  budget: Budget,
): unknown[] {
  const out: unknown[] = [];
  for (const inner of list) {
    if (++budget.parts > MAX_EXPANDED_NODES) {
      budget.problem ??= tooMany;
      return out;
    }
    if (!isInstance(inner)) {
      out.push(inner);
      continue;
    }
    if (inner.component === OUTLET) {
      const slot = (inner.props as { slot?: unknown } | undefined)?.slot;
      const children = typeof slot === "string" ? callerSlots[slot] : undefined;
      if (Array.isArray(children)) {
        // Each outlet places the children again: each copy counts.
        budget.parts += children.length;
        if (budget.parts > MAX_EXPANDED_NODES) {
          budget.problem ??= tooMany;
          return out;
        }
        out.push(...children);
      }
      continue;
    }
    const slots = inner.slots && typeof inner.slots === "object" ? (inner.slots as Obj) : undefined;
    out.push({
      ...inner,
      id: `${prefix}/${inner.id}`,
      $part: inner.id,
      $of: prefix,
      props: bindProps((inner.props ?? {}) as Record<string, unknown>, values),
      ...(slots
        ? {
            slots: Object.fromEntries(
              Object.entries(slots).map(([k, v]) => [k, Array.isArray(v) ? bindList(v, values, prefix, callerSlots, budget) : v]),
            ),
          }
        : {}),
    });
  }
  return out;
}

/**
 * A copy of a page's data with each composite instance replaced by what renders: its tree, its
 * props bound (the composite's defaults under the instance's own), its outlets filled with the
 * caller's children, in the slot EXPANDED_SLOT. The outer instance keeps its id and component but
 * no props of its own: its parts show them. Only for checking; nothing is written back.
 */
export function expandComposites(value: unknown, resolve: CompositeResolver, depth = 0, budget: Budget = { parts: 0 }): unknown {
  if (budget.problem) return value;
  if (typeof value === "string") {
    budget.chars = (budget.chars ?? 0) + value.length;
    if (budget.chars > MAX_EXPANDED_CHARS) budget.problem ??= tooLong;
    return value;
  }
  if (!value || typeof value !== "object") return value;
  if (++budget.parts > MAX_EXPANDED_NODES) {
    budget.problem ??= tooMany;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => expandComposites(v, resolve, depth, budget));
  const o = value as Obj;
  if (isInstance(o)) {
    const c = resolve(o.component);
    if (c) {
      if (depth > MAX_EXPANSION) {
        budget.problem ??= `its composites nest more than ${MAX_EXPANSION} deep at instance "${o.id}"`;
        return o;
      }
      const values = { ...c.defaults, ...((o.props ?? {}) as Record<string, unknown>) };
      const callerSlots = o.slots && typeof o.slots === "object" ? (o.slots as Obj) : {};
      const tree = bindList(c.tree, values, o.id, callerSlots, budget);
      return { id: o.id, component: o.component, slots: { [EXPANDED_SLOT]: expandComposites(tree, resolve, depth + 1, budget) } };
    }
  }
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) out[k] = expandComposites(v, resolve, depth, budget);
  return out;
}

/**
 * A page's data with its composites expanded (expandComposites), or why it cannot be: composites
 * that nest deeper than MAX_EXPANSION or expand into more than MAX_EXPANDED_NODES pieces. A page that
 * cannot be expanded is refused, never checked in part.
 */
export function expandPage(data: unknown, resolve: CompositeResolver): { data: unknown; problem?: string } {
  const budget: Budget = { parts: 0 };
  const out = expandComposites(data, resolve, 0, budget);
  return budget.problem ? { data: out, problem: budget.problem } : { data: out };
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

/** Where a finding is: the nearest instance's id, and how to name it in words. */
interface At {
  id: string;
  label: string;
}
type Visit = (o: Obj, depth: number, at: At | undefined) => void;
/**
 * Every object in the value, depth first, in order. depth counts nested instances; `at` is the
 * nearest instance, so a finding says where it is: "Instance x", or for a part of a composite,
 * "Part y of instance x".
 */
function walk(value: unknown, visit: Visit, depth = 0, at?: At): void {
  if (Array.isArray(value)) for (const v of value) walk(v, visit, depth, at);
  else if (value && typeof value === "object") {
    const o = value as Obj;
    const inst = isInstance(o);
    const d = inst ? depth + 1 : depth;
    const here: At | undefined = inst
      ? {
          id: o.id,
          label:
            typeof o.$part === "string" && typeof o.$of === "string" ? `Part "${o.$part}" of instance "${o.$of}"` : `Instance "${o.id}"`,
        }
      : at;
    visit(o, d, here);
    for (const [k, v] of Object.entries(o)) if (k !== "$part" && k !== "$of") walk(v, visit, d, here);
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
const where = (nodeId: Id, at: At | undefined) => (at ? `${at.label} on "${nodeId}"` : `"${nodeId}"`);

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
  // Every occurrence counts: a change is compared with the page before it by how many of each.
  const once = (f: Finding) => void out.push(f);
  const heading = (level: number, at: At | undefined) => {
    if (level > lastHeading + 1)
      once(
        warn(
          nodeId,
          "a11y.heading_order",
          `${where(nodeId, at)} is a level ${level} heading after a level ${lastHeading} one. Use level ${lastHeading + 1}, so headings do not skip a level.`,
          at?.id,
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
              at?.id,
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
              at?.id,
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
          at?.id,
        ),
      );
    for (const [key, v] of Object.entries(o)) {
      // Text that reads more than one way (bidi controls, words in two scripts) waits for a person:
      // a string, or each string in a list.
      const strings =
        typeof v === "string"
          ? [v]
          : Array.isArray(v)
            ? (v.flat(Infinity) as unknown[]).filter((x): x is string => typeof x === "string")
            : [];
      for (const unclear of strings.flatMap(unclearReasons))
        once(
          warn(
            nodeId,
            "text.unclear",
            `${where(nodeId, at)} has ${unclear} in ${key}. Write it in plain letters, so a reader and the checks read the same words.`,
            at?.id,
          ),
        );
      if (typeof v !== "string") continue;
      if (key === "href" && EXAMPLE_LINK.test(v.trim()))
        once(
          warn(
            nodeId,
            "artifact.example_link",
            `${where(nodeId, at)} links to ${v.slice(0, 80)} in ${key}, a placeholder domain. Point it at the real page.`,
            at?.id,
          ),
        );
      for (const a of ARTIFACTS)
        if (a.re.test(v))
          once(
            warn(nodeId, "artifact.text", `${where(nodeId, at)} still holds ${a.what} in ${key}. Replace it with the real words.`, at?.id),
          );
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

/**
 * A change that empties a page or removes most of it (SPEC §9), as a warning: a person is told, and
 * an agent's change waits for one. `before` and `after` are the page's data. Sections are the
 * components at the top of the page; pieces are the components with nothing nested in them, so the
 * content of one wrapping section counts too. A component moved within the page is not removed.
 */
export function pageRemovalFindings(nodeId: Id, before: unknown, after: unknown): Finding[] {
  const had = pageParts(before);
  if (!had.sections.length) return [];
  const has = pageParts(after);
  if (!has.sections.length)
    return [
      {
        level: "warning",
        step: "policy",
        code: "page.emptied",
        nodeId,
        message: `This leaves page "${nodeId}" with no sections. Keep at least one, or have a person approve an empty page.`,
      },
    ];
  const gone = (list: readonly string[]) => list.filter((id) => !has.all.has(id)).length;
  const [sections, pieces] = [gone(had.sections), gone(had.pieces)];
  if (sections * 2 <= had.sections.length && pieces * 2 <= had.pieces.length) return [];
  return [
    {
      level: "warning",
      step: "policy",
      code: "page.mostly_removed",
      nodeId,
      message: `This removes most of page "${nodeId}": ${sections} of its ${had.sections.length} sections and ${pieces} of the ${had.pieces.length} pieces in them. Remove less, or have a person approve it.`,
    },
  ];
}

/** The ids of a page's sections, of its pieces, and of every component on it. */
function pageParts(data: unknown): { sections: string[]; pieces: string[]; all: Set<string> } {
  const [sections, pieces, all] = [[] as string[], [] as string[], new Set<string>()];
  const visit = (slots: unknown, top: boolean) => {
    let nested = false;
    for (const list of Object.values((slots ?? {}) as Record<string, readonly { id: string; slots?: unknown }[]>))
      for (const inst of list) {
        nested = true;
        all.add(inst.id);
        if (top) sections.push(inst.id);
        if (!visit(inst.slots, false)) pieces.push(inst.id);
      }
    return nested;
  };
  visit((data as { slots?: unknown } | null)?.slots, true);
  return { sections, pieces, all };
}
