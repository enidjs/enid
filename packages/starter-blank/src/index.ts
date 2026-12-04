/**
 * The blank starter (Enid Cloud v1): the smallest site that is still a real starting point. One
 * page at "/" with a heading and a short text, and the theme, with every token set to the
 * default so each one is there to change. No business, no forms, no claims: nothing to replace
 * before going live, only things to add.
 *
 * blankGraph() is a seed graph for createEnidApp's initialGraph, published once, on a new
 * project's first start, in place of the welcome page:
 *
 *   createEnidApp({ initialGraph: () => blankGraph() })
 *
 * create-enid-app my-site --template blank writes an app that does this. A hosted site can start
 * from it the same way.
 */
import { DEFAULT_THEME, THEME_NODE_ID, type Id, type JsonObject, type NodeType } from "@enidjs/core";

export type SeedGraph = Record<Id, { type: NodeType; data: JsonObject }>;

/** The home page's words. Plain text: change them with a change set like any other prop. */
export const BLANK_HOME = {
  title: "Home",
  description: "A new site, ready for its first page of content.",
  heading: "A fresh start",
  text: "This page is yours to change. Replace these words, add pages, and choose your colours and fonts.",
} as const;

/** A new copy of the blank starter's graph each time, so a caller may change it freely. */
export function blankGraph(): SeedGraph {
  const { title, description, heading, text } = BLANK_HOME;
  return {
    [THEME_NODE_ID]: { type: "theme", data: { tokens: JSON.parse(JSON.stringify(DEFAULT_THEME)) as JsonObject } },
    home: {
      type: "page",
      data: {
        title,
        description,
        seo: { title, description },
        slots: {
          main: [
            {
              id: "intro",
              component: "box@1",
              props: { as: "section", padding: "xl", width: "narrow" },
              slots: {
                children: [
                  {
                    id: "intro-stack",
                    component: "stack@1",
                    props: { gap: "md" },
                    slots: {
                      children: [
                        { id: "heading", component: "text@1", props: { text: heading, as: "h1", size: "2xl", weight: "bold" } },
                        { id: "text", component: "text@1", props: { text } },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      } as unknown as JsonObject,
    },
    "route:/": { type: "route", data: { page: "home" } },
  };
}
