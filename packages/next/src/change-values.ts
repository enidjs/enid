/**
 * A change set's old and new values as HTML, for the approvals page (security-critical; rules 9, 12).
 *
 * Every value, name and id here was written by whoever proposed the change, so:
 * - each is text, escaped by html``. Rich text is spelled out as text, an address is never a link,
 *   and an image is never loaded.
 * - characters that cannot be seen, that change the reading direction, or that pass for a Latin
 *   letter are followed by their code point and what they are.
 * - long text is cut around the part that changed, with all of it in a <details>, which needs no
 *   script. A view over its limits is cut at a value, never inside one, and the caller is told how
 *   many values are missing.
 * - text shaped like a secret is never shown (the graph holds secrets by name only). Contact details
 *   are hidden on request, for someone who may look at a tainted change and not decide it. The words
 *   of a record a node names (a testimonial's) are never looked up.
 */
import { withoutContacts, type Json, type JsonObject, type NodeType } from "@enidjs/core";
import { isRichText, type ChangedParts, type NodeChange, type PartChange, type Place, type ValueChange } from "./change-parts";
import { Html, html } from "./html";

/** How much one change set may show: in the list, and on its own page. */
export const VIEW_LIMITS = { list: { lines: 60, chars: 60_000 }, one: { lines: 5_000, chars: 2_000_000 } } as const;
/** Characters of a long text in view before it is opened, and around a change in it. */
const SHORT = 400;
const AROUND = 80;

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
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\benid_[A-Za-z0-9_-]{40,}/g,
];
const SECRET_NAME =
  /^(?:password|passwd|passphrase|(?:client_?)?secret|(?:secret|private|api|access)_?key|(?:access|auth|refresh|bearer)_?token)$/i;
/** How the secret broker names a secret: such a value is a reference, and is shown. */
const SECRET_REF = /^[a-z][a-z0-9_-]{0,63}(?:\.[a-z0-9_-]{1,64}){0,4}$/;
const hidden = (n: number) =>
  note(`hidden: this looks like a secret, ${n} characters. Reject this change; the site uses a secret by its name`);

export interface TextOptions {
  /** Hide anything shaped like an email address or a phone number. */
  hideContacts?: boolean;
}
/** The text with what must not be shown replaced by a note. */
function screen(text: string, options: TextOptions, name = ""): string {
  if (text && SECRET_NAME.test(name) && !SECRET_REF.test(text)) return hidden(text.length);
  let out = text.replace(/[\ue000\ue001]/g, (c) => `[${code(c)}]`);
  for (const pattern of SECRETS) out = out.replace(pattern, (m) => hidden(m.length));
  return options.hideContacts ? withoutContacts(out) : out;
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
];
/** Letters of other alphabets that are drawn like a Latin one. */
const LOOKS_LATIN = new Set("аеорсухіјѕһԁԛԝӏгАВЕКМНОРСТУХІЈЅҮԌοαντυρκνιΑΒΕΖΗΙΚΜΝΟΡΤΥΧ");
/** Letters and digits in another width or style: fullwidth, and the mathematical alphabets. */
const STYLED = /[\uff10-\uff19\uff21-\uff3a\uff41-\uff5a\u{1d400}-\u{1d7ff}\u0251\u0261]/u;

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
  let latin = 0;
  let other = 0;
  chars.forEach((c, i) => {
    if (c === " " || c === "\n" || c === "\t" || c === OPEN || c === CLOSE) return;
    if (LATIN.test(c)) latin++;
    else if (OTHER_SCRIPTS.some(([, re]) => re.test(c))) other++;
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
    const passes = latin > other && word.every((c) => LOOKS_LATIN.has(c) || /\p{N}/u.test(c));
    word.forEach((c, k) => {
      const script = mixed || passes ? OTHER_SCRIPTS.find(([, re]) => re.test(c))?.[0] : undefined;
      if (script) says[i + k] = `${code(c)} ${script} letter`;
      else if (STYLED.test(c)) says[i + k] = `${code(c)} look-alike character`;
    });
    i = end;
  }
  // In an address, every character outside plain ASCII.
  let from = 0;
  while (from < chars.length) {
    let end = from;
    while (end < chars.length && !/\s/u.test(chars[end] as string)) end++;
    if (chars.slice(from, end).join("").includes("://"))
      for (let i = from; i < end; i++) {
        const c = chars[i] as string;
        if (c > "\u007f" && c !== OPEN && c !== CLOSE) says[i] ??= `${code(c)} not a plain letter`;
      }
    from = end + 1;
  }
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

const showAll = (n: number, all: Html) =>
  html`<details>
    <summary>Show all ${n.toLocaleString("en")} characters</summary>
    <div class="val">${all}</div>
  </details>`;

/** A text on its own: all of it, or its start and a way to all of it. */
function alone(text: string): Html {
  const m = mark(text);
  const n = m.chars.length;
  if (n <= SHORT) return range(m, 0, n);
  return html`${range(m, 0, SHORT)}…${showAll(n, range(m, 0, n))}`;
}

/** An old and a new text, each with the part that differs marked. */
function pair(before: string, after: string): [Html, Html] {
  const [a, b] = [mark(before), mark(after)];
  const [la, lb] = [a.chars.length, b.chars.length];
  let start = 0;
  while (start < Math.min(la, lb) && a.chars[start] === b.chars[start]) start++;
  let end = 0;
  while (end < Math.min(la, lb) - start && a.chars[la - 1 - end] === b.chars[lb - 1 - end]) end++;
  const one = (m: Marked, tag: "del" | "ins"): Html => {
    const n = m.chars.length;
    const stop = n - end;
    const changed = (h: Html) => (h.value === "" ? h : tag === "del" ? html`<del>${h}</del>` : html`<ins>${h}</ins>`);
    const whole = html`${range(m, 0, start)}${changed(range(m, start, stop))}${range(m, stop, n)}`;
    if (n <= SHORT) return whole;
    const from = Math.max(0, start - AROUND);
    const cut = Math.min(stop, start + SHORT - 2 * AROUND);
    const to = cut < stop ? cut : Math.min(n, stop + AROUND);
    return html`${from > 0 ? "…" : ""}${range(m, from, start)}${changed(range(m, start, cut))}${cut < stop ? "" : range(m, stop, to)}${
      to < n ? "…" : ""
    }${showAll(n, whole)}`;
  };
  return [one(a, "del"), one(b, "ins")];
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

/** What a text is that its characters do not say: digits held as text, or where an address goes. */
function aside(v: Json | undefined): Html {
  if (typeof v !== "string") return html``;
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
  if (text !== null) return html`${alone(text)}${aside(v)}`;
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
    return html`${side("Before", html`${was}${aside(c.before)}`)}${side("After", html`${now}${aside(c.after)}`)}${same}`;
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
const typeWord = (t: NodeType | null) => (t === null ? "Part" : (TYPE_WORDS[t] ?? `${t[0]?.toUpperCase()}${t.slice(1)}`));

export interface ChangesHtml {
  html: Html;
  /** Values left out because the view reached its limits. */
  cut: number;
}

/** Every value a change set changes, as HTML, up to `limits`. */
export function renderChanges(
  changed: ChangedParts,
  options: TextOptions & { limits: { readonly lines: number; readonly chars: number } },
): ChangesHtml {
  const left = { ...options.limits } as { lines: number; chars: number };
  let cut = 0;
  /** Takes a piece's size off what is left, or counts it as cut; once one is cut, all after it are. */
  const fits = (size: { lines: number; chars: number }): boolean => {
    if (cut || size.lines > left.lines || size.chars > left.chars) {
      cut++;
      return false;
    }
    left.lines -= size.lines;
    left.chars -= size.chars;
    return true;
  };
  const text = (s: string) => shownText(s, options);
  const place = (p: Place) =>
    html`${p.after === null ? "first" : html`after <code>${text(p.after)}</code>`} in
    ${text(p.slot)}${p.parent ? html` of ${text(p.parent.component)} <code>${text(p.parent.id)}</code>` : ""}`;

  const one = (c: ValueChange): Html => {
    const [a, b] = [sizeOf(c.before), sizeOf(c.after)];
    const size = { lines: Math.max(1, a.lines, b.lines), chars: a.chars + b.chars + c.at.join("").length };
    if (!fits(size)) return html``;
    const name = c.at.length ? html`${c.at.map((k, i) => html`${i ? " › " : ""}${text(k)}`)}` : html`everything`;
    return html`<dt>${name} <span class="what">${c.what === "set" ? "set" : c.what}</span></dt>
      ${values(c, options)}`;
  };
  const part = (p: PartChange): Html => {
    // A section that only moves, or that holds nothing, is one line of its own.
    if (!p.values.length && !fits({ lines: 1, chars: 0 })) return html``;
    const list = p.values.map(one).filter((h) => h.value !== "");
    if (p.values.length && !list.length) return html``;
    const body = list.length ? html`<dl>${list}</dl>` : html``;
    if (!p.section) return body;
    const did =
      p.what === "changed" && p.from && p.to
        ? html`${p.values.length ? "changed and moved" : "moved"} from ${place(p.from)} to ${place(p.to)}`
        : html`${p.what}${p.what === "added" && p.to ? html` ${place(p.to)}` : ""}${p.what === "removed" && p.from ? html` (it was ${place(p.from)})` : ""}`;
    return html`<p class="part">Section ${text(p.section.component)} <code>${text(p.section.id)}</code> <span class="what">${did}</span></p>
      ${body}`;
  };
  const node = (n: NodeChange): Html => {
    if (!n.parts.length && !fits({ lines: 1, chars: 0 })) return html``;
    const body = n.parts.map(part).filter((h) => h.value !== "");
    if (n.parts.length && !body.length) return html``;
    return html`<div class="node">
      <h4>${typeWord(n.type)} <code>${text(n.id)}</code> <span class="what">${n.what}</span></h4>
      ${body}
    </div>`;
  };

  const nodes = changed.nodes.map(node);
  return {
    html: html`${changed.compared ? "" : html`<p class="warning">The old values could not be read, so only the new ones are shown.</p>`}${
      changed.nodes.length ? nodes : html`<p class="meta">Nothing would change: every value is already what this change sets.</p>`
    }`,
    cut,
  };
}
