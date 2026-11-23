/**
 * The docs site (BUILD_PLAN M2-8): the renderer, and a full build of the bundled docs.
 * Run: tsx test/site.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSite, parseLlms } from "../src/build";
import { MarkdownError, renderMarkdown } from "../src/markdown";

let passed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const md = (s: string) => renderMarkdown(s, "t.md").html;
const refuses = (s: string, pattern: RegExp) =>
  assert.throws(
    () => renderMarkdown(s, "t.md"),
    (e: Error) => e instanceof MarkdownError && pattern.test(e.message),
  );

await test("text is always text: HTML in prose, code, tables, and links is escaped", () => {
  assert.equal(
    md("# T\n\n<script>alert(1)</script> & <b>x</b>"),
    "<h1>T</h1>\n<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;x&lt;/b&gt;</p>",
  );
  assert.match(
    md("# T\n\n```html\n<img src=x onerror=alert(1)>\n```"),
    /<pre><code class="language-html">&lt;img src=x onerror=alert\(1\)&gt;<\/code><\/pre>/,
  );
  assert.match(md("# T\n\n| a |\n|---|\n| `<i>` \\| <u> |"), /<td><code>&lt;i&gt;<\/code> \| &lt;u&gt;<\/td>/);
  assert.match(md('# T\n\n[a"b](https://example.com/?a=1&b=2)'), /<a href="https:\/\/example\.com\/\?a=1&amp;b=2">a&quot;b<\/a>/);
  refuses('# T\n\n[x](https://example.com/?q="x")', /is not allowed/);
});

await test("the supported subset renders: headings with ids, lists, quotes, tables, bold, code, doc links", () => {
  const html = md(
    "# Title\n\n## Getting `started`\n\n- one **two**\n- three\n\n1. a\n2. b\n\n> quoted\n> more\n\nSee [CLI](cli.md#in-ci) and [top](#title).",
  );
  assert.match(html, /<h2 id="getting-started">Getting <code>started<\/code><\/h2>/);
  assert.match(html, /<ul><li>one <strong>two<\/strong><\/li><li>three<\/li><\/ul>/);
  assert.match(html, /<ol><li>a<\/li><li>b<\/li><\/ol>/);
  assert.match(html, /<blockquote><p>quoted more<\/p><\/blockquote>/);
  assert.match(html, /<a href="cli\.html#in-ci">CLI<\/a>/);
  assert.equal(renderMarkdown("# My `enid` doc\n", "t.md").title, "My enid doc");
});

await test("anything outside the subset fails the build, naming the file and line", () => {
  refuses("# T\n\n[x](javascript:alert(1))", /t\.md:3: the link "javascript:alert\(1\)?" is not allowed/);
  refuses("# T\n\n[x](../secret.md)", /not allowed/);
  refuses("# T\n\n- a\n  - nested", /t\.md:4: indented content/);
  refuses("# T\n\n```\nopen", /unclosed code fence/);
  refuses("# T\n\n| a | b |\n| a |", /separator row/);
  refuses("# T\n\n| a | b |\n|---|---|\n| 1 |", /has 1 cells; the header has 2/);
  refuses("# T\n\n# Again", /one # title/);
  refuses("no title", /starts with a # title/);
  refuses("# T\n\n##### deep", /headings go down to ####/);
  refuses("# T\n\nan `open span", /unclosed `code` span/);
});

await test("the whole site builds from the bundled docs, and every link and anchor resolves", async () => {
  const docs = fileURLToPath(new URL("../../../packages/next/docs/", import.meta.url));
  const out = mkdtempSync(join(tmpdir(), "enid-docs-site-"));
  try {
    const nav = parseLlms(readFileSync(join(docs, "llms.txt"), "utf8"));
    const { pages } = await buildSite(docs, out);
    assert.equal(pages.length, nav.length);
    const mdDocs = readdirSync(docs).filter((f) => f.endsWith(".md"));
    assert.deepEqual(nav.map((n) => n.file).sort(), mdDocs.sort(), "llms.txt covers every doc");
    for (const f of ["index.html", "llms.txt", "llms-full.txt", "style.css", ...mdDocs])
      assert.ok(existsSync(join(out, f)), `${f} is in the site`);
    const full = readFileSync(join(out, "llms-full.txt"), "utf8");
    for (const f of mdDocs) assert.ok(full.includes(`<!-- ${f} -->`), `llms-full.txt has ${f}`);

    const ids = new Map(
      pages.map((p) => [p, new Set([...readFileSync(join(out, p), "utf8").matchAll(/ id="([^"]+)"/g)].map((m) => m[1]))]),
    );
    for (const p of pages) {
      const html = readFileSync(join(out, p), "utf8");
      assert.doesNotMatch(html, /<script/i, `${p} has no scripts`);
      assert.match(
        html,
        /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'/,
        `${p} carries the CSP`,
      );
      for (const m of html.matchAll(/href="([^"]+)"/g)) {
        const href = (m[1] as string).replace(/&amp;/g, "&");
        if (/^https?:/.test(href)) continue;
        const [file, anchor] = href.split("#");
        const target = file || p;
        assert.ok(existsSync(join(out, target)), `${p} links to ${href}`);
        if (anchor) assert.ok(ids.get(target)?.has(anchor), `${p} links to #${anchor} in ${target}`);
      }
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

console.log(`\n${passed} tests passed`);
