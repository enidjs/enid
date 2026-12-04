/**
 * Rich text in the site editor: a small text format, turned into the structured document the
 * RichText schema checks (the existing sanitizer) and back. The editor never renders rich text as
 * HTML; a person edits this text in a textarea.
 *
 * The format, one block per paragraph, blocks separated by a blank line:
 *   ## Heading           (##, ###, or ####: levels 2 to 4)
 *   - item               (a list; 1. 2. 3. for a numbered one; one paragraph per item, a line
 *                         indented by two spaces continues it on a new line)
 *   > quoted text        (a quote; its lines hold blocks of their own)
 *   **bold** *italic* `code` [text](https://example.com)
 *   a line break inside a paragraph is a new line; \ before * ` [ ] ( ) # - > . or \ keeps it as text.
 *
 * textToDoc only builds the document; RichText.safeParse decides whether it is allowed (link
 * targets through SafeUrl, sizes, nesting). docToText reports whether the text says everything the
 * document does (lossless): a document with formatting the format cannot show (a list item of two
 * paragraphs, a code run holding a backtick) is flagged, so the editor warns before replacing it.
 */
import { jsonEqual, type Json, type RichTextBlock, type RichTextDoc, type RichTextInline, type RichTextMark } from "@enidjs/core";

type MarkType = RichTextMark["type"];
const MAX_RUN = 10_000;
const ESCAPABLE = new Set(["\\", "*", "`", "[", "]", "(", ")", "#", "-", ">", "."]);

/* ------------------------------------------------------------------------------------------ */
/* Text to document                                                                           */
/* ------------------------------------------------------------------------------------------ */

interface Active {
  bold?: true;
  italic?: true;
  code?: true;
  link?: string;
}

function marksOf(a: Active): RichTextMark[] {
  const out: RichTextMark[] = [];
  if (a.link !== undefined) out.push({ type: "link", href: a.link });
  if (a.bold) out.push({ type: "bold" });
  if (a.italic) out.push({ type: "italic" });
  if (a.code) out.push({ type: "code" });
  return out;
}

function sameMarks(a: readonly RichTextMark[], b: readonly RichTextMark[]): boolean {
  if (a.length !== b.length) return false;
  const key = (m: RichTextMark) => (m.type === "link" ? `link:${m.href}` : m.type);
  const as = a.map(key).sort();
  const bs = b.map(key).sort();
  return as.every((k, i) => k === bs[i]);
}

function pushText(out: RichTextInline[], text: string, active: Active) {
  if (!text) return;
  const marks = marksOf(active);
  const last = out[out.length - 1];
  if (last && last.type === "text" && sameMarks(last.marks ?? [], marks) && last.text.length + text.length <= MAX_RUN) {
    last.text += text;
    return;
  }
  for (let i = 0; i < text.length; i += MAX_RUN) {
    const run: RichTextInline = { type: "text", text: text.slice(i, i + MAX_RUN) };
    if (marks.length) run.marks = marks;
    out.push(run);
  }
}

/** The index of the next unescaped `token` in s at or after `from`, or -1. */
function findClose(s: string, token: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s.startsWith(token, i)) {
      // A single * never closes on the first star of a ** pair.
      if (token === "*" && s[i + 1] === "*") {
        i++;
        continue;
      }
      return i;
    }
  }
  return -1;
}

/** Inline text with marks; `s` holds no newlines. */
function inline(s: string, active: Active, out: RichTextInline[]) {
  let buf = "";
  const flush = () => {
    pushText(out, buf, active);
    buf = "";
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if (c === "\\" && i + 1 < s.length && ESCAPABLE.has(s[i + 1] as string)) {
      buf += s[i + 1];
      i++;
      continue;
    }
    if (c === "`" && !active.code) {
      const end = s.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        pushText(out, s.slice(i + 1, end), { ...active, code: true });
        i = end;
        continue;
      }
    }
    if (c === "*" && s[i + 1] === "*" && !active.bold && !active.code) {
      const end = findClose(s, "**", i + 2);
      if (end > i + 2) {
        flush();
        inline(s.slice(i + 2, end), { ...active, bold: true }, out);
        i = end + 1;
        continue;
      }
    }
    if (c === "*" && s[i + 1] !== "*" && !active.italic && !active.code) {
      const end = findClose(s, "*", i + 1);
      if (end > i + 1) {
        flush();
        inline(s.slice(i + 1, end), { ...active, italic: true }, out);
        i = end;
        continue;
      }
    }
    if (c === "[" && active.link === undefined && !active.code) {
      const mid = findClose(s, "](", i + 1);
      const end = mid === -1 ? -1 : s.indexOf(")", mid + 2);
      if (mid > i + 1 && end > mid + 2) {
        flush();
        inline(s.slice(i + 1, mid), { ...active, link: s.slice(mid + 2, end) }, out);
        i = end;
        continue;
      }
    }
    buf += c;
  }
  flush();
}

/** Lines of one paragraph: each new line is a break. */
function inlineLines(lines: readonly string[]): RichTextInline[] {
  const out: RichTextInline[] = [];
  lines.forEach((line, n) => {
    if (n > 0) out.push({ type: "break" });
    inline(line, {}, out);
  });
  return out;
}

const HEADING = /^(#{2,4}) (.*)$/;
const BULLET = /^- (.*)$/;
const NUMBERED = /^\d{1,4}\. (.*)$/;
const QUOTE = /^>( |$)(.*)$/;
const startsBlock = (line: string) => HEADING.test(line) || BULLET.test(line) || NUMBERED.test(line) || QUOTE.test(line);

function blocks(lines: readonly string[], depth: number): RichTextBlock[] {
  const out: RichTextBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === "") {
      i++;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push({ type: "heading", level: (h[1] as string).length as 2 | 3 | 4, content: inlineLines([h[2] as string]) });
      i++;
      continue;
    }
    if (QUOTE.test(line) && depth < 8) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] as string)) {
        inner.push((QUOTE.exec(lines[i] as string) as RegExpExecArray)[2] as string);
        i++;
      }
      out.push({ type: "quote", content: blocks(inner, depth + 1) });
      continue;
    }
    const ordered = NUMBERED.test(line);
    if (ordered || BULLET.test(line)) {
      const pattern = ordered ? NUMBERED : BULLET;
      const items: { type: "listItem"; content: RichTextBlock[] }[] = [];
      while (i < lines.length && pattern.test(lines[i] as string)) {
        const itemLines = [(pattern.exec(lines[i] as string) as RegExpExecArray)[1] as string];
        i++;
        while (i < lines.length && (lines[i] as string).startsWith("  ") && (lines[i] as string).trim() !== "") {
          itemLines.push((lines[i] as string).slice(2));
          i++;
        }
        items.push({ type: "listItem", content: [{ type: "paragraph", content: inlineLines(itemLines) }] });
      }
      out.push({ type: "list", ordered, items });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && (lines[i] as string).trim() !== "" && (para.length === 0 || !startsBlock(lines[i] as string))) {
      para.push(lines[i] as string);
      i++;
    }
    out.push({ type: "paragraph", content: inlineLines(para) });
  }
  return out;
}

/** The document the text describes. Check it with RichText.safeParse before using it. */
export function textToDoc(text: string): RichTextDoc {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return { type: "doc", content: blocks(lines, 0) };
}

/* ------------------------------------------------------------------------------------------ */
/* Document to text                                                                           */
/* ------------------------------------------------------------------------------------------ */

const escapeText = (s: string) => s.replace(/[\\*`[\]()]/g, (c) => `\\${c}`);
/** A line that would read as a block marker starts with an escape instead. */
const escapeLineStart = (line: string) => (/^(#{1,6} |- |\d{1,4}\. |>)/.test(line) ? `\\${line}` : line);

function runText(run: RichTextInline): string {
  if (run.type === "break") return "\n";
  const marks = new Set<MarkType>((run.marks ?? []).map((m) => m.type));
  let t = marks.has("code") ? `\`${run.text}\`` : escapeText(run.text);
  if (marks.has("italic")) t = `*${t}*`;
  if (marks.has("bold")) t = `**${t}**`;
  const link = (run.marks ?? []).find((m): m is Extract<RichTextMark, { type: "link" }> => m.type === "link");
  if (link) t = `[${t}](${link.href})`;
  return t;
}

const inlineText = (content: readonly RichTextInline[]) => content.map(runText).join("").split("\n").map(escapeLineStart).join("\n");

function blockText(b: RichTextBlock): string {
  switch (b.type) {
    case "paragraph":
      return inlineText(b.content);
    case "heading":
      return `${"#".repeat(b.level)} ${inlineText(b.content)}`;
    case "list":
      return b.items
        .map((item, n) => {
          const marker = b.ordered ? `${n + 1}. ` : "- ";
          const body = item.content.map(blockText).join("\n\n");
          return marker + body.split("\n").join("\n  ");
        })
        .join("\n");
    case "quote":
      return b.content
        .map(blockText)
        .join("\n\n")
        .split("\n")
        .map((l) => (l === "" ? ">" : `> ${l}`))
        .join("\n");
  }
}

/** A document with each run's marks in one order, so two documents that say the same compare equal. */
function normalized(doc: RichTextDoc): unknown {
  const order: Record<MarkType, number> = { link: 0, bold: 1, italic: 2, code: 3 };
  return JSON.parse(JSON.stringify(doc), (key, value: unknown) =>
    key === "marks" && Array.isArray(value) ? [...(value as RichTextMark[])].sort((a, b) => order[a.type] - order[b.type]) : value,
  ) as unknown;
}

/** The text a person edits, and whether turning it back gives the same document. */
export function docToText(doc: RichTextDoc): { text: string; lossless: boolean } {
  const text = doc.content.map(blockText).join("\n\n");
  return { text, lossless: jsonEqual(normalized(textToDoc(text)) as Json, normalized(doc) as Json) };
}
