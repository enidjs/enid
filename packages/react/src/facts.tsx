/**
 * Facts on pages (BUILD_PLAN M3-5): the fact@1 primitive.
 *
 * fact@1 shows one approved fact, by key: { "fact": "apr.min" }. The host looks the key up in
 * the version and renders the statement as text with renderFact. A statement that is not
 * approved never reaches the page: without a host, or for a key the version does not have
 * approved, it renders nothing. (Publishing such a page is refused before this point.)
 */
import { createElement, type ReactNode } from "react";
import { z } from "zod";
import { defineComponent, FactKey } from "@enidjs/core";

/** fact@1: an approved fact's statement, by key, rendered by the host. */
export const fact = defineComponent({
  id: "fact",
  version: 1,
  props: z.object({
    /** The key of a fact node in this version. */
    fact: FactKey,
    /** A paragraph, or text within a line. Default p. */
    as: z.enum(["p", "span"]).default("p"),
  }),
  render: () => null,
});

/** A fact's statement, as text. */
export function renderFact(statement: string, as: "p" | "span" = "p"): ReactNode {
  return createElement(as, { className: "enid-text enid-fact" }, statement);
}
