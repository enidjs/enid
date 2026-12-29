/**
 * The primitives' stylesheet and the theme's custom properties (BUILD_PLAN M3-1; SPEC §6 rung 2).
 *
 * BASE_CSS styles every enid-* class the primitives emit, reading only CSS custom properties.
 * themeCss turns a resolved theme into those properties. Its input is already a closed type
 * (core/theme.ts), and each value is checked again here before it is written, so nothing but a
 * hex colour, a known font stack, or a whole number ever reaches the stylesheet (threat T-05).
 * The site serves both at /_enid/theme.css, from its own origin, so the CSP's style-src 'self'
 * covers it and no inline style is needed.
 */
import { BUNDLED_FONTS, FONT_NAMES, fontFamily, type BundledFont, type Theme } from "@enidjs/core";
import { FONT_VERSIONS } from "./fonts-manifest";

const HEX = /^#[0-9a-fA-F]{6}$/;
const RADIUS = { none: "0", sm: "4px", md: "8px", lg: "14px", xl: "24px", full: "9999px" } as const;
const FONT_FILE = /^[a-z0-9][a-z0-9.-]*\.woff2$/;
const FONT_WEIGHT = /^[1-9]00( [1-9]00)?$/;
const FONT_STRETCH = /^\d{1,3}(\.\d{1,2})?% \d{1,3}(\.\d{1,2})?%$/;

/**
 * @font-face rules for the bundled fonts a theme uses, and nothing for one that uses none. The
 * files are fixed by Enid (core BUNDLED_FONTS); url() is relative to /_enid/theme.css, so it is
 * this site's own /_enid/fonts/, and ?v= is the file's hash so it can be cached for good.
 */
function fontFaces(theme: Theme): string {
  const used = [...new Set([theme.font.body, theme.font.heading])].filter((name) => Object.hasOwn(BUNDLED_FONTS, name));
  let css = "";
  for (const name of used) {
    const font = BUNDLED_FONTS[name as keyof typeof BUNDLED_FONTS];
    for (const face of font.faces as readonly { file: string; weight: string; stretch?: string }[]) {
      const version = Object.hasOwn(FONT_VERSIONS, face.file) ? FONT_VERSIONS[face.file] : undefined;
      if (!FONT_FILE.test(face.file) || !version || !/^[0-9a-f]{16}$/.test(version))
        throw new Error(`bundled font file ${face.file} is not in the fonts manifest: run pnpm --filter @enidjs/react fonts`);
      if (!FONT_WEIGHT.test(face.weight) || (face.stretch !== undefined && !FONT_STRETCH.test(face.stretch)))
        throw new Error(`bundled font ${name} has a face with an invalid weight or stretch`);
      css +=
        `@font-face{font-family:"${font.family}";font-style:normal;font-weight:${face.weight};` +
        (face.stretch ? `font-stretch:${face.stretch};` : "") +
        `font-display:swap;src:url(fonts/${face.file}?v=${version}) format("woff2")}\n`;
    }
  }
  return css;
}
const SCALES = ["1.125", "1.2", "1.25", "1.333"];

function checkInt(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`theme token ${name} must be a whole number from ${min} to ${max}`);
  return value;
}

/** :root custom properties for a resolved theme. Throws on any value outside its type. */
export function themeCss(theme: Theme): string {
  const vars: [string, string][] = [];
  for (const [name, value] of Object.entries(theme.color)) {
    if (!/^[a-zA-Z]+$/.test(name) || !HEX.test(value)) throw new Error(`theme colour ${name} must be a six-digit hex colour`);
    vars.push([`--enid-color-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, value.toLowerCase()]);
  }
  for (const role of ["body", "heading"] as const) {
    const stack = fontFamily(theme.font[role]);
    if (!stack) throw new Error(`theme font ${role} must be one of ${FONT_NAMES.join(", ")}`);
    vars.push([`--enid-font-${role}`, stack]);
  }
  if (!SCALES.includes(theme.type.scale)) throw new Error(`theme type scale must be one of ${SCALES.join(", ")}`);
  vars.push(["--enid-text-base", `${checkInt(theme.type.base, 14, 20, "type.base")}px`]);
  vars.push(["--enid-text-scale", theme.type.scale]);
  // Each heading size's font: the heading font, or the body font where the heading font is a
  // display face set smaller than it can draw (BundledFont.minSize).
  const display = Object.hasOwn(BUNDLED_FONTS, theme.font.heading)
    ? (BUNDLED_FONTS[theme.font.heading as keyof typeof BUNDLED_FONTS] as BundledFont).minSize
    : undefined;
  for (const [name, px] of headingSizes(theme.type.base, Number(theme.type.scale)))
    vars.push([
      `--enid-font-heading-${name}`,
      display !== undefined && px < display ? "var(--enid-font-body)" : "var(--enid-font-heading)",
    ]);
  vars.push(["--enid-space-unit", `${checkInt(theme.space.unit, 2, 8, "space.unit")}px`]);
  const radius = Object.hasOwn(RADIUS, theme.radius) ? RADIUS[theme.radius] : undefined;
  if (!radius) throw new Error(`theme radius must be one of ${Object.keys(RADIUS).join(", ")}`);
  vars.push(["--enid-radius", radius]);
  const radiusButton = Object.hasOwn(RADIUS, theme.radiusButton) ? RADIUS[theme.radiusButton] : undefined;
  if (!radiusButton) throw new Error(`theme radiusButton must be one of ${Object.keys(RADIUS).join(", ")}`);
  vars.push(["--enid-radius-button", radiusButton]);
  vars.push(["--enid-content-width", `${checkInt(theme.contentWidth, 640, 1600, "contentWidth")}px`]);
  return `${fontFaces(theme)}:root{${vars.map(([k, v]) => `${k}:${v}`).join(";")}}\n`;
}

/** Size steps a heading can be set at, by name: the size options (sm to 2xl) and h1's step. */
const HEADING_STEPS = { sm: -1, md: 0, lg: 1, xl: 2, "2xl": 3, "3xl": 4 } as const;
/** Rich text's headings, at the browser's sizes for them (in em of the rich text's size). */
const RICH_HEADINGS = { "rich-h2": 1.5, "rich-h3": 1.17, "rich-h4": 1 } as const;

/** Each heading size's name and its px for a theme's base and scale. */
function headingSizes(base: number, scale: number): [string, number][] {
  return [
    ...Object.entries(HEADING_STEPS).map(([name, step]): [string, number] => [name, base * scale ** step]),
    ...Object.entries(RICH_HEADINGS).map(([name, em]): [string, number] => [name, base * em]),
  ];
}

const SPACES = { none: 0, xs: 1, sm: 2, md: 4, lg: 6, xl: 10 } as const;
const space = (n: number) => (n === 0 ? "0" : `calc(var(--enid-space-unit) * ${n})`);
/** Size steps around the base: sm is one step down, md the base, lg..2xl one to three steps up. */
const SIZES = { sm: -1, md: 0, lg: 1, xl: 2, "2xl": 3 } as const;
const size = (step: number) =>
  step === 0
    ? "var(--enid-text-base)"
    : step < 0
      ? "calc(var(--enid-text-base) / var(--enid-text-scale))"
      : `calc(var(--enid-text-base)${" * var(--enid-text-scale)".repeat(step)})`;

/** A heading step's name in HEADING_STEPS. */
const stepName = (step: number): string => Object.entries(HEADING_STEPS).find(([, s]) => s === step)?.[0] ?? "md";

const rules: string[] = [];
const rule = (selector: string, body: string) => rules.push(`${selector}{${body}}`);

/* page */
rule("html", "background:var(--enid-color-background);color-scheme:light");
rule(
  "body",
  "margin:0;color:var(--enid-color-text);font-family:var(--enid-font-body);font-size:var(--enid-text-base);line-height:1.55;-webkit-text-size-adjust:100%",
);
rule("*,*::before,*::after", "box-sizing:border-box");
rule(":focus-visible", "outline:2px solid var(--enid-color-accent);outline-offset:2px");

/* box */
rule(".enid-box", "display:block");
for (const [k, n] of Object.entries(SPACES)) rule(`.enid-box.enid-padding-${k}`, `padding:${space(n)}`);
rule(".enid-box.enid-background-none", "background:transparent");
rule(".enid-box.enid-background-surface", "background:var(--enid-color-surface)");
rule(".enid-box.enid-background-muted", "background:var(--enid-color-muted)");
rule(".enid-box.enid-background-accent", "background:var(--enid-color-accent);color:var(--enid-color-accent-text)");
rule(".enid-box.enid-width-content", "max-width:var(--enid-content-width);margin-inline:auto");
rule(".enid-box.enid-width-narrow", "max-width:calc(var(--enid-content-width) * 0.62);margin-inline:auto");
rule(".enid-box.enid-border", "border:1px solid var(--enid-color-border);border-radius:var(--enid-radius)");
rule(".enid-box.enid-rounded", "border-radius:var(--enid-radius)");
// showOn: "mobile" is under 768px wide, "desktop" from 768px (the grid's md tier).
rules.push("@media (min-width:768px){.enid-box.enid-show-on-mobile{display:none}}");
rules.push("@media (max-width:767.98px){.enid-box.enid-show-on-desktop{display:none}}");

/* stack and grid */
rule(".enid-stack", "display:flex;flex-direction:column");
rule(".enid-stack.enid-direction-vertical", "flex-direction:column");
rule(".enid-stack.enid-direction-horizontal", "flex-direction:row");
rule(".enid-stack.enid-wrap", "flex-wrap:wrap");
rule(".enid-grid", "display:grid;grid-template-columns:repeat(var(--enid-columns,1),minmax(0,1fr))");
for (const [k, n] of Object.entries(SPACES)) rule(`.enid-stack.enid-gap-${k},.enid-grid.enid-gap-${k}`, `gap:${space(n)}`);
for (const [k, flex, grid] of [
  ["start", "flex-start", "start"],
  ["center", "center", "center"],
  ["end", "flex-end", "end"],
  ["stretch", "stretch", "stretch"],
] as const) {
  rule(`.enid-stack.enid-align-${k}`, `align-items:${flex}`);
  rule(`.enid-grid.enid-align-${k}`, `align-items:${grid}`);
}
for (const [k, v] of Object.entries({ start: "flex-start", center: "center", end: "flex-end", between: "space-between" }))
  rule(`.enid-stack.enid-justify-${k}`, `justify-content:${v}`);
for (let n = 1; n <= 12; n++) rule(`.enid-grid.enid-columns-${n}`, `--enid-columns:${n}`);
const columnsAt = (min: number, tier: string) =>
  rules.push(
    `@media (min-width:${min}px){${Array.from({ length: 12 }, (_, i) => `.enid-grid.enid-columns-${tier}-${i + 1}{--enid-columns:${i + 1}}`).join("")}}`,
  );
columnsAt(768, "md");
columnsAt(1024, "lg");
// A grid child's span (box@1 span, spanMd, spanLg), never wider than the grid's columns at that
// width: --enid-columns is inherited from the grid, so a span of 2 in a one-column grid is 1.
const spanRule = (tier: string) =>
  Array.from({ length: 12 }, (_, i) => `.enid-box.enid-span${tier}-${i + 1}{grid-column:span min(${i + 1},var(--enid-columns,1))}`).join(
    "",
  );
rules.push(spanRule(""));
rules.push(`@media (min-width:768px){${spanRule("-md")}}`);
rules.push(`@media (min-width:1024px){${spanRule("-lg")}}`);

/* text */
rule(".enid-text", "margin:0");
rule("h1.enid-text,h2.enid-text,h3.enid-text,h4.enid-text,h5.enid-text,h6.enid-text", "line-height:1.2;font-weight:700");
for (const [tag, step] of [
  ["h1", 4],
  ["h2", 3],
  ["h3", 2],
  ["h4", 1],
  ["h5", 0],
  ["h6", 0],
] as const)
  rule(`${tag}.enid-text`, `font-size:${size(step)};font-family:var(--enid-font-heading-${stepName(step)})`);
rule("small.enid-text", `font-size:${size(-1)}`);
// Variants come before sizes, so a size set on an eyebrow or pill wins.
rule(
  ".enid-text.enid-variant-eyebrow",
  `font-family:var(--enid-font-body);font-size:${size(-1)};font-weight:600;line-height:1.3;letter-spacing:0.12em;text-transform:uppercase;color:var(--enid-color-text-muted)`,
);
rule(
  ".enid-text.enid-variant-pill",
  `display:inline-flex;align-items:center;max-width:100%;font-family:var(--enid-font-body);font-size:${size(-1)};font-weight:500;line-height:1.3;padding:0.35em 0.9em;color:var(--enid-color-text);background:var(--enid-color-surface);border:1px solid var(--enid-color-border);border-radius:9999px`,
);
for (const [k, step] of Object.entries(SIZES)) rule(`.enid-text.enid-size-${k}`, `font-size:${size(step)}`);
// A heading given a size takes that size's heading font (an eyebrow or a pill keeps the body font).
for (const k of Object.keys(SIZES))
  rule(
    `:is(h1,h2,h3,h4,h5,h6).enid-text.enid-size-${k}:not(.enid-variant-eyebrow):not(.enid-variant-pill)`,
    `font-family:var(--enid-font-heading-${k})`,
  );
// The display size: a fluid headline from 44px on a phone to 88px on a wide screen (in rem, so it follows the reader's font size).
rule(
  ".enid-text.enid-size-display",
  "font-family:var(--enid-font-heading);font-size:clamp(2.75rem,1.75rem + 4vw,5.5rem);line-height:1.04;letter-spacing:-0.02em;text-wrap:balance",
);
for (const [k, w] of Object.entries({ regular: 400, medium: 500, bold: 700 })) rule(`.enid-text.enid-weight-${k}`, `font-weight:${w}`);
for (const k of ["start", "center", "end"]) rule(`.enid-text.enid-align-${k}`, `text-align:${k}`);
rule(".enid-text.enid-tone-muted", "color:var(--enid-color-text-muted)");

/* rich text */
rule(".enid-richtext", "max-width:70ch");
rule(".enid-richtext>*", "margin:0 0 0.9em");
rule(".enid-richtext h2,.enid-richtext h3,.enid-richtext h4", "line-height:1.25;margin-top:1.4em");
for (const h of ["h2", "h3", "h4"]) rule(`.enid-richtext ${h}`, `font-family:var(--enid-font-heading-rich-${h})`);
rule(".enid-richtext li>p,.enid-richtext blockquote>p", "margin:0");
rule(".enid-richtext ul,.enid-richtext ol", "padding-left:1.4em");
rule(".enid-richtext li+li", "margin-top:0.3em");
rule(".enid-richtext blockquote", "border-left:3px solid var(--enid-color-border);padding-left:1em;color:var(--enid-color-text-muted)");
rule(
  ".enid-richtext code",
  "font-family:ui-monospace,monospace;font-size:0.92em;background:var(--enid-color-muted);padding:0.1em 0.3em;border-radius:4px",
);
for (const [k, step] of Object.entries({ sm: -1, md: 0, lg: 1 })) rule(`.enid-richtext.enid-size-${k}`, `font-size:${size(step)}`);

/* links, images, icons */
rule(".enid-link", "color:var(--enid-color-accent);text-decoration:underline;text-underline-offset:0.15em");
rule(".enid-link:hover", "text-decoration-thickness:2px");
rule(".enid-image", "display:block;max-width:100%;height:auto;border-radius:var(--enid-radius)");
rule(
  ".enid-embed",
  "position:relative;width:100%;aspect-ratio:16 / 9;border-radius:var(--enid-radius);overflow:hidden;background:var(--enid-color-muted)",
);
rule(".enid-embed iframe", "position:absolute;inset:0;width:100%;height:100%;border:0");
// The click-to-load placeholder (embed@1): the whole box is the button.
rule(
  ".enid-embed-play",
  "position:absolute;inset:0;width:100%;height:100%;margin:0;padding:0;border:0;background:transparent;font:inherit;color:inherit;cursor:pointer",
);
rule(".enid-embed-play:focus-visible", "outline-offset:-4px");
rule(".enid-embed-poster", "position:absolute;inset:0;width:100%;height:100%;object-fit:cover");
rule(
  ".enid-embed-icon",
  "position:absolute;top:50%;left:50%;width:4rem;height:4rem;margin:-2rem 0 0 -2rem;border-radius:50%;background:var(--enid-color-accent);box-shadow:0 0 0 3px var(--enid-color-surface)",
);
rule(
  ".enid-embed-icon::after",
  'content:"";position:absolute;top:50%;left:50%;margin:-0.75rem 0 0 -0.4rem;border-style:solid;border-width:0.75rem 0 0.75rem 1.2rem;border-color:transparent transparent transparent var(--enid-color-accent-text)',
);
rule(".enid-embed-play:hover .enid-embed-icon", "filter:brightness(0.95)");
rule(
  ".enid-embed-title",
  // At most two lines, so a long title never reaches the play button (the full title is the button's name).
  `position:absolute;left:${space(3)};right:${space(3)};bottom:${space(3)};padding:${space(1)} ${space(2)};text-align:left;background:var(--enid-color-surface);color:var(--enid-color-text);border-radius:var(--enid-radius);width:fit-content;max-width:calc(100% - ${space(6)});display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden`,
);
rule(
  ".enid-testimonial",
  `margin:0;padding:${space(6)};background:var(--enid-color-surface);border:1px solid var(--enid-color-border);border-radius:var(--enid-radius)`,
);
rule(".enid-testimonial-quote", `margin:0;font-size:${size(SIZES.lg)}`);
rule(".enid-testimonial-name", `margin-top:${space(2)};color:var(--enid-color-text-muted);font-size:${size(SIZES.sm)}`);
/* A visitor's own records (Track A2): list@1, record@1, and their forms and notices. */
rule(".enid-list,.enid-record,.enid-records-blocked,.enid-records-signin", `margin:${space(4)} 0`);
rule(".enid-list-unavailable,.enid-record-unavailable,.enid-record-missing", "color:var(--enid-color-text-muted)");
rule(".enid-list-title,.enid-record-title", `margin:0 0 ${space(3)};font-family:var(--enid-font-heading-lg);font-size:${size(SIZES.lg)}`);
rule(".enid-list-empty", "color:var(--enid-color-text-muted)");
rule(".enid-list-items", "list-style:none;margin:0;padding:0;border-top:1px solid var(--enid-color-border)");
rule(
  ".enid-list-item",
  `display:flex;flex-wrap:wrap;gap:${space(1)} ${space(3)};align-items:baseline;padding:${space(3)} 0;border-bottom:1px solid var(--enid-color-border)`,
);
rule(".enid-list-primary", "font-weight:600");
rule(".enid-list-secondary", `color:var(--enid-color-text-muted);font-size:${size(SIZES.sm)}`);
rule(".enid-record-fields", `display:grid;grid-template-columns:max-content 1fr;gap:${space(2)} ${space(4)};margin:0`);
rule(".enid-record-label", "color:var(--enid-color-text-muted)");
rule(".enid-record-value", "margin:0;overflow-wrap:anywhere");
rule(".enid-record-archive", `display:inline-block;margin:${space(2)} 0`);
rule(".enid-record-form", `margin:${space(4)} 0`);
rule(".enid-image.enid-fit-cover", "object-fit:cover");
rule(".enid-image.enid-fit-contain", "object-fit:contain");
rule(".enid-icon", "display:inline-block;vertical-align:middle;flex:none;width:1.25em;height:1.25em");
for (const [k, em] of Object.entries({ sm: 1, md: 1.25, lg: 1.75, xl: 2.5 }))
  rule(`.enid-icon.enid-size-${k}`, `width:${em}em;height:${em}em`);
rule(".enid-icon.enid-tone-accent", "color:var(--enid-color-accent)");
rule(".enid-icon.enid-tone-muted", "color:var(--enid-color-text-muted)");

/* buttons */
rule(
  ".enid-button",
  "display:inline-flex;align-items:center;justify-content:center;gap:0.5em;font:inherit;font-weight:600;line-height:1.2;text-decoration:none;cursor:pointer;border:1px solid transparent;border-radius:var(--enid-radius-button);padding:0.6em 1.1em",
);
rule(".enid-button.enid-variant-primary", "background:var(--enid-color-accent);color:var(--enid-color-accent-text)");
rule(
  ".enid-button.enid-variant-secondary",
  "background:var(--enid-color-surface);color:var(--enid-color-text);border-color:var(--enid-color-border)",
);
rule(".enid-button.enid-variant-ghost", "background:transparent;color:var(--enid-color-accent)");
rule(".enid-button:hover", "filter:brightness(0.95)");
for (const [k, step] of Object.entries({ sm: -1, md: 0, lg: 1 })) rule(`.enid-button.enid-size-${k}`, `font-size:${size(step)}`);

/* disclosure (details and summary: opens and closes with no script) */
rule(".enid-disclosure", "display:block");
rule(".enid-disclosure.enid-variant-line", "border-bottom:1px solid var(--enid-color-border)");
rule(
  ".enid-disclosure.enid-variant-card",
  "background:var(--enid-color-surface);border:1px solid var(--enid-color-border);border-radius:var(--enid-radius)",
);
rule(
  ".enid-disclosure-summary",
  `display:flex;align-items:center;justify-content:space-between;gap:${space(4)};cursor:pointer;list-style:none;font-weight:600;padding:${space(4)} 0`,
);
rule(".enid-disclosure-summary::-webkit-details-marker", "display:none");
rule(".enid-disclosure-label", "min-width:0");
rule(".enid-disclosure.enid-variant-card>.enid-disclosure-summary", `padding:${space(4)} ${space(5)}`);
rule(".enid-disclosure.enid-variant-card>.enid-disclosure-summary:focus-visible", "outline-offset:-2px;border-radius:var(--enid-radius)");
// The marker: a chevron drawn with borders, decorative (the summary itself says open or closed).
rule(
  ".enid-disclosure-marker",
  "flex:none;width:0.55em;height:0.55em;margin:0 0.2em 0.25em;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:rotate(45deg);transition:transform 0.15s ease",
);
rule(".enid-disclosure[open]>.enid-disclosure-summary .enid-disclosure-marker", "transform:rotate(225deg);margin-bottom:-0.25em");
rule(".enid-disclosure-body", `padding:0 0 ${space(4)}`);
rule(".enid-disclosure.enid-variant-plain>.enid-disclosure-summary", `padding:${space(2)} 0`);
rule(".enid-disclosure.enid-variant-plain>.enid-disclosure-body", `padding:${space(2)} 0`);
rule(".enid-disclosure.enid-variant-card>.enid-disclosure-body", `padding:0 ${space(5)} ${space(4)}`);
rules.push("@media (prefers-reduced-motion:reduce){.enid-disclosure-marker{transition:none}}");

/* form fields */
rule(".enid-input", "display:flex;flex-direction:column;gap:calc(var(--enid-space-unit) * 1.5);max-width:36rem");
rule(".enid-input-label", "font-weight:600");
rule(
  ".enid-input-control",
  "font:inherit;color:var(--enid-color-text);background:var(--enid-color-background);border:1px solid var(--enid-color-border);border-radius:var(--enid-radius);padding:0.55em 0.75em;width:100%",
);
rule("textarea.enid-input-control", "resize:vertical;min-height:6em");
rule(".enid-input-help", `color:var(--enid-color-text-muted);font-size:${size(-1)}`);
rule(".enid-input-required", "color:var(--enid-color-text-muted);font-weight:400");

/* forms (M3-2) */
rule(".enid-form", "display:flex;flex-direction:column;gap:calc(var(--enid-space-unit) * 4);max-width:40rem");
rule(".enid-form-unavailable", "color:var(--enid-color-text-muted)");
rule(".enid-form-title", "font-family:var(--enid-font-heading-xl);font-size:" + size(2) + ";line-height:1.2;margin:0");
rule(".enid-form-body", "display:flex;flex-direction:column;gap:calc(var(--enid-space-unit) * 4)");
rule(".enid-form-step", "display:flex;flex-direction:column;gap:calc(var(--enid-space-unit) * 1)");
rule(".enid-form-progress", "margin:0;color:var(--enid-color-text-muted);font-size:" + size(-1));
rule(".enid-form-step-title", "font-family:var(--enid-font-heading-lg);font-size:" + size(1) + ";margin:0");
rule(".enid-form-step-text", "margin:0;color:var(--enid-color-text-muted)");
rule(".enid-form-error", "color:var(--enid-color-danger);font-size:" + size(-1));
rule(
  ".enid-input-control[aria-invalid=true],.enid-check-control[aria-invalid=true]",
  "border-color:var(--enid-color-danger);outline-color:var(--enid-color-danger)",
);
rule(
  ".enid-form-errors",
  "border:2px solid var(--enid-color-danger);border-radius:var(--enid-radius);padding:calc(var(--enid-space-unit) * 3) calc(var(--enid-space-unit) * 4)",
);
rule(".enid-form-errors p", "margin:0 0 0.4em;font-weight:600");
rule(".enid-form-errors ul", "margin:0;padding-left:1.2em");
rule(".enid-form-errors a", "color:var(--enid-color-danger)");
rule(
  ".enid-form-notice,.enid-form-done",
  "margin:0;background:var(--enid-color-surface);border-left:4px solid var(--enid-color-accent);border-radius:var(--enid-radius);padding:calc(var(--enid-space-unit) * 3) calc(var(--enid-space-unit) * 4)",
);
rule(".enid-form-done", "font-weight:600");
rule(".enid-check", "display:grid;grid-template-columns:auto 1fr;column-gap:calc(var(--enid-space-unit) * 2);align-items:start");
rule(".enid-check .enid-input-help,.enid-check .enid-form-error", "grid-column:2");
rule(".enid-check-control", "width:1.15em;height:1.15em;margin:0.2em 0 0;accent-color:var(--enid-color-accent)");
rule(
  ".enid-form-actions",
  "display:flex;flex-direction:row-reverse;justify-content:flex-end;flex-wrap:wrap;gap:calc(var(--enid-space-unit) * 2)",
);
rule(".enid-form-hp", "position:absolute;left:-10000px;top:auto;width:1px;height:1px;overflow:hidden");
rule(".enid-form-again", "margin:0");

/* calculators (M3-4) */
rule(".enid-calc", "display:flex;flex-direction:column;gap:calc(var(--enid-space-unit) * 4);max-width:40rem");
rule(".enid-calc-unavailable", "color:var(--enid-color-text-muted)");
rule(".enid-calc-affix", "display:flex;align-items:center;gap:calc(var(--enid-space-unit) * 2)");
rule(".enid-calc-affix .enid-input-control", "flex:1");
rule(".enid-calc-prefix,.enid-calc-suffix", "color:var(--enid-color-text-muted)");
rule(".enid-calc-results", "display:flex;flex-direction:column;gap:calc(var(--enid-space-unit) * 2)");
rule(
  ".enid-calc-result",
  "margin:0;display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:calc(var(--enid-space-unit) * 2);border-bottom:1px solid var(--enid-color-border);padding-bottom:calc(var(--enid-space-unit) * 2)",
);
rule(".enid-calc-value", "font-family:var(--enid-font-heading-xl);font-size:" + size(2) + ";font-variant-numeric:tabular-nums");
rule(".enid-calc-result .enid-input-help", "flex-basis:100%");

/* facts (M3-5): styled as the text around them */
rule(".enid-fact", "font-variant-numeric:tabular-nums");

/*
 * Error and not-found screens (@enidjs/next/errors and enid.NotFound): the site's own look, from
 * the same theme properties, for visitors (production) and for the developer's panel (development).
 */
// The bar on a preview (site.tsx): the page's own colours the other way round, so it reads on any theme.
rule(
  ".enid-preview-bar",
  `position:sticky;bottom:0;z-index:100;display:flex;flex-wrap:wrap;justify-content:center;gap:${space(1)} ${space(6)};padding:${space(4)};border-top:2px solid var(--enid-color-background);background:var(--enid-color-text);color:var(--enid-color-background);font-size:${size(0)}`,
);
rule(".enid-preview-bar p", `display:flex;flex-wrap:wrap;gap:${space(1)} ${space(4)};margin:0`);
rule(".enid-preview-bar a", "color:inherit;font-weight:600");
rule(".enid-error", `min-height:70vh;display:grid;place-items:center;padding:${space(6)} ${space(4)}`);
rule(
  ".enid-error-card",
  `width:100%;max-width:34rem;background:var(--enid-color-surface);border:1px solid var(--enid-color-border);border-radius:var(--enid-radius);padding:${space(8)} ${space(6)}`,
);
rule(".enid-error-card.enid-error-dev", "max-width:52rem;border-top:4px solid var(--enid-color-accent)");
rule(
  ".enid-error-eyebrow",
  `margin:0 0 ${space(2)};font-size:${size(-1)};font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:var(--enid-color-text-muted)`,
);
rule(".enid-error-title", `margin:0 0 ${space(3)};font-family:var(--enid-font-heading-xl);font-size:${size(2)};line-height:1.15`);
rule(".enid-error-text", `margin:0 0 ${space(5)};color:var(--enid-color-text-muted)`);
rule(".enid-error-actions", `display:flex;flex-wrap:wrap;gap:${space(2)};margin-top:${space(5)}`);
rule(".enid-error-ref", `margin:${space(5)} 0 0;font-size:${size(-1)};color:var(--enid-color-text-muted)`);
rule(
  ".enid-error-code",
  `margin:0 0 ${space(4)};padding:${space(3)};background:var(--enid-color-muted);border-radius:var(--enid-radius);font-family:ui-monospace,monospace;font-size:${size(-1)};line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;max-height:16rem;overflow:auto`,
);
rule(".enid-error-label", `margin:${space(4)} 0 ${space(1)};font-size:${size(-1)};font-weight:600`);
rule(".enid-error-list", `margin:0;padding-left:${space(5)}`);
rule(".enid-error-list a", "color:var(--enid-color-accent)");
rule(".enid-error-hint", `margin:${space(5)} 0 0;font-size:${size(-1)};color:var(--enid-color-text-muted)`);

/** The stylesheet for every primitive. It reads only the theme's custom properties. */
export const BASE_CSS = `${rules.join("\n")}\n`;

/** The whole stylesheet the site serves: the theme's properties, then the primitives' rules. */
export const stylesheet = (theme: Theme): string => themeCss(theme) + BASE_CSS;
