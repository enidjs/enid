/**
 * Theme tokens (BUILD_PLAN M3-1): the schema, the one-theme rule, contrast, and resolution.
 * Run: tsx src/theme.test.ts
 */
import assert from "node:assert/strict";
import {
  BUNDLED_FONTS,
  contrastRatio,
  DEFAULT_THEME,
  FONT_NAMES,
  FONT_STACKS,
  fontFamily,
  resolveTheme,
  THEME_NODE_ID,
  validateTheme,
} from "./theme";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const codes = (data: unknown, id = THEME_NODE_ID) => validateTheme(id, data).map((f) => f.code);

test("the default theme, an empty theme, and a partial theme are valid", () => {
  assert.deepEqual(codes({ tokens: {} }), []);
  assert.deepEqual(codes({ tokens: DEFAULT_THEME }), []);
  assert.deepEqual(codes({ tokens: { color: { accent: "#0f766e" }, radius: "lg", font: { heading: "serif" } } }), []);
});

test("fonts: the system stacks and the bundled fonts, by name only", () => {
  assert.deepEqual(FONT_NAMES, ["sans", "serif", "mono", "rounded", "humanist", "open-runde", "noto-serif-display"]);
  assert.deepEqual(codes({ tokens: { font: { body: "open-runde", heading: "noto-serif-display" } } }), []);
  assert.equal(fontFamily("serif"), FONT_STACKS.serif);
  assert.equal(fontFamily("open-runde"), `"Open Runde", ${FONT_STACKS.rounded}`);
  assert.equal(fontFamily("noto-serif-display"), `"Noto Serif Display", ${FONT_STACKS.serif}`);
  for (const bad of ["toString", "constructor", "Open Runde", "open-runde.woff2", "https://fonts.example/x.woff2"]) {
    assert.equal(fontFamily(bad), undefined, bad);
    assert.deepEqual(codes({ tokens: { font: { body: bad } } }), ["theme.invalid"], bad);
  }
  for (const font of Object.values(BUNDLED_FONTS)) {
    assert.match(font.family, /^[A-Za-z ]+$/, "a family name is letters and spaces: it goes into CSS quoted");
    for (const face of font.faces) assert.match(face.file, /^[a-z0-9][a-z0-9.-]*\.woff2$/);
  }
});

test("radius: one token for cards and, optionally, one for buttons; an old theme renders as before", () => {
  assert.equal(DEFAULT_THEME.radiusButton, DEFAULT_THEME.radius);
  const old = resolveTheme({ tokens: { radius: "lg" } });
  assert.equal(old.radius, "lg");
  assert.equal(old.radiusButton, "lg", "without radiusButton, buttons follow radius as they always did");
  const split = resolveTheme({ tokens: { radius: "xl", radiusButton: "full" } });
  assert.deepEqual([split.radius, split.radiusButton], ["xl", "full"]);
  assert.deepEqual(resolveTheme({ tokens: { radiusButton: "sm" } }).radius, DEFAULT_THEME.radius);
  assert.deepEqual(codes({ tokens: { radius: "xl", radiusButton: "full" } }), []);
  for (const bad of ["12px", "pill", "toString"]) assert.deepEqual(codes({ tokens: { radiusButton: bad } }), ["theme.invalid"], bad);
});

test("partial tokens are laid over the defaults", () => {
  const t = resolveTheme({ tokens: { color: { accent: "#0f766e" }, type: { base: 18 } } });
  assert.equal(t.color.accent, "#0f766e");
  assert.equal(t.color.text, DEFAULT_THEME.color.text);
  assert.deepEqual(t.type, { base: 18, scale: DEFAULT_THEME.type.scale });
  assert.deepEqual(
    resolveTheme({ tokens: { color: { accent: "red" } } }),
    resolveTheme(undefined),
    "invalid data resolves to the defaults",
  );
});

test("a site has one theme, the node 'theme'", () => {
  const f = validateTheme("dark", { tokens: {} });
  assert.deepEqual(
    f.map((x) => x.code),
    ["theme.id"],
  );
  assert.match(f[0]?.message ?? "", /Put these tokens in "theme"/);
});

test("every token is a closed type: nothing that could become CSS beyond a value", () => {
  const attempts: unknown[] = [
    { tokens: { color: { accent: "red" } } },
    { tokens: { color: { accent: "#fff" } } },
    { tokens: { color: { accent: "#0000ff;}body{background:url(https://evil.example/x)}" } } },
    { tokens: { color: { accent: "expression(alert(1))" } } },
    { tokens: { font: { body: "Comic Sans MS" } } },
    { tokens: { font: { body: "sans; } * { display:none" } } },
    { tokens: { radius: "12px" } },
    { tokens: { type: { base: 15.5 } } },
    { tokens: { type: { base: 99 } } },
    { tokens: { type: { scale: "2" } } },
    { tokens: { space: { unit: 0 } } },
    { tokens: { contentWidth: "100vw" } },
    { tokens: { color: { link: "#000000" } } },
    { tokens: { css: "body{}" } },
    { tokens: {}, extra: true },
    { colors: { accent: "#000000" } },
    "not an object",
  ];
  for (const data of attempts) {
    const found = codes(data);
    assert.ok(found.length > 0 && found.every((c) => c === "theme.invalid"), `refused: ${JSON.stringify(data)} -> ${found.join(",")}`);
  }
});

test("an unknown token is reported with the list of tokens", () => {
  assert.match(
    validateTheme(THEME_NODE_ID, { tokens: { colour: {} } })[0]?.message ?? "",
    /"colour", which is not a token\. Tokens: tokens\.color\.\*/,
  );
});

test("contrast: the WCAG ratio, and text that would be unreadable is refused", () => {
  assert.equal(Math.round(contrastRatio("#000000", "#ffffff")), 21);
  assert.equal(contrastRatio("#777777", "#777777"), 1);
  const f = validateTheme(THEME_NODE_ID, { tokens: { color: { text: "#cccccc" } } });
  assert.ok(f.length >= 1 && f.every((x) => x.code === "theme.contrast" && x.step === "quality"));
  assert.match(
    f[0]?.message ?? "",
    /color\.text \(#cccccc\) on color\.background \(#ffffff\) has contrast 1\.6\d:1; text needs at least 4\.5:1/,
  );
  assert.deepEqual(
    codes({ tokens: { color: { accent: "#facc15" } } }),
    ["theme.contrast", "theme.contrast"],
    "yellow accent: white text on it, and it on white",
  );
  assert.deepEqual(
    codes({
      tokens: {
        color: {
          background: "#0b0d12",
          surface: "#151922",
          muted: "#1d2230",
          text: "#f3f4f6",
          textMuted: "#a7adba",
          accent: "#60a5fa",
          accentText: "#0b0d12",
          danger: "#f97066",
        },
      },
    }),
    [],
    "a dark theme with readable text passes",
  );
});

console.log(`\n${passed} tests passed`);
