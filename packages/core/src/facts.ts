/**
 * The facts registry and programmatic page guardrails (BUILD_PLAN M3-5; SPEC §5.3 step 3, §15).
 *
 * A fact is a `fact` node: one sourced statement with a reviewer and a review-by date. Pages
 * show it with fact@1, by key. A change to a fact is classed as data (contracts.ts classify), so
 * an agent never publishes one alone: a person approves it.
 *
 *   { "key": "apr.min", "statement": "Rates start at 5.99% APR.", "status": "approved",
 *     "source": { "url": "https://example.com/rates", "retrievedAt": "2026-11-01" },
 *     "reviewer": "Dana Lee, compliance", "reviewBy": "2027-05-01", "scope": { "state": "texas" } }
 *
 * The content policy is the node "policy:content" (security class: owners and admins, with
 * step-up). It lists regulated terms, forbidden terms, and claims with their current and outdated
 * wording, and sets the thresholds for combination pages:
 *
 *   { "regulatedTerms": ["APR", "guaranteed", "FDIC"], "programmatic": { "minFacts": 3, "weeklyCap": 50 },
 *     "forbiddenTerms": ["cheapest", "best in town"],
 *     "claims": [{ "name": "phone", "current": "0113 496 0000", "outdated": ["0113 496 0999"] }] }
 *
 * - A forbidden term in a changed page's text is refused (M4-4): the site never says it.
 * - A claim the site makes in more than one place must agree: changed text that still states an
 *   outdated wording is refused, with the current one (M4-4).
 *
 * - Page text that contains a regulated term is refused: the statement must come from an
 *   approved fact, placed with fact@1. Terms match whole words, ignoring case, by plain
 *   comparison (no regular expressions are built from the graph).
 * - fact@1 must name an approved fact whose review-by date has not passed.
 * - A combination page ({ "combination": { "state": "texas", "service": "roofing" } }) is indexed
 *   only if it shows at least minFacts approved facts scoped to exactly its combination;
 *   otherwise it must set "noindex": true. At most weeklyCap combination pages are published in
 *   any 7 days (checked by the change set service, which reads the history).
 */
import { z } from "zod";
import { PlainText } from "./components";
import { COMPOSITE_ROOT, isBinding, MAX_COMPOSITE_DEPTH } from "./composites";

/** The slot quality.ts expands a composite into (its EXPANDED_SLOT): read like any other. */
const EXPANDED_SLOT = "$expanded";
/** text@1 set `as` one of these is inline: siblings run together, as "chea" + "pest" in one link. */
const INLINE_AS: ReadonlySet<string> = new Set(["span", "strong", "em", "small", "code"]);
const inlineText = (v: unknown): string | null => {
  const o = v as { component?: unknown; props?: { as?: unknown; text?: unknown } } | null;
  return o &&
    typeof o.component === "string" &&
    /^text@/.test(o.component) &&
    typeof o.props?.text === "string" &&
    typeof o.props.as === "string" &&
    INLINE_AS.has(o.props.as)
    ? o.props.text
    : null;
};
import { TREE_FIELD } from "./graph";
import type { Finding, Id, NodeType } from "./contracts";

/** The component that shows a fact on a page: { "fact": "<fact key>" }. */
export const FACT_COMPONENT = "fact@1";
/** The node that holds the content policy. */
export const CONTENT_POLICY_ID = "policy:content";

export const FactKey = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,79}$/, "A fact key is lowercase letters, digits, ., _ and - (at most 80), e.g. apr.min.");
const Dimension = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, "Dimension names are lowercase letters, digits, and _.");
const DimensionValue = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Dimension values are lowercase letters, digits, and -, e.g. new-york.");
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Write dates as YYYY-MM-DD.");

/** A page's combination, or a fact's scope: 1 to 4 dimensions and their values. */
export const Scope = z
  .record(Dimension, DimensionValue)
  .refine((s) => Object.keys(s).length >= 1 && Object.keys(s).length <= 4, "Name 1 to 4 dimensions.");
export type Scope = z.infer<typeof Scope>;

export const FactData = z
  .object({
    key: FactKey,
    statement: PlainText(1000).min(1),
    status: z.enum(["draft", "approved", "retired"]),
    source: z
      .object({
        url: z
          .string()
          .max(2000)
          .regex(/^https:\/\/[^\s/?#]+\.[^\s/?#]+[^\s]*$/, "A source is an https:// address."),
        title: PlainText(200).optional(),
        retrievedAt: IsoDate,
      })
      .strict()
      .optional(),
    /** Who reviewed the statement against its source. */
    reviewer: PlainText(120).min(1).optional(),
    /** After this day the fact is stale: pages that show it keep it, but no new reference to it is published. */
    reviewBy: IsoDate.optional(),
    /** The combination it is specific to, for programmatic pages. */
    scope: Scope.optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.status !== "approved") return;
    for (const k of ["source", "reviewer", "reviewBy"] as const)
      if (f[k] === undefined) ctx.addIssue({ code: "custom", path: [k], message: `An approved fact needs ${k}.` });
  });
export type FactData = z.infer<typeof FactData>;

export const ContentPolicy = z
  .object({
    /** Words or phrases that only an approved fact may state. */
    regulatedTerms: z.array(PlainText(80).min(2)).max(200).optional(),
    /** Words or phrases the site never uses (M4-4). */
    forbiddenTerms: z.array(PlainText(80).min(2)).max(200).optional(),
    /** Claims made in several places, with their current wording and the outdated ones to refuse (M4-4). */
    claims: z
      .array(
        z
          .object({
            name: PlainText(60).min(1),
            current: PlainText(200).min(1),
            outdated: z.array(PlainText(200).min(2)).min(1).max(20),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    programmatic: z
      .object({
        /** Approved facts specific to a combination page before it may be indexed. Default 3. */
        minFacts: z.number().int().min(1).max(20).optional(),
        /** Combination pages published in any 7 days. Default 50. */
        weeklyCap: z.number().int().min(1).max(1000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ContentPolicy = z.infer<typeof ContentPolicy>;

export const DEFAULT_MIN_FACTS = 3;
export const DEFAULT_WEEKLY_CAP = 50;

export interface FactEntry {
  nodeId: Id;
  data: FactData;
  /** Approved, and its review-by date has not passed. */
  current: boolean;
}

export interface FactSet {
  byKey: Map<string, FactEntry>;
  policy: ContentPolicy;
  findings: Finding[];
}

const finding = (nodeId: Id, code: string, message: string, instanceId?: string): Finding => ({
  level: "error",
  step: "policy",
  code,
  message,
  nodeId,
  ...(instanceId ? { instanceId } : {}),
});

/** A day as YYYY-MM-DD (UTC), for review-by dates. */
export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** A version's facts and content policy. `today` (YYYY-MM-DD) decides which approved facts are current. */
export function buildFacts(nodes: readonly { id: Id; type: NodeType; data: unknown }[], today: string): FactSet {
  const byKey = new Map<string, FactEntry>();
  const findings: Finding[] = [];
  let policy: ContentPolicy = {};
  for (const n of [...nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (findings.length >= 50) break;
    if (n.type === "policy" && n.id === CONTENT_POLICY_ID) {
      const p = ContentPolicy.safeParse(n.data);
      if (p.success) policy = p.data;
      else
        for (const i of p.error.issues.slice(0, 5))
          findings.push(finding(n.id, "policy.invalid", `The content policy ${i.path.length ? i.path.join(".") : "(data)"}: ${i.message}`));
      continue;
    }
    if (n.type !== "fact") continue;
    const p = FactData.safeParse(n.data);
    if (!p.success) {
      for (const i of p.error.issues.slice(0, 5))
        findings.push(finding(n.id, "fact.invalid", `Fact "${n.id}" ${i.path.length ? i.path.join(".") : "(data)"}: ${i.message}`));
      continue;
    }
    const other = byKey.get(p.data.key);
    if (other) {
      findings.push(
        finding(
          n.id,
          "fact.duplicate",
          `Fact "${n.id}" uses the key "${p.data.key}", which "${other.nodeId}" already has. Keys are unique.`,
        ),
      );
      continue;
    }
    const current = p.data.status === "approved" && (p.data.reviewBy ?? "") >= today;
    byKey.set(p.data.key, { nodeId: n.id, data: p.data, current });
  }
  return { byKey, policy, findings };
}

/* ------------------------------------------------------------------------------------------ */
/* Pages                                                                                      */
/* ------------------------------------------------------------------------------------------ */

type RawInstance = { id: string; component: string; props: Record<string, unknown>; slots?: Record<string, unknown[]> };
type Slots = Readonly<Record<string, readonly unknown[]>> | undefined;

function walk(slots: Slots, visit: (inst: RawInstance) => void) {
  const go = (list: readonly unknown[]) => {
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const inst = raw as RawInstance;
      visit(inst);
      for (const children of Object.values(inst.slots ?? {})) if (Array.isArray(children)) go(children);
    }
  };
  for (const list of Object.values(slots ?? {})) if (Array.isArray(list)) go(list);
}

/** A composite as the fact checks read it: its tree, and its props' defaults. */
export interface FactComposite {
  tree: readonly unknown[];
  defaults: Readonly<Record<string, unknown>>;
}
/** The version's composites, by the reference pages use ("marketing.hero@1"). */
export type FactComposites = ReadonlyMap<string, FactComposite>;

/** The composites among these nodes. A component node that is not a valid composite is left out: its own check reports it. */
export function factComposites(nodes: Iterable<{ type: string; data: unknown }>): Map<string, FactComposite> {
  const out = new Map<string, FactComposite>();
  for (const n of nodes) {
    if (n.type !== "component" || !n.data || typeof n.data !== "object") continue;
    const d = n.data as { name?: unknown; version?: unknown; props?: unknown; [TREE_FIELD]?: { [COMPOSITE_ROOT]?: unknown } };
    const tree = d[TREE_FIELD]?.[COMPOSITE_ROOT];
    if (typeof d.name !== "string" || !Number.isInteger(d.version) || !Array.isArray(tree)) continue;
    const defaults: Record<string, unknown> = {};
    for (const [prop, spec] of Object.entries(d.props && typeof d.props === "object" ? d.props : {}))
      if (spec && typeof spec === "object" && "default" in spec) defaults[prop] = (spec as { default: unknown }).default;
    out.set(`${d.name}@${String(d.version)}`, { tree, defaults });
  }
  return out;
}

/** factProps' answers per composites map: each composite's tree is walked once, however often it is used. */
const factPropsMemo = new WeakMap<FactComposites, Map<string, Set<string>>>();

/**
 * The props of a composite that reach fact@1's fact prop, through its tree and the composites it
 * nests (to MAX_COMPOSITE_DEPTH; a cycle reaches nothing more).
 */
function factProps(ref: string, composites: FactComposites, depth = 0, seen = new Set<string>()): Set<string> {
  let memo = factPropsMemo.get(composites);
  if (!memo) factPropsMemo.set(composites, (memo = new Map()));
  const known = memo.get(ref);
  if (known) return known;
  const out = new Set<string>();
  const c = composites.get(ref);
  if (!c || depth >= MAX_COMPOSITE_DEPTH || seen.has(ref)) return out;
  const inner = new Set(seen).add(ref);
  walk({ [COMPOSITE_ROOT]: c.tree } as Slots, (inst) => {
    if (inst.component === FACT_COMPONENT && isBinding(inst.props?.fact)) out.add(inst.props.fact.$prop);
    else if (inst.component && composites.has(inst.component))
      for (const p of factProps(inst.component, composites, depth + 1, inner)) {
        const v = inst.props?.[p];
        if (isBinding(v)) out.add(v.$prop);
      }
  });
  // Composite validation refuses cycles, so a composite's answer does not depend on how it was reached.
  memo.set(ref, out);
  return out;
}

/** A fact a tree places: by the instance that places it, or (in a composite) by a prop's default. */
export interface FactRef {
  instanceId?: string;
  /** The composite the fact is reached through, when it is ("marketing.stat@1"). */
  component?: string;
  /** The composite prop whose default names the fact. */
  prop?: string;
  key: string;
}

/**
 * Every fact a tree places, with the instance that places it. With the version's composites, a
 * composite instance places the facts its props reach (its own value, or the prop's default).
 */
export function factRefs(slots: Slots, composites?: FactComposites): FactRef[] {
  const out: FactRef[] = [];
  walk(slots, (inst) => {
    if (inst.component === FACT_COMPONENT && typeof inst.props?.fact === "string") out.push({ instanceId: inst.id, key: inst.props.fact });
    else if (composites && inst.component && composites.has(inst.component)) {
      const defaults = composites.get(inst.component)?.defaults ?? {};
      for (const p of factProps(inst.component, composites)) {
        const v = inst.props && Object.hasOwn(inst.props, p) ? inst.props[p] : defaults[p];
        if (typeof v === "string") out.push({ instanceId: inst.id, component: inst.component, key: v });
      }
    }
  });
  return out;
}

/** The facts a composite's own prop defaults name, through bindings in its tree. */
export function compositeDefaultRefs(ref: string, composites: FactComposites): FactRef[] {
  const defaults = composites.get(ref)?.defaults ?? {};
  return [...factProps(ref, composites)].flatMap((prop) => (typeof defaults[prop] === "string" ? [{ prop, key: defaults[prop] }] : []));
}

/** fact@1 must name a fact that is approved and not past its review-by date. */
export function factReferenceFindings(
  nodeId: Id,
  slots: Slots,
  facts: FactSet,
  composites?: FactComposites,
  extra: FactRef[] = [],
): Finding[] {
  const out: Finding[] = [];
  for (const r of [...factRefs(slots, composites), ...extra]) {
    const where = r.instanceId !== undefined ? `Instance "${r.instanceId}"` : `The default of prop "${r.prop ?? ""}"`;
    const f = facts.byKey.get(r.key);
    if (!f)
      out.push(
        finding(
          nodeId,
          "fact.unknown",
          `${where} shows fact "${r.key}", which this version does not have. Add the fact, or use an existing key.`,
          r.instanceId,
        ),
      );
    else if (f.data.status !== "approved")
      out.push(
        finding(
          nodeId,
          "fact.unapproved",
          `${where} shows fact "${r.key}", which is ${f.data.status}. A person must approve it (status "approved", with source, reviewer, and reviewBy) before a page shows it.`,
          r.instanceId,
        ),
      );
    else if (!f.current)
      out.push(
        finding(
          nodeId,
          "fact.stale",
          `${where} shows fact "${r.key}", whose review-by date ${f.data.reviewBy} has passed. Review it against its source and set a new reviewBy.`,
          r.instanceId,
        ),
      );
  }
  return out;
}

const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** Letters that look like plain Latin ones, either case, read as that Latin letter. */
const LOOKALIKES: Readonly<Record<string, string>> = {
  // Cyrillic
  а: "a",
  в: "b",
  е: "e",
  ё: "e",
  к: "k",
  м: "m",
  н: "h",
  о: "o",
  р: "p",
  с: "c",
  т: "t",
  у: "y",
  х: "x",
  і: "i",
  ї: "i",
  ј: "j",
  ѕ: "s",
  ԁ: "d",
  ӏ: "l",
  ԛ: "q",
  ԝ: "w",
  һ: "h",
  А: "a",
  В: "b",
  Е: "e",
  Ё: "e",
  К: "k",
  М: "m",
  Н: "h",
  О: "o",
  Р: "p",
  С: "c",
  Т: "t",
  У: "y",
  Х: "x",
  І: "i",
  Ї: "i",
  Ј: "j",
  Ѕ: "s",
  Ԁ: "d",
  Ӏ: "l",
  Ԛ: "q",
  Ԝ: "w",
  Һ: "h",
  // Greek
  α: "a",
  β: "b",
  ε: "e",
  η: "n",
  ι: "i",
  κ: "k",
  ν: "v",
  ο: "o",
  ρ: "p",
  τ: "t",
  υ: "u",
  χ: "x",
  Α: "a",
  Β: "b",
  Ε: "e",
  Η: "h",
  Ι: "i",
  Κ: "k",
  Μ: "m",
  Ν: "n",
  Ο: "o",
  Ρ: "p",
  Τ: "t",
  Υ: "y",
  Χ: "x",
  Ζ: "z",
  // Armenian, and Latin letters that look like others
  օ: "o",
  ս: "u",
  հ: "h",
  ո: "n",
  ɑ: "a",
  ɡ: "g",
  ı: "i",
  ȷ: "j",
  // Latin small capitals
  ᴀ: "a",
  ʙ: "b",
  ᴄ: "c",
  ᴅ: "d",
  ᴇ: "e",
  ꜰ: "f",
  ɢ: "g",
  ʜ: "h",
  ɪ: "i",
  ᴊ: "j",
  ᴋ: "k",
  ʟ: "l",
  ᴍ: "m",
  ɴ: "n",
  ᴏ: "o",
  ᴘ: "p",
  ʀ: "r",
  ꜱ: "s",
  ᴛ: "t",
  ᴜ: "u",
  ᴠ: "v",
  ᴡ: "w",
  ʏ: "y",
  ᴢ: "z",
};
/** Characters that show as a space: Hangul fillers. */
const SPACE_LIKE = /[ᅟᅠㅤﾠ]/g;
/** Bidi controls: they reorder what a reader sees. */
export const BIDI_CONTROL = /[‪-‮⁦-⁩‎‏؜]/;

const isLatinLetter = (ch: string) => /\p{Script=Latin}/u.test(ch);
const isPlainLatin = (ch: string) => isLatinLetter(ch) && LOOKALIKES[ch] === undefined;

/**
 * Text as a reader sees it, for matching:
 * - characters that show as a space are spaces, and every run of white space is one space (a page
 *   shows "best  in\ntown" as "best in town");
 * - compatibility forms are folded (NFKC), and combining marks are dropped ("cheạpest");
 * - characters that show nothing are removed (soft hyphens, zero-width spaces and joiners, bidi
 *   controls, and the rest of Default_Ignorable_Code_Point);
 * - in a word with any Latin letter, look-alike letters read as Latin, before any case change (so
 *   Greek capital Η reads h). A word wholly in another script is left as it is, so a Cyrillic or
 *   Greek site's own words are not misread; unclearText() holds an agent's change that hides a
 *   Latin word that way.
 * - lowercase.
 */
export function readAs(text: string): string {
  const shown = text
    .replace(SPACE_LIKE, " ")
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[\p{Default_Ignorable_Code_Point}­]/gu, "")
    .replace(/\p{White_Space}+/gu, " ");
  return shown
    .split(/(\s)/)
    .map((word) => {
      const chars = [...word];
      const mixed = chars.some(isLatinLetter) && chars.some((ch) => LOOKALIKES[ch] !== undefined);
      return (mixed ? chars.map((ch) => LOOKALIKES[ch] ?? ch).join("") : word).toLowerCase();
    })
    .join("");
}

/**
 * Why text can be read more than one way, or null (M4-4): a bidi control (it reorders what is
 * shown), a word that mixes look-alike letters with plain Latin ones, or a word wholly of look-alike
 * letters among mostly plain Latin words. An agent's change that adds such text waits for a person.
 */
export function unclearText(text: string): string | null {
  if (BIDI_CONTROL.test(text)) return "a control character that reorders what is shown";
  const words = text
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .split(/[^\p{L}]+/u)
    .filter(Boolean);
  const plainWords = words.filter((w) => [...w].every(isPlainLatin)).length;
  for (const w of words) {
    const chars = [...w];
    const look = chars.filter((ch) => LOOKALIKES[ch] !== undefined).length;
    if (!look) continue;
    if (chars.some(isPlainLatin)) return `look-alike letters mixed into "${w}"`;
    if (look === chars.length && plainWords > words.length / 2) return `look-alike letters in "${w}"`;
  }
  return null;
}

/** Whether a folded term appears in a folded text, as whole words. */
const termMatch = (hay: string, needle: string): boolean => {
  if (!needle) return false;
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
    // A term that starts or ends with a symbol ("% off", "#1") needs no word boundary on that side.
    const startOk = !isWordChar(needle[0]) || !isWordChar(hay[at - 1]);
    const endOk = !isWordChar(needle[needle.length - 1]) || !isWordChar(hay[at + needle.length]);
    if (startOk && endOk) return true;
  }
  return false;
};

/** The first of the terms in a text already folded with readAs, terms folded too, or null. */
function firstTerm(hay: string, terms: readonly { term: string; folded: string }[]): string | null {
  for (const t of terms) if (termMatch(hay, t.folded)) return t.term;
  return null;
}
const foldTerms = (terms: readonly string[]) => terms.map((term) => ({ term, folded: readAs(term) }));

/**
 * The first regulated term in a text, or null. Whole words, as a reader sees them (readAs), by
 * plain comparison.
 */
export function regulatedTerm(text: string, terms: readonly string[]): string | null {
  return firstTerm(readAs(text), foldTerms(terms));
}

/**
 * Text on a page or in a composite that states a regulated term outside a fact: in its title,
 * description, SEO fields, or any prop of any instance but fact@1.
 */
/** A composite's part, or a page's instance, in words. */
const partOrInstance = (inst: { id: string }): string => {
  const p = inst as { id: string; $part?: unknown; $of?: unknown };
  return typeof p.$part === "string" && typeof p.$of === "string" ? `Part "${p.$part}" of instance "${p.$of}"` : `Instance "${p.id}"`;
};

export function regulatedFindings(nodeId: Id, data: Record<string, unknown>, policy: ContentPolicy): Finding[] {
  const terms = policy.regulatedTerms ?? [];
  if (!terms.length) return [];
  const out: Finding[] = [];
  const advice = "Put the statement in an approved fact and show it with fact@1.";
  for (const field of ["title", "description"] as const) {
    const v = data[field];
    const term = typeof v === "string" ? regulatedTerm(v, terms) : null;
    if (term)
      out.push(
        finding(
          nodeId,
          "fact.required",
          `The ${field} of "${nodeId}" says "${term}", which the content policy marks as regulated. ${advice}`,
        ),
      );
  }
  const seo = visibleText(data.seo);
  let tooLarge = seo.tooLarge;
  for (const s of seo.texts) {
    const term = regulatedTerm(s, terms);
    if (term) {
      out.push(
        finding(
          nodeId,
          "fact.required",
          `The SEO fields of "${nodeId}" say "${term}", which the content policy marks as regulated. ${advice}`,
        ),
      );
      break;
    }
  }
  walk((data.slots ?? data.tree) as Slots, (inst) => {
    if (out.length >= 20 || inst.component === FACT_COMPONENT) return;
    const shown = visibleText(inst.props);
    if (shown.tooLarge) tooLarge = true;
    for (const s of shown.texts) {
      const term = regulatedTerm(s, terms);
      if (term) {
        out.push(
          finding(
            nodeId,
            "fact.required",
            `${partOrInstance(inst)} says "${term}", which the content policy marks as regulated. ${advice}`,
            inst.id,
          ),
        );
        return;
      }
    }
  });
  if (tooLarge)
    out.push(
      finding(
        nodeId,
        "policy.too_large",
        `"${nodeId}" holds more than ${MAX_TEXT_PIECES} pieces of text in one place, too many to check against the content policy. Split it up.`,
      ),
    );
  return out;
}

/** Keys whose strings are never shown as words: addresses, ids, names of components and options. */
const NON_TEXT_KEYS: ReadonlySet<string> = new Set([
  "href",
  "src",
  "image",
  "url",
  "canonical",
  "provider",
  "as",
  "tone",
  "size",
  "weight",
  "align",
  "fit",
  "loading",
  "variant",
  "fact",
  "id",
  "component",
  "type",
  "marks",
  "combination",
  "scope",
]);
/** Pieces of text one page may hold before the check refuses to vouch for it. */
export const MAX_TEXT_PIECES = 50_000;

/**
 * The words a page shows (M4-4), all of them, at any depth: its title, description, and seo text,
 * every instance's text props, and every rich-text block with its runs joined, so a word split
 * across runs ("chea" + bold "pest") is one word. Addresses, ids, and option names are left out.
 * Never cut short: past MAX_TEXT_PIECES it reports that the page is too large to check.
 */
export function visibleText(data: unknown): { texts: string[]; tooLarge: boolean } {
  const texts: string[] = [];
  const stack: unknown[] = [data];
  while (stack.length) {
    if (texts.length > MAX_TEXT_PIECES) return { texts, tooLarge: true };
    const v = stack.pop();
    if (Array.isArray(v)) {
      // Inline siblings read as one text, as they show.
      let run = "";
      let count = 0;
      for (const el of v) {
        const t = inlineText(el);
        if (t !== null) {
          run += t;
          count++;
          continue;
        }
        if (count > 1) texts.push(run);
        run = "";
        count = 0;
      }
      if (count > 1) texts.push(run);
      for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
      continue;
    }
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    // A rich-text block: its runs read as one text.
    if (Array.isArray(o.content) && o.content.some((r) => typeof (r as { text?: unknown } | null)?.text === "string"))
      texts.push(
        o.content.map((r) => (typeof (r as { text?: unknown } | null)?.text === "string" ? (r as { text: string }).text : " ")).join(""),
      );
    for (const [k, x] of Object.entries(o)) {
      // "$" keys are bindings and the checks' own marks; a composite's expanded tree is read.
      if (k.startsWith("$") && k !== EXPANDED_SLOT) continue;
      // A key that names an address, id, or option is skipped only for a value shaped like one (no
      // spaces): words under such a name ("type": "The cheapest, guaranteed") are still read.
      if (NON_TEXT_KEYS.has(k) && typeof x === "string" && !/\s/.test(x)) continue;
      if (typeof x === "string") texts.push(x);
      else if (x && typeof x === "object") stack.push(x);
    }
  }
  return { texts, tooLarge: false };
}

/**
 * Step 3, policy (M4-4): a changed page's text never uses a forbidden term, and never states a
 * claim's outdated wording. Matched like regulated terms: whole words, ignoring case, by plain
 * comparison. Errors, so a change that breaks the policy is invalid for everyone.
 */
export function policyTextFindings(nodeId: Id, data: Record<string, unknown>, policy: ContentPolicy): Finding[] {
  const forbidden = policy.forbiddenTerms ?? [];
  const claims = policy.claims ?? [];
  if (!forbidden.length && !claims.length) return [];
  const out: Finding[] = [];
  const { texts, tooLarge } = visibleText(data);
  if (tooLarge)
    return [
      finding(
        nodeId,
        "policy.too_large",
        `"${nodeId}" holds more than ${MAX_TEXT_PIECES} pieces of text, too many to check against the content policy. Split it into smaller pages.`,
      ),
    ];
  // Each text and each term is folded once.
  const folded = texts.map(readAs);
  const forbiddenTerms = foldTerms(forbidden);
  for (const s of folded) {
    const term = forbidden.length ? firstTerm(s, forbiddenTerms) : null;
    if (term) {
      out.push(finding(nodeId, "policy.forbidden", `"${nodeId}" says "${term}", which the content policy forbids. Reword it.`));
      break;
    }
  }
  for (const c of claims) {
    const outdated = foldTerms(c.outdated);
    for (const s of folded) {
      const old = firstTerm(s, outdated);
      if (old) {
        out.push(
          finding(
            nodeId,
            "policy.claim",
            `"${nodeId}" states the ${c.name} as "${old}", which is out of date. The site says "${c.current}".`,
          ),
        );
        break;
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Combination pages                                                                          */
/* ------------------------------------------------------------------------------------------ */

/** A page's combination, if it declares a valid one. */
export function combinationOf(data: Record<string, unknown>): Scope | null {
  const p = Scope.safeParse(data.combination);
  return p.success ? p.data : null;
}

const sameScope = (a: Scope, b: Scope) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] === a[k]);
};

/** The approved, current facts a page shows that are scoped to exactly its combination. */
export function specificFacts(data: Record<string, unknown>, facts: FactSet, composites?: FactComposites): string[] {
  const combo = combinationOf(data);
  if (!combo) return [];
  const keys = new Set<string>();
  for (const r of factRefs(data.slots as Slots, composites)) {
    const f = facts.byKey.get(r.key);
    if (f?.current && f.data.scope && sameScope(f.data.scope, combo)) keys.add(r.key);
  }
  return [...keys].sort();
}

/**
 * A combination page is indexed only when it shows enough approved facts specific to it; a thin
 * one must be noindex. A combination that is not valid is a finding too.
 */
export function thinFindings(nodeId: Id, data: Record<string, unknown>, facts: FactSet, composites?: FactComposites): Finding[] {
  if (data.combination === undefined) return [];
  const parsed = Scope.safeParse(data.combination);
  if (!parsed.success)
    return [
      finding(
        nodeId,
        "page.combination",
        `Page "${nodeId}" combination: ${parsed.error.issues[0]?.message ?? "not valid"} Write it as {"state": "texas", "service": "roofing"}.`,
      ),
    ];
  if (data.noindex === true) return [];
  const min = facts.policy.programmatic?.minFacts ?? DEFAULT_MIN_FACTS;
  const n = specificFacts(data, facts, composites).length;
  if (n >= min) return [];
  return [
    finding(
      nodeId,
      "page.thin",
      `Combination page "${nodeId}" shows ${n} approved fact${n === 1 ? "" : "s"} specific to it; it needs ${min} to be indexed. Add facts scoped to its combination, consolidate it into a broader page, or set "noindex": true.`,
    ),
  ];
}
