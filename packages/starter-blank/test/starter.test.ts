/**
 * The blank starter (Enid Cloud v1): its seed graph is one valid version with one page, its route,
 * and a theme that passes the contrast check; the page compiles under the site policy, renders its
 * heading and text, and has no quality finding; it carries no sample business content; and
 * createEnidApp publishes it in place of the welcome page and serves it.
 * Run: tsx --tsconfig tsconfig.test.json test/starter.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildFacts,
  buildForms,
  buildTools,
  checkAgainstHost,
  createRegistry,
  DEFAULT_THEME,
  graphFrom,
  pageQualityFindings,
  resolveTheme,
  validateTheme,
  type Instance,
} from "@enidjs/core";
import { createEnidApp } from "@enidjs/next";
import { compileTree, PRIMITIVES, renderPlan, type SitePolicy } from "@enidjs/react";
import { BLANK_HOME, blankGraph } from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const policy: SitePolicy = { imageHosts: [] };
const registry = createRegistry(PRIMITIVES);
const nodesOf = (g: ReturnType<typeof blankGraph>) => Object.entries(g).map(([id, n]) => ({ id, type: n.type, data: n.data as unknown }));
const home = () =>
  blankGraph().home?.data as unknown as { title: string; description: string; seo: object; slots: Record<string, Instance[]> };
const renderHtml = (plan: Parameters<typeof renderPlan>[0]) =>
  renderToStaticMarkup(createElement("div", null, ...(Object.values(renderPlan(plan)) as ReactNode[])));

const dir = mkdtempSync(join(tmpdir(), "enid-blank-"));
try {
  await test("one valid version: the theme, the home page, and its route, and nothing else", () => {
    const g = blankGraph();
    const r = graphFrom(g);
    assert.ok(r.ok, r.ok ? "" : r.finding.message);
    assert.deepEqual(Object.keys(g).sort(), ["home", "route:/", "theme"]);
    assert.deepEqual(g["route:/"], { type: "route", data: { page: "home" } });
    assert.deepEqual(checkAgainstHost(registry, nodesOf(g) as never), [], "only the primitives, used as they are defined");
  });

  await test("the theme sets every token to the default, and passes the schema and the contrast check", () => {
    const theme = blankGraph().theme;
    assert.equal(theme?.type, "theme");
    assert.deepEqual(validateTheme("theme", theme?.data), []);
    assert.deepEqual((theme?.data as { tokens: unknown }).tokens, DEFAULT_THEME, "every token is there to change");
    assert.deepEqual(resolveTheme(theme?.data), DEFAULT_THEME);
  });

  await test("the page compiles under the site policy and renders its heading as the one h1, then its text", () => {
    const page = home();
    const compiled = compileTree(registry, page.slots, policy, "home");
    assert.ok(compiled.ok, compiled.ok ? "" : compiled.findings.map((f) => f.message).join("; "));
    const html = renderHtml(compiled.plan);
    assert.equal((html.match(/<h1[\s>]/g) ?? []).length, 1);
    assert.match(html, new RegExp(`<h1[^>]*>${BLANK_HOME.heading}</h1>`));
    assert.ok(html.indexOf(BLANK_HOME.heading) < html.indexOf(BLANK_HOME.text), "the heading, then the text");
    assert.equal(page.title, BLANK_HOME.title);
    assert.deepEqual(page.seo, { title: BLANK_HOME.title, description: BLANK_HOME.description }, "a title and description for search");
  });

  await test("quality (M4-4): the page has no quality finding", () => {
    const found = pageQualityFindings("home", home());
    assert.deepEqual(found, [], found.map((f) => f.message).join("; "));
  });

  await test("no sample business content: no forms, collections, facts, calculators, or components, and no contact details", () => {
    const nodes = nodesOf(blankGraph());
    assert.equal(buildForms(nodes as never).forms.size, 0);
    assert.deepEqual(buildTools(nodes as never).findings, []);
    assert.deepEqual(buildFacts(nodes as never, "2026-12-03").findings, []);
    assert.deepEqual([...new Set(nodes.map((n) => n.type))].sort(), ["page", "route", "theme"]);
    // The words a visitor reads: every title, description, and text outside the theme (whose colours have those names too).
    const words: string[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object")
        for (const [k, x] of Object.entries(v)) {
          if (typeof x === "string" && ["title", "description", "text"].includes(k)) words.push(x);
          else walk(x);
        }
    };
    walk({ ...blankGraph(), theme: undefined });
    assert.deepEqual([...new Set(words)].sort(), [BLANK_HOME.description, BLANK_HOME.heading, BLANK_HOME.text, BLANK_HOME.title].sort());
    for (const pattern of [/@/, /\(\d{3}\)|\d{3}-\d{4}/, /\$\d/, /Riverside|plumb/i, /https?:\/\//, /www\./])
      assert.doesNotMatch(words.join("\n"), pattern, `no ${pattern.source} in the words`);
    assert.doesNotMatch(JSON.stringify(blankGraph()), /https?:\/\/|"href"|"src"/, "no links or images to anywhere");
  });

  await test("each call returns a new copy: changing one leaves the next and the default theme alone", () => {
    const first = blankGraph();
    (first.theme?.data as { tokens: { color: { accent: string } } }).tokens.color.accent = "#000000";
    (home().slots.main as Instance[]).length = 0;
    assert.equal((blankGraph().theme?.data as { tokens: { color: { accent: string } } }).tokens.color.accent, DEFAULT_THEME.color.accent);
    assert.equal(DEFAULT_THEME.color.accent, "#1d4ed8");
    assert.equal(home().slots.main?.length, 1);
  });

  await test("createEnidApp publishes it in place of the welcome page and serves the page", async () => {
    const app = createEnidApp({
      projectId: "blank",
      devStoreFile: join(dir, "store.json"),
      inline: false,
      initialGraph: () => blankGraph(),
    });
    await app.ready;
    const res = await app.GET(new Request("http://localhost:3000/_enid/md/index.md"), {
      params: Promise.resolve({ path: ["md", "index.md"] }),
    });
    assert.equal(res.status, 200);
    const md = await res.text();
    assert.match(md, new RegExp(`# ${BLANK_HOME.heading}`));
    assert.ok(md.includes(BLANK_HOME.text));
    assert.doesNotMatch(md, /Welcome to your Enid site/);
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} tests passed`);
