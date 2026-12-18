/**
 * A small Markdown renderer for Enid's own docs (BUILD_PLAN M2-8).
 *
 * The docs use a narrow subset, and this renders exactly that and refuses everything else, so a
 * construct the site would mangle fails the build instead:
 *   blocks:  # to #### headings, paragraphs, - and 1. lists (one line per item), > quotes,
 *            fenced code, tables (with \| for a literal bar in a cell), and figures: a line of its
 *            own, ![what the diagram shows](name.svg), naming an SVG beside the docs
 *   inline:  `code`, **bold**, [text](href), and backslash escapes
 * All text is HTML-escaped; there is no raw HTML. Links may go only to http(s) URLs, to another
 * doc (x.md, rewritten to x.html), or to an anchor.
 */

export class MarkdownError extends Error {
  override name = "MarkdownError";
}

export interface Heading {
  level: number;
  text: string;
  id: string;
}

export interface Rendered {
  title: string;
  html: string;
  headings: Heading[];
  /** The SVG files the doc's figures show, beside the doc. */
  images: string[];
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** Splits a table row on bars that are not escaped. */
function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && inner[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (inner[i] === "|") {
      out.push(cur.trim());
      cur = "";
    } else cur += inner[i];
  }
  out.push(cur.trim());
  return out;
}

export function renderMarkdown(source: string, file: string): Rendered {
  const fail = (line: number, message: string): never => {
    throw new MarkdownError(`${file}:${line}: ${message}`);
  };

  const link = (href: string, line: number): string => {
    if (/^https?:\/\/[^\s"<>]+$/i.test(href)) return href;
    const doc = /^([a-z0-9-]+)\.md(#[a-z0-9-]+)?$/.exec(href);
    if (doc) return `${doc[1]}.html${doc[2] ?? ""}`;
    if (/^#[a-z0-9-]+$/.test(href)) return href;
    return fail(line, `the link "${href}" is not allowed. Link to https: URLs, another doc (name.md), or an anchor.`);
  };

  const inline = (text: string, line: number): string => {
    let out = "";
    let i = 0;
    while (i < text.length) {
      const ch = text[i] as string;
      if (ch === "\\" && i + 1 < text.length && /[\\`*_[\]()#|>-]/.test(text[i + 1] as string)) {
        out += esc(text[i + 1] as string);
        i += 2;
      } else if (ch === "`") {
        const end = text.indexOf("`", i + 1);
        if (end < 0) fail(line, "an unclosed `code` span");
        out += `<code>${esc(text.slice(i + 1, end))}</code>`;
        i = end + 1;
      } else if (text.startsWith("**", i)) {
        const end = text.indexOf("**", i + 2);
        if (end < 0) fail(line, "unclosed **bold**");
        out += `<strong>${inline(text.slice(i + 2, end), line)}</strong>`;
        i = end + 2;
      } else if (ch === "[") {
        const m = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(text.slice(i));
        if (!m) {
          out += esc(ch);
          i++;
          continue;
        }
        out += `<a href="${esc(link(m[2] as string, line))}">${inline(m[1] as string, line)}</a>`;
        i += m[0].length;
      } else {
        out += esc(ch);
        i++;
      }
    }
    return out;
  };

  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const html: string[] = [];
  const headings: Heading[] = [];
  const images: string[] = [];
  let title = "";
  const isBlockStart = (l: string) => /^(#{1,6} |```|\||> |- |\d+\. |!\[)/.test(l);

  for (let i = 0; i < lines.length;) {
    const line = lines[i] as string;
    const n = i + 1;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^\s+\S/.test(line))
      fail(n, "indented content (nested lists, indented code) is not supported. Use a fenced code block or a flat list.");

    if (line.startsWith("```")) {
      const lang = line.slice(3).trim();
      if (lang && !/^[a-z0-9]+$/.test(lang)) fail(n, `the code fence language "${lang}" is not a plain name`);
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] as string).startsWith("```")) body.push(lines[i++] as string);
      if (i >= lines.length) fail(n, "an unclosed code fence");
      i++;
      html.push(`<pre><code${lang ? ` class="language-${lang}"` : ""}>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }

    if (line.startsWith("![")) {
      const fig = /^!\[([^\]]{10,})\]\(([a-z0-9-]+\.svg)\)$/.exec(line.trim());
      if (!fig)
        fail(n, "a figure is a line of its own, ![what it shows, in at least 10 characters](name.svg), naming an SVG beside the docs.");
      const [, alt, src] = fig as RegExpExecArray;
      images.push(src as string);
      html.push(`<figure><img src="${esc(src as string)}" alt="${esc(alt as string)}"></figure>`);
      i++;
      continue;
    }

    const h = /^(#{1,6}) (.+)$/.exec(line);
    if (h) {
      const level = (h[1] as string).length;
      if (level > 4) fail(n, "headings go down to ####");
      const text = (h[2] as string).trim();
      if (level === 1) {
        if (title) fail(n, "a doc has one # title");
        title = text.replace(/`/g, "");
        html.push(`<h1>${inline(text, n)}</h1>`);
      } else {
        const id = slug(text);
        headings.push({ level, text: text.replace(/`/g, ""), id });
        html.push(`<h${level} id="${id}">${inline(text, n)}</h${level}>`);
      }
      i++;
      continue;
    }

    if (line.startsWith("|")) {
      const sep = lines[i + 1] ?? "";
      if (!/^\|(\s*:?-+:?\s*\|)+\s*$/.test(sep)) fail(n, "a table needs a | --- | separator row under its header");
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && (lines[i] as string).startsWith("|")) {
        const row = cells(lines[i] as string);
        if (row.length !== head.length) fail(i + 1, `this table row has ${row.length} cells; the header has ${head.length}`);
        rows.push(row);
        i++;
      }
      html.push(
        `<table><thead><tr>${head.map((c) => `<th>${inline(c, n)}</th>`).join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${inline(c, n)}</td>`).join("")}</tr>`)
          .join("")}</tbody></table>`,
      );
      continue;
    }

    if (line.startsWith("> ")) {
      const body: string[] = [];
      while (i < lines.length && (lines[i] as string).startsWith("> ")) body.push((lines[i++] as string).slice(2));
      html.push(`<blockquote><p>${inline(body.join(" "), n)}</p></blockquote>`);
      continue;
    }

    const list = /^(- |\d+\. )/.exec(line);
    if (list) {
      const ordered = list[1] !== "- ";
      const pattern = ordered ? /^\d+\. / : /^- /;
      const items: string[] = [];
      while (i < lines.length && pattern.test(lines[i] as string)) {
        items.push(`<li>${inline((lines[i] as string).replace(pattern, ""), i + 1)}</li>`);
        i++;
      }
      html.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && (lines[i] as string).trim() && !isBlockStart(lines[i] as string)) {
      if (/^\s/.test(lines[i] as string)) fail(i + 1, "indented content is not supported");
      para.push(lines[i++] as string);
    }
    html.push(`<p>${inline(para.join(" "), n)}</p>`);
  }
  if (!title) throw new MarkdownError(`${file}: a doc starts with a # title`);
  return { title, html: html.join("\n"), headings, images };
}
