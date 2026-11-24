/**
 * The marketing starter's components (BUILD_PLAN M3-14; SPEC §15), as composites: trees of
 * primitives stored as `component` nodes, so an agent reads, copies, and changes them like any
 * other content, with no build.
 *
 * Sections that repeat items (services, steps, FAQ, pricing, badges, states, testimonials) are a
 * section composite with an `items` outlet, filled on the page with item composites (or with
 * link@1 and testimonial@1): each item is its own instance with a stable id, so one item changes
 * without rewriting the section. The video section's outlet takes embed@1 on the page, so its
 * provider is checked against the site's embeds there.
 */
import type { Id, JsonObject } from "@enidjs/core";

type Node = { id: string; component: string; props: JsonObject; slots?: Record<string, Node[]> };
const n = (id: string, component: string, props: JsonObject = {}, children?: Node[]): Node =>
  children ? { id, component, props, slots: { children } } : { id, component, props };
const bind = (prop: string) => ({ $prop: prop });
const outlet = (id: string, slot = "items"): Node => ({ id, component: "outlet@1", props: { slot } });
const text = (max: number, extra: JsonObject = {}) => ({ type: "text", max, ...extra });

/** Icons a service or badge may show: built-in icons that read as trades and trust. */
export const STARTER_ICONS = [
  "check",
  "clock",
  "calendar",
  "heart",
  "info",
  "mail",
  "map-pin",
  "phone",
  "shield-check",
  "star",
  "user",
  "search",
] as const;
const icons = { type: "enum", options: [...STARTER_ICONS] };

function composite(name: string, description: string, props: JsonObject, root: Node[], accepts?: string[]) {
  return {
    type: "component" as const,
    data: {
      name: `marketing.${name}`,
      version: 1,
      description,
      props,
      ...(accepts ? { accepts } : {}),
      slots: { root },
    } as unknown as JsonObject,
  };
}

/** A section heading with an optional line under it. */
const heading = (headingProp: string, introProp?: string): Node[] => [
  n("heading", "text@1", { text: bind(headingProp), as: "h2", size: "xl", weight: "bold" }),
  ...(introProp ? [n("intro", "text@1", { text: bind(introProp), tone: "muted" })] : []),
];
const section = (id: string, children: Node[], extra: JsonObject = {}) =>
  n(id, "box@1", { as: "section", padding: "xl", width: "content", ...extra }, [n(`${id}-stack`, "stack@1", { gap: "lg" }, children)]);

export const STARTER_COMPONENTS: Readonly<Record<Id, { type: "component"; data: JsonObject }>> = {
  "component:marketing.hero": composite(
    "hero",
    "The top of a page: a headline, a line under it, an image, and two calls to action.",
    {
      headline: text(120),
      subhead: text(300),
      image: { type: "image" },
      imageAlt: text(200),
      primaryLabel: text(40),
      primaryHref: { type: "url" },
      secondaryLabel: text(40),
      secondaryHref: { type: "url" },
    },
    [
      n("hero", "box@1", { as: "section", padding: "xl", background: "surface" }, [
        n("hero-grid", "grid@1", { columns: 1, columnsMd: 2, gap: "lg", align: "center" }, [
          n("hero-copy", "stack@1", { gap: "md" }, [
            n("headline", "text@1", { text: bind("headline"), as: "h1", size: "2xl", weight: "bold" }),
            n("subhead", "text@1", { text: bind("subhead"), size: "lg", tone: "muted" }),
            n("actions", "stack@1", { direction: "horizontal", gap: "sm", wrap: true }, [
              n("primary", "button@1", { label: bind("primaryLabel"), href: bind("primaryHref"), variant: "primary", size: "lg" }),
              n("secondary", "button@1", { label: bind("secondaryLabel"), href: bind("secondaryHref"), variant: "secondary", size: "lg" }),
            ]),
          ]),
          n("picture", "image@1", { src: bind("image"), alt: bind("imageAlt"), fit: "cover", loading: "eager" }),
        ]),
      ]),
    ],
  ),

  "component:marketing.services": composite(
    "services",
    "A section of services: a heading, a line under it, and marketing.service items.",
    { heading: text(80), intro: text(300) },
    [
      section("services", [
        ...heading("heading", "intro"),
        n("grid", "grid@1", { columns: 1, columnsMd: 3, gap: "md" }, [outlet("items")]),
      ]),
    ],
    ["items"],
  ),
  "component:marketing.service": composite(
    "service",
    "One service: an icon, a title, a line, and a link to its page.",
    { title: text(80), text: text(300), icon: icons, href: { type: "url" }, linkLabel: text(40, { default: "Learn more" }) },
    [
      n("card", "box@1", { as: "article", padding: "lg", background: "surface", border: true }, [
        n("card-stack", "stack@1", { gap: "sm" }, [
          n("icon", "icon@1", { name: bind("icon"), tone: "accent", size: "lg" }),
          n("title", "text@1", { text: bind("title"), as: "h3", size: "lg", weight: "bold" }),
          n("text", "text@1", { text: bind("text"), tone: "muted" }),
          n("more", "link@1", { href: bind("href"), text: bind("linkLabel") }),
        ]),
      ]),
    ],
  ),

  "component:marketing.steps": composite(
    "steps",
    "How it works: a heading and marketing.step items, in order.",
    { heading: text(80) },
    [section("steps", [...heading("heading"), n("grid", "grid@1", { columns: 1, columnsMd: 3, gap: "lg" }, [outlet("items")])])],
    ["items"],
  ),
  "component:marketing.step": composite(
    "step",
    "One step: its number, a title, and a line.",
    { number: text(3), title: text(80), text: text(300) },
    [
      n("step", "stack@1", { gap: "sm" }, [
        n("number", "text@1", { text: bind("number"), size: "2xl", weight: "bold" }),
        n("title", "text@1", { text: bind("title"), as: "h3", size: "lg", weight: "bold" }),
        n("text", "text@1", { text: bind("text"), tone: "muted" }),
      ]),
    ],
  ),

  "component:marketing.faq": composite(
    "faq",
    "Questions and answers: a heading and marketing.faq-item items.",
    { heading: text(80) },
    [section("faq", [...heading("heading"), n("list", "stack@1", { gap: "md" }, [outlet("items")])], { width: "narrow" })],
    ["items"],
  ),
  "component:marketing.faq-item": composite(
    "faq-item",
    "One question and its answer.",
    { question: text(200), answer: { type: "richtext" } },
    [
      n("item", "box@1", { padding: "md", border: true }, [
        n("item-stack", "stack@1", { gap: "xs" }, [
          n("question", "text@1", { text: bind("question"), as: "h3", size: "lg", weight: "bold" }),
          n("answer", "richtext@1", { doc: bind("answer") }),
        ]),
      ]),
    ],
  ),

  "component:marketing.cta": composite(
    "cta",
    "A call to action: a heading, a line, and one button, on a band of colour.",
    {
      heading: text(120),
      text: text(300),
      label: text(40),
      href: { type: "url" },
      tone: { type: "enum", options: ["accent", "surface", "muted"] },
    },
    [
      n("band", "box@1", { as: "section", padding: "xl", background: bind("tone") }, [
        n("band-stack", "stack@1", { gap: "md", align: "center" }, [
          n("heading", "text@1", { text: bind("heading"), as: "h2", size: "xl", weight: "bold", align: "center" }),
          n("text", "text@1", { text: bind("text"), align: "center" }),
          n("go", "button@1", { label: bind("label"), href: bind("href"), variant: "primary", size: "lg" }),
        ]),
      ]),
    ],
  ),

  "component:marketing.pricing": composite(
    "pricing",
    "Prices: a heading, a line under it, and marketing.price items.",
    { heading: text(80), intro: text(300) },
    [section("pricing", [...heading("heading", "intro"), n("grid", "grid@1", { columns: 1, columnsMd: 3, gap: "md" }, [outlet("items")])])],
    ["items"],
  ),
  "component:marketing.price": composite(
    "price",
    'One price: a name, the price as written (such as "$89"), what it is per, what is included, and a button. tone "accent" marks the one to pick.',
    {
      name: text(60),
      price: text(20),
      period: text(30),
      features: { type: "richtext" },
      label: text(40),
      href: { type: "url" },
      tone: { type: "enum", options: ["surface", "accent"], default: "surface" },
    },
    [
      n("card", "box@1", { as: "article", padding: "lg", background: bind("tone"), border: true }, [
        n("card-stack", "stack@1", { gap: "sm" }, [
          n("name", "text@1", { text: bind("name"), as: "h3", size: "lg", weight: "bold" }),
          n("amount", "stack@1", { direction: "horizontal", gap: "xs", align: "end" }, [
            n("price", "text@1", { text: bind("price"), size: "2xl", weight: "bold" }),
            n("period", "text@1", { text: bind("period"), tone: "muted" }),
          ]),
          n("features", "richtext@1", { doc: bind("features") }),
          n("go", "button@1", { label: bind("label"), href: bind("href"), variant: "primary" }),
        ]),
      ]),
    ],
  ),

  "component:marketing.badges": composite(
    "badges",
    "A row of trust badges: marketing.badge items.",
    {},
    [
      n("badges", "box@1", { as: "section", padding: "md", width: "content" }, [
        n("row", "stack@1", { direction: "horizontal", gap: "lg", justify: "center", wrap: true }, [outlet("items")]),
      ]),
    ],
    ["items"],
  ),
  "component:marketing.badge": composite(
    "badge",
    "One trust badge: an icon and a short line, such as Licensed and insured.",
    { icon: icons, label: text(60) },
    [
      n("badge", "stack@1", { direction: "horizontal", gap: "xs", align: "center" }, [
        n("icon", "icon@1", { name: bind("icon"), tone: "accent" }),
        n("label", "text@1", { text: bind("label"), weight: "medium" }),
      ]),
    ],
  ),

  "component:marketing.states": composite(
    "states",
    "Where we work: a heading, a line, and link@1 items to each state's page.",
    { heading: text(80), intro: text(300) },
    [section("states", [...heading("heading", "intro"), n("grid", "grid@1", { columns: 2, columnsMd: 4, gap: "sm" }, [outlet("items")])])],
    ["items"],
  ),

  "component:marketing.video": composite(
    "video",
    "A video: a heading, an embed@1 placed in its video slot, and a caption.",
    { heading: text(80), caption: text(300) },
    [
      section("video", [
        ...heading("heading"),
        outlet("video-slot", "video"),
        n("caption", "text@1", { text: bind("caption"), size: "sm", tone: "muted" }),
      ]),
    ],
    ["video"],
  ),

  "component:marketing.testimonials": composite(
    "testimonials",
    "What customers say: a heading and testimonial@1 items, each citing a real customer's record.",
    { heading: text(80) },
    [section("testimonials", [...heading("heading"), n("grid", "grid@1", { columns: 1, columnsMd: 2, gap: "md" }, [outlet("items")])])],
    ["items"],
  ),

  "component:marketing.footer": composite(
    "footer",
    "The foot of every page: the business, how to reach it, and a links slot.",
    { name: text(80), address: text(200), phone: text(40), email: text(120) },
    [
      n("footer", "box@1", { as: "footer", padding: "xl", background: "muted" }, [
        n("footer-grid", "grid@1", { columns: 1, columnsMd: 3, gap: "lg" }, [
          n("who", "stack@1", { gap: "xs" }, [
            n("name", "text@1", { text: bind("name"), weight: "bold" }),
            n("address", "text@1", { text: bind("address"), size: "sm", tone: "muted" }),
          ]),
          n("reach", "stack@1", { gap: "xs" }, [
            n("phone", "text@1", { text: bind("phone") }),
            n("email", "text@1", { text: bind("email") }),
          ]),
          n("links", "stack@1", { gap: "xs" }, [outlet("links-slot", "links")]),
        ]),
      ]),
    ],
    ["links"],
  ),
};
