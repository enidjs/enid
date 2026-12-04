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
import { FONT_STACKS, type Theme } from "@enidjs/core";

const HEX = /^#[0-9a-fA-F]{6}$/;
const RADIUS = { none: "0", sm: "4px", md: "8px", lg: "14px", full: "9999px" } as const;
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
    const stack = Object.hasOwn(FONT_STACKS, theme.font[role]) ? FONT_STACKS[theme.font[role]] : undefined;
    if (!stack) throw new Error(`theme font ${role} must be one of ${Object.keys(FONT_STACKS).join(", ")}`);
    vars.push([`--enid-font-${role}`, stack]);
  }
  if (!SCALES.includes(theme.type.scale)) throw new Error(`theme type scale must be one of ${SCALES.join(", ")}`);
  vars.push(["--enid-text-base", `${checkInt(theme.type.base, 14, 20, "type.base")}px`]);
  vars.push(["--enid-text-scale", theme.type.scale]);
  vars.push(["--enid-space-unit", `${checkInt(theme.space.unit, 2, 8, "space.unit")}px`]);
  const radius = Object.hasOwn(RADIUS, theme.radius) ? RADIUS[theme.radius] : undefined;
  if (!radius) throw new Error(`theme radius must be one of ${Object.keys(RADIUS).join(", ")}`);
  vars.push(["--enid-radius", radius]);
  vars.push(["--enid-content-width", `${checkInt(theme.contentWidth, 640, 1600, "contentWidth")}px`]);
  return `:root{${vars.map(([k, v]) => `${k}:${v}`).join(";")}}\n`;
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

/* text */
rule(".enid-text", "margin:0");
rule(
  "h1.enid-text,h2.enid-text,h3.enid-text,h4.enid-text,h5.enid-text,h6.enid-text",
  "font-family:var(--enid-font-heading);line-height:1.2;font-weight:700",
);
for (const [tag, step] of [
  ["h1", 4],
  ["h2", 3],
  ["h3", 2],
  ["h4", 1],
  ["h5", 0],
  ["h6", 0],
] as const)
  rule(`${tag}.enid-text`, `font-size:${size(step)}`);
rule("small.enid-text", `font-size:${size(-1)}`);
for (const [k, step] of Object.entries(SIZES)) rule(`.enid-text.enid-size-${k}`, `font-size:${size(step)}`);
for (const [k, w] of Object.entries({ regular: 400, medium: 500, bold: 700 })) rule(`.enid-text.enid-weight-${k}`, `font-weight:${w}`);
for (const k of ["start", "center", "end"]) rule(`.enid-text.enid-align-${k}`, `text-align:${k}`);
rule(".enid-text.enid-tone-muted", "color:var(--enid-color-text-muted)");

/* rich text */
rule(".enid-richtext", "max-width:70ch");
rule(".enid-richtext>*", "margin:0 0 0.9em");
rule(".enid-richtext h2,.enid-richtext h3,.enid-richtext h4", "font-family:var(--enid-font-heading);line-height:1.25;margin-top:1.4em");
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
  "display:inline-flex;align-items:center;justify-content:center;gap:0.5em;font:inherit;font-weight:600;line-height:1.2;text-decoration:none;cursor:pointer;border:1px solid transparent;border-radius:var(--enid-radius);padding:0.6em 1.1em",
);
rule(".enid-button.enid-variant-primary", "background:var(--enid-color-accent);color:var(--enid-color-accent-text)");
rule(
  ".enid-button.enid-variant-secondary",
  "background:var(--enid-color-surface);color:var(--enid-color-text);border-color:var(--enid-color-border)",
);
rule(".enid-button.enid-variant-ghost", "background:transparent;color:var(--enid-color-accent)");
rule(".enid-button:hover", "filter:brightness(0.95)");
for (const [k, step] of Object.entries({ sm: -1, md: 0, lg: 1 })) rule(`.enid-button.enid-size-${k}`, `font-size:${size(step)}`);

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
rule(".enid-form-title", "font-family:var(--enid-font-heading);font-size:" + size(2) + ";line-height:1.2;margin:0");
rule(".enid-form-body", "display:flex;flex-direction:column;gap:calc(var(--enid-space-unit) * 4)");
rule(".enid-form-step", "display:flex;flex-direction:column;gap:calc(var(--enid-space-unit) * 1)");
rule(".enid-form-progress", "margin:0;color:var(--enid-color-text-muted);font-size:" + size(-1));
rule(".enid-form-step-title", "font-family:var(--enid-font-heading);font-size:" + size(1) + ";margin:0");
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
rule(".enid-calc-value", "font-family:var(--enid-font-heading);font-size:" + size(2) + ";font-variant-numeric:tabular-nums");
rule(".enid-calc-result .enid-input-help", "flex-basis:100%");

/* facts (M3-5): styled as the text around them */
rule(".enid-fact", "font-variant-numeric:tabular-nums");

/** The stylesheet for every primitive. It reads only the theme's custom properties. */
export const BASE_CSS = `${rules.join("\n")}\n`;

/** The whole stylesheet the site serves: the theme's properties, then the primitives' rules. */
export const stylesheet = (theme: Theme): string => themeCss(theme) + BASE_CSS;
