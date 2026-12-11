/**
 * The stylesheet (BUILD_PLAN M3-1): theme tokens become custom properties and nothing else.
 * Run: tsx --tsconfig tsconfig.test.json test/styles.test.tsx
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { BUNDLED_FONTS, DEFAULT_THEME, resolveTheme, type Theme } from "@enidjs/core";
import { BASE_CSS, stylesheet, themeCss } from "../src/index";
import { bundledFontFile } from "../src/fonts";
import { FONT_VERSIONS } from "../src/fonts-manifest";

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

test("radius: cards and buttons; a theme without radiusButton gives buttons the same corners as before", () => {
  const old = themeCss(resolveTheme({ tokens: { radius: "lg" } }));
  assert.match(old, /--enid-radius:14px;/);
  assert.match(old, /--enid-radius-button:14px;/);
  const split = themeCss(resolveTheme({ tokens: { radius: "xl", radiusButton: "full" } }));
  assert.match(split, /--enid-radius:24px;/);
  assert.match(split, /--enid-radius-button:9999px;/);
  assert.match(BASE_CSS, /\.enid-button\{[^}]*border-radius:var\(--enid-radius-button\)/);
  assert.match(BASE_CSS, /\.enid-box\.enid-border\{[^}]*border-radius:var\(--enid-radius\)/);
});

test("a theme with only system fonts loads no font file", () => {
  for (const font of ["sans", "serif", "mono", "rounded", "humanist"] as const)
    assert.doesNotMatch(themeCss(resolveTheme({ tokens: { font: { body: font, heading: font } } })), /@font-face|url\(/);
});

test("bundled fonts: @font-face for each file of the fonts a theme uses, from this site, versioned by hash", () => {
  const css = themeCss(resolveTheme({ tokens: { font: { body: "open-runde", heading: "noto-serif-display" } } }));
  const faces = [...css.matchAll(/@font-face\{([^}]*)\}/g)].map((m) => m[1] ?? "");
  assert.equal(faces.length, 5, "four Open Runde weights and one variable Noto Serif Display");
  for (const face of faces) {
    assert.match(face, /font-display:swap/);
    assert.match(face, /src:url\(fonts\/[a-z0-9.-]+\.woff2\?v=[0-9a-f]{16}\) format\("woff2"\)$/);
  }
  assert.match(
    css,
    /font-family:"Open Runde";font-style:normal;font-weight:600;font-display:swap;src:url\(fonts\/open-runde-600\.woff2\?v=/,
  );
  assert.match(css, /font-family:"Noto Serif Display";font-style:normal;font-weight:100 900;font-stretch:62\.5% 100%;/);
  assert.match(css, /--enid-font-body:"Open Runde", ui-rounded,/);
  assert.match(css, /--enid-font-heading:"Noto Serif Display", Charter,/);
  assert.doesNotMatch(css, /https?:|\/\//, "nothing from another host");
  // Only the fonts in use: a serif heading alone declares Noto Serif Display and nothing else.
  const one = themeCss(resolveTheme({ tokens: { font: { heading: "noto-serif-display" } } }));
  assert.equal([...one.matchAll(/@font-face/g)].length, 1);
  assert.ok(!one.includes("Open Runde"));
});

test("a display heading font is used only where it is set large enough; smaller headings take the body font", () => {
  const vars = (css: string) => Object.fromEntries([...css.matchAll(/--enid-font-heading-([a-z0-9-]+):([^;}]+)/g)].map((m) => [m[1], m[2]]));
  // 16px base, 1.25 scale: lg 20px, xl 25px, 2xl 31.25px, 3xl (h1) 39px. Noto Serif Display needs 28px.
  const serif = vars(themeCss(resolveTheme({ tokens: { font: { body: "open-runde", heading: "noto-serif-display" } } })));
  for (const small of ["sm", "md", "lg", "xl", "rich-h2", "rich-h3", "rich-h4"]) assert.equal(serif[small], "var(--enid-font-body)", small);
  for (const large of ["2xl", "3xl"]) assert.equal(serif[large], "var(--enid-font-heading)", large);
  // A smaller scale puts h2 (2xl) below it too; a larger base lifts xl above it.
  assert.equal(vars(themeCss(resolveTheme({ tokens: { font: { heading: "noto-serif-display" }, type: { base: 14, scale: "1.125" } } })))["2xl"], "var(--enid-font-body)");
  assert.equal(vars(themeCss(resolveTheme({ tokens: { font: { heading: "noto-serif-display" }, type: { base: 20, scale: "1.25" } } }))).xl, "var(--enid-font-heading)");
  // Any other heading font is used at every size.
  const plain = vars(themeCss(resolveTheme({ tokens: { font: { heading: "serif" } } })));
  assert.ok(Object.keys(plain).length >= 9);
  for (const [name, value] of Object.entries(plain)) assert.equal(value, "var(--enid-font-heading)", name);
  // The rules read them: by tag, by size option (not an eyebrow's or pill's), in rich text, and in forms.
  assert.match(BASE_CSS, /h3\.enid-text\{font-size:[^}]*;font-family:var\(--enid-font-heading-xl\)\}/);
  assert.match(BASE_CSS, /h1\.enid-text\{font-size:[^}]*;font-family:var\(--enid-font-heading-3xl\)\}/);
  assert.match(BASE_CSS, /:is\(h1,h2,h3,h4,h5,h6\)\.enid-text\.enid-size-lg:not\(\.enid-variant-eyebrow\):not\(\.enid-variant-pill\)\{font-family:var\(--enid-font-heading-lg\)\}/);
  assert.match(BASE_CSS, /\.enid-richtext h2\{font-family:var\(--enid-font-heading-rich-h2\)\}/);
  assert.match(BASE_CSS, /\.enid-form-step-title\{font-family:var\(--enid-font-heading-lg\)/);
  assert.deepEqual(
    [...BASE_CSS.matchAll(/([^{}]+)\{[^}]*var\(--enid-font-heading\)/g)].map((m) => (m[1] ?? "").trim()),
    [".enid-text.enid-size-display"],
    "every heading rule goes through its size's font, except the display size (44px and up)",
  );
});

test("bundled fonts: every file core names is embedded, matches fonts/, and is served by exact name only", () => {
  const named = Object.values(BUNDLED_FONTS).flatMap((f) => f.faces.map((face) => face.file));
  assert.deepEqual([...named].sort(), Object.keys(FONT_VERSIONS).sort(), "core BUNDLED_FONTS and the embedded files agree");
  for (const [name, font] of Object.entries(BUNDLED_FONTS)) {
    assert.ok(readFileSync(new URL(`../fonts/${name}/OFL.txt`, import.meta.url), "utf8").includes("SIL OPEN FONT LICENSE Version 1.1"));
    for (const face of font.faces) {
      const onDisk = readFileSync(new URL(`../fonts/${name}/${face.file}`, import.meta.url));
      const served = bundledFontFile(face.file);
      assert.ok(served, face.file);
      assert.ok(Buffer.from(served.bytes).equals(onDisk), `${face.file}: the embedded bytes are the file`);
      assert.equal(Buffer.from(served.bytes.subarray(0, 4)).toString("latin1"), "wOF2");
      assert.equal(served.version, createHash("sha256").update(onDisk).digest("hex").slice(0, 16));
    }
  }
  for (const bad of [
    "",
    "../fonts-data.ts",
    "open-runde/open-runde-400.woff2",
    "OPEN-RUNDE-400.WOFF2",
    "toString",
    "__proto__",
    "open-runde-400.woff2/",
  ])
    assert.equal(bundledFontFile(bad), null, bad);
});

test("themeCss refuses a theme object whose values were never validated", () => {
  const bad: [string, (t: Theme) => void][] = [
    ["colour", (t) => (t.color.accent = "#000000;}body{background:url(//evil.example)}")],
    ["font", (t) => ((t.font as Record<string, string>).body = "sans;}*{display:none")],
    ["font name", (t) => ((t.font as Record<string, string>).body = "constructor")],
    ["radius", (t) => ((t as unknown as Record<string, unknown>).radius = "toString")],
    ["radiusButton", (t) => ((t as unknown as Record<string, unknown>).radiusButton = "1px;}*{x:y")],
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
