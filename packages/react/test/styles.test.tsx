/**
 * The stylesheet (BUILD_PLAN M3-1): theme tokens become custom properties and nothing else.
 * Run: tsx --tsconfig tsconfig.test.json test/styles.test.tsx
 */
import assert from "node:assert/strict";
import { DEFAULT_THEME, resolveTheme, type Theme } from "@enidjs/core";
import { BASE_CSS, stylesheet, themeCss } from "../src/index";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

test("themeCss: one :root rule of custom properties", () => {
  const css = themeCss(resolveTheme({ tokens: { color: { accent: "#0F766E" }, radius: "full", type: { base: 18 } } }));
  assert.match(css, /^:root\{[^{}]+\}\n$/);
  assert.match(css, /--enid-color-accent:#0f766e;/);
  assert.match(css, /--enid-color-accent-text:#ffffff;/);
  assert.match(css, /--enid-radius:9999px;/);
  assert.match(css, /--enid-text-base:18px;/);
  assert.match(css, /--enid-font-body:system-ui,/);
});

test("themeCss refuses a theme object whose values were never validated", () => {
  const bad: [string, (t: Theme) => void][] = [
    ["colour", (t) => (t.color.accent = "#000000;}body{background:url(//evil.example)}")],
    ["font", (t) => ((t.font as Record<string, string>).body = "sans;}*{display:none")],
    ["font name", (t) => ((t.font as Record<string, string>).body = "constructor")],
    ["radius", (t) => ((t as unknown as Record<string, unknown>).radius = "toString")],
    ["base", (t) => (t.type.base = 1e9)],
    ["scale", (t) => ((t.type as unknown as Record<string, string>).scale = "1;}x{")],
    ["width", (t) => (t.contentWidth = 12.5)],
  ];
  for (const [what, tamper] of bad) {
    const theme = structuredClone(DEFAULT_THEME) as Theme;
    tamper(theme);
    assert.throws(() => themeCss(theme), Error, what);
  }
});

test("BASE_CSS reads only custom properties and has no URL, import, or expression", () => {
  assert.doesNotMatch(BASE_CSS, /url\(|@import|expression\(|javascript:|behavior:/i);
  assert.ok(BASE_CSS.includes("var(--enid-color-accent)"));
  assert.ok(stylesheet(resolveTheme(undefined)).startsWith(":root{"));
});

console.log(`\n${passed} tests passed`);
