/**
 * The test site. Storage is the in-memory store the service tests use, seeded with a published
 * version and a draft, so the browser test can edit, publish, and roll back through the real
 * handlers. One store per server process: Next.js may load this module once per route bundle, so
 * the store lives on globalThis.
 *
 * /xss/<n> pages carry every XSS corpus payload the platform accepts, in every prop of every
 * primitive and in rich text, for the in-browser run that counts script executions (A1.5).
 * v-drift references a component this host does not provide, for the drift checks (A2.6).
 * otherSite is a second project on the same storage, mounted at /other-enid, for the operator
 * token checks (A2.4): a token minted for one project is refused by the other.
 */
import { z } from "zod";
import {
  createRegistry,
  defineAction,
  graphFrom,
  type Graph,
  type Instance,
  type JsonObject,
  type Operation,
  type AuthAdapter,
  type PolicyContextProvider,
  type Role,
} from "@enidjs/core";
import {
  actionRunner,
  changeSetService,
  freezeService,
  graphService,
  formService,
  memoryIdempotencyStore,
  outboxWorker,
  executor,
  uploadService,
  recordsService,
  appRecordsService,
  appRecordActions,
  recordActionAccess,
  budgetService,
  apiMonitor,
  monitorService,
  seoScanner,
  reportService,
  weeklyReporter,
  frontDoor,
  ownerSignIn,
  ownerTokenAuth,
  sealedDrafts,
  staticKeys,
  readCookie,
  ROLE_CAPABILITIES,
  tokenScoped,
  tokenService,
  versionService,
  type KeyProvider,
} from "@enidjs/server";
import { compileTree, PRIMITIVES, type SitePolicy } from "@enidjs/react";
import { MemoryStore } from "../../../server/test/memory";
import { OTHER, STRINGS } from "../../../react/test/corpus";
import { createEnidSite, pageProbe } from "../../src/index";
// Components, actions, and agents from this app's convention folders (enid generate, M2-3).
import { actions as appActions, components as appComponents, provides } from "./enid.gen";

const PROJECT = "test-site";
const COMPONENTS = [...PRIMITIVES, ...appComponents];
const registry = createRegistry(COMPONENTS);
// Both video players are allowed, so the in-browser XSS run covers embed@1's props too (M3-14).
const sitePolicy: SitePolicy = { imageHosts: ["cdn.example.com"], redirectHosts: ["shop.example.com"], embeds: ["youtube", "vimeo"] };
const box = (id: string, component: string, props: JsonObject, children?: JsonObject[]) =>
  (children ? { id, component, props, slots: { children } } : { id, component, props }) as JsonObject;

const home = (headline: string) => ({
  type: "page" as const,
  data: {
    title: "Home",
    description: "The Enid test site",
    slots: {
      main: [
        box("hero", "box@1", { as: "section" }, [
          box("h", "text@1", { text: headline, as: "h1" }),
          box("img", "image@1", { src: "https://cdn.example.com/hero.jpg", alt: "Hero" }),
          box("go", "link@1", { href: "/pricing", text: "Pricing" }),
          box("badge", "test.badge@1", { label: "Built from components/" }),
        ]),
      ],
    },
  },
});
const pricing = {
  type: "page" as const,
  data: {
    title: "Pricing",
    slots: {
      main: [
        box("rt", "richtext@1", {
          doc: {
            type: "doc",
            content: [{ type: "paragraph", content: [{ type: "text", text: "<b>Plans</b>", marks: [{ type: "bold" }] }] }],
          },
        }),
      ],
    },
  },
};
const route = (page: string) => ({ type: "route" as const, data: { page } });

/** A composite (M3-1): a box with a heading bound to "title" and an outlet for the caller's children. */
const callout = {
  type: "component" as const,
  data: {
    name: "site.callout",
    version: 1,
    props: { title: { type: "text", max: 80 }, tone: { type: "enum", options: ["surface", "muted"], default: "muted" } },
    accepts: ["children"],
    slots: {
      root: [
        box("frame", "box@1", { background: { $prop: "tone" }, padding: "md" }, [
          box("heading", "text@1", { text: { $prop: "title" }, as: "h2" }),
          box("rest", "outlet@1", { slot: "children" }),
        ]),
      ],
    },
  },
};
/** Every primitive in its variants, for the visual baseline (M3-1). No images: nothing is fetched. */
const ICON_NAMES = [
  "arrow-left",
  "arrow-right",
  "calendar",
  "check",
  "chevron-down",
  "chevron-right",
  "circle-alert",
  "clock",
  "download",
  "external-link",
  "heart",
  "info",
  "mail",
  "map-pin",
  "menu",
  "minus",
  "phone",
  "plus",
  "quote",
  "search",
  "shield-check",
  "star",
  "user",
  "x",
];
const gallery = {
  type: "page" as const,
  data: {
    title: "Gallery",
    slots: {
      main: [
        box("g", "box@1", { as: "main", padding: "lg", width: "content" }, [
          box("g-stack", "stack@1", { gap: "lg" }, [
            box("g-h1", "text@1", { text: "Heading one", as: "h1" }),
            box("g-h2", "text@1", { text: "Heading two", as: "h2" }),
            box("g-h3", "text@1", { text: "Heading three", as: "h3" }),
            box("g-p", "text@1", { text: "Body text in the theme's body font, at its base size, with secondary text below." }),
            box("g-muted", "text@1", { text: "Secondary text, smaller.", tone: "muted", size: "sm" }),
            box("g-buttons", "stack@1", { direction: "horizontal", gap: "sm", wrap: true, align: "center" }, [
              box("g-b1", "button@1", { label: "Primary", variant: "primary" }),
              box("g-b2", "button@1", { label: "Secondary", variant: "secondary" }),
              box("g-b3", "button@1", { label: "Ghost", variant: "ghost" }),
              box("g-b4", "button@1", { label: "Small", size: "sm" }),
              box("g-b5", "button@1", { label: "Large", size: "lg", href: "/gallery" }),
              box("g-l", "link@1", { href: "/gallery", text: "A link" }),
            ]),
            box("g-grid", "grid@1", { columns: 1, columnsMd: 3, gap: "md" }, [
              box("g-c1", "box@1", { padding: "md", background: "surface", border: true }, [box("g-c1t", "text@1", { text: "Surface" })]),
              box("g-c2", "box@1", { padding: "md", background: "muted" }, [box("g-c2t", "text@1", { text: "Muted" })]),
              box("g-c3", "box@1", { padding: "md", background: "accent" }, [box("g-c3t", "text@1", { text: "Accent" })]),
            ]),
            box(
              "g-icons",
              "stack@1",
              { direction: "horizontal", gap: "sm", wrap: true },
              ICON_NAMES.map((name, i) =>
                box(`g-i${i}`, "icon@1", {
                  name,
                  tone: i % 3 === 0 ? "accent" : i % 3 === 1 ? "muted" : "default",
                  size: i % 2 ? "md" : "lg",
                }),
              ),
            ),
            box("g-form", "stack@1", { gap: "md" }, [
              box("g-f1", "input@1", { name: "name", label: "Your name", required: true, autocomplete: "name" }),
              box("g-f2", "input@1", {
                name: "email",
                label: "Email",
                type: "email",
                help: "We reply within a day.",
                placeholder: "you@example.com",
              }),
              box("g-f3", "input@1", { name: "message", label: "Message", type: "textarea", rows: 3 }),
            ]),
            box("g-rt", "richtext@1", {
              doc: {
                type: "doc",
                content: [
                  { type: "heading", level: 2, content: [{ type: "text", text: "Rich text" }] },
                  {
                    type: "paragraph",
                    content: [
                      { type: "text", text: "With " },
                      { type: "text", text: "bold", marks: [{ type: "bold" }] },
                      { type: "text", text: ", " },
                      { type: "text", text: "code", marks: [{ type: "code" }] },
                      { type: "text", text: ", and a " },
                      { type: "text", text: "link", marks: [{ type: "link", href: "/gallery" }] },
                      { type: "text", text: "." },
                    ],
                  },
                  {
                    type: "list",
                    ordered: false,
                    items: [
                      { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "One" }] }] },
                      { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Two" }] }] },
                    ],
                  },
                  { type: "quote", content: [{ type: "paragraph", content: [{ type: "text", text: "A quotation." }] }] },
                ],
              },
            }),
            box("g-callout", "site.callout@1", { title: "A composite" }, [
              box("g-ct", "text@1", { text: "Its children come from the page." }),
            ]),
          ]),
        ]),
      ],
    },
  },
};
const DARK = {
  tokens: {
    color: {
      background: "#0b0d12",
      surface: "#151922",
      muted: "#1d2230",
      text: "#f3f4f6",
      textMuted: "#a7adba",
      accent: "#60a5fa",
      accentText: "#0b0d12",
      border: "#2a3140",
      danger: "#f97066",
    },
    font: { heading: "serif" },
    radius: "lg",
  },
};

/**
 * The marketing layout (display text, eyebrows, pills, a bento grid with spans, disclosures, a
 * menu per screen size) under a theme with both bundled fonts and split radii: its own visual
 * baseline, so the gallery's baselines show that themes from before these tokens look the same.
 */
const nav = (prefix: string) =>
  ["Features", "Pricing", "FAQ"].map((label, i) =>
    box(`${prefix}-${i}`, "link@1", { href: `/marketing#${label.toLowerCase()}`, text: label }),
  );
const card = (id: string, title: string, line: string, extra: JsonObject = {}) =>
  box(id, "box@1", { as: "article", padding: "lg", background: "surface", rounded: true, ...extra }, [
    box(`${id}-s`, "stack@1", { gap: "sm" }, [
      box(`${id}-t`, "text@1", { text: title, as: "h3", size: "lg" }),
      box(`${id}-l`, "text@1", { text: line, tone: "muted" }),
    ]),
  ]);
const marketing = {
  type: "page" as const,
  data: {
    title: "Marketing layout",
    slots: {
      header: [
        box("m-head", "box@1", { as: "header", padding: "md", width: "content" }, [
          box("m-head-row", "stack@1", { direction: "horizontal", justify: "between", align: "center" }, [
            box("m-brand", "text@1", { text: "Harbor & Pine", as: "strong", size: "lg" }),
            box("m-nav-desktop", "box@1", { as: "nav", showOn: "desktop" }, [
              box("m-nav-d", "stack@1", { direction: "horizontal", gap: "lg", align: "center" }, [
                ...nav("m-nd"),
                box("m-nav-go", "button@1", { label: "Get started", href: "/marketing", size: "sm" }),
              ]),
            ]),
            box("m-nav-mobile", "box@1", { as: "nav", showOn: "mobile" }, [
              box("m-menu", "disclosure@1", { summary: "Menu", variant: "plain" }, [box("m-nav-m", "stack@1", { gap: "sm" }, nav("m-nm"))]),
            ]),
          ]),
        ]),
      ],
      main: [
        box("m-hero", "box@1", { as: "section", padding: "xl", width: "content" }, [
          box("m-hero-s", "stack@1", { gap: "md", align: "center" }, [
            box("m-eyebrow", "text@1", { text: "Websites for local businesses", variant: "eyebrow", align: "center" }),
            box("m-h1", "text@1", {
              text: "A website that keeps itself current",
              as: "h1",
              size: "display",
              weight: "regular",
              align: "center",
            }),
            box("m-lede", "text@1", {
              text: "Pages, forms, and answers in one place, changed in plain words.",
              tone: "muted",
              size: "lg",
              align: "center",
            }),
            box("m-ctas", "stack@1", { direction: "horizontal", gap: "sm", justify: "center", wrap: true }, [
              box("m-go", "button@1", { label: "Start free", href: "/marketing", size: "lg" }),
              box("m-tour", "button@1", { label: "See how", href: "/marketing", variant: "secondary", size: "lg" }),
            ]),
            box("m-pills", "stack@1", { direction: "horizontal", gap: "xs", justify: "center", wrap: true }, [
              ...["Forms", "Booking", "Price lists", "Reviews", "Search ready", "Your own domain"].map((label, i) =>
                box(`m-pill-${i}`, "text@1", { text: label, as: "span", variant: "pill" }),
              ),
            ]),
          ]),
        ]),
        box("m-features", "box@1", { as: "section", padding: "xl", width: "content" }, [
          box("m-features-s", "stack@1", { gap: "lg" }, [
            box("m-features-e", "text@1", { text: "Features", variant: "eyebrow" }),
            box("m-features-h", "text@1", { text: "Everything a small site needs", as: "h2", size: "2xl", weight: "regular" }),
            box("m-bento", "grid@1", { columns: 1, columnsMd: 2, columnsLg: 3, gap: "md" }, [
              card("m-c1", "Edit by asking", "Say what should change and review it before it goes live.", { spanMd: 2, spanLg: 2 }),
              card("m-c2", "Forms that land", "Leads arrive in one list."),
              card("m-c3", "Fast pages", "Served from the site's own host."),
              card("m-c4", "Roll back", "Every edition is kept."),
              card("m-c5", "A span too wide", "Spans 12, capped at the grid's columns.", { span: 12, spanMd: 12, spanLg: 1 }),
            ]),
          ]),
        ]),
        box("m-faq", "box@1", { as: "section", padding: "xl", width: "narrow" }, [
          box("m-faq-s", "stack@1", { gap: "sm" }, [
            box("m-faq-e", "text@1", { text: "FAQ", variant: "eyebrow" }),
            box("m-faq-h", "text@1", { text: "Questions", as: "h2", size: "2xl", weight: "regular" }),
            box("m-q1", "disclosure@1", { summary: "Can I use my own domain?", variant: "card", open: true }, [
              box("m-a1", "text@1", { text: "Yes. Point it at the site and the certificate follows." }),
            ]),
            box("m-q2", "disclosure@1", { summary: "Is there a contract?", variant: "card" }, [box("m-a2", "text@1", { text: "No." })]),
            box("m-q3", "disclosure@1", { summary: "Does it work on phones?" }, [box("m-a3", "text@1", { text: "Yes." })]),
            box("m-q4", "disclosure@1", { summary: "Who owns the content?" }, [box("m-a4", "text@1", { text: "You do." })]),
          ]),
        ]),
      ],
    },
  },
};
const MARKETING_THEME = {
  tokens: {
    color: {
      background: "#fbfaf7",
      surface: "#f2efe8",
      muted: "#e9e5dc",
      text: "#1d1b18",
      textMuted: "#5b5750",
      accent: "#1d1b18",
      accentText: "#fbfaf7",
      border: "#ddd8cd",
    },
    font: { body: "open-runde", heading: "noto-serif-display" },
    radius: "xl",
    radiusButton: "full",
  },
};

/** A two-step contact form (M3-2): a choice that branches, then contact details and consent. */
const leads = {
  type: "collection" as const,
  data: {
    name: "leads",
    fields: {
      kind: {
        type: "enum",
        label: "What is it about?",
        options: [
          { value: "quote", label: "A quote" },
          { value: "question", label: "A question" },
        ],
      },
      budget: { type: "number", label: "Budget", min: 0, personal: false },
      name: { type: "text", label: "Your name" },
      email: { type: "email", label: "Email" },
    },
  },
};
const contactForm = {
  type: "form" as const,
  data: {
    title: "Contact us",
    collection: "leads",
    steps: [
      { id: "about", fields: [{ field: "kind", required: true }], next: [{ if: { field: "kind", equals: "question" }, goto: "you" }] },
      { id: "budget", fields: [{ field: "budget" }] },
      {
        id: "you",
        title: "About you",
        fields: [
          { field: "name", required: true },
          { field: "email", required: true },
        ],
      },
    ],
    consent: { text: "You may reply to me about this message.", version: "v1" },
    successMessage: "Thanks, we got your message.",
  } as unknown as JsonObject,
};
/** A loan calculator (M3-4): inputs, hidden steps, a formatted result, and a test vector. */
const loanTool = {
  type: "tool" as const,
  data: {
    title: "Loan payment",
    inputs: {
      amount: { type: "number", label: "Amount", min: 1000, max: 2000000, default: 250000, prefix: "$" },
      rate: { type: "number", label: "Rate", min: 0.1, max: 20, step: 0.01, default: 6.5, suffix: "%" },
      years: {
        type: "enum",
        label: "Term",
        options: [
          { value: "15", label: "15 years" },
          { value: "30", label: "30 years" },
        ],
        default: "30",
      },
    },
    outputs: [
      { name: "months", label: "Payments", formula: 'if(years == "15", 180, 360)', hidden: true },
      { name: "r", label: "Monthly rate", formula: "rate / 100 / 12", hidden: true },
      {
        name: "payment",
        label: "Monthly payment",
        formula: "round(amount * r / (1 - (1 + r) ^ -months), 2)",
        format: { style: "currency", currency: "USD" },
      },
    ],
    tests: [{ inputs: { amount: 200000, rate: 6.5, years: "30" }, expect: { payment: 1264.14 } }],
  } as JsonObject,
};
/** Facts (M3-5): an approved one and a draft one; the page shows both, but only the approved renders. */
const aprFact = {
  type: "fact" as const,
  data: {
    key: "apr.min",
    statement: "Rates start at 5.99% APR for qualified borrowers.",
    status: "approved",
    source: { url: "https://example.com/rates", retrievedAt: "2026-11-01" },
    reviewer: "Dana Lee, compliance",
    reviewBy: "2099-01-01",
    scope: { state: "texas" },
  } as JsonObject,
};
const draftFact = { type: "fact" as const, data: { key: "apr.promo", statement: "Zero percent forever!", status: "draft" } as JsonObject };
const ratesPage = {
  type: "page" as const,
  data: {
    title: "Rates in Texas",
    combination: { state: "texas" },
    noindex: true,
    slots: { main: [box("rate", "fact@1", { fact: "apr.min" }), box("promo", "fact@1", { fact: "apr.promo", as: "span" })] },
  },
};
const loanPage = { type: "page" as const, data: { title: "Loan", slots: { main: [box("calc", "calculator@1", { tool: "tool:loan" })] } } };
const contact = { type: "page" as const, data: { title: "Contact", slots: { main: [box("f", "form@1", { form: "form:contact" })] } } };

const about = {
  type: "page" as const,
  data: {
    title: "About",
    slots: { main: [box("c1", "site.callout@1", { title: "Who we are" }, [box("p", "text@1", { text: "A small team." })])] },
  },
};
type SeedNode = { type: "page" | "route"; data: JsonObject };

/* ---------------- the XSS pages ---------------- */

/** A valid set of props for each primitive, so each payload is placed in one prop at a time. */
const BASELINE: Record<string, JsonObject> = {
  box: {},
  stack: {},
  text: { text: "ok" },
  image: { src: "https://cdn.example.com/a.jpg", alt: "ok" },
  link: { href: "/ok", text: "ok" },
  button: { label: "ok", href: "/ok" },
  embed: { provider: "youtube", id: "dQw4w9WgXcQ", title: "ok" },
  richtext: { doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "ok" }] }] } },
  "test.badge": { label: "ok" },
};
/** Graph data is JSON; payloads that do not survive a JSON round trip cannot be stored at all. */
const isJson = (v: unknown) => {
  try {
    return JSON.stringify(JSON.parse(JSON.stringify(v))) === JSON.stringify(v);
  } catch {
    return false;
  }
};

/** Every hostile instance the platform would accept: it parses and it compiles under the site policy. */
function hostileInstances(): Instance[] {
  const candidates: { component: string; props: JsonObject }[] = [];
  for (const def of COMPONENTS) {
    const shape = (def.props as unknown as { shape: Record<string, unknown> }).shape;
    for (const prop of Object.keys(shape)) {
      for (const payload of [...STRINGS, ...OTHER]) {
        if (isJson(payload))
          candidates.push({ component: `${def.id}@${def.version}`, props: { ...BASELINE[def.id], [prop]: payload } as JsonObject });
      }
    }
  }
  const run = (text: string, href?: string) => ({ type: "text", text, ...(href === undefined ? {} : { marks: [{ type: "link", href }] }) });
  for (const s of STRINGS) {
    for (const content of [
      [{ type: "paragraph", content: [run(s)] }],
      [{ type: "paragraph", content: [run("x", s)] }],
      [{ type: "heading", level: 2, content: [run(s)] }],
    ]) {
      candidates.push({ component: "richtext@1", props: { doc: { type: "doc", content } } as JsonObject });
    }
  }
  const accepted: Instance[] = [];
  candidates.forEach((c, i) => {
    const instance = { id: `x${i}`, component: c.component, props: c.props } as Instance;
    if (compileTree(registry, { main: [instance] }, sitePolicy, "probe").ok) accepted.push(instance);
  });
  return accepted;
}

/** The accepted instances, split into pages that stay well under the node size limit. */
function xssPages(): Record<string, SeedNode> {
  const pages: Instance[][] = [[]];
  let bytes = 0;
  for (const instance of hostileInstances()) {
    const size = JSON.stringify(instance).length;
    if (bytes + size > 150_000) {
      pages.push([]);
      bytes = 0;
    }
    pages[pages.length - 1]?.push(instance);
    bytes += size;
  }
  const nodes: Record<string, SeedNode> = {};
  pages.forEach((instances, n) => {
    nodes[`xss-${n}`] = { type: "page", data: { title: `XSS ${n}`, slots: { main: instances } } as unknown as JsonObject };
    nodes[`route:/xss/${n}`] = { type: "route", data: { page: `xss-${n}` } };
  });
  return nodes;
}

/* ---------------- storage, policy, services ---------------- */

function build(nodes: Parameters<typeof graphFrom>[0]): Graph {
  const r = graphFrom(nodes);
  if (!r.ok) throw new Error(r.finding.message);
  return r.graph;
}

const TESTIMONIAL_RECORDS = {
  consented: "11111111-1111-4111-8111-111111111111",
  noConsent: "22222222-2222-4222-8222-222222222222",
  erased: "33333333-3333-4333-8333-333333333333",
};
const testimonialsCollection = {
  type: "collection" as const,
  data: {
    name: "testimonials",
    testimonials: true,
    fields: {
      quote: { type: "longtext", label: "Your words", personal: false },
      displayName: { type: "text", label: "How should we show your name?", personal: false },
      location: { type: "text", label: "Town", personal: false },
    },
  } as JsonObject,
};

/**
 * Records an app can use (Track A2): a todos collection visitors keep their own records in, a
 * list page with an add form, and a param route showing one record with its edit form and an
 * archive button. Both pages are noindex: they show one visitor's data.
 */
const todosCollection = {
  type: "collection" as const,
  data: {
    name: "todos",
    fields: { title: { type: "text", label: "Title", personal: false }, done: { type: "boolean", label: "Done" } },
    access: { visitor: { create: "own", read: "own", update: "own", archive: "own" } },
  } as JsonObject,
};
const todoForm = {
  type: "form" as const,
  data: {
    title: "A todo",
    collection: "todos",
    steps: [{ id: "todo", fields: [{ field: "title", required: true }, { field: "done" }] }],
    submitLabel: "Save",
  } as JsonObject,
};
const todosPage = {
  type: "page" as const,
  data: {
    title: "My todos",
    noindex: true,
    slots: {
      main: [
        box("todo-list", "list@1", {
          collection: "todos",
          mine: true,
          primary: { $field: "title" },
          secondary: [{ $field: "done" }],
          link: "/todos/:id",
          title: "My todos",
          empty: "No todos yet.",
        }),
        box("todo-add", "form@1", { form: "form:todo", owner: "visitor" }),
      ],
    },
  },
};
const todoPage = {
  type: "page" as const,
  data: {
    title: "A todo",
    noindex: true,
    slots: {
      main: [
        box("todo-one", "record@1", {
          collection: "todos",
          id: { $param: "id" },
          title: { $field: "title" },
          fields: [{ field: "title" }, { field: "done" }],
        }),
        box("todo-edit", "form@1", { form: "form:todo", record: { $param: "id" } }),
        box("todo-archive", "button@1", {
          label: "Archive",
          action: "archive",
          collection: "todos",
          record: { $param: "id" },
          then: "/todos",
          variant: "secondary",
        }),
      ],
    },
  },
};

function seed(): MemoryStore {
  const store = new MemoryStore();
  // Fixed ids, ordered before anything the tests publish (the store numbers new versions from 0).
  store.versions.set("v-published", {
    project: PROJECT,
    graph: build({
      home: home("Welcome to Enid"),
      pricing,
      "route:/": route("home"),
      "route:/pricing": route("pricing"),
      theme: { type: "theme", data: { tokens: { color: { accent: "#047857" } } } },
      "component:callout": callout,
      about,
      "route:/about": route("about"),
      gallery,
      "route:/gallery": route("gallery"),
      "collection:leads": leads,
      "form:contact": contactForm,
      contact,
      "route:/contact": route("contact"),
      "tool:loan": loanTool,
      // Redirects (M3-6): same-site, to an allowed host, and one to a host this deployment does not allow.
      "redirect:/old-loan": { type: "redirect", data: { to: "/loan" } },
      "redirect:/shop": { type: "redirect", data: { to: "https://shop.example.com/cart", permanent: false } },
      "redirect:/evil": { type: "redirect", data: { to: "https://evil.example/" } },
      "fact:apr": aprFact,
      "fact:promo": draftFact,
      rates: ratesPage,
      "route:/rates": route("rates"),
      loan: loanPage,
      "route:/loan": route("loan"),
      // Testimonials (M3-14): the words live in records (seeded below), never in the graph.
      "collection:testimonials": testimonialsCollection,
      "testimonial:maria": { type: "testimonial", data: { record: TESTIMONIAL_RECORDS.consented, status: "approved" } },
      "testimonial:noconsent": { type: "testimonial", data: { record: TESTIMONIAL_RECORDS.noConsent, status: "approved" } },
      "testimonial:erased": { type: "testimonial", data: { record: TESTIMONIAL_RECORDS.erased, status: "approved" } },
      reviews: {
        type: "page",
        data: {
          title: "Reviews",
          slots: {
            main: [
              box("r1", "testimonial@1", { testimonial: "testimonial:maria" }),
              box("r2", "testimonial@1", { testimonial: "testimonial:noconsent" }),
              box("r3", "testimonial@1", { testimonial: "testimonial:erased" }),
            ],
          },
        },
      },
      "route:/reviews": route("reviews"),
      // SEO (M3-7): a service page with its own metadata and structured data, a hostile name included.
      roofing: {
        type: "page",
        data: {
          title: "Roofing",
          description: "Roof repair in Austin.",
          seo: {
            title: "Roof repair",
            structured: { type: "service", name: "Roof </script><script>alert(1)</script>", areaServed: ["Austin, TX"] },
          },
          slots: { main: [box("roof-text", "text@1", { text: "Roofs" })] },
        } as JsonObject,
      },
      "route:/services/roofing": route("roofing"),
      "collection:todos": todosCollection,
      "form:todo": todoForm,
      todos: todosPage,
      "route:/todos": route("todos"),
      todo: todoPage,
      "route:/todos/:id": route("todo"),
      ...xssPages(),
    }),
    changeSetId: null,
    seq: -2,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  store.versions.set("v-draft", {
    project: PROJECT,
    graph: build({
      home: home("Draft headline"),
      "route:/": route("home"),
      theme: { type: "theme", data: { tokens: { color: { accent: "#b91c1c" } } } },
    }),
    changeSetId: null,
    seq: -1,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  // The visual baseline's second theme (M3-1): the gallery under a dark theme.
  store.versions.set("v-gallery-dark", {
    project: PROJECT,
    graph: build({ gallery, "route:/gallery": route("gallery"), "component:callout": callout, theme: { type: "theme", data: DARK } }),
    changeSetId: null,
    seq: -1.25,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  // The marketing layout's baseline: the new primitives and props under bundled fonts.
  store.versions.set("v-marketing", {
    project: PROJECT,
    graph: build({ marketing, "route:/marketing": route("marketing"), theme: { type: "theme", data: MARKETING_THEME } }),
    changeSetId: null,
    seq: -1.2,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  // Drift (A2.6): a version whose page uses a component this deployment does not provide.
  store.versions.set("v-drift", {
    project: PROJECT,
    graph: build({
      home: { type: "page", data: { slots: { main: [box("c", "carousel@1", { speed: 2 })] } } },
      "route:/": route("home"),
      // An installed agent this deployment does not provide (greeter@1.0.0 is what it declares).
      "agent:old": { type: "agent", data: { agent: "greeter@0.1.0" } },
    }),
    changeSetId: null,
    seq: -1.5,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  store.envs.set(`${PROJECT}:production`, "v-published");
  store.published.add("v-published"); // set directly, so recorded as served directly too
  // Seeded directly, as if submitted: one with consent to publish, one without. "erased" has no record.
  const said = (id: string, quote: string, publish: boolean) => ({
    id,
    projectId: PROJECT,
    collection: "testimonials",
    data: { quote, displayName: "Maria G.", location: "Austin" },
    pii: null,
    consent: {
      text: "You may publish what I write.",
      version: "t1",
      acceptedAt: "2026-11-01T00:00:00.000Z",
      ...(publish ? { publish: true as const } : {}),
    },
    source: "form:form:testimonial@v-published",
    idempotencyKey: `seed-${id}`,
    deleteAfter: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    ownerAccountId: null,
    updatedAt: null,
    archivedAt: null,
  });
  store.records.push(
    said(TESTIMONIAL_RECORDS.consented, "They fixed our heater the same day.", true),
    said(TESTIMONIAL_RECORDS.noConsent, "This must never be shown.", false),
  );
  return store;
}
const g = globalThis as { __enidTestStore?: MemoryStore };
const store = (g.__enidTestStore ??= seed());
/** A fixed test key (not a secret: it seals only test records), so every route bundle opens what another sealed. */
const testKeys = staticKeys([Buffer.alloc(32, 7).toString("base64")]);
const keys: KeyProvider = { current: async () => (await testKeys).current(), byId: async (id) => (await testKeys).byId(id) };

/** Test users. The AuthAdapter below maps the x-test-user header to one of them. */
const PEOPLE: Record<string, Role> = { olive: "owner", oscar: "owner", eddie: "editor", vic: "viewer" };
/** oscar is an owner whose sign-in is not recent: no step-up. */
const BY_HEADER: Record<string, string> = { owner: "olive", "owner-stale": "oscar", editor: "eddie", viewer: "vic" };
/** Test visitors (Track A2): Enid Auth customer accounts, from a test_visitor cookie. */
const VISITORS: Record<string, string> = {
  ann: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  ben: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
};
const VISITOR_IDS = new Set(Object.values(VISITORS));
/** A design agent at the highest autonomy level, for A3.4: its composites still wait for a person. */
const DESIGNER = { type: "agent" as const, id: "e2e.designer" };
const people: PolicyContextProvider = {
  async policyContext(_project, actor) {
    if (actor.id === "anonymous") return { actor: { ...actor }, granted: ["graph.read"] };
    // A visitor holds nothing; a collection's rule grants their own records (records.own.*), per decision.
    if (actor.type === "visitor") return VISITOR_IDS.has(actor.id) ? { actor: { type: "visitor", id: actor.id }, granted: [] } : null;
    if (actor.type === DESIGNER.type && actor.id === DESIGNER.id)
      // It may publish what L3 allows by itself (rung 0-1), so only the composite can make its change wait.
      return { actor: { ...DESIGNER }, granted: ["components.write", "pages.write", "publish"], autonomy: "L3" };
    const role = actor.type === "user" ? PEOPLE[actor.id] : undefined;
    if (!role) return null;
    return { actor: { ...actor, role }, granted: [...ROLE_CAPABILITIES[role]], stepUp: actor.id === "olive" };
  },
};
/** Operator tokens narrow these grants to their scopes (M2-4). */
const policy = tokenScoped(people, store);
/** This deployment's resource URL: the e2e test passes the address it serves on. */
const AUDIENCE = process.env.ENID_RESOURCE ?? "http://127.0.0.1";
const audit = (event: Parameters<typeof store.appendAudit>[0]) => store.appendAudit(event);
const changes = changeSetService({
  storage: store,
  changeSets: store,
  control: store,
  policy,
  registry,
  history: store,
  redirectHosts: sitePolicy.redirectHosts ?? [],
  embeds: sitePolicy.embeds ?? [],
  blobs: store,
  records: store,
});

const echo = defineAction({
  id: "site.echo",
  description: "Echo a message (test)",
  input: z.object({ message: z.string().max(100) }).strict(),
  requires: "graph.read",
  expose: "anonymous",
  output: z.object({ echoed: z.string() }).strict(),
  objectives: { p95Ms: 200, errorRate: 0.01 },
  run: ({ input }) => ({ echoed: input.message }),
});

/** For T-25: an action for identified callers (linked apps). The public front door must not offer it. */
const partner = defineAction({
  id: "site.partner",
  description: "For linked partners (test)",
  input: z.object({}).strict(),
  requires: "graph.read",
  expose: "identified",
  output: z.object({ ok: z.boolean() }).strict(),
  objectives: { p95Ms: 200, errorRate: 0.01 },
  run: () => ({ ok: true }),
});

/** The edit in the live loop: one change set that sets the home headline, published at once. */
const publishHeadline = defineAction({
  id: "site.publish-headline",
  description: "Set the home page headline and publish it (test)",
  input: z.object({ text: z.string().min(1).max(200) }),
  requires: "pages.write",
  run: async ({ input, ctx }) => {
    const ops: Operation[] = [{ op: "setProp", nodeId: "home", instanceId: "h", prop: "text", value: input.text }];
    const proposed = await changes.propose({ projectId: PROJECT, intent: "Change the home headline", ops }, ctx.principal);
    if (proposed.status !== "approved") return { status: proposed.status, reason: proposed.reason };
    return changes.publish(PROJECT, proposed.id, "production");
  },
});

// Test only: an AuthAdapter trusting a header, or a test_user cookie standing in for a browser
// session (the ambient credential the cross-site checks protect). A real app maps its verified
// session (SPEC §12); devAuth refuses to run here because next start is production.
const auth: AuthAdapter = {
  authenticate: async (request) => {
    if (request.headers.get("x-test-user") === "agent-designer") return { actor: { ...DESIGNER } };
    const id = BY_HEADER[request.headers.get("x-test-user") ?? readCookie(request, "test_user") ?? ""];
    const role = id ? PEOPLE[id] : undefined;
    if (id && role) return { actor: { type: "user", id, role } };
    const visitor = VISITORS[readCookie(request, "test_visitor") ?? ""];
    return visitor ? { actor: { type: "visitor", id: visitor }, sessionId: `test-session-${visitor.slice(0, 4)}` } : null;
  },
  stepUpUrl: () => "/sign-in?step-up=1",
};

const ACTIONS = [echo, partner, publishHeadline, ...appActions];
/** A visitor's own records (Track A2): pages, record forms, and the records actions. */
const appRecords = appRecordsService({ records: store, storage: store, policy, audit, keys });
/** What this deployment provides beyond its components (the drift check reads it). */
const hostProvides = { actions: ACTIONS.map((a) => a.id), agents: provides.agents };

/** Due work (M3-8): a heartbeat every minute, and the outbox. Test-only tick secret, not a real one. */
export const TEST_TICK_SECRET = "test-tick-secret-for-e2e-only-0123456789";
/** The token-only owner sign-in (M3-14), on its own principal: test-only secret, not a real one. */
export const TEST_OWNER_SECRET = "test-owner-secret-for-e2e-only-0123456789";
const work = executor({
  projectId: PROJECT,
  runs: store,
  outbox: outboxWorker({ outbox: store, records: store, keys, handlers: { "lead.notify": async () => undefined } }),
  tasks: { heartbeat: { cron: "* * * * *", run: async () => undefined } },
});

// The API Monitor and the SEO scanner (M3-11), over the same store and forms.
const forms = formService({
  storage: store,
  records: store,
  drafts: sealedDrafts(store, keys),
  control: store,
  keys,
  jobsFor: (collection) => (collection === "leads" ? ["lead.notify"] : []),
});
const monitorRuns = apiMonitor({
  projectId: PROJECT,
  storage: store,
  registry,
  provides: hostProvides,
  forms,
  actions: ACTIONS,
  metrics: store,
  pages: pageProbe(registry, sitePolicy),
  runs: store,
});
const seoRuns = seoScanner({ projectId: PROJECT, storage: store, runs: store });

export const site = createEnidSite({
  projectId: PROJECT,
  // One proxy in front, the way the hosted image runs: the address is the last X-Forwarded-For entry.
  trustedProxies: 1,
  executor: work,
  tickSecret: TEST_TICK_SECRET,
  seo: {
    siteName: "Enid Test",
    titleTemplate: "%s | Enid Test",
    organization: { type: "LocalBusiness", name: "Enid Test Roofing", telephone: "+1 512 555 0100" },
  },
  storage: store,
  registry,
  provides: hostProvides,
  policy: sitePolicy,
  auth,
  // The site's policy decides a session's preview (pages.write): the AuthAdapter above only reads the session.
  previewPolicy: policy,
  freeze: freezeService({ control: store, policy, audit }),
  tokens: tokenService({ tokens: store, policy, control: store, audience: AUDIENCE, audit }),
  owner:
    ownerSignIn({
      secret: TEST_OWNER_SECRET,
      tokens: tokenService({ tokens: store, policy: tokenScoped(ownerTokenAuth(), store), control: store, audience: AUDIENCE, audit }),
      audit,
    }) ?? undefined,
  versions: versionService({ storage: store, history: store, policy, registry, provides: hostProvides }),
  changeSets: changes,
  graph: graphService({ storage: store, policy, control: store }),
  forms,
  // Deliveries (M3-3): the handler stands in for a notification; the e2e test reads its job back.
  deliver: () => outboxWorker({ outbox: store, records: store, keys, handlers: { "lead.notify": async () => undefined } }).runDue(PROJECT),
  records: recordsService({ records: store, outbox: store, keys, policy, audit }),
  appRecords,
  // Budgets and scheduled runs (M3-10).
  budgets: budgetService({ budgets: store, runs: store, policy, audit }),
  monitor: monitorService({ monitor: monitorRuns, seo: seoRuns, runs: store, metrics: store, policy, audit }),
  reports: reportService({
    reporter: weeklyReporter({
      projectId: PROJECT,
      sources: store,
      store,
      changeSets: store,
      budgets: store,
      actions: ACTIONS,
      visits: store,
    }),
    store,
    policy,
  }),
  uploads: uploadService({ blobs: store, policy, control: store, audit }),
  blobs: store,
  testimonials: store,
  // The front door (M3-13): llms.txt, Markdown pages, the card and catalog, ask, and visits.
  frontDoor: frontDoor({
    projectId: PROJECT,
    storage: store,
    env: "production",
    base: () => AUDIENCE,
    identity: { name: "Enid Test", description: "The Enid test site." },
    publicActions: () => ACTIONS.filter((a) => a.expose === "anonymous").map((a) => ({ id: a.id, description: a.description })),
    visits: store,
  }),
  actions: {
    runner: actionRunner({
      projectId: PROJECT,
      actions: [...ACTIONS, ...appRecordActions(appRecords)],
      policy,
      control: store,
      idempotency: memoryIdempotencyStore(),
      audit: (event) => store.appendAudit(event),
      metrics: store,
      recordAccess: recordActionAccess(appRecords, PROJECT),
    }),
    exposure: (id) => ACTIONS.find((a) => a.id === id)?.expose,
  },
});

/** A second project on the same storage and deployment (A2.4). */
const OTHER_PROJECT = "other-site";
if (!store.envs.has(`${OTHER_PROJECT}:production`)) store.bootstrap(OTHER_PROJECT);
export const otherSite = createEnidSite({
  projectId: OTHER_PROJECT,
  trustedProxies: 1,
  storage: store,
  registry,
  provides: hostProvides,
  policy: sitePolicy,
  auth,
  previewPolicy: policy,
  versions: versionService({ storage: store, history: store, policy, registry, provides: hostProvides }),
  tokens: tokenService({ tokens: store, policy, control: store, audience: AUDIENCE, audit }),
});
