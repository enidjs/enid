/**
 * A change set's old and new values as HTML, for the approvals page (security-critical; rules 9, 12).
 *
 * Every value, name and id here was written by whoever proposed the change, so:
 * - each is text, escaped by html``. Rich text is spelled out as text, an address is never a link,
 *   and an image is never loaded.
 * - characters that cannot be seen, that change the reading direction, or that pass for a Latin
 *   letter are followed by their code point and what they are.
 * - long text is cut around every part that changed (text-diff.ts), with all of it in a <details>,
 *   which needs no script. When the parts are too many for a short view, all of it is in view.
 * - a change over a view's limits is cut between values, never inside one, and what is not on the view
 *   is counted and named. A change's own page shows it in pages, so that every value is on one.
 * - text shaped like a secret is never shown (the graph holds secrets by name only), and the caller is
 *   told, for nobody should publish what they were not shown. Contact details are hidden on request,
 *   for someone who may look at a tainted change and not decide it. The words of a record a node names
 *   (a testimonial's) are never looked up.
 * - every check here takes time in proportion to the text, however it was written.
 */
import { withoutContacts, type Json, type JsonObject, type NodeType } from "@enidjs/core";
import { isRichText, type ChangedParts, type NodeChange, type PartChange, type Place, type ValueChange } from "./change-parts";
import { labelOf } from "./editor-forms";
import { partName } from "./editor-words";
import { Html, html } from "./html";
import { textEdits } from "./text-diff";

/** How much one change set may show: in the list, and on each page of its own. */
export const VIEW_LIMITS = { list: { lines: 60, chars: 60_000 }, one: { lines: 2_000, chars: 500_000 } } as const;
/** Characters of a long text in view before it is opened, around each change in it, and with all of its changes. */
const SHORT = 400;
const AROUND = 80;
const CHANGED = 1200;
/** Sections named, of those whose values are not on the view. */
const NAMED = 200;

/* ---------- text ---------- */

// Notes Enid adds inside a text are bracketed by these two; an author's own are spelled out first.
const OPEN = "\ue000";
const CLOSE = "\ue001";
const note = (words: string) => `${OPEN}${words}${CLOSE}`;
const code = (c: string) => `U+${(c.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}`;

const SECRETS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g,
  /\b(?:[sr]k_(?:live|test)|whsec)_[A-Za-z0-9]{10,}|\bsk-(?:ant|proj|svcacct|or)-[A-Za-z0-9_-]{16,}|\bsk-[A-Za-z0-9]{32,}/g,
  /\bgh[opsur]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}/g,
  /\benid_[A-Za-z0-9_-]{40,}/g,
];
/** A signed token (a JWT), found from the start of the word it is in, so that each word is read once. */
const SIGNED = /(?<![\w-])((?:(?!\beyJ)[\w-])*)(eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})/g;
const SECRET_NAME =
  /^(?:password|passwd|passphrase|(?:client_?)?secret|(?:secret|private|api|access)_?key|(?:access|auth|refresh|bearer)_?token)$/i;
/** How the secret broker names a secret: such a value is a reference, and is shown. */
const SECRET_REF = /^[a-z][a-z0-9_-]{0,63}(?:\.[a-z0-9_-]{1,64}){0,4}$/;
const hidden = (n: number) => note(`hidden: this looks like a secret, ${n} characters`);

export interface TextOptions {
  /** Hide anything shaped like an email address or a phone number. */
  hideContacts?: boolean;
}
/** The text with whatever is shaped like a secret replaced by a note. */
function withoutSecrets(text: string, name: string): string {
  if (text && SECRET_NAME.test(name) && !SECRET_REF.test(text)) return hidden(text.length);
  let out = text;
  for (const pattern of SECRETS) out = out.replace(pattern, (m) => hidden(m.length));
  return out.replace(SIGNED, (_, before: string, token: string) => before + hidden(token.length));
}
/** The text with what must not be shown replaced by a note. */
function screen(text: string, options: TextOptions, name = ""): string {
  const out = withoutSecrets(
    text.replace(/[\ue000\ue001]/g, (c) => `[${code(c)}]`),
    name,
  );
  return options.hideContacts ? withoutContacts(out) : out;
}
/** Whether any text or key in a value is one the page would hide as a secret. */
function hidesSecret(v: Json | undefined, name: string): boolean {
  if (typeof v === "string") return withoutSecrets(v, name) !== v;
  if (typeof v !== "object" || v === null) return false;
  if (Array.isArray(v)) return v.some((x) => hidesSecret(x, ""));
  return Object.entries(v).some(([k, x]) => hidesSecret(k, "") || hidesSecret(x, k));
}

const UNSEEN = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;
const PICTURE = /\p{Extended_Pictographic}/u;
const SKIN_OR_STYLE = /[\u{1f3fb}-\u{1f3ff}]|\ufe0f/u;
const LETTER = /[\p{L}\p{M}\p{N}]/u;
const LATIN = /\p{Script=Latin}/u;
const OTHER_SCRIPTS: readonly [string, RegExp][] = [
  ["Cyrillic", /\p{Script=Cyrillic}/u],
  ["Greek", /\p{Script=Greek}/u],
  ["Armenian", /\p{Script=Armenian}/u],
  ["Cherokee", /\p{Script=Cherokee}/u],
  ["Coptic", /\p{Script=Coptic}/u],
  ["Lisu", /\p{Script=Lisu}/u],
];
/** Letters of other alphabets that are drawn like a Latin one. */
const LOOKS_LATIN = new Set("аеорсухіјѕһԁԛԝӏгАВЕКМНОРСТУХІЈЅҮԌοαντυρκνιΑΒΕΖΗΙΚΜΝΟΡΤΥΧօսոհՕՍᎪᏴᏟᎠᎬᏀᎻᎫᏦᏞᎷᏢᎡᏚᎢᏙᎳᏃᎩꓮꓐꓚꓓꓰꓝꓖꓧꓲꓙꓗꓡꓟꓠꓳꓑꓣꓢꓔꓴꓦꓪꓫꓬꓜ");
/**
 * Characters that pass for a plain letter, digit or dot: fullwidth ones, the mathematical alphabets and
 * other letter symbols, Roman numerals, small capitals, and Latin letters drawn like another.
 */
const STYLED =
  /[\uff10-\uff19\uff21-\uff3a\uff41-\uff5a\u{1d400}-\u{1d7ff}\u2100-\u214f\u2160-\u217f\u1d00-\u1d22\ua730\ua731\u0262\u026a\u0274\u0280\u028f\u0299\u029c\u029f\u0131\u017f\u0196\u01c0-\u01c3\u0251\u0261\u0269]/u;
const STYLED_DOT = /[\u2024\ufe52\uff0e]/;

const UNSEEN_NAMES: Readonly<Record<string, string>> = {
  "\u200b": "zero-width space",
  "\u200c": "zero-width non-joiner",
  "\u200d": "zero-width joiner",
  "\u2060": "word joiner",
  "\ufeff": "byte order mark",
  "\u00ad": "soft hyphen",
  "\u00a0": "no-break space",
  "\u202f": "narrow no-break space",
};
function unseenName(c: string): string {
  const known = UNSEEN_NAMES[c];
  if (known) return known;
  if (/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(c)) return "direction control";
  if (/[\u{e0000}-\u{e007f}]/u.test(c)) return "hidden tag character";
  if (/\p{Cc}/u.test(c)) return "control character";
  if (/\p{Z}/u.test(c)) return "unusual space";
  return "invisible character";
}

interface Marked {
  chars: string[];
  /** What to say after a character, if anything. */
  says: (string | undefined)[];
  /** The character itself cannot be seen: only what it is, is shown. */
  unseen: boolean[];
}
/** A text's characters, each with what a reader could not tell by looking at it. */
function mark(text: string): Marked {
  const chars = [...text];
  const says: (string | undefined)[] = new Array<string | undefined>(chars.length);
  const unseen: boolean[] = new Array<boolean>(chars.length).fill(false);
  if (/^[\t\n -~]*$/.test(text)) return { chars, says, unseen };
  let latin = 0;
  let other = 0;
  /** It has letters no Latin one is drawn like, so it reads as another language. */
  let foreign = false;
  chars.forEach((c, i) => {
    if ((c >= " " && c <= "~") || c === "\n" || c === "\t" || c === OPEN || c === CLOSE) {
      if (/[A-Za-z]/.test(c)) latin++;
      return;
    }
    if (LATIN.test(c)) latin++;
    else if (OTHER_SCRIPTS.some(([, re]) => re.test(c))) {
      other++;
      foreign ||= !LOOKS_LATIN.has(c);
    }
    if (STYLED_DOT.test(c)) says[i] = `${code(c)} look-alike character`;
    if (!UNSEEN.test(c)) return;
    // Emoji are joined by, and end in, characters that belong there.
    let p = i - 1;
    if (c === "\ufe0f" && (PICTURE.test(chars[p] ?? "") || chars[i + 1] === "\u20e3")) return;
    if (c === "\u200d" && PICTURE.test(chars[i + 1] ?? "")) {
      while (p >= 0 && SKIN_OR_STYLE.test(chars[p] as string)) p--;
      if (PICTURE.test(chars[p] ?? "")) return;
    }
    says[i] = `${code(c)} ${unseenName(c)}`;
    unseen[i] = true;
  });
  // Word by word: another alphabet's letters among Latin ones, or a word made only of look-alikes.
  for (let i = 0; i < chars.length; i++) {
    if (!LETTER.test(chars[i] as string)) continue;
    let end = i;
    while (end < chars.length && LETTER.test(chars[end] as string)) end++;
    const word = chars.slice(i, end);
    const mixed = word.some((c) => LATIN.test(c));
    // In a text that reads as another language, a lone letter is a word of it ("с" and "а" in Russian).
    const passes =
      (!foreign || latin >= other || (latin > 0 && word.length > 1)) && word.every((c) => LOOKS_LATIN.has(c) || /[\p{M}\p{N}]/u.test(c));
    word.forEach((c, k) => {
      const script = mixed || passes ? OTHER_SCRIPTS.find(([, re]) => re.test(c))?.[0] : undefined;
      if (script) says[i + k] = `${code(c)} ${script} letter`;
      else if (STYLED.test(c)) says[i + k] = `${code(c)} look-alike character`;
    });
    i = end;
  }
  // In an address (a word with "://", or anything like name.tld), every character outside plain ASCII.
  const address = (inside: (c: string, i: number) => boolean, is: RegExp) => {
    for (let from = 0; from < chars.length; from++) {
      let end = from;
      while (end < chars.length && inside(chars[end] as string, end)) end++;
      if (is.test(chars.slice(from, end).join("")))
        for (let i = from; i < end; i++) {
          const c = chars[i] as string;
          if (c > "\u007f" && c !== OPEN && c !== CLOSE) says[i] ??= `${code(c)} not a plain letter`;
        }
      from = end;
    }
  };
  address((c) => !/\s/u.test(c), /:\/\//);
  address((c, i) => LETTER.test(c) || unseen[i] === true || /[.@_-]/.test(c), /[^.]\.[^.]{2}/u);
  return { chars, says, unseen };
}

/** Characters `from` to `to`, escaped, each followed by what a reader could not tell. */
function range(m: Marked, from: number, to: number): Html {
  const out: Html[] = [];
  let plain = "";
  const flush = () => {
    if (plain) out.push(html`${plain}`);
    plain = "";
  };
  for (let i = Math.max(0, from); i < Math.min(to, m.chars.length); i++) {
    const c = m.chars[i] as string;
    if (c === OPEN || c === CLOSE) {
      flush();
      out.push(html`<b class="note">${c === OPEN ? "[" : "]"}</b>`);
      continue;
    }
    if (!m.unseen[i]) plain += c;
    if (m.says[i] === undefined) continue;
    flush();
    out.push(html`<span class="odd">[${m.says[i]}]</span>`);
    let more = 0;
    while (m.unseen[i] && i + 1 < to && m.unseen[i + 1]) {
      i++;
      more++;
    }
    // A few are named one by one; a long run of them is counted.
    if (more > 8) out.push(html`<span class="odd">[and ${more.toLocaleString("en")} more characters that cannot be seen]</span>`);
    else for (let k = i - more + 1; k <= i; k++) out.push(html`<span class="odd">[${m.says[k]}]</span>`);
  }
  flush();
  return new Html(out.map((h) => h.value).join(""));
}

/** One text of an author's (an intent, an id, a name) as HTML. */
export function shownText(text: string, options: TextOptions = {}): Html {
  const m = mark(screen(text, options));
  return range(m, 0, m.chars.length);
}

/** Whether a text has a character that cannot be seen, or that passes for another. */
export const hasOddCharacters = (text: string): boolean => mark(text).says.some((s) => s !== undefined);

const showAll = (n: number, rest: string, all: Html) =>
  html`<details>
    <summary>Show all ${n.toLocaleString("en")} characters (${rest})</summary>
    <div class="val">${all}</div>
  </details>`;

/** A text on its own: all of it, or its start and a way to all of it. */
function alone(text: string): Html {
  const m = mark(text);
  const n = m.chars.length;
  if (n <= SHORT) return range(m, 0, n);
  return html`${range(m, 0, SHORT)}…${showAll(n, `${(n - SHORT).toLocaleString("en")} are not in view`, range(m, 0, n))}`;
}

/** An old and a new text, each with every part that differs marked, and in view. */
function pair(before: string, after: string): [Html, Html] {
  const [a, b] = [mark(before), mark(after)];
  const edits = textEdits(a.chars, b.chars);
  const one = (m: Marked, tag: "del" | "ins", changed: (readonly [number, number])[]): Html => {
    const n = m.chars.length;
    /** Characters `from` to `to`, which begin and end outside any change. */
    const marked = (from: number, to: number, inside: (readonly [number, number])[]): Html => {
      let at = from;
      const out = inside.map(([s, e]) => {
        const h = range(m, s, e);
        const piece = html`${range(m, at, s)}${s === e ? "" : tag === "del" ? html`<del>${h}</del>` : html`<ins>${h}</ins>`}`;
        at = e;
        return piece;
      });
      return html`${out}${range(m, at, to)}`;
    };
    const whole = marked(0, n, changed);
    if (n <= SHORT) return whole;
    // Each change with what is around it; the ones that meet are one piece.
    const pieces: { from: number; to: number; inside: (readonly [number, number])[] }[] = [];
    for (const c of changed) {
      const [from, to] = [Math.max(0, c[0] - AROUND), Math.min(n, c[1] + AROUND)];
      const last = pieces.at(-1);
      if (last && from <= last.to) {
        last.to = to;
        last.inside.push(c);
      } else pieces.push({ from, to, inside: [c] });
    }
    if (pieces.reduce((sum, p) => sum + p.to - p.from, 0) > CHANGED)
      return html`<details open>
        <summary>All ${n.toLocaleString("en")} characters are shown, because much of it changed</summary>
        <div class="val">${whole}</div>
      </details>`;
    return html`${pieces.map((p, i) => html`${i || p.from > 0 ? "…" : ""}${marked(p.from, p.to, p.inside)}`)}${
      (pieces.at(-1)?.to ?? 0) < n ? "…" : ""
    }${showAll(n, "the rest is unchanged", whole)}`;
  };
  return [one(a, "del", edits.map((e) => e.old)), one(b, "ins", edits.map((e) => e.now))]; // prettier-ignore
}

/* ---------- values ---------- */

/** Rich text as text: a line per block, with headings, list items, marks and link targets named. */
function richLines(blocks: readonly Json[], options: TextOptions, indent = ""): string[] {
  const inline = (list: readonly Json[]) =>
    (list as JsonObject[])
      .map((t) => {
        if (t.type !== "text") return "\n";
        const marks = ((t.marks ?? []) as JsonObject[]).map((k) =>
          k.type === "link" ? `link to ${screen(String(k.href), options)}` : String(k.type),
        );
        return `${screen(String(t.text), options)}${marks.length ? note(marks.join(", ")) : ""}`;
      })
      .join("");
  return (blocks as JsonObject[]).flatMap((b) => {
    if (b.type === "paragraph") return [`${indent}${inline(b.content as Json[])}`];
    if (b.type === "heading") return [`${indent}${note(`heading ${String(b.level)}`)} ${inline(b.content as Json[])}`];
    if (b.type === "quote") return [`${indent}${note("quote")}`, ...richLines(b.content as Json[], options, `${indent}  `)];
    return ((b.items ?? []) as JsonObject[]).flatMap((item, i) => {
      const [first = "", ...rest] = richLines(item.content as Json[], options);
      return [`${indent}${b.ordered ? `${i + 1}.` : "•"} ${first}`, ...rest.map((l) => `${indent}  ${l}`)];
    });
  });
}

/** A value as one text, when that is how it reads: a string, or rich text. */
const asText = (v: Json | undefined, name: string, options: TextOptions): string | null =>
  typeof v === "string"
    ? screen(v, options, name)
    : v !== undefined && isRichText(v)
      ? richLines((v as JsonObject).content as Json[], options).join("\n")
      : null;

/** A string's or a rich text's words as they are, to look for something in them (never to show), or null for any other value. */
export const plainText = (v: Json): string | null =>
  typeof v === "string"
    ? v
    : isRichText(v)
      ? ((function words(x: Json): string {
          if (Array.isArray(x)) return x.map(words).join("");
          if (typeof x !== "object" || x === null) return "";
          return `${typeof x.text === "string" ? x.text : ""}${words((x.content ?? x.items ?? []) as Json)}${x.type === "text" ? "" : "\n"}`;
        })(v) as string)
      : null;

/** One string or rich text, all of it, as HTML; `name` is the setting it is under. */
export function shownValue(v: Json, name: string, options: TextOptions = {}): Html {
  const m = mark(asText(v, name, options) ?? "");
  return range(m, 0, m.chars.length);
}

/** Characters of a piece of a long text, and how many of them the next piece has too. */
const PIECE = 240;
const SHARED = 80;
/**
 * The places in a string or rich text where something is found, as HTML, for a list that must stay
 * short enough to read: a short text whole, and of a long one each piece the thing is in.
 */
export function shownPlaces(v: Json, name: string, found: (text: string) => boolean, options: TextOptions = {}): Html[] {
  const m = mark(asText(v, name, options) ?? "");
  const n = m.chars.length;
  if (n <= PIECE + SHARED) return [range(m, 0, n)];
  const out: Html[] = [];
  for (let from = 0; from < n; from += PIECE - SHARED) {
    const to = Math.min(n, from + PIECE);
    if (found(m.chars.slice(from, to).join(""))) out.push(html`${from ? "…" : ""}${range(m, from, to)}${to < n ? "…" : ""}`);
    if (to === n) break;
  }
  // Found only across a longer stretch than a piece: its start, and how much more there is.
  return out.length ? out : [html`${range(m, 0, PIECE)}… (${n.toLocaleString("en")} characters in all)`];
}

/** What a text is that its characters do not say: digits held as text, or where an address goes. */
function aside(v: Json | undefined, name: string): Html {
  if (typeof v !== "string" || hidesSecret(v, name)) return html``;
  if (/^(?:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null)$/i.test(v)) return html` <span class="aside">(as text)</span>`;
  if (!/^\s*(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(v)) return html``;
  try {
    return html` <span class="aside">(goes to ${shownText(new URL(v, "https://here.invalid").host)})</span>`;
  } catch {
    return html` <span class="aside">(not an address a browser can open)</span>`;
  }
}

function value(v: Json, name: string, options: TextOptions): Html {
  if (v === null) return html`<span class="aside">(null)</span>`;
  if (v === "") return html`<span class="aside">(empty text)</span>`;
  const text = asText(v, name, options);
  if (text !== null) return html`${alone(text)}${aside(v, name)}`;
  if (typeof v !== "object") return html`${String(v)}`;
  const entries = Array.isArray(v) ? v.map((x, i): [string, Json] => [`${i + 1}`, x]) : Object.entries(v);
  if (!entries.length) return html`<span class="aside">${Array.isArray(v) ? "(empty list)" : "(empty)"}</span>`;
  return html`<ul>
    ${entries.map(([k, x]) => html`<li><b>${shownText(k, options)}</b>: ${value(x, k, options)}</li>`)}
  </ul>`;
}

/** The old and new value of one change, as HTML. */
function values(c: ValueChange, options: TextOptions): Html {
  const name = c.at.at(-1) ?? "";
  const side = (label: string, body: Html) =>
    html`<dd>
      <span class="side">${label}</span>
      <div class="val">${body}</div>
    </dd>`;
  const [a, b] = [asText(c.before, name, options), asText(c.after, name, options)];
  if (c.what === "changed" && a && b) {
    const [was, now] = pair(a, b);
    const same = a === b ? html`<dd class="aside">What differs is in the part that is hidden.</dd>` : html``;
    return html`${side("Before", html`${was}${aside(c.before, name)}`)}${side("After", html`${now}${aside(c.after, name)}`)}${same}`;
  }
  return html`${c.before === undefined ? "" : side(c.what === "removed" ? "Was" : "Before", value(c.before, name, options))}${
    c.after === undefined ? "" : side(c.what === "changed" ? "After" : "New", value(c.after, name, options))
  }`;
}

/** How much a value takes: its lines, and its characters. */
function sizeOf(v: Json | undefined): { lines: number; chars: number } {
  if (v === undefined) return { lines: 0, chars: 0 };
  if (v === null || typeof v !== "object") return { lines: 1, chars: String(v).length };
  if (isRichText(v)) return { lines: 1, chars: JSON.stringify(v).length };
  const size = { lines: 1, chars: 0 };
  for (const [k, x] of Object.entries(v)) {
    const s = sizeOf(x);
    size.lines += s.lines;
    size.chars += s.chars + k.length;
  }
  return size;
}

/* ---------- the whole change ---------- */

const TYPE_WORDS: Partial<Record<NodeType, string>> = { tool: "Calculator", asset: "File", component: "Composite" };
/** The same for someone who has never seen the site's code. */
const PLAIN_TYPES: Partial<Record<NodeType, string>> = {
  ...TYPE_WORDS,
  route: "Web address",
  collection: "What visitors send you",
  component: "Kind of section",
  theme: "Colours and fonts",
  asset: "Photo or file",
};
/** Settings of a page that the site editor has no box for, or calls by where they are. */
const PLAIN_NAMES: Readonly<Record<string, string>> = {
  seo: "In search results",
  noindex: "Search engines are asked not to show this page",
  canonical: "The address search engines should show instead",
};
const plainName = (k: string) => (Object.hasOwn(PLAIN_NAMES, k) ? (PLAIN_NAMES[k] as string) : labelOf(k));
const typeWord = (t: NodeType | null) => (t === null ? "Part" : (TYPE_WORDS[t] ?? `${t[0]?.toUpperCase()}${t.slice(1)}`));

export interface ChangesHtml {
  html: Html;
  /** Values that are not on this view, because it reached its limits. */
  cut: number;
  /** The page shown, counted from 1, and how many there are (always 1 of 1 in the list). */
  page: number;
  pages: number;
  /** Something this change would publish, on this view or not, is hidden because it looks like a secret. */
  hidden: boolean;
}

/**
 * The values a change set changes, as HTML: with `page`, that page of them, so that every value is on
 * one; without it, the first ones, up to `limits`. What is not on the view is counted and named.
 */
export function renderChanges(
  changed: ChangedParts,
  options: TextOptions & {
    limits: { readonly lines: number; readonly chars: number };
    page?: number;
    /**
     * Name pages, sections and settings in the site editor's words, for the site's owner; the pages by
     * their titles. Values are the same, and a component that is not Enid's own is named exactly too.
     */
    plain?: ReadonlyMap<string, { title?: string }>;
  },
): ChangesHtml {
  const { limits, plain } = options;
  // Which page each value is on, or 0 for one the list leaves out. A section that only moves, or holds
  // nothing, and a node with no parts, take a line of their own.
  const pageOf = new Map<ValueChange | PartChange | NodeChange, number>();
  let [pages, lines, chars] = [1, 0, 0];
  const put = (what: ValueChange | PartChange | NodeChange, size: { lines: number; chars: number }) => {
    if (lines + size.lines > limits.lines || chars + size.chars > limits.chars) {
      // In pages, one too large for any page has a page to itself.
      if (lines || options.page === undefined) [pages, lines, chars] = [pages + 1, 0, 0];
    }
    pageOf.set(what, options.page === undefined && pages > 1 ? 0 : pages);
    lines += size.lines;
    chars += size.chars;
  };
  for (const n of changed.nodes) {
    if (!n.parts.length) put(n, { lines: 1, chars: 0 });
    for (const p of n.parts) {
      if (!p.values.length) put(p, { lines: 1, chars: 0 });
      for (const v of p.values) {
        const [a, b] = [sizeOf(v.before), sizeOf(v.after)];
        put(v, { lines: Math.max(1, a.lines, b.lines), chars: a.chars + b.chars + v.at.join("").length });
      }
    }
  }
  if (options.page === undefined) pages = 1;
  const page = Math.min(Math.max(1, options.page ?? 1), pages);
  const here = (what: ValueChange | PartChange | NodeChange) => pageOf.get(what) === page;

  const text = (s: string) => shownText(s, options);
  const place = (p: Place) =>
    html`${p.after === null ? "first" : html`after <code>${text(p.after)}</code>`} in
    ${text(p.slot)}${p.parent ? html` of ${text(p.parent.component)} <code>${text(p.parent.id)}</code>` : ""}`;

  const nodeName = (n: NodeChange) => {
    if (!plain || n.type === null) return html`${typeWord(n.type)} <code>${text(n.id)}</code>`;
    const title = n.type === "page" ? plain.get(n.id)?.title : undefined;
    return html`${PLAIN_TYPES[n.type] ?? typeWord(n.type)}
      <b class="name">${text(title?.trim() ? title.slice(0, 120) : n.id.replace(/^[a-z]+:/, ""))}</b>`;
  };
  const sectionName = ({ component, id }: { component: string; id: string }) =>
    plain
      ? html`${text(partName(component, null))}${component.includes(".") ? html` <code>${text(component)}</code>` : ""}`
      : html`Section ${text(component)} <code>${text(id)}</code>`;

  const one = (c: ValueChange): Html => {
    const name = c.at.length ? html`${c.at.map((k, i) => html`${i ? " › " : ""}${text(plain ? plainName(k) : k)}`)}` : html`everything`;
    const where = c.follows === undefined ? "" : c.follows === null ? " first" : html` after ${text(c.follows)}`;
    return html`<dt>${name} <span class="what">${c.what}${where}</span></dt>
      ${values(c, options)}`;
  };
  const part = (p: PartChange): Html => {
    const list = p.values.filter(here).map(one);
    if (!list.length && !here(p)) return html``;
    const body = list.length ? html`<dl>${list}</dl>` : html``;
    if (!p.section) return body;
    const did =
      p.what === "changed" && p.from && p.to
        ? html`${p.values.length ? "changed and moved" : "moved"} from ${place(p.from)} to ${place(p.to)}`
        : html`${p.what}${p.what === "added" && p.to ? html` ${place(p.to)}` : ""}${p.what === "removed" && p.from ? html` (it was ${place(p.from)})` : ""}`;
    return html`<p class="part">${sectionName(p.section)} <span class="what">${did}</span></p>
      ${body}`;
  };
  const node = (n: NodeChange): Html => {
    const body = n.parts.map(part).filter((h) => h.value !== "");
    if (!body.length && !here(n)) return html``;
    return html`<div class="node">
      <h4>${nodeName(n)} <span class="what">${n.what}</span></h4>
      ${body}
    </div>`;
  };

  // What is not on this view: every node by name, and its sections by name up to NAMED of them.
  let cut = 0;
  let named = 0;
  let unnamed = 0;
  /** How many of these are not here, and where they are. */
  const elsewhere = (of: readonly (ValueChange | PartChange | NodeChange)[]): { count: number; said: string } => {
    const at = [...new Set(of.filter((x) => !here(x)).map((x) => pageOf.get(x) as number))];
    const count = of.filter((x) => !here(x)).length;
    const on = at.length > 1 ? `pages ${at[0]} to ${at.at(-1)}` : `page ${at[0]}`;
    return { count, said: `${count === 1 ? "1 value" : `${count} values`} ${options.page === undefined ? "not shown here" : `on ${on}`}` };
  };
  const linesOf = (p: PartChange): (ValueChange | PartChange)[] => (p.values.length ? p.values : [p]);
  const missing = changed.nodes.flatMap((n) => {
    const all = elsewhere(n.parts.length ? n.parts.flatMap(linesOf) : [n]);
    if (!all.count) return [];
    cut += all.count;
    const inside = n.parts.flatMap((p) => {
      const { count, said } = elsewhere(linesOf(p));
      if (!count || !p.section) return [];
      if (++named > NAMED) {
        unnamed++;
        return [];
      }
      return [html`<li>${sectionName(p.section)} ${p.what}: ${said}</li>`];
    });
    return [html`<li>${nodeName(n)} ${n.what}: ${all.said}${inside.length ? html`<ul>${inside}</ul>` : ""}</li>`]; // prettier-ignore
  });

  const hidden = changed.nodes.some(
    (n) =>
      (n.what === "added" && hidesSecret(n.id, "")) ||
      n.parts.some(
        (p) =>
          (p.what === "added" && hidesSecret(p.section?.id, "")) ||
          hidesSecret(p.to?.slot, "") ||
          p.values.some((v) => v.after !== undefined && (hidesSecret(v.at, "") || hidesSecret(v.after, v.at.at(-1) ?? ""))),
      ),
  );

  return {
    html: html`${changed.compared ? "" : html`<p class="warning">The old values could not be read, so only the new ones are shown.</p>`}${
      changed.nodes.length
        ? changed.nodes.map(node)
        : html`<p class="meta">Nothing would change: every value is already what this change sets.</p>`
    }${
      missing.length
        ? html`<p class="part">Also in this change, and not on this page:</p>
            <ul>
              ${missing}
            </ul>
            ${unnamed ? html`<p class="meta">And ${unnamed.toLocaleString("en")} more sections of these.</p>` : ""}`
        : ""
    }`,
    cut,
    page,
    pages,
    hidden,
  };
}
