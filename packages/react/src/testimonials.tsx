/**
 * Testimonials on pages (BUILD_PLAN M3-14): the testimonial@1 primitive.
 *
 * testimonial@1 shows one approved testimonial, by node id: { "testimonial": "testimonial:maria" }.
 * The words are not in the graph: the host reads the node's record when the page renders and
 * shows it with renderTestimonial, as text, only while the record exists and its consent lets the
 * site publish it. Without a host, or when the record is gone, it renders nothing.
 */
import { createElement, type ReactNode } from "react";
import { z } from "zod";
import { defineComponent, Id } from "@enidjs/core";

/** testimonial@1: an approved testimonial, by node id, rendered by the host from its record. */
export const testimonial = defineComponent({
  id: "testimonial",
  version: 1,
  props: z.object({
    /** The id of a testimonial node in this version. */
    testimonial: Id,
  }),
  render: () => null,
});

/** A testimonial's words: the quote, then the name the person chose and where they are. */
export function renderTestimonial(t: { quote: string; displayName: string; location?: string }): ReactNode {
  return createElement(
    "figure",
    { className: "enid-testimonial" },
    createElement("blockquote", { className: "enid-testimonial-quote" }, createElement("p", { className: "enid-text" }, t.quote)),
    createElement("figcaption", { className: "enid-testimonial-name" }, t.location ? `${t.displayName}, ${t.location}` : t.displayName),
  );
}
