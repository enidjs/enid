/**
 * Search fixes (R2-1): the only changes an agent may put live with no person, once the site's owner
 * turned that on for it. A page's search title, description, or share-image alt text, an image's
 * alt text, and where an internal link points. Security-critical: a shorter list than classify()'s
 * low risk, which also covers a page's visible title and description, and captions.
 *
 * This only narrows. decide() still rules on every publish; nothing here allows one.
 */
import type { ChangeSetRecord } from "./changeset-store";
import type { Operation } from "./contracts";

const SEARCH_FIELDS: ReadonlySet<string> = new Set(["title", "description", "imageAlt"]);

const isSearchOp = (op: Operation): boolean =>
  op.op === "setField"
    ? op.path.length === 2 && op.path[0] === "seo" && typeof op.path[1] === "string" && SEARCH_FIELDS.has(op.path[1])
    : op.op === "setProp" && (op.prop === "alt" || op.prop === "href");

/** Whether a change is search fixes and nothing else. classify() has checked the page, the value, and that a link stays on this site. */
export const isSearchFix = (cs: Pick<ChangeSetRecord, "ops" | "classification">): boolean =>
  cs.classification.lowRisk === true && cs.ops.length > 0 && cs.ops.every(isSearchOp);

/**
 * A search fix that goes live by itself in its turn: an agent's, allowed by decide() when it was
 * proposed, and that no person has decided on.
 */
export const publishesItself = (cs: Pick<ChangeSetRecord, "ops" | "classification" | "status" | "actor" | "decidedBy">): boolean =>
  cs.status === "approved" && cs.actor.type === "agent" && cs.decidedBy === null && isSearchFix(cs);

/** The words a search fix writes. A link's address is not words. */
export const wordsOf = (ops: readonly Operation[]): string[] =>
  ops.flatMap((op) =>
    (op.op === "setField" || (op.op === "setProp" && op.prop !== "href")) && typeof op.value === "string" ? [op.value] : [],
  );

const numbersIn = (text: string): string[] =>
  (text.normalize("NFKC").match(/\p{N}[\p{N}.,:]*/gu) ?? []).map((n) => n.replace(/[.,:]+$/, ""));

/**
 * Numbers in the new words that the page does not show: a price, a date, a count. Compared as
 * written, so "1,200" is not "1200": a number that only looks new waits for a person, never the
 * other way round.
 */
export function newNumbers(words: readonly string[], shown: readonly string[]): string[] {
  const known = new Set(shown.flatMap(numbersIn));
  return [...new Set(words.flatMap(numbersIn))].filter((n) => !known.has(n));
}
