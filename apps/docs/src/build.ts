/**
 * Builds the docs site (BUILD_PLAN M2-8) from the docs that ship in @enidjs/next, so the site and the
 * bundled docs are the same text:
 *
 *   <page>.html     each doc, with navigation in llms.txt order and an on-page table of contents
 *   <page>.md       the doc itself, for agents
 *   llms.txt        the index (its links point at the .md files beside it)
 *   llms-full.txt   every doc in one file, in llms.txt order
 *   style.css
 *
 * No scripts, no external requests; every page carries a Content-Security-Policy that allows
 * only its own stylesheet.
 * Run: tsx src/build.ts [outDir]
 */
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderMarkdown } from "./markdown";

export interface NavItem {
  title: string;
  file: string;
  description: string;
  section: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The docs in llms.txt order, with their section. */
export function parseLlms(text: string): NavItem[] {
  const items: NavItem[] = [];
  let section = "";
  for (const line of text.split("\n")) {
    const s = /^## (.+)$/.exec(line);
    if (s) section = s[1] as string;
    const m = /^- \[([^\]]+)\]\(([a-z0-9-]+\.md)\): (.+)$/.exec(line);
    if (m) items.push({ title: m[1] as string, file: m[2] as string, description: m[3] as string, section });
  }
  return items;
}

const CSS = `:root{--bg:#fff;--fg:#1a1a1a;--muted:#5b5b5b;--line:#e4e4e4;--code:#f4f4f2;--accent:#1f5fbf}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--fg:#ececec;--muted:#a3a3a3;--line:#2c2c2c;--code:#1d1d1d;--accent:#7fb0ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--accent)}header{border-bottom:1px solid var(--line);padding:12px 24px;display:flex;gap:12px;align-items:baseline}
header strong{font-size:18px}header span{color:var(--muted);font-size:14px}
.wrap{display:grid;grid-template-columns:240px minmax(0,760px);gap:40px;padding:24px;max-width:1100px;margin:0 auto}
nav h2{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:16px 0 6px}
nav ul{list-style:none;padding:0;margin:0}nav li{margin:3px 0}nav a{text-decoration:none;color:var(--fg)}nav a[aria-current]{color:var(--accent);font-weight:600}
main h1{font-size:32px;line-height:1.2;margin:0 0 16px}main h2{margin-top:36px;border-top:1px solid var(--line);padding-top:20px}
code{background:var(--code);padding:1px 5px;border-radius:4px;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
pre{background:var(--code);padding:14px 16px;border-radius:8px;overflow:auto}pre code{padding:0;background:none}
table{border-collapse:collapse;width:100%;font-size:15px;display:block;overflow-x:auto}th,td{border:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}
blockquote{margin:0;padding:4px 16px;border-left:3px solid var(--line);color:var(--muted)}
.toc{font-size:14px;color:var(--muted)}footer{margin-top:48px;font-size:14px;color:var(--muted)}
@media (max-width:820px){.wrap{grid-template-columns:1fr;gap:16px;padding:16px}nav{border-bottom:1px solid var(--line);padding-bottom:12px}}
`;

function page(opts: {
  title: string;
  body: string;
  nav: NavItem[];
  current: string;
  toc: { id: string; text: string }[];
  version: string;
}): string {
  const sections = [...new Set(opts.nav.map((n) => n.section))];
  const navHtml = sections
    .map(
      (s) =>
        `<h2>${esc(s)}</h2><ul>${opts.nav
          .filter((n) => n.section === s)
          .map((n) => {
            const href = n.file.replace(/\.md$/, ".html");
            return `<li><a href="${href}"${n.file === opts.current ? ' aria-current="page"' : ""}>${esc(n.title)}</a></li>`;
          })
          .join("")}</ul>`,
    )
    .join("");
  const toc = opts.toc.length
    ? `<p class="toc">On this page: ${opts.toc.map((h) => `<a href="#${h.id}">${esc(h.text)}</a>`).join(" · ")}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'">
<title>${esc(opts.title)} · Enid docs</title>
<link rel="stylesheet" href="style.css">
<link rel="alternate" type="text/markdown" href="${esc(opts.current)}">
</head>
<body>
<header><strong><a href="index.html">Enid</a></strong><span>docs for ${esc(opts.version)}</span></header>
<div class="wrap">
<nav aria-label="Docs">${navHtml}</nav>
<main>
${opts.body.replace("</h1>", `</h1>\n${toc}`)}
<footer>This page as Markdown: <a href="${esc(opts.current)}">${esc(opts.current)}</a> · Index for agents: <a href="llms.txt">llms.txt</a> · Everything in one file: <a href="llms-full.txt">llms-full.txt</a></footer>
</main>
</div>
</body>
</html>
`;
}

export async function buildSite(docsDir: string, outDir: string): Promise<{ pages: string[] }> {
  const llms = await readFile(join(docsDir, "llms.txt"), "utf8");
  const nav = parseLlms(llms);
  if (!nav.length) throw new Error(`${join(docsDir, "llms.txt")} lists no docs.`);
  const version = (JSON.parse(await readFile(join(docsDir, "..", "package.json"), "utf8")) as { version: string }).version;
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const full: string[] = [`# Enid docs (${version}), all in one file\n\nThe same docs as llms.txt lists, in its order.\n`];
  const pages: string[] = [];
  for (const item of nav) {
    const source = await readFile(join(docsDir, item.file), "utf8");
    const r = renderMarkdown(source, item.file);
    const toc = r.headings.filter((h) => h.level === 2).map((h) => ({ id: h.id, text: h.text }));
    const html = item.file.replace(/\.md$/, ".html");
    await writeFile(join(outDir, html), page({ title: r.title, body: r.html, nav, current: item.file, toc, version }));
    await copyFile(join(docsDir, item.file), join(outDir, item.file));
    full.push(`\n---\n\n<!-- ${item.file} -->\n\n${source.trim()}\n`);
    pages.push(html);
  }
  await writeFile(join(outDir, "llms.txt"), llms);
  await writeFile(join(outDir, "llms-full.txt"), full.join(""));
  await writeFile(join(outDir, "style.css"), CSS);
  return { pages };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const docs = fileURLToPath(new URL("../../../packages/next/docs/", import.meta.url));
  const out = resolve(process.argv[2] ?? fileURLToPath(new URL("../dist/", import.meta.url)));
  const { pages } = await buildSite(docs, out);
  console.log(`Built ${pages.length} pages into ${out}`);
}
