/**
 * Plain text from another site (T-23): no control, direction or invisible characters, so it cannot
 * disguise itself. It is still untrusted: this only says how it may be written.
 */
import { z } from "zod";

const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Noncharacter_Code_Point}\ufffc\ufffd]/u;
const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");

/** Whether a text is on one line with nothing hidden in it. */
export const isPlain = (text: string): boolean => !HIDDEN.test(text);

/** One line of plain text, from 1 to `max` characters. */
export const words = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim() === s && !HIDDEN.test(s), "Send plain text on one line, with no control or invisible characters.");

/** Plain text on one or more lines, from 1 to `max` characters. */
export const lines = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim() === s && !HIDDEN.test(s.replace(/\n/g, "")), "Send plain text, with no control or invisible characters.");

/** This site's own words as another site accepts them: one line, no hidden characters, cut to length. */
export function plainWords(text: string, max: number): string {
  return cut(text.replace(/\s+/g, " "), max);
}
/** The same for text on several lines. */
export const plainLines = (text: string, max: number): string =>
  cut(text.replace(/\r\n?/g, "\n").replace(/[^\S\n]+/g, " "), max, (c) => c === "\n");

function cut(text: string, max: number, keep: (c: string) => boolean = () => false): string {
  let out = "";
  for (const c of text.trim()) {
    if (!keep(c) && c.replace(HIDDEN_ALL, "") === "") continue;
    if (out.length + c.length > max) break;
    out += c;
  }
  return out.trim();
}
