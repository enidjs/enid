/**
 * Theme tokens (BUILD_PLAN M3-1; SPEC §4, §6 rung 2; threat T-05).
 *
 * A site has one theme: the `theme` node with id "theme". Its data is { tokens }, a partial set
 * of design tokens laid over DEFAULT_THEME. Every token is a closed type (a six-digit hex colour,
 * an enum, or a bounded whole number), so a theme can only ever become CSS custom property
 * values from a fixed list: no free text reaches a stylesheet, and no token can name a URL, a
 * font file, or a selector.
 *
 * validateTheme is the theme's part of change-set validation: the schema (structural) and text
 * contrast (quality, WCAG 2 AA: 4.5:1 for body text). A theme that makes text unreadable is
 * refused, with the ratio and what to change.
 */
import { z } from "zod";
import type { Finding } from "./contracts";

/** The only theme node a site reads. */
export const THEME_NODE_ID = "theme";

const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a six-digit hex colour like #1a73e8.");

/** Font stacks of installed system fonts. No web fonts: nothing is fetched for a theme. */
export const FONT_STACKS = {
  sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  serif: 'Charter, "Bitstream Charter", "Sitka Text", Cambria, Georgia, serif',
  mono: 'ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
  rounded: 'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", Quicksand, Comfortaa, Manjari, system-ui, sans-serif',
  humanist: 'Seravek, "Gill Sans Nova", Ubuntu, Calibri, "DejaVu Sans", source-sans-pro, sans-serif',
} as const;
const FontStack = z.enum(Object.keys(FONT_STACKS) as [keyof typeof FONT_STACKS, ...(keyof typeof FONT_STACKS)[]]);

const ColorTokens = z
  .object({
    /** The page. */
    background: Hex,
    /** Raised areas: cards, boxes with background "surface". */
    surface: Hex,
    /** Quiet areas: boxes with background "muted". */
    muted: Hex,
    text: Hex,
    /** Secondary text. */
    textMuted: Hex,
    /** Primary buttons, links, boxes with background "accent". */
    accent: Hex,
    /** Text on the accent colour. */
    accentText: Hex,
    border: Hex,
    /** Error messages and invalid fields (M3-2). */
    danger: Hex,
  })
  .strict();

const TokenSchema = z
  .object({
    color: ColorTokens.partial(),
    font: z.object({ body: FontStack, heading: FontStack }).strict().partial(),
    type: z
      .object({
        /** Body text size in pixels. */
        base: z.number().int().min(14).max(20),
        /** Ratio between heading sizes. */
        scale: z.enum(["1.125", "1.2", "1.25", "1.333"]),
      })
      .strict()
      .partial(),
    /** The spacing unit in pixels; the xs..xl spaces are multiples of it. */
    space: z
      .object({ unit: z.number().int().min(2).max(8) })
      .strict()
      .partial(),
    radius: z.enum(["none", "sm", "md", "lg", "full"]),
    /** The widest a page's content grows, in pixels. */
    contentWidth: z.number().int().min(640).max(1600),
  })
  .strict()
  .partial();

/** The data of the theme node. */
export const ThemeData = z.object({ tokens: TokenSchema }).strict();
export type ThemeData = z.infer<typeof ThemeData>;

/** Every token, resolved. */
export interface Theme {
  color: z.infer<typeof ColorTokens>;
  font: { body: keyof typeof FONT_STACKS; heading: keyof typeof FONT_STACKS };
  type: { base: number; scale: "1.125" | "1.2" | "1.25" | "1.333" };
  space: { unit: number };
  radius: "none" | "sm" | "md" | "lg" | "full";
  contentWidth: number;
}

/** The theme a site has before it sets any token. Its colours pass the contrast check. */
export const DEFAULT_THEME: Readonly<Theme> = Object.freeze<Theme>({
  color: {
    background: "#ffffff",
    surface: "#f7f7f8",
    muted: "#eef0f3",
    text: "#16181d",
    textMuted: "#555b66",
    accent: "#1d4ed8",
    accentText: "#ffffff",
    border: "#d9dce1",
    danger: "#b42318",
  },
  font: { body: "sans", heading: "sans" },
  type: { base: 16, scale: "1.25" },
  space: { unit: 4 },
  radius: "md",
  contentWidth: 1120,
});

/** The theme's tokens laid over the defaults. Invalid data resolves to the defaults. */
export function resolveTheme(data: unknown): Theme {
  const parsed = ThemeData.safeParse(data);
  const t = parsed.success ? parsed.data.tokens : {};
  return {
    color: { ...DEFAULT_THEME.color, ...t.color },
    font: { ...DEFAULT_THEME.font, ...t.font },
    type: { ...DEFAULT_THEME.type, ...t.type },
    space: { ...DEFAULT_THEME.space, ...t.space },
    radius: t.radius ?? DEFAULT_THEME.radius,
    contentWidth: t.contentWidth ?? DEFAULT_THEME.contentWidth,
  };
}

/** WCAG 2 relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG 2 contrast ratio between two #rrggbb colours, from 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Text and the background it sits on. Each pair needs 4.5:1 (WCAG 2 AA for body text). */
const CONTRAST_PAIRS: readonly [keyof Theme["color"], keyof Theme["color"]][] = [
  ["text", "background"],
  ["text", "surface"],
  ["text", "muted"],
  ["textMuted", "background"],
  ["accentText", "accent"],
  ["accent", "background"],
  ["danger", "background"],
];
export const MIN_CONTRAST = 4.5;

/** Findings for a theme node: its id, its schema, and text contrast. Empty when it is valid. */
export function validateTheme(nodeId: string, data: unknown): Finding[] {
  const findings: Finding[] = [];
  const error = (step: Finding["step"], code: string, message: string) => findings.push({ level: "error", step, code, message, nodeId });
  if (nodeId !== THEME_NODE_ID) {
    error(
      "structural",
      "theme.id",
      `A site has one theme, the node "${THEME_NODE_ID}". Put these tokens in "${THEME_NODE_ID}" instead of "${nodeId}".`,
    );
  }
  const parsed = ThemeData.safeParse(data);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 20)) {
      const at = issue.path.length ? issue.path.join(".") : "(theme)";
      const detail =
        issue.code === "unrecognized_keys"
          ? `has ${issue.keys.map((k) => `"${k}"`).join(", ")}, which is not a token. Tokens: tokens.color.*, tokens.font.body|heading, tokens.type.base|scale, tokens.space.unit, tokens.radius, tokens.contentWidth.`
          : issue.message;
      error("structural", "theme.invalid", `Theme ${at} ${detail}`);
    }
    return findings;
  }
  const theme = resolveTheme(parsed.data);
  for (const [fg, bg] of CONTRAST_PAIRS) {
    const ratio = contrastRatio(theme.color[fg], theme.color[bg]);
    if (ratio < MIN_CONTRAST) {
      error(
        "quality",
        "theme.contrast",
        `color.${fg} (${theme.color[fg]}) on color.${bg} (${theme.color[bg]}) has contrast ${ratio.toFixed(2)}:1; text needs at least ${MIN_CONTRAST}:1. Darken or lighten one of them.`,
      );
    }
  }
  return findings;
}
