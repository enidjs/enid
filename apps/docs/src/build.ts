/**
 * Builds the docs site (BUILD_PLAN M2-8) from the docs that ship in @enidjs/next, so the site and the
 * bundled docs are the same text:
 *
 *   <page>.html     each doc, with the sidebar in llms.txt order (its sections are the learning
 *                   order), the page's contents, and previous and next links
 *   <page>.md       the doc itself, for agents
 *   <name>.svg      the diagrams the docs show, from beside the docs
 *   topics.html     every page and section heading, A to Z: the site's index, and its search with
 *                   the browser's find (the site runs no scripts, so it has no search box)
 *   llms.txt        the index for agents (its links point at the .md files beside it)
 *   llms-full.txt   every doc in one file, in llms.txt order
 *   style.css, brand/   the stylesheet and the logo files (apps/docs/brand, see its README)
 *
 * No scripts, no external requests, no web fonts; every page carries a Content-Security-Policy that
 * allows only its own stylesheet and images.
 * Run: tsx src/build.ts [outDir]
 */
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderMarkdown, type Heading } from "./markdown";

export interface NavItem {
  title: string;
  file: string;
  description: string;
  section: string;
}

const REPO = "https://github.com/enidjs/enid";
const brandDir = fileURLToPath(new URL("../brand/", import.meta.url));

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const htmlName = (file: string) => file.replace(/\.md$/, ".html");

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

/** An SVG from brand/, inline and decorative, its colours left to the stylesheet. */
function inlineLogo(svg: string, cls: string): string {
  return svg
    .replace(/<title>[^<]*<\/title>/, "")
    .replace(/ (role|aria-label|fill)="[^"]*"/g, "")
    .replace("<svg ", `<svg class="${cls}" aria-hidden="true" focusable="false" `);
}

/** A description cut to `max` characters at a word, for the meta description and the pager. */
const summary = (s: string, max = 150) => {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max / 2)).replace(/[,;:(\s]+$/, "")}…`;
};

const CSS = `/* Enid docs. Colours from the Enid logo: ink, vellum, and rubric, which marks only small things. */
:root{color-scheme:light dark;
--bg:#F6F1E7;--panel:#FBF8F2;--ink:#1C1712;--muted:#5E5347;--line:#E3D9C7;--code:#EFE7D7;--code-ink:#2A231B;
--rubric:#B8351A;--shadow:0 1px 0 rgba(28,23,18,.04),0 8px 24px -12px rgba(28,23,18,.18);
--serif:"Charis SIL",Charis,Charter,"Bitstream Charter","Iowan Old Style","Sitka Text",Cambria,Georgia,serif;
--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
--side:248px;--main:740px;--toc:210px}
@media (prefers-color-scheme:dark){:root{--bg:#1C1712;--panel:#231D17;--ink:#F1EADC;--muted:#B9AC98;--line:#3A3129;--code:#2A231C;--code-ink:#F1EADC;--rubric:#E0603F;--shadow:0 1px 0 rgba(0,0,0,.2),0 8px 24px -12px rgba(0,0,0,.6)}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-padding-top:84px}
body{margin:0;background:var(--bg);color:var(--ink);font:18px/1.65 var(--serif);font-kerning:normal;text-rendering:optimizeLegibility}
a{color:inherit;text-decoration:underline;text-decoration-color:var(--rubric);text-decoration-thickness:1.5px;text-underline-offset:3px}
a:hover{color:var(--rubric)}
:focus-visible{outline:2px solid var(--rubric);outline-offset:2px;border-radius:3px}
.skip{position:absolute;left:-9999px;top:8px;background:var(--ink);color:var(--bg);padding:8px 12px;border-radius:6px;z-index:10}
.skip:focus{left:8px}

/* Header */
.top{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:14px;padding:12px 24px;background:var(--bg);border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px;text-decoration:none;color:var(--ink)}
.brand:hover{color:var(--ink)}
.brand .wordmark{height:30px;width:auto;display:block}
.wordmark path,.initial path{fill:var(--ink)}
.wordmark #breath,.initial #breath,.initial .dotting{fill:var(--rubric)}
.brand-docs{font-size:14px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);padding-left:10px;border-left:1px solid var(--line);line-height:1.2}
.version{font:13px/1 var(--mono);color:var(--muted);border:1px solid var(--line);border-radius:99px;padding:4px 8px}
.top-links{margin-left:auto;display:flex;gap:18px;font-size:16px}
.top-links a{text-decoration:none;color:var(--muted)}
.top-links a:hover{color:var(--ink)}
@keyframes breathe{0%,100%{opacity:1}50%{opacity:.45}}
#breath{animation:breathe 4.6s ease-in-out infinite}
@media (prefers-reduced-motion:reduce){#breath{animation:none}}

/* Layout */
.layout{display:grid;grid-template-columns:var(--side) minmax(0,var(--main)) var(--toc);gap:48px;max-width:1320px;margin:0 auto;padding:32px 24px 64px}
.side{position:sticky;top:76px;align-self:start;max-height:calc(100vh - 92px);overflow:auto;padding:0 8px 0 14px;font-size:16px}
.side h2,.menu h2{font-size:12.5px;line-height:1.3;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);margin:22px 0 6px;font-weight:600}
.side h2:first-child{margin-top:0}
.side ul,.menu ul{list-style:none;margin:0;padding:0}
.side li,.menu li{margin:0}
.side a,.menu a{display:block;padding:4px 10px 4px 14px;margin-left:-14px;text-decoration:none;color:var(--ink);border-radius:6px;position:relative;line-height:1.4}
.side a:hover,.menu a:hover{background:var(--panel);color:var(--ink)}
.side a[aria-current],.menu a[aria-current]{font-weight:700;background:var(--panel)}
.side a[aria-current]::before,.menu a[aria-current]::before{content:"";position:absolute;left:3px;top:50%;width:6px;height:6px;margin-top:-3px;border-radius:50%;background:var(--rubric)}
.menu{display:none}
.toc{position:sticky;top:76px;align-self:start;font-size:14.5px;line-height:1.45;max-height:calc(100vh - 92px);overflow:auto}
.toc p{font-size:12.5px;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);margin:0 0 8px;font-weight:600}
.toc ul{list-style:none;margin:0;padding:0 0 0 12px;border-left:1px solid var(--line)}
.toc li{margin:6px 0}
.toc a{text-decoration:none;color:var(--muted)}
.toc a:hover{color:var(--ink)}

/* Content */
main{min-width:0}
.crumb{margin:0 0 6px;font-size:13px;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
main h1{font-size:44px;line-height:1.1;letter-spacing:-.01em;margin:0 0 18px;font-weight:700}
main h2{font-size:28px;line-height:1.2;margin:48px 0 12px;padding-top:24px;border-top:1px solid var(--line)}
main h3{font-size:21px;line-height:1.3;margin:32px 0 8px}
main h4{font-size:18px;margin:24px 0 6px}
main h1+p{font-size:21px;line-height:1.55}
p,ul,ol{margin:0 0 16px}
li{margin:4px 0}
ul,ol{padding-left:24px}
strong{font-weight:700}
code{font:.84em/1.5 var(--mono);background:var(--code);color:var(--code-ink);padding:.12em .35em;border-radius:4px;overflow-wrap:anywhere}
a code{text-decoration:inherit}
pre{background:var(--code);color:var(--code-ink);border:1px solid var(--line);padding:16px 18px;border-radius:10px;overflow:auto;margin:0 0 20px;font-size:15px;line-height:1.55}
pre code{background:none;padding:0;font-size:inherit;overflow-wrap:normal;white-space:pre}
table{border-collapse:collapse;width:100%;font-size:16px;line-height:1.5;display:block;overflow-x:auto;margin:0 0 20px}
th,td{border-bottom:1px solid var(--line);padding:9px 12px;text-align:left;vertical-align:top}
th{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);border-bottom:2px solid var(--line)}
td:first-child code{white-space:nowrap}
blockquote{margin:0 0 20px;padding:14px 18px;background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--ink);border-radius:8px}
blockquote p{margin:0}
figure{margin:28px 0;padding:20px;background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow-x:auto}
figure img{display:block;width:100%;min-width:600px;height:auto}
.pager{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin:56px 0 0}
.pager a{display:block;padding:16px 18px;border:1px solid var(--line);border-radius:12px;text-decoration:none;background:var(--panel);box-shadow:var(--shadow)}
.pager a:hover{border-color:var(--ink);color:var(--ink)}
.pager .next{grid-column:2;text-align:right}
.pager small{display:block;font-size:13px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
.pager span{display:block;font-size:20px;font-weight:700;margin-top:2px}
.pager em{display:block;font-style:normal;font-size:15px;color:var(--muted);margin-top:4px;line-height:1.4}
.foot{margin-top:40px;padding-top:20px;border-top:1px solid var(--line);font-size:15px;color:var(--muted);display:flex;flex-wrap:wrap;gap:6px 18px}
.foot a{color:var(--muted)}
.toc-inline{display:none;margin:0 0 24px;border:1px solid var(--line);border-radius:10px;background:var(--panel);font-size:16px}
.toc-inline summary{cursor:pointer;padding:10px 14px;font-weight:700}
.toc-inline ul{margin:0;padding:0 14px 12px 34px}
.toc-inline a{text-decoration:none}

/* Home */
.hero{margin:0 0 4px}
.hero .initial{width:min(300px,64%);height:auto;display:block;margin:0 0 18px}
.cta{display:flex;flex-wrap:wrap;gap:12px;margin:24px 0 8px}
.button{display:inline-flex;align-items:center;gap:10px;padding:11px 18px;border-radius:10px;border:1px solid var(--ink);text-decoration:none;font-weight:700;font-size:17px}
.button.primary{background:var(--ink);color:var(--bg)}
.button.primary::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--rubric)}
.button.primary:hover{color:var(--bg);opacity:.9}
.button:hover{color:var(--ink);background:var(--panel)}

/* Topics */
.letters{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 24px;padding:0;list-style:none}
.letters li{margin:0}
.letters a{display:inline-block;min-width:32px;text-align:center;padding:2px 6px;border:1px solid var(--line);border-radius:6px;text-decoration:none;font-size:15px}
.topics{list-style:none;padding:0;columns:2 280px;column-gap:32px}
.topics li{break-inside:avoid;margin:0 0 8px;line-height:1.4}
.topics small{color:var(--muted);font-size:14px}

/* Narrower screens */
@media (max-width:1200px){.layout{grid-template-columns:var(--side) minmax(0,1fr);gap:40px}.toc{display:none}.toc-inline{display:block}}
@media (max-width:880px){
body{font-size:17px}
.layout{display:block;padding:20px 18px 48px}
.side{display:none}
.top{padding:10px 18px;gap:10px}
.brand .wordmark{height:26px}
.top-links{gap:14px;font-size:15px}
.top-links .gh{display:none}
.menu{display:block;position:sticky;top:51px;z-index:4;background:var(--bg);border-bottom:1px solid var(--line);padding:0 18px}
.menu summary{cursor:pointer;padding:11px 0;font-weight:700;font-size:16px;list-style:none;display:flex;gap:10px;align-items:baseline;white-space:nowrap}
.menu summary::-webkit-details-marker{display:none}
.menu summary::before{content:"☰";font-weight:400}
.menu summary span{font-weight:400;color:var(--muted);overflow:hidden;text-overflow:ellipsis}
.menu[open]{max-height:calc(100vh - 51px);overflow:auto;padding-bottom:16px}
.menu nav{padding-left:14px}
main h1{font-size:34px}
main h2{font-size:24px;margin-top:40px}
main h1+p{font-size:19px}
.pager{grid-template-columns:1fr}.pager .next{grid-column:1}
pre{font-size:14px;padding:14px}
}
`;

interface PageOpts {
  title: string;
  description: string;
  body: string;
  nav: NavItem[];
  current: string;
  section: string;
  toc: Heading[];
  version: string;
  logos: { wordmark: string; initial: string };
  markdown?: string;
  pager?: string;
  hero?: boolean;
}

function navHtml(nav: NavItem[], current: string): string {
  const sections = [...new Set(nav.map((n) => n.section))];
  return sections
    .map(
      (s) =>
        `<h2>${esc(s)}</h2><ul>${nav
          .filter((n) => n.section === s)
          .map((n) => `<li><a href="${htmlName(n.file)}"${n.file === current ? ' aria-current="page"' : ""}>${esc(n.title)}</a></li>`)
          .join("")}</ul>`,
    )
    .join("");
}

function page(o: PageOpts): string {
  const nav = navHtml(o.nav, o.current);
  const tocItems = o.toc.map((h) => `<li><a href="#${h.id}">${esc(h.text)}</a></li>`).join("");
  const toc = o.toc.length ? `<aside class="toc" aria-label="On this page"><p>On this page</p><ul>${tocItems}</ul></aside>` : "<div></div>";
  const tocInline = o.toc.length ? `<details class="toc-inline"><summary>On this page</summary><ul>${tocItems}</ul></details>` : "";
  const top = o.hero ? `<div class="hero">${o.logos.initial}</div>` : `<p class="crumb">${esc(o.section)}</p>`;
  const cta = o.hero
    ? `<p class="cta"><a class="button primary" href="quickstart.html">Start the quickstart</a><a class="button" href="concepts.html">How Enid works</a></p>`
    : "";
  // The call to action and the inline contents go after the title and its lead paragraph.
  const body = o.body.replace(/<\/h1>(\n<p>.*<\/p>)?/, (m) => `${m}\n${cta}${tocInline}`);
  const foot = o.markdown
    ? `<footer class="foot"><a href="${esc(o.markdown)}">This page as Markdown</a><a href="${REPO}/blob/main/packages/next/docs/${esc(o.markdown)}">Edit this page on GitHub</a><a href="llms.txt">llms.txt for agents</a><a href="llms-full.txt">All docs in one file</a></footer>`
    : `<footer class="foot"><a href="llms.txt">llms.txt for agents</a><a href="llms-full.txt">All docs in one file</a></footer>`;
  const title = o.hero ? "Enid docs" : `${o.title} · Enid docs`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#F6F1E7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#1C1712" media="(prefers-color-scheme: dark)">
<title>${esc(title)}</title>
<meta name="description" content="${esc(o.description)}">
<link rel="icon" href="brand/favicon.svg" type="image/svg+xml">
<link rel="icon" href="brand/icon-32.png" sizes="32x32" type="image/png">
<link rel="apple-touch-icon" href="brand/icon-180.png">
<link rel="stylesheet" href="style.css">
${o.markdown ? `<link rel="alternate" type="text/markdown" href="${esc(o.markdown)}">\n` : ""}</head>
<body>
<a class="skip" href="#content">Skip to the content</a>
<header class="top">
<a class="brand" href="index.html" aria-label="Enid docs, home">${o.logos.wordmark}<span class="brand-docs">Docs</span></a>
<span class="version" title="These docs describe this version of the @enidjs packages">${esc(o.version)}</span>
<nav class="top-links" aria-label="Site"><a href="topics.html">All topics</a><a class="gh" href="${REPO}">GitHub</a></nav>
</header>
<details class="menu"><summary>Menu<span>${esc(o.title)}</span></summary><nav aria-label="Docs">${nav}</nav></details>
<div class="layout">
<nav class="side" aria-label="Docs">${nav}</nav>
<main id="content">
${top}
${body}
${o.pager ?? ""}
${foot}
</main>
${toc}
</div>
</body>
</html>
`;
}

function pager(nav: NavItem[], i: number): string {
  const here = nav[i]?.section;
  const link = (n: NavItem | undefined, rel: "prev" | "next") =>
    n
      ? `<a class="${rel}" href="${htmlName(n.file)}" rel="${rel}"><small>${rel === "prev" ? "Previous" : "Next"}${n.section !== here ? ` · ${esc(n.section)}` : ""}</small><span>${esc(n.title)}</span><em>${esc(summary(n.description, 110))}</em></a>`
      : "";
  return `<nav class="pager" aria-label="Previous and next">${link(nav[i - 1], "prev")}${link(nav[i + 1], "next")}</nav>`;
}

interface Topic {
  text: string;
  href: string;
  where: string;
}

const sortKey = (s: string) =>
  s
    .replace(/[`"]/g, "")
    .replace(/^(the|a|an) /i, "")
    .toLowerCase();

function topicsPage(topics: Topic[]): string {
  const sorted = [...topics].sort((a, b) => sortKey(a.text).localeCompare(sortKey(b.text)) || a.where.localeCompare(b.where));
  const letterOf = (t: Topic) => {
    const c = sortKey(t.text)[0] ?? "";
    return /[a-z]/.test(c) ? c.toUpperCase() : "#";
  };
  const anchor = (l: string) => `letter-${l === "#" ? "other" : l.toLowerCase()}`;
  const letters = [...new Set(sorted.map(letterOf))];
  const groups = letters
    .map(
      (l) =>
        `<h2 id="${anchor(l)}">${l}</h2><ul class="topics">${sorted
          .filter((t) => letterOf(t) === l)
          .map((t) => `<li><a href="${t.href}">${esc(t.text)}</a> <small>${esc(t.where)}</small></li>`)
          .join("")}</ul>`,
    )
    .join("\n");
  return `<h1>All topics</h1>
<p>Every page and every section of the docs, A to Z. To search, use your browser's find (Ctrl+F, or ⌘F on a Mac) on this page.</p>
<ul class="letters">${letters.map((l) => `<li><a href="#${anchor(l)}">${l}</a></li>`).join("")}</ul>
${groups}`;
}

export async function buildSite(docsDir: string, outDir: string): Promise<{ pages: string[] }> {
  const llms = await readFile(join(docsDir, "llms.txt"), "utf8");
  const nav = parseLlms(llms);
  if (!nav.length) throw new Error(`${join(docsDir, "llms.txt")} lists no docs.`);
  const version = (JSON.parse(await readFile(join(docsDir, "..", "package.json"), "utf8")) as { version: string }).version;
  const logos = {
    wordmark: inlineLogo(await readFile(join(brandDir, "enid-insular-wordmark.svg"), "utf8"), "wordmark"),
    initial: inlineLogo(await readFile(join(brandDir, "enid-insular-initial.svg"), "utf8"), "initial"),
  };
  await rm(outDir, { recursive: true, force: true });
  await mkdir(join(outDir, "brand"), { recursive: true });
  const full: string[] = [`# Enid docs (${version}), all in one file\n\nThe same docs as llms.txt lists, in its order.\n`];
  const pages: string[] = [];
  const topics: Topic[] = [];
  const images = new Set<string>();
  for (const [i, item] of nav.entries()) {
    const source = await readFile(join(docsDir, item.file), "utf8");
    const r = renderMarkdown(source, item.file);
    for (const img of r.images) images.add(img);
    const html = htmlName(item.file);
    topics.push({ text: r.title, href: html, where: item.section });
    for (const h of r.headings) if (h.level <= 3) topics.push({ text: h.text, href: `${html}#${h.id}`, where: r.title });
    await writeFile(
      join(outDir, html),
      page({
        title: r.title,
        description: summary(item.description),
        body: r.html,
        nav,
        current: item.file,
        section: item.section,
        toc: r.headings.filter((h) => h.level === 2),
        version,
        logos,
        markdown: item.file,
        pager: pager(nav, i),
        hero: item.file === "index.md",
      }),
    );
    await copyFile(join(docsDir, item.file), join(outDir, item.file));
    full.push(`\n---\n\n<!-- ${item.file} -->\n\n${source.trim()}\n`);
    pages.push(html);
  }
  for (const img of images) await copyFile(join(docsDir, img), join(outDir, img));
  await writeFile(
    join(outDir, "topics.html"),
    page({
      title: "All topics",
      description: "Every page and section of the Enid docs, A to Z.",
      body: topicsPage(topics),
      nav,
      current: "",
      section: "Index",
      toc: [],
      version,
      logos,
    }),
  );
  pages.push("topics.html");
  const brandFiles: [string, string][] = [
    ["enid-insular-favicon.svg", "favicon.svg"],
    ["enid-insular-icon-32.png", "icon-32.png"],
    ["enid-insular-icon-180.png", "icon-180.png"],
  ];
  for (const [from, to] of brandFiles) await copyFile(join(brandDir, from), join(outDir, "brand", to));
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
