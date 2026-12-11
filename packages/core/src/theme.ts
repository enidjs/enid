/**
 * Theme tokens (BUILD_PLAN M3-1; SPEC §4, §6 rung 2; threat T-05).
 *
 * A site has one theme: the `theme` node with id "theme". Its data is { tokens }, a partial set
 * of design tokens laid over DEFAULT_THEME. Every token is a closed type (a six-digit hex colour,
 * an enum, or a bounded whole number), so a theme can only ever become CSS custom property
 * values from a fixed list: no free text reaches a stylesheet, and no token can name a URL, a
 * font file, or a selector.
 *
 * Fonts are installed system stacks (FONT_STACKS) or fonts that ship inside Enid (BUNDLED_FONTS):
 * open-licensed woff2 files the site serves from its own origin, so a theme never makes a page
 * fetch anything from another host and the Content-Security-Policy stays font-src 'self'. A
 * theme names a font by its key; the files and their @font-face rules are fixed by Enid.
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

/** Font stacks of installed system fonts: nothing is fetched for them. */
export const FONT_STACKS = {
  sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  serif: 'Charter, "Bitstream Charter", "Sitka Text", Cambria, Georgia, serif',
  mono: 'ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
  rounded: 'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", Quicksand, Comfortaa, Manjari, system-ui, sans-serif',
  humanist: 'Seravek, "Gill Sans Nova", Ubuntu, Calibri, "DejaVu Sans", source-sans-pro, sans-serif',
} as const;
/** One woff2 file of a bundled font: its file name under /_enid/fonts/ and the @font-face ranges it covers. */
export interface BundledFontFace {
  /** Lowercase letters, digits, dashes, and dots, ending in .woff2. */
  readonly file: string;
  /** A weight ("400") or, for a variable font, a range ("100 900"). */
  readonly weight: string;
  /** For a variable font with a width axis, a range ("62.5% 100%"). */
  readonly stretch?: string;
}

/** A font that ships inside Enid: its CSS family name, the system stack behind it, and its files. */
export interface BundledFont {
  readonly family: string;
  /** The system stack used while the font loads and for characters its files do not cover. */
  readonly fallback: keyof typeof FONT_STACKS;
  readonly faces: readonly BundledFontFace[];
  /**
   * For a display face, the smallest size in px it is set at: its hairlines vanish below it on
   * screens that do not darken thin strokes (Chrome on Linux and Android). A heading the theme sets
   * smaller takes the body font instead (@enidjs/react themeCss).
   */
  readonly minSize?: number;
  /** Where the files come from and their licence, for the docs. */
  readonly source: string;
}

/**
 * Fonts that ship inside Enid (SIL Open Font License 1.1), subset to Latin. The files and their
 * licences are in @enidjs/react (fonts/); the site serves them at /_enid/fonts/<file>.
 */
export const BUNDLED_FONTS = {
  "open-runde": {
    family: "Open Runde",
    fallback: "rounded",
    faces: [
      { file: "open-runde-400.woff2", weight: "400" },
      { file: "open-runde-500.woff2", weight: "500" },
      { file: "open-runde-600.woff2", weight: "600" },
      { file: "open-runde-700.woff2", weight: "700" },
    ],
    source: "Open Runde 1.0.1 by Laurids Kern, a rounded Inter (github.com/lauridskern/open-runde), SIL OFL 1.1",
  },
  "noto-serif-display": {
    family: "Noto Serif Display",
    fallback: "serif",
    faces: [{ file: "noto-serif-display.woff2", weight: "100 900", stretch: "62.5% 100%" }],
    // At 24px and below, Chrome on Linux loses the hairlines of E, F, A and w at every weight.
    minSize: 28,
    source: "Noto Serif Display, variable in weight and width, by the Noto Project Authors (github.com/google/fonts), SIL OFL 1.1",
  },
} as const satisfies Record<string, BundledFont>;

/** Every value tokens.font.body and tokens.font.heading accept. */
export type FontName = keyof typeof FONT_STACKS | keyof typeof BUNDLED_FONTS;
export const FONT_NAMES = [...Object.keys(FONT_STACKS), ...Object.keys(BUNDLED_FONTS)] as [FontName, ...FontName[]];
const FontStack = z.enum(FONT_NAMES);

/** The CSS font-family value for a font name, or undefined for a name that is not one. */
export function fontFamily(name: string): string | undefined {
  if (Object.hasOwn(FONT_STACKS, name)) return FONT_STACKS[name as keyof typeof FONT_STACKS];
  if (!Object.hasOwn(BUNDLED_FONTS, name)) return undefined;
  const font = BUNDLED_FONTS[name as keyof typeof BUNDLED_FONTS];
  return `"${font.family}", ${FONT_STACKS[font.fallback]}`;
}

/** Corner radii. A theme sets one for cards and boxes (radius) and, if it differs, one for buttons. */
export const RADII = ["none", "sm", "md", "lg", "xl", "full"] as const;
export type Radius = (typeof RADII)[number];
const RadiusToken = z.enum(RADII);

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
    /** Corners of boxes with a border or rounded, images, fields, and (unless radiusButton is set) buttons. */
    radius: RadiusToken,
    /** Corners of buttons. Without it, buttons use radius. */
    radiusButton: RadiusToken,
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
  font: { body: FontName; heading: FontName };
  type: { base: number; scale: "1.125" | "1.2" | "1.25" | "1.333" };
  space: { unit: number };
  radius: Radius;
  radiusButton: Radius;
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
  radiusButton: "md",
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
    // A theme from before radiusButton keeps its buttons as they were: on the one radius.
    radiusButton: t.radiusButton ?? t.radius ?? DEFAULT_THEME.radiusButton,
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
          ? `has ${issue.keys.map((k) => `"${k}"`).join(", ")}, which is not a token. Tokens: tokens.color.*, tokens.font.body|heading, tokens.type.base|scale, tokens.space.unit, tokens.radius, tokens.radiusButton, tokens.contentWidth.`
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
