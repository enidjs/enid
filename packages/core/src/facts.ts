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

/** The scripts a site may say it writes in (agentText.scripts). */
export const AGENT_SCRIPTS = [
  "Latin",
  "Latin_Extended",
  "Han",
  "Hiragana",
  "Katakana",
  "Hangul",
  "Bopomofo",
  "Cyrillic",
  "Greek",
  "Armenian",
  "Georgian",
  "Arabic",
  "Hebrew",
  "Syriac",
  "Thaana",
  "Devanagari",
  "Bengali",
  "Gurmukhi",
  "Gujarati",
  "Oriya",
  "Tamil",
  "Telugu",
  "Kannada",
  "Malayalam",
  "Sinhala",
  "Thai",
  "Lao",
  "Tibetan",
  "Myanmar",
  "Khmer",
  "Ethiopic",
  "Mongolian",
  "Cherokee",
  "Canadian_Aboriginal",
  "Tifinagh",
  "Nko",
  "Javanese",
  "Balinese",
  "Sundanese",
  "Ol_Chiki",
  "Vai",
  "Yi",
  "Adlam",
] as const;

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
    /**
     * The site's own letters (M4-4): what the loose reading leaves as written. `accents`: accented
     * Latin letters read as themselves (a Turkish or Spanish site: "şık" is not "sik"). `scripts`:
     * a word wholly in one of these scripts reads as itself (a Russian site: "сор" is not "cop").
     */
    ownLetters: z
      .object({
        accents: z.boolean().optional(),
        scripts: z
          .array(z.enum(["Cyrillic", "Greek", "Armenian", "Cherokee", "Lisu"]))
          .max(5)
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * The agent text backstop (M4-4): while the policy names a term, an agent's change that adds text
     * outside the site's usual writing waits for a person. `review`: "unusual" (the default) holds text
     * with any character outside the allowlist (agentTextCharacters); "always" holds any new visible
     * text; "off" leaves it to the checks. `scripts`: the scripts the site writes in (default Latin).
     */
    agentText: z
      .object({
        review: z.enum(["unusual", "always", "off"]).optional(),
        scripts: z.array(z.enum(AGENT_SCRIPTS)).min(1).max(12).optional(),
      })
      .strict()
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
/** Cherokee and Lisu capitals that look like Latin ones (their other case is added below). */
const MORE_LOOKALIKES: Readonly<Record<string, string>> = {
  Ꭺ: "a",
  Ᏼ: "b",
  Ꮯ: "c",
  Ꭰ: "d",
  Ꭼ: "e",
  Ꮐ: "g",
  Ꮋ: "h",
  Ꭻ: "j",
  Ꮶ: "k",
  Ꮮ: "l",
  Ꮇ: "m",
  Ꮲ: "p",
  Ꭱ: "r",
  Ꮪ: "s",
  Ꭲ: "t",
  Ꮩ: "v",
  Ꮃ: "w",
  Ꮓ: "z",
  ꓮ: "a",
  ꓐ: "b",
  ꓚ: "c",
  ꓓ: "d",
  ꓰ: "e",
  ꓝ: "f",
  ꓖ: "g",
  ꓧ: "h",
  ꓲ: "i",
  ꓙ: "j",
  ꓗ: "k",
  ꓡ: "l",
  ꓟ: "m",
  ꓠ: "n",
  ꓳ: "o",
  ꓑ: "p",
  ꓣ: "r",
  ꓢ: "s",
  ꓔ: "t",
  ꓴ: "u",
  ꓦ: "v",
  ꓪ: "w",
  ꓫ: "x",
  ꓬ: "y",
  ꓜ: "z",
};
/** Every look-alike letter, in both cases, and the Latin letter it reads as in the loose reading. */
const FOLD: ReadonlyMap<string, string> = (() => {
  const m = new Map<string, string>(Object.entries({ ...LOOKALIKES, ...MORE_LOOKALIKES }));
  for (const [ch, latin] of [...m])
    for (const v of [ch.toLowerCase(), ch.toUpperCase()])
      if (v !== ch && [...v].length === 1 && !m.has(v) && !/\p{Script=Latin}/u.test(v)) m.set(v, latin);
  return m;
})();
/** Characters that show as a space: Hangul fillers and the Braille blank. */
const SPACE_LIKE = /[ᅟᅠㅤﾠ⠀]/g;
/** Bidi controls: they reorder what a reader sees. */
export const BIDI_CONTROL = /[‪-‮⁦-⁩‎‏؜]/;
const BIDI_CONTROLS = new RegExp(BIDI_CONTROL.source, "g");

/**
 * Letters that look like punctuation, read as a space: the Latin click letters (ǀ ǁ ǂ ǃ), the glottal
 * stops (ʔ ɂ), the saltillo (ꞌ Ꞌ), the sinological dot (ꞏ), and the spacing modifier letters (ʹ ʻ ʼ
 * ˈ and the rest of U+02B9–U+02FF, U+A700–U+A71F).
 */
const PUNCT_LETTERS = /[ǀ-ǃʔɂꞋꞌꞏʹ-˿꜀-ꜟ]/g;
/** Half-width katakana marks: NFKC makes them the full-width marks inside their word, not a new word. */
const KANA_MARKS = /[ｰﾞﾟ]/;
/**
 * A symbol, or a modifier letter (superscript, subscript, and the like: every \p{Lm}, and ª º), that
 * NFKC turns into letters or digits (™ into TM, ¹ into 1, ① into 1, ᵃ and ª into a, ꟲ into c) shows
 * apart from the word beside it: it is read with a space on each side. Other letters and decimal
 * digits (full-width ones too) are left to NFKC.
 */
const spaceSymbol = (ch: string) => {
  if (KANA_MARKS.test(ch) || KANA_KEEP.test(ch)) return ch;
  const k = ch.normalize("NFKC");
  if (k !== ch && /[\p{L}\p{N}]/u.test(k)) return ` ${ch} `;
  // A modifier letter of no one script (ꞈ ⸯ) shows as a mark between words, not inside one.
  return /\p{Lm}/u.test(ch) && /[\p{Script=Common}\p{Script=Inherited}]/u.test(ch) ? " " : ch;
};
/** Kana repeat and long-vowel marks: modifier letters that belong inside a Japanese word. */
const KANA_KEEP = /[\u3031-\u3035\u309D\u309E\u30FC-\u30FE]/u;
const SYMBOL_OR_SMALL_LETTER = /[^\p{L}\p{Nd}\p{White_Space}]|[\p{Lm}ªº]/gu;
/** The Arabic tatweel stretches a word and shows no letter. */
const TATWEEL = /ـ/g;

/** What shows: fillers as spaces, compatibility forms folded, nothing for what shows nothing, one space per run. */
const shown = (text: string) =>
  text
    .replace(SPACE_LIKE, " ")
    .replace(PUNCT_LETTERS, " ")
    .replace(TATWEEL, "")
    .replace(SYMBOL_OR_SMALL_LETTER, spaceSymbol)
    .normalize("NFKC")
    .replace(/[\p{Default_Ignorable_Code_Point}­]/gu, "")
    .replace(/\p{White_Space}+/gu, " ");

/**
 * The plain reading, for matching (an error when a term matches it): text as it shows, lowercase.
 * Characters that show as a space are spaces and every run of white space is one space ("best  in\n
 * town" reads "best in town"); compatibility forms are folded (NFKC: "ＣＨＥＡＰ" reads "cheap");
 * characters that show nothing are removed (soft hyphens, zero-width spaces and joiners, bidi
 * controls, the rest of Default_Ignorable_Code_Point). Letters and their marks are kept as they are,
 * so a site's own words, in any script, read as themselves.
 */
export function readAs(text: string): string {
  return shown(text).toLowerCase();
}

/**
 * The accents a language writes on Latin letters, kept by ownLetters.accents: grave, acute,
 * circumflex, tilde, macron, breve, dot above, diaeresis, hook above, ring, double acute, caron,
 * horn, comma below, cedilla, ogonek (but not a dot above i or j, which shows nothing). Any other
 * mark (a dot or line below, an overline) is dropped.
 */
const ACCENTS = /[\u0300-\u0304\u0306-\u030C\u031B\u0326-\u0328]/u;
/** The site's own letters, as the policy gives them. */
export type OwnLetters = NonNullable<ContentPolicy["ownLetters"]>;
const ownScriptWords = new Map<string, RegExp>();
const ownScript = (scripts: readonly string[] | undefined): RegExp | undefined => {
  if (!scripts?.length) return undefined;
  const key = [...scripts].sort().join(",");
  let re = ownScriptWords.get(key);
  if (!re) ownScriptWords.set(key, (re = new RegExp(`^(?:${scripts.map((s) => `\\p{Script=${s}}`).join("|")}|\\p{M})+$`, "u")));
  return re;
};

/**
 * The loose reading (a hold when a term matches only this): the plain reading, with every look-alike
 * letter read as the Latin letter it looks like (Cyrillic, Greek, Armenian, Cherokee, Lisu, Latin
 * small capitals; before any case change, so Greek capital Η reads h), and the marks on a Latin or
 * look-alike letter dropped ("cheạpest" reads "cheapest"). Marks on other letters are kept, so
 * Devanagari vowel signs and Japanese dakuten still tell words apart. The site's own letters
 * (ownLetters) read as written: accented Latin letters, and words wholly in its own scripts.
 */
// Frozen (2026-11-28): new look-alike or hidden-character cases are not added here. The agent text
// backstop (agentTextFindings) holds every character outside the site's usual writing instead.
export function readLoose(text: string, own: OwnLetters = {}): string {
  const keep = ownScript(own.scripts);
  let out = "";
  for (const part of shown(text)
    .normalize("NFD")
    .split(/([\p{L}\p{M}]+)/u)) {
    if (!part) continue;
    if (keep?.test(part)) {
      out += part;
      continue;
    }
    let dropMarks = false;
    let latinBase = false;
    let dotted = false;
    for (const ch of part) {
      if (/\p{M}/u.test(ch)) {
        if (!dropMarks || (own.accents && latinBase && ACCENTS.test(ch) && !(dotted && ch === "\u0307"))) out += ch;
        continue;
      }
      const latin = FOLD.get(ch);
      dotted = ch === "i" || ch === "j" || ch === "I" || ch === "J";
      latinBase = latin === undefined && /\p{Script=Latin}/u.test(ch);
      dropMarks = latin !== undefined || latinBase;
      out += latin ?? ch;
    }
  }
  return out.normalize("NFC").toLowerCase();
}

/** Scripts a letter may be in, by name; Han, kana, Hangul, and Bopomofo are one way of writing (CJK). */
const SCRIPTS: readonly [string, RegExp][] = [
  ["Latin", /\p{Script=Latin}/u],
  ["CJK", /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u],
  ...[
    "Cyrillic",
    "Greek",
    "Armenian",
    "Cherokee",
    "Lisu",
    "Coptic",
    "Tifinagh",
    "Canadian_Aboriginal",
    "Georgian",
    "Arabic",
    "Hebrew",
    "Syriac",
    "Thaana",
    "Nko",
    "Devanagari",
    "Bengali",
    "Gurmukhi",
    "Gujarati",
    "Oriya",
    "Tamil",
    "Telugu",
    "Kannada",
    "Malayalam",
    "Sinhala",
    "Thai",
    "Lao",
    "Tibetan",
    "Myanmar",
    "Khmer",
    "Ethiopic",
    "Mongolian",
    "Glagolitic",
    "Runic",
    "Ogham",
    "Gothic",
    "Deseret",
    "Osage",
    "Adlam",
    "Vai",
    "Bamum",
    "Yi",
    "Javanese",
    "Balinese",
    "Sundanese",
    "Old_Italic",
    "Ol_Chiki",
  ].map((n): [string, RegExp] => [n, new RegExp(`\\p{Script=${n}}`, "u")]),
];
/** The micro and ohm signs of units, which sit in a word of any script. */
const UNIT_LETTERS = /[µμΩΩ]/u;
const scriptCache = new Map<string, string | undefined>();
/** A letter's script group, or undefined for a letter of no one script (Common, Inherited) or a unit sign. */
const scriptOf = (ch: string): string | undefined => {
  if (scriptCache.has(ch)) return scriptCache.get(ch);
  let out: string | undefined;
  if (!UNIT_LETTERS.test(ch) && !/[\p{Script=Common}\p{Script=Inherited}]/u.test(ch)) {
    out = "other";
    for (const [name, re] of SCRIPTS)
      if (re.test(ch)) {
        out = name;
        break;
      }
  }
  if (scriptCache.size < 10_000) scriptCache.set(ch, out);
  return out;
};
/** Whether a word's letters are in more than one script; one script beside CJK ("iPhoneの", "β版") is one way of writing. */
const mixedScripts = (word: string) => {
  if (/^[\p{Script=Latin}\p{M}]+$/u.test(word)) return false;
  const seen = new Set<string>();
  for (const ch of word) {
    const sc = /\p{L}/u.test(ch) ? scriptOf(ch) : undefined;
    if (sc) seen.add(sc);
  }
  return seen.size > 1 && !(seen.size === 2 && seen.has("CJK"));
};

/**
 * Why text can be read more than one way, once per place (M4-4): each bidi control (it reorders what
 * is shown), each word whose letters are in more than one script ("сheap" with a Cyrillic с,
 * "Ꮯheap" with a Cherokee one, "дешевο" with a Greek ο, "дешевⲟ" with a Coptic one), as Unicode's
 * restriction levels treat them (UTS #39). Latin beside Han, kana, Hangul, or Bopomofo is one way to
 * write (Japanese, Korean), and the micro and ohm signs are not a script.
 * Words wholly in one script are never unclear: Turkish ı, IPA, a Greek α beside English, and a
 * Russian name are plain text. An agent's change that adds such text waits for a person.
 */
export function unclearReasons(text: string): string[] {
  const out: string[] = [];
  for (let i = (text.match(BIDI_CONTROLS) ?? []).length; i > 0; i--) out.push("a control character that reorders what is shown");
  // Letters that look like punctuation (the ʻokina in "Hawaiʻi") part words, as the readings read them.
  for (const word of text.replace(PUNCT_LETTERS, " ").split(/[^\p{L}\p{M}]+/u))
    if (word && mixedScripts(word)) out.push(`letters from more than one script in "${word}"`);
  return out;
}

/** Scripts written without spaces between words: a term in them needs no word boundary. */
const NO_SPACES =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\u30FC\uFF70]/u;
const charBefore = (s: string, at: number): string | undefined => {
  if (at <= 0) return undefined;
  const c = s.charCodeAt(at - 1);
  return c >= 0xdc00 && c <= 0xdfff && at >= 2 ? s.slice(at - 2, at) : s[at - 1];
};
const charAt = (s: string, at: number): string | undefined => {
  const c = s.codePointAt(at);
  return c === undefined ? undefined : String.fromCodePoint(c);
};

/** A word boundary: not a letter or digit, or a letter of a script written without spaces. */
const boundary = (c: string | undefined) => !isWordChar(c) || NO_SPACES.test(c as string);
/** Which sides of a term need a word boundary: none beside a symbol ("% off") or in a script without spaces. */
const termEnds = (needle: string) => {
  const chars = [...needle];
  return { freeStart: boundary(chars[0]), freeEnd: boundary(chars[chars.length - 1]) };
};
/** Whether a folded term stands at `at` in a folded text as whole words. */
const wholeAt = (hay: string, needle: string, at: number, ends: { freeStart: boolean; freeEnd: boolean }) =>
  (ends.freeStart || boundary(charBefore(hay, at))) && (ends.freeEnd || boundary(charAt(hay, at + needle.length)));

/** Where a folded term appears in a folded text, as whole words (a script without spaces needs none). */
function matchesAt(hay: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  const ends = termEnds(needle);
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) if (wholeAt(hay, needle, at, ends)) out.push(at);
  return out;
}

/** The first of the terms in a text already read with readAs, terms read too, or null. */
function firstTerm(hay: string, terms: readonly { term: string; folded: string }[]): string | null {
  for (const t of terms) if (matchesAt(hay, t.folded).length) return t.term;
  return null;
}
const foldTerms = (terms: readonly string[]) => terms.map((term) => ({ term, folded: readAs(term) }));

/**
 * The first regulated term in a text, or null. Whole words, in the plain reading (readAs), by plain
 * comparison.
 */
export function regulatedTerm(text: string, terms: readonly string[]): string | null {
  return firstTerm(readAs(text), foldTerms(terms));
}

/** A composite's part, or a page's instance, in words. */
const partOrInstance = (inst: { id: string }): string => {
  const p = inst as { id: string; $part?: unknown; $of?: unknown };
  return typeof p.$part === "string" && typeof p.$of === "string" ? `Part "${p.$part}" of instance "${p.$of}"` : `Instance "${p.id}"`;
};

/**
 * Text on a page or in a composite that states a regulated term outside a fact: in its title,
 * description, SEO fields, or any prop of any instance but fact@1. The plain reading; a term found
 * only in the loose reading, or where two pieces of text meet, is policyCounts' (a hold).
 */
export function regulatedFindings(nodeId: Id, data: Record<string, unknown>, policy: ContentPolicy): Finding[] {
  const terms = foldTerms(policy.regulatedTerms ?? []);
  if (!terms.length) return [];
  const out: Finding[] = [];
  const advice = "Put the statement in an approved fact and show it with fact@1.";
  for (const field of ["title", "description"] as const) {
    const v = data[field];
    const term = typeof v === "string" ? firstTerm(readAs(v), terms) : null;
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
  for (const s of seo.texts) {
    const term = firstTerm(readAs(s), terms);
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
    const shownText = visibleText(inst.props);
    for (const s of shownText.texts) {
      const term = firstTerm(readAs(s), terms);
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
  // A part too large to read whole makes the page too large: policyTextFindings refuses it, once.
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
/**
 * Where a value's words are: a page field by its path ("seo.title"), or an instance's prop by the
 * instance's id and the prop's path ("hero.headline"). Never a position in a list, so moving an
 * instance moves its words with it.
 */
const childAt = (id: string | undefined, at: string, k: string) =>
  id !== undefined ? (k === "props" ? `${id}.` : id) : at === "" || at.endsWith(".") ? at + k : `${at}.${k}`;
const instanceId = (o: Record<string, unknown>) => (typeof o.id === "string" && typeof o.component === "string" ? o.id : undefined);

export function visibleText(data: unknown, opts: { everyString?: boolean } = {}): { texts: string[]; where: string[]; tooLarge: boolean } {
  const texts: string[] = [];
  const where: string[] = [];
  // Each value with where its words are: a page field ("title", "seo"), or "<instance id>.<prop>".
  const stack: [unknown, string][] = [[data, ""]];
  while (stack.length) {
    if (texts.length > MAX_TEXT_PIECES) return { texts, where, tooLarge: true };
    const [v, at] = stack.pop() as [unknown, string];
    // A string in a list (a list prop's items) is words too.
    if (typeof v === "string") {
      texts.push(v);
      where.push(at);
      continue;
    }
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push([v[i], at]);
      continue;
    }
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    // A rich-text block: its runs read as one text.
    if (Array.isArray(o.content) && o.content.some((r) => typeof (r as { text?: unknown } | null)?.text === "string")) {
      texts.push(
        o.content.map((r) => (typeof (r as { text?: unknown } | null)?.text === "string" ? (r as { text: string }).text : " ")).join(""),
      );
      where.push(at);
    }
    const id = instanceId(o);
    for (const [k, x] of Object.entries(o)) {
      // "$" keys are bindings and the checks' own marks; a composite's expanded tree is read.
      if (k.startsWith("$") && k !== EXPANDED_SLOT) continue;
      // A key that names an address, id, or option is skipped only for a value shaped like one (no
      // spaces): words under such a name ("type": "The cheapest, guaranteed") are still read. With
      // everyString (the backstop), only an instance's own id and component are left out.
      if (
        opts.everyString
          ? (k === "id" || k === "component") && id !== undefined
          : NON_TEXT_KEYS.has(k) && typeof x === "string" && !/\s/.test(x)
      )
        continue;
      const here = childAt(id, at, k);
      if (typeof x === "string") {
        texts.push(x);
        where.push(here);
      } else if (x && typeof x === "object") stack.push([x, here]);
    }
  }
  return { texts, where, tooLarge: false };
}

/**
 * Step 3, policy (M4-4): a changed page's text never uses a forbidden term, and never states a
 * claim's outdated wording. Matched like regulated terms: whole words, ignoring case, by plain
 * comparison. Errors, so a change that breaks the policy is invalid for everyone.
 */
export function policyTextFindings(nodeId: Id, data: Record<string, unknown>, policy: ContentPolicy): Finding[] {
  const forbidden = policy.forbiddenTerms ?? [];
  const claims = policy.claims ?? [];
  // A page too large to read whole is refused under any policy that names a term, regulated ones too.
  if (!forbidden.length && !claims.length && !policy.regulatedTerms?.length) return [];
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

/** One term the policy names: what kind, its words, and both its readings. */
interface PolicyTerm {
  kind: "regulated" | "forbidden" | "claim";
  term: string;
  claim?: { name: string; current: string };
  plain: string;
  loose: string;
}
const policyTerms = (policy: ContentPolicy): PolicyTerm[] => {
  const own = policy.ownLetters ?? {};
  const t = (kind: PolicyTerm["kind"], term: string, claim?: PolicyTerm["claim"]): PolicyTerm => ({
    kind,
    term,
    ...(claim ? { claim } : {}),
    plain: readAs(term),
    loose: readLoose(term, own),
  });
  return [
    ...(policy.regulatedTerms ?? []).map((x) => t("regulated", x)),
    ...(policy.forbiddenTerms ?? []).map((x) => t("forbidden", x)),
    ...(policy.claims ?? []).flatMap((c) => c.outdated.map((x) => t("claim", x, { name: c.name, current: c.current }))),
  ];
};

/** How a term was found: as written (plain), only in the loose reading (letters), or across a seam (joined). */
export type MatchHow = "plain" | "letters" | "joined";
/** Each use of a term the policy names, by term, how, and place (the words around it), counted. */
export interface PolicyCounts {
  counts: Map<string, { term: PolicyTerm; how: MatchHow; count: number }>;
  tooLarge: boolean;
}
const SEP = "\u0000";
/** Characters on each side of a use that name its place: a change that moves a use to new words adds one. */
const PLACE = 12;
/** The words around a use, within its own text (from `lo` to `hi`): what its neighbours say does not move it. */
const place = (s: string, at: number, len: number, lo = 0, hi = s.length) =>
  s.slice(Math.max(at - PLACE, lo), Math.min(at + len + PLACE, hi));

/**
 * The words two pieces of text show side by side (M4-4): each array of siblings (instances in a slot,
 * a composite's expanded parts, blocks of rich text) joined where one ends and the next starts, as
 * "chea" in a span shows beside "pest" in a link, with one space where both sides bring one. Each
 * seam is the last `window` characters before it and the first after it, in the loose reading, with
 * where it falls.
 */
function seams(data: unknown, window: number, own: OwnLetters): { text: string; at: number; where: string }[] {
  const out: { text: string; at: number; where: string }[] = [];
  type Flat = { head: string; tail: string; len: number; first: string; last: string };
  const NONE: Flat = { head: "", tail: "", len: 0, first: "", last: "" };
  const leaf = (raw: string, at: string): Flat => {
    const s = readLoose(raw, own);
    return { head: s.slice(0, window), tail: s.slice(-window), len: s.length, first: at, last: at };
  };
  // A space at the end of one piece and the start of the next shows as one.
  const after = (a: Flat, b: Flat): Flat =>
    a.tail.endsWith(" ") && b.head.startsWith(" ")
      ? { ...b, head: b.head.slice(1), tail: b.len <= window ? b.tail.slice(1) : b.tail, len: b.len - 1 }
      : b;
  const cat = (a: Flat, b0: Flat): Flat => {
    if (!a.len) return b0;
    const b = after(a, b0);
    if (!b.len) return a;
    return {
      head: a.len < window ? (a.head + b.head).slice(0, window) : a.head,
      tail: (a.tail + b.tail).slice(-window),
      len: a.len + b.len,
      first: a.first,
      last: b.last,
    };
  };
  const flat = (v: unknown, depth: number, at: string): Flat => {
    if (depth > 400) return NONE;
    if (typeof v === "string") return leaf(v, at);
    if (Array.isArray(v)) {
      let all = NONE;
      for (const el of v) {
        const f = flat(el, depth + 1, at);
        if (!f.len) continue;
        if (all.len) {
          const g = after(all, f);
          if (g.len) out.push({ text: all.tail + g.head, at: all.tail.length, where: `${all.last}~${g.first}` });
        }
        all = cat(all, f);
      }
      return all;
    }
    if (!v || typeof v !== "object") return NONE;
    const o = v as Record<string, unknown>;
    // A rich-text block reads as one text (its runs are joined by visibleText).
    if (Array.isArray(o.content) && o.content.some((r) => typeof (r as { text?: unknown } | null)?.text === "string"))
      return leaf(
        o.content.map((r) => (typeof (r as { text?: unknown } | null)?.text === "string" ? (r as { text: string }).text : " ")).join(""),
        at,
      );
    const id = instanceId(o);
    let all = NONE;
    for (const [k, x] of Object.entries(o)) {
      if (k.startsWith("$") && k !== EXPANDED_SLOT) continue;
      if (NON_TEXT_KEYS.has(k) && typeof x === "string" && !/\s/.test(x)) continue;
      all = cat(all, flat(x, depth + 1, childAt(id, at, k)));
    }
    return all;
  };
  flat(data, 0, "");
  return out;
}

/** Which text of a joined reading a position falls in, given each text's start. */
const textAt = (starts: readonly number[], at: number) => {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] as number) <= at) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};
const startsOf = (parts: readonly string[]) => {
  const out: number[] = [];
  let at = 0;
  for (const p of parts) {
    out.push(at);
    at += p.length + SEP.length;
  }
  return out;
};

/**
 * Every use of a term the content policy names in a page's words (visibleText), counted by place
 * (M4-4): in the plain reading (readAs), only in the loose reading (readLoose: look-alike letters,
 * marks), and across a seam where two pieces of text meet. Plain uses are errors (regulatedFindings,
 * policyTextFindings); the rest are holds. A use's place is where its text is (a page field, or an
 * instance's prop) and the words around it there, so a change answers for each use it adds or moves,
 * never for the uses it leaves where they were. A seam's place is where both its sides are, and the
 * words on both sides of it.
 */
export function policyCounts(data: unknown, policy: ContentPolicy): PolicyCounts {
  const counts: PolicyCounts["counts"] = new Map();
  const terms = policyTerms(policy);
  if (!terms.length) return { counts, tooLarge: false };
  const own = policy.ownLetters ?? {};
  const { texts, where, tooLarge } = visibleText(data);
  if (tooLarge) return { counts, tooLarge };
  const add = (i: number, how: MatchHow, where: string) => {
    const key = `${i}|${how}|${where}`;
    const was = counts.get(key);
    if (was) was.count++;
    else counts.set(key, { term: terms[i] as PolicyTerm, how, count: 1 });
  };
  // Each reading of the page once, its texts apart; each term scanned once over each.
  const plainParts = texts.map(readAs);
  const looseParts = texts.map((t) => readLoose(t, own));
  const plain = plainParts.join(SEP);
  const loose = looseParts.join(SEP);
  const plainStarts = startsOf(plainParts);
  const looseStarts = startsOf(looseParts);
  terms.forEach((t, i) => {
    // Plain uses, and how many each text has: a text's loose uses beyond those are unclear.
    const perText = new Map<number, number>();
    for (const at of matchesAt(plain, t.plain)) {
      const n = textAt(plainStarts, at);
      const lo = plainStarts[n] as number;
      add(i, "plain", `${where[n]}|${place(plain, at, t.plain.length, lo, lo + (plainParts[n] as string).length)}`);
      perText.set(n, (perText.get(n) ?? 0) + 1);
    }
    const looseByText = new Map<number, number[]>();
    for (const at of matchesAt(loose, t.loose)) {
      const n = textAt(looseStarts, at);
      const ats = looseByText.get(n);
      if (ats) ats.push(at);
      else looseByText.set(n, [at]);
    }
    for (const [n, ats] of looseByText) {
      if (ats.length <= (perText.get(n) ?? 0)) continue;
      const lo = looseStarts[n] as number;
      const hi = lo + (looseParts[n] as string).length;
      for (const at of ats) add(i, "letters", `${where[n]}|${place(loose, at, t.loose.length, lo, hi)}`);
    }
  });
  // Seams: only a term with the seam's two characters, at that split, can cross it.
  const window = Math.max(...terms.map((t) => t.loose.length));
  const bySplit = new Map<string, { i: number; k: number }[]>();
  terms.forEach((t, i) => {
    for (let k = 1; k < t.loose.length; k++) {
      const pair = t.loose.slice(k - 1, k + 1);
      const list = bySplit.get(pair);
      if (list) list.push({ i, k });
      else bySplit.set(pair, [{ i, k }]);
    }
  });
  const ends = terms.map((t) => termEnds(t.loose));
  for (const j of seams(data, window, own)) {
    for (const { i, k } of bySplit.get(j.text.slice(j.at - 1, j.at + 1)) ?? []) {
      const t = terms[i] as PolicyTerm;
      const start = j.at - k;
      if (start >= 0 && j.text.startsWith(t.loose, start) && wholeAt(j.text, t.loose, start, ends[i] as ReturnType<typeof termEnds>))
        add(i, "joined", `${j.where}|${place(j.text, start, t.loose.length)}`);
    }
  }
  return { counts, tooLarge };
}

/** The uses `after` has more of than `before`, place by place, summed by term and how. */
export function addedUses(before: PolicyCounts | undefined, after: PolicyCounts) {
  const sums = new Map<string, { term: PolicyTerm; how: MatchHow; added: number }>();
  for (const [key, e] of after.counts) {
    const added = e.count - (before?.counts.get(key)?.count ?? 0);
    if (added <= 0) continue;
    const id = key.slice(0, key.indexOf("|", key.indexOf("|") + 1));
    const sum = sums.get(id);
    if (sum) sum.added += added;
    else sums.set(id, { term: e.term, how: e.how, added });
  }
  return [...sums.values()];
}

/** A use of a policy term, in words: what the page says or could be read to say, and why it matters. */
export function describeUse(nodeId: Id, use: { term: PolicyTerm; how: MatchHow; added: number }): string {
  const { term, how, added } = use;
  const times = added > 1 ? ` (${added} more times)` : "";
  const why =
    term.kind === "regulated"
      ? "which the content policy marks as regulated"
      : term.kind === "forbidden"
        ? "which the content policy forbids"
        : `the ${term.claim?.name} as it was; the site says "${term.claim?.current}"`;
  if (how === "plain") return `"${nodeId}" says "${term.term}"${times}, ${why}.`;
  const reads = how === "letters" ? "with look-alike letters or marks" : "where two pieces of text meet";
  return `"${nodeId}" could read as "${term.term}" ${reads}${times}, ${why}. Write it so it reads one way; a person can approve it as it is.`;
}

/** Holds for the unclear uses (letters, joined) `after` adds to `before`: warnings at step 3. */
export function unclearPolicyFindings(nodeId: Id, before: PolicyCounts | undefined, after: PolicyCounts, prefix = ""): Finding[] {
  return addedUses(before, after)
    .filter((u) => u.how !== "plain")
    .map((u) => ({ ...finding(nodeId, "policy.unclear", `${prefix}${describeUse(nodeId, u)}`), level: "warning" as const }));
}

/* ------------------------------------------------------------------------------------------ */
/* The agent text backstop                                                                    */
/* ------------------------------------------------------------------------------------------ */

/**
 * Plain text in any script: ASCII, a line break or tab, the no-break and narrow no-break spaces, and
 * the punctuation and signs ordinary copy uses: quotes (’ ‘ “ ” „ ‚ « » ‹ ›), ¡ ¿, dashes, … • · §,
 * № ™ © ®, ° ± × ½ ¼ ¾ ¹ ² ³, the currency signs (¢ £ ¥ € and U+20A0–U+20BF), and the arrows and
 * check marks of buttons (← ↑ → ↓ ✓ ✔).
 */
const PLAIN_CHAR =
  /^[\x20-\x7E\n\r\t\u00A0\u202F\u2018\u2019\u201A\u201C\u201D\u201E\u00AB\u00BB\u2039\u203A\u00A1\u00BF\u2013\u2014\u2026\u2022\u00B7\u00A7\u2116\u2122\u00A9\u00AE\u00B0\u00B1\u00D7\u00BD\u00BC\u00BE\u00B9\u00B2\u00B3\u00A2\u00A3\u00A5\u20A0-\u20BF\u2190-\u2193\u2713\u2714]$/u;
/** The accents Latin letters are written with (as ownLetters.accents keeps them), and the dot below for Latin_Extended. */
const LATIN_ACCENTS = /^[̀-̄̆-̛̦̌-̨]*$/u;
const LATIN_EXTENDED_ACCENTS = /^[̀-̄̆-̛̣̌-̨̱]*$/u;
/**
 * Latin letters with no base in A–Z that languages write: ß æ œ ø ł đ ð þ ı ħ ŋ, and the ordinals ª º,
 * the ʻokina and the modifier apostrophe. The skeleton match reads each as the letter it looks like.
 */
const LATIN_OTHER = /^[ßæÆœŒøØłŁđĐðÐþÞıħĦŋŊªºʻʼ]$/u;
/** A Latin letter is A–Z with the usual accents (precomposed), or one of LATIN_OTHER; Latin_Extended adds the dot below and line below. */
const latinLetter = (ch: string, extended: boolean) => {
  if (LATIN_OTHER.test(ch)) return true;
  const d = ch.normalize("NFD");
  return /^[A-Za-z]/.test(d) && (extended ? LATIN_EXTENDED_ACCENTS : LATIN_ACCENTS).test(d.slice(1));
};
/** The scripts of Chinese, Japanese, and Korean. */
const CJK_SCRIPTS: ReadonlySet<string> = new Set(["Han", "Hiragana", "Katakana", "Hangul", "Bopomofo"]);
/** Forms CJK writing uses: CJK symbols and punctuation (、。「」〒〜), ※ ♪, circled numbers, full-width ASCII and currency, half-width punctuation and katakana. */
const CJK_FORMS = /^[\u3000-\u303F\u203B\u266A\u2460-\u2473\uFF01-\uFF5E\uFF61-\uFF9F\uFFE0-\uFFE6]$/u;
/** Modifier letters a script's writing uses, by name: the long-vowel mark of kana. */
const NAMED_MODIFIERS: Readonly<Record<string, RegExp>> = { Hiragana: /^[ーｰ]$/u, Katakana: /^[ーｰ]$/u };
/** Alphabets with look-alike letters: no combining mark is allowed on them after NFC. */
const NO_MARKS: ReadonlySet<string> = new Set(["Latin", "Latin_Extended", "Greek", "Cyrillic", "Armenian", "Cherokee"]);
const JOINERS = /^[‌‍]$/u;
const scriptRes = new Map<string, { own: RegExp; ext: RegExp }>();
const scriptRe = (x: string) => {
  let r = scriptRes.get(x);
  if (!r) scriptRes.set(x, (r = { own: new RegExp(`^\\p{Script=${x}}$`, "u"), ext: new RegExp(`^\\p{Script_Extensions=${x}}$`, "u") }));
  return r;
};

/** Whether one character (after NFC) is plainly the site's own writing; joiners are judged with their neighbours. */
function plainChar(ch: string, scripts: readonly string[]): boolean {
  if (PLAIN_CHAR.test(ch)) return true;
  // Nothing that shows nothing: zero-width characters, fillers, bidi controls (joiners are judged apart).
  if (/\p{Default_Ignorable_Code_Point}/u.test(ch)) return false;
  for (const x of scripts) {
    if (x === "Latin" || x === "Latin_Extended") {
      if (latinLetter(ch, x === "Latin_Extended")) return true;
      continue;
    }
    if (CJK_SCRIPTS.has(x) && CJK_FORMS.test(ch)) return true;
    if (NAMED_MODIFIERS[x]?.test(ch)) return true;
    // Everything else must read the same after NFKC: no compatibility form, radical, or circled letter.
    if (ch.normalize("NFKC") !== ch) continue;
    const { own, ext } = scriptRe(x);
    const mark = /\p{M}/u.test(ch);
    if (mark && NO_MARKS.has(x)) continue;
    if (own.test(ch) && !/\p{Lm}/u.test(ch)) return true;
    // A mark or sign the script's writing shares (the danda, the Arabic comma, harakat): never a modifier letter.
    if (ext.test(ch) && (mark || /[\p{P}\p{S}\p{Zs}\p{Nd}]/u.test(ch))) return true;
  }
  return false;
}

/**
 * The characters of a text that are not plainly the site's own writing (M4-4), each once, in order.
 * An allowlist: letters of its scripts (Latin as A–Z with the usual accents and a few named letters;
 * other scripts unchanged by NFKC, with their own marks; no modifier letters but named ones), ASCII,
 * and the punctuation and signs of PLAIN_CHAR. A zero-width joiner or non-joiner is allowed only
 * between two letters of one listed script that is written with them (Persian, Sinhala, Indic).
 */
export function agentTextCharacters(text: string, scripts: readonly string[] = ["Latin"]): string[] {
  const out = new Set<string>();
  const chars = [...text.normalize("NFC")];
  chars.forEach((ch, i) => {
    if (JOINERS.test(ch)) {
      const [a, b] = [chars[i - 1], chars[i + 1]];
      const between = scripts.some(
        (x) =>
          !NO_MARKS.has(x) &&
          !CJK_SCRIPTS.has(x) &&
          a !== undefined &&
          b !== undefined &&
          scriptRe(x).own.test(a) &&
          scriptRe(x).own.test(b),
      );
      if (!between) out.add(ch);
      return;
    }
    if (!plainChar(ch, scripts)) out.add(ch);
  });
  return [...out];
}

/** Allowed letters and signs, as the letter they look like, for the skeleton match. */
const SKELETON_LETTERS: Readonly<Record<string, string>> = {
  ß: "ss",
  æ: "ae",
  Æ: "ae",
  œ: "oe",
  Œ: "oe",
  ø: "o",
  Ø: "o",
  ł: "l",
  Ł: "l",
  đ: "d",
  Đ: "d",
  ð: "d",
  Ð: "d",
  þ: "p",
  Þ: "p",
  ı: "i",
  ħ: "h",
  Ħ: "h",
  ŋ: "n",
  Ŋ: "n",
  ª: "a",
  º: "o",
  "×": "x",
  "©": "c",
  "®": "r",
  "€": "e",
  "£": "l",
  "¥": "y",
  "°": "o",
  "™": "tm",
  "¢": "c",
  "@": "a",
  $: "s",
};
/** Digits written for letters inside a word ("ch3ap3st"): 0 o, 3 e, 4 a, 5 s, 7 t. */
const DIGIT_LETTERS: Readonly<Record<string, string>> = { "0": "o", "3": "e", "4": "a", "5": "s", "7": "t" };
/**
 * A text's skeleton (M4-4), for the backstop only: its allowed look-alike letters and signs read as
 * the letters they look like (ħ → h, × → x, € → e), the loose reading's folds, every other sign and
 * punctuation mark inside a word removed ("che@pest", "chea·pest", "cheaʼpest"), and letters spelled
 * out one by one joined ("c h e a p e s t"). A term found in the skeleton holds an agent's change.
 */
export function skeleton(text: string, own: OwnLetters = {}): string {
  const mapped = [...text.normalize("NFC")]
    .map((ch) => SKELETON_LETTERS[ch] ?? ch)
    .join("")
    .replace(/(?<=\p{L})[03457]+(?=\p{L})|(?<=\p{L})[03457]+(?![\p{L}\p{N}])/gu, (d) => [...d].map((x) => DIGIT_LETTERS[x] ?? x).join(""));
  // Signs, punctuation, and punctuation-like letters between two letters or digits go.
  const glued = mapped.replace(/(?<=[\p{L}\p{N}])[\p{P}\p{S}ʹ-˿꜀-ꜟǀ-ǃʔɂꞋꞌꞏ]+(?=[\p{L}\p{N}])/gu, "");
  const loose = readLoose(glued, own);
  // Three or more single letters in a row, apart by spaces or signs, read as one word.
  return loose.replace(/(?<![\p{L}\p{N}])\p{L}(?:[\s\p{P}\p{S}]+\p{L}(?![\p{L}\p{N}])){2,}/gu, (run) => run.replace(/[^\p{L}]/gu, ""));
}

const codePoint = (ch: string) => {
  const hex = `U+${(ch.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}`;
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(ch) ? `${hex} "${ch}"` : hex;
};
const namesTerm = (policy: ContentPolicy) => !!(policy.regulatedTerms?.length || policy.forbiddenTerms?.length || policy.claims?.length);
/** The terms to look for in a skeleton: those written in letters, digits, and spaces ("% off" is left to the readings). */
const skeletonTerms = (policy: ContentPolicy) =>
  [...(policy.regulatedTerms ?? []), ...(policy.forbiddenTerms ?? []), ...(policy.claims ?? []).flatMap((c) => c.outdated)]
    .filter((t) => /^[\p{L}\p{N}\s]+$/u.test(t))
    .map((t) => ({ term: t, skel: skeleton(t, policy.ownLetters ?? {}) }));

/**
 * The agent text backstop (M4-4): while the content policy names a term, a page or composite that a
 * change gives new text gets a warning, policy.review, so an agent's change waits for a person, when
 * the new text has a character outside the site's usual writing, or reads as a policy term in its
 * skeleton, or (with review "always") at all. Text is new when a (place, text) pair is there more
 * times after than before: text a change leaves alone never holds. Every string is read, option
 * values and addresses too; a node too large to read whole holds. `before` is the node as it was
 * (undefined when new), both expanded as they render.
 */
export function agentTextFindings(nodeId: Id, before: unknown, after: unknown, policy: ContentPolicy, prefix = ""): Finding[] {
  if (!namesTerm(policy)) return [];
  const review = policy.agentText?.review ?? "unusual";
  if (review === "off") return [];
  const scripts = policy.agentText?.scripts ?? ["Latin"];
  const warning = (message: string): Finding => ({ ...finding(nodeId, "policy.review", `${prefix}${message}`), level: "warning" });
  const b = before === undefined ? undefined : visibleText(before, { everyString: true });
  const a = visibleText(after, { everyString: true });
  if (a.tooLarge || b?.tooLarge)
    return [
      warning(
        `"${nodeId}" holds more text than the backstop reads whole (${MAX_TEXT_PIECES} pieces), so an agent's change to it waits for a person.`,
      ),
    ];
  const had = new Map<string, number>();
  b?.texts.forEach((t, i) => had.set(`${b.where[i]}\u0000${t}`, (had.get(`${b.where[i]}\u0000${t}`) ?? 0) + 1));
  const fresh: { where: string; text: string }[] = [];
  a.texts.forEach((text, i) => {
    const key = `${a.where[i]}\u0000${text}`;
    const n = had.get(key) ?? 0;
    if (n > 0) had.set(key, n - 1);
    else if (text.trim()) fresh.push({ where: a.where[i] as string, text });
  });
  if (!fresh.length) return [];
  const places = (list: readonly { where: string }[]) => {
    const names = [...new Set(list.map((x) => x.where || "the page"))];
    return names.slice(0, 5).join(", ") + (names.length > 5 ? `, and ${names.length - 5} more` : "");
  };
  const waits = "An agent's change with it waits for a person.";
  if (review === "always")
    return [
      warning(
        `"${nodeId}" gets new text (${places(fresh)}), and the content policy has a person read an agent's new text before it is published.`,
      ),
    ];
  const out: Finding[] = [];
  const odd = fresh.map((t) => ({ where: t.where, chars: agentTextCharacters(t.text, scripts) })).filter((t) => t.chars.length);
  if (odd.length) {
    const chars = [...new Set(odd.flatMap((t) => t.chars))];
    out.push(
      warning(
        `"${nodeId}" gets text with characters outside the site's usual writing: ${chars.slice(0, 8).map(codePoint).join(", ")}${chars.length > 8 ? `, and ${chars.length - 8} more` : ""} (in ${places(odd)}). ${waits} Write it in the site's own letters, or list the site's scripts in the content policy's agentText.`,
      ),
    );
  }
  const terms = skeletonTerms(policy);
  if (terms.length) {
    const own = policy.ownLetters ?? {};
    const hits = new Map<string, { where: string }[]>();
    // A text already held for its characters needs no second hold.
    const named = new Set(odd.map((t) => t.where));
    for (const t of fresh) {
      if (named.has(t.where)) continue;
      const skel = skeleton(t.text, own);
      const plain = readAs(t.text);
      for (const term of terms)
        if (matchesAt(skel, term.skel).length && !matchesAt(plain, readAs(term.term)).length)
          hits.set(term.term, [...(hits.get(term.term) ?? []), { where: t.where }]);
    }
    for (const [term, where] of hits)
      out.push(
        warning(
          `"${nodeId}" gets text that could read as "${term}", a term the content policy names, with signs or look-alike letters inside it (in ${places(where)}). ${waits} Write it plainly.`,
        ),
      );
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
