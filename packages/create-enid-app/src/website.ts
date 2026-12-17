/**
 * The website template, the default: create-enid-app my-site.
 *
 * A designed four-page site (home, services, about, contact) built from the framework's
 * primitives only, styled by the site's theme tokens (the theme node, served at /_enid/theme.css),
 * with a contact form, and with Enid's built-in agents installed and ready.
 *
 * Written into the project as data the person owns, not imported from a package:
 *   enid/starter.json   the pages, routes, theme, contact form, and its collection
 *   enid/agents.ts      the built-in agents' installs, each at L1 with the least it needs
 *   enid/seed.ts        publishes both once, on the first start, in place of the welcome page
 *
 * Why the agents are in the seed: the person who runs create-enid-app is the site's owner, and
 * the installs are written in their project, in code they can read and change before the first
 * start. They are applied once, through the normal pipeline (validated, audited, one change set),
 * as the welcome page is; a site with content is never seeded again. At L1 every change an agent
 * proposes waits for a person. Removing an install, or granting more, is a security change set
 * an owner makes later, as for any agent.
 *
 * The production setup is the one the other templates share (productionFiles in marketing.ts).
 */
import { productionFiles } from "./marketing";

type Instance = { id: string; component: string; props: Record<string, unknown>; slots?: Record<string, Instance[]> };
type SeedNode = { type: string; data: Record<string, unknown> };

const n = (id: string, component: string, props: Record<string, unknown> = {}, children?: Instance[]): Instance =>
  children ? { id, component, props, slots: { children } } : { id, component, props };
const t = (id: string, text: string, props: Record<string, unknown> = {}) => n(id, "text@1", { text, ...props });

/** The site's name from the directory: my-site becomes My Site. */
export function siteNameOf(dir: string): string {
  const words = dir
    .replace(/[._-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  return words.join(" ") || "My Site";
}

/** The theme: every colour, font, and radius the pages use comes from here, through /_enid/theme.css. */
export const WEBSITE_THEME = {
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
} as const;

/** The pages: one place for each page's path, title, and description (each title and description its own). */
export const WEBSITE_PAGES = [
  {
    id: "home",
    path: "/",
    nav: null,
    title: "A clear website for a small business",
    description: "Who we are, what we do, and how to reach us: a starting point for your own words, ready for search engines and phones.",
  },
  {
    id: "services",
    path: "/services",
    nav: "Services",
    title: "Services and how we work",
    description: "The services we offer, what each one includes, and how a project runs from the first call to the finished work.",
  },
  {
    id: "about",
    path: "/about",
    nav: "About",
    title: "About us and what we care about",
    description: "The people behind the business, why we started, and the few things we hold to on every job we take on.",
  },
  {
    id: "contact",
    path: "/contact",
    nav: "Contact",
    title: "Contact us for a free first call",
    description: "Send a short message about what you need. We reply within one working day, and the first conversation is free.",
  },
] as const;

const navLinks = (prefix: string) =>
  WEBSITE_PAGES.filter((p) => p.nav && p.id !== "contact").map((p) => n(`${prefix}-${p.id}`, "link@1", { href: p.path, text: p.nav }));

function header(name: string): Instance[] {
  return [
    n("site-header", "box@1", { as: "header", padding: "md", width: "content" }, [
      n("site-header-row", "stack@1", { direction: "horizontal", justify: "between", align: "center" }, [
        n("site-brand", "link@1", { href: "/", text: name }),
        n("site-nav-desktop", "box@1", { as: "nav", showOn: "desktop" }, [
          n("site-nav-d", "stack@1", { direction: "horizontal", gap: "lg", align: "center" }, [
            ...navLinks("site-nav-d"),
            n("site-nav-cta", "button@1", { label: "Get in touch", href: "/contact", size: "sm" }),
          ]),
        ]),
        n("site-nav-mobile", "box@1", { as: "nav", showOn: "mobile" }, [
          n("site-menu", "disclosure@1", { summary: "Menu", variant: "plain" }, [
            n("site-nav-m", "stack@1", { gap: "sm" }, [
              ...navLinks("site-nav-m"),
              n("site-nav-m-contact", "link@1", { href: "/contact", text: "Contact" }),
            ]),
          ]),
        ]),
      ]),
    ]),
  ];
}

function footer(name: string): Instance[] {
  return [
    n("site-footer", "box@1", { as: "footer", padding: "xl", width: "content" }, [
      n("site-footer-s", "stack@1", { gap: "md" }, [
        n("site-footer-row", "stack@1", { direction: "horizontal", justify: "between", align: "center", wrap: true, gap: "md" }, [
          t("site-footer-name", name, { as: "strong" }),
          n("site-footer-links", "stack@1", { direction: "horizontal", gap: "md", wrap: true }, [
            ...WEBSITE_PAGES.filter((p) => p.nav).map((p) => n(`site-footer-${p.id}`, "link@1", { href: p.path, text: p.nav })),
          ]),
        ]),
        t("site-footer-note", "Built with Enid. The words on this site are a starting point: make them yours.", {
          tone: "muted",
          size: "sm",
        }),
      ]),
    ]),
  ];
}

/** A section: a centred band with an eyebrow, a heading, and its parts. */
const section = (id: string, eyebrow: string, heading: string, parts: Instance[], width: "content" | "narrow" = "content") =>
  n(id, "box@1", { as: "section", padding: "xl", width }, [
    n(`${id}-s`, "stack@1", { gap: "lg" }, [
      t(`${id}-eyebrow`, eyebrow, { variant: "eyebrow" }),
      t(`${id}-h`, heading, { as: "h2", size: "2xl", weight: "regular" }),
      ...parts,
    ]),
  ]);

/** A card; its title is an h3 under a section's h2, or an h2 straight under the page's h1. */
const card = (id: string, icon: string, title: string, line: string, extra: Record<string, unknown> = {}, level: "h2" | "h3" = "h3") =>
  n(id, "box@1", { as: "article", padding: "lg", background: "surface", rounded: true, ...extra }, [
    n(`${id}-s`, "stack@1", { gap: "sm" }, [
      n(`${id}-icon`, "icon@1", { name: icon, size: "lg", tone: "accent" }),
      t(`${id}-t`, title, { as: level, size: "lg" }),
      t(`${id}-l`, line, { tone: "muted" }),
    ]),
  ]);

const SERVICES = [
  ["check", "Advice", "A plain answer to what you need, what it costs, and what you can skip."],
  ["calendar", "Planning", "A schedule you can hold us to, with the steps written down before we start."],
  ["shield-check", "The work itself", "Done carefully, checked twice, and explained when it is finished."],
  ["heart", "Looking after you", "Help after the job is done, without a contract or a hotline."],
] as const;

const FAQ = [
  ["How do I get started?", "Send a message from the contact page. We reply within one working day to arrange a short call."],
  ["What does the first call cost?", "Nothing. It is a conversation about what you need, and you decide afterwards."],
  ["Where do you work?", "Mostly nearby, and some work happens remotely. Tell us where you are when you write."],
  ["Can I change my mind?", "Yes. Nothing is booked until you say so in writing, and plans can change as the work goes."],
] as const;

function homeMain(name: string): Instance[] {
  return [
    n("home-hero", "box@1", { as: "section", padding: "xl", width: "content" }, [
      n("home-hero-s", "stack@1", { gap: "md", align: "center" }, [
        t("home-eyebrow", `Welcome to ${name}`, { variant: "eyebrow", align: "center" }),
        t("home-headline", "Good work, explained plainly", { as: "h1", size: "display", weight: "regular", align: "center" }),
        t("home-lede", "One or two sentences on who you help and how. Change them by asking the Site Manager, or with enid push.", {
          tone: "muted",
          size: "lg",
          align: "center",
        }),
        n("home-ctas", "stack@1", { direction: "horizontal", gap: "sm", justify: "center", wrap: true }, [
          n("home-cta", "button@1", { label: "Get in touch", href: "/contact", size: "lg" }),
          n("home-tour", "button@1", { label: "See services", href: "/services", variant: "secondary", size: "lg" }),
        ]),
        n("home-pills", "stack@1", { direction: "horizontal", gap: "xs", justify: "center", wrap: true }, [
          ...["Free first call", "Clear prices", "Replies within a day", "No contracts"].map((label, i) =>
            t(`home-pill-${i}`, label, { as: "span", variant: "pill" }),
          ),
        ]),
      ]),
    ]),
    section("home-services", "What we do", "Everything you need, nothing you don't", [
      n("home-bento", "grid@1", { columns: 1, columnsMd: 2, columnsLg: 3, gap: "md" }, [
        card("home-c1", SERVICES[0][0], SERVICES[0][1], SERVICES[0][2], { spanMd: 2, spanLg: 2 }),
        card("home-c2", SERVICES[1][0], SERVICES[1][1], SERVICES[1][2]),
        card("home-c3", SERVICES[2][0], SERVICES[2][1], SERVICES[2][2]),
        card("home-c4", SERVICES[3][0], SERVICES[3][1], SERVICES[3][2], { spanMd: 1, spanLg: 2 }),
      ]),
    ]),
    section("home-how", "How it works", "Three steps, no surprises", [
      n("home-steps", "grid@1", { columns: 1, columnsMd: 3, gap: "md" }, [
        ...[
          ["1", "Tell us", "A short message about what you need and when."],
          ["2", "Agree a plan", "A written plan and a price before any work starts."],
          ["3", "We do it", "The work, done when we said, and explained when it is done."],
        ].map(([num, title, line]) =>
          n(`home-step-${num}`, "box@1", { as: "article", padding: "lg", border: true }, [
            n(`home-step-${num}-s`, "stack@1", { gap: "sm" }, [
              t(`home-step-${num}-n`, `Step ${num}`, { variant: "eyebrow" }),
              t(`home-step-${num}-t`, title as string, { as: "h3", size: "lg" }),
              t(`home-step-${num}-l`, line as string, { tone: "muted" }),
            ]),
          ]),
        ),
      ]),
    ]),
    section(
      "home-faq",
      "Questions",
      "Before you write",
      FAQ.map(([q, a], i) =>
        n(`home-q${i + 1}`, "disclosure@1", { summary: q, variant: i === 0 ? "card" : "line", ...(i === 0 ? { open: true } : {}) }, [
          t(`home-a${i + 1}`, a),
        ]),
      ),
      "narrow",
    ),
    cta("home"),
  ];
}

function cta(page: string): Instance {
  return n(`${page}-cta-band`, "box@1", { as: "section", padding: "xl", width: "content" }, [
    n(`${page}-cta-box`, "box@1", { padding: "xl", background: "surface", rounded: true }, [
      n(`${page}-cta-s`, "stack@1", { gap: "md", align: "center" }, [
        t(`${page}-cta-h`, "Ready when you are", { as: "h2", size: "2xl", weight: "regular", align: "center" }),
        t(`${page}-cta-l`, "Tell us what you need. The first conversation is free.", { tone: "muted", align: "center" }),
        n(`${page}-cta-go`, "button@1", { label: "Get in touch", href: "/contact", size: "lg" }),
      ]),
    ]),
  ]);
}

function intro(page: string, eyebrow: string, heading: string, lede: string): Instance {
  return n(`${page}-intro`, "box@1", { as: "section", padding: "xl", width: "narrow" }, [
    n(`${page}-intro-s`, "stack@1", { gap: "md" }, [
      t(`${page}-eyebrow`, eyebrow, { variant: "eyebrow" }),
      t(`${page}-headline`, heading, { as: "h1", size: "display", weight: "regular" }),
      t(`${page}-lede`, lede, { tone: "muted", size: "lg" }),
    ]),
  ]);
}

function servicesMain(): Instance[] {
  return [
    intro(
      "services",
      "Services",
      "What we can do for you",
      "Each service below is a placeholder. Rename it, describe it, and give it a price.",
    ),
    n("services-list", "box@1", { as: "section", padding: "lg", width: "content" }, [
      n("services-grid", "grid@1", { columns: 1, columnsMd: 2, gap: "md" }, [
        ...SERVICES.map(([icon, title, line], i) => card(`services-c${i + 1}`, icon, title, line, {}, "h2")),
      ]),
    ]),
    section(
      "services-faq",
      "Good to know",
      "How a project runs",
      [
        n("services-q1", "disclosure@1", { summary: "How do you price the work?", variant: "card", open: true }, [
          t("services-a1", "A fixed price for a defined job, agreed in writing before we start. No hourly surprises."),
        ]),
        n("services-q2", "disclosure@1", { summary: "How long does it take?" }, [
          t("services-a2", "It depends on the job. You get a date in the plan, and we tell you early if it moves."),
        ]),
      ],
      "narrow",
    ),
    cta("services"),
  ];
}

function aboutMain(name: string): Instance[] {
  return [
    intro("about", "About", `The people behind ${name}`, "A few sentences about who you are, how you started, and why people come back."),
    section("about-values", "What we hold to", "Three promises", [
      n("about-grid", "grid@1", { columns: 1, columnsMd: 3, gap: "md" }, [
        card("about-c1", "clock", "On time", "We give a date and keep it, or say why well before."),
        card("about-c2", "star", "Done well", "Work we would be glad to show anyone, checked before we call it done."),
        card("about-c3", "user", "Straight talk", "A plain answer, even when the answer is that you do not need us."),
      ]),
    ]),
    cta("about"),
  ];
}

function contactMain(): Instance[] {
  return [
    intro("contact", "Contact", "Tell us what you need", "Send a short message and we will reply within one working day."),
    n("contact-body", "box@1", { as: "section", padding: "lg", width: "content" }, [
      n("contact-grid", "grid@1", { columns: 1, columnsMd: 3, gap: "lg" }, [
        n("contact-form-box", "box@1", { padding: "lg", background: "surface", rounded: true, spanMd: 2 }, [
          n("contact-form", "form@1", { form: "form:contact" }),
        ]),
        n("contact-aside", "box@1", { as: "aside", padding: "lg" }, [
          n("contact-aside-s", "stack@1", { gap: "md" }, [
            t("contact-aside-h", "Other ways to reach us", { as: "h2", size: "lg" }),
            n("contact-mail", "stack@1", { direction: "horizontal", gap: "sm", align: "center" }, [
              n("contact-mail-icon", "icon@1", { name: "mail", tone: "accent" }),
              t("contact-mail-t", "hello@example.com", { as: "span" }),
            ]),
            n("contact-hours", "stack@1", { direction: "horizontal", gap: "sm", align: "center" }, [
              n("contact-hours-icon", "icon@1", { name: "clock", tone: "accent" }),
              t("contact-hours-t", "Monday to Friday, 9 to 5", { as: "span" }),
            ]),
            t("contact-aside-l", "Replace these with your own address and hours.", { tone: "muted", size: "sm" }),
          ]),
        ]),
      ]),
    ]),
  ];
}

/** The website as seed graph data, for this site's name: a new copy each time. */
export function websiteGraph(name: string): Record<string, SeedNode> {
  const main: Record<string, Instance[]> = {
    home: homeMain(name),
    services: servicesMain(),
    about: aboutMain(name),
    contact: contactMain(),
  };
  const g: Record<string, SeedNode> = {
    theme: { type: "theme", data: structuredClone(WEBSITE_THEME) as unknown as Record<string, unknown> },
    "collection:messages": {
      type: "collection",
      data: {
        name: "messages",
        label: "Messages",
        retentionDays: 365,
        fields: {
          name: { type: "text", label: "Your name", max: 120 },
          email: { type: "email", label: "Email" },
          message: { type: "longtext", label: "What do you need?", max: 4000 },
        },
      },
    },
    "form:contact": {
      type: "form",
      data: {
        title: "Send us a message",
        collection: "messages",
        steps: [
          {
            id: "message",
            fields: [
              { field: "name", required: true },
              { field: "email", required: true },
              { field: "message", required: true },
            ],
          },
        ],
        consent: { text: "You may reply to me about this message.", version: "1" },
        successMessage: "Thank you. We will reply within one working day.",
      },
    },
  };
  for (const p of WEBSITE_PAGES) {
    g[p.id] = {
      type: "page",
      data: {
        title: p.title,
        description: p.description,
        seo: { title: p.title, description: p.description },
        slots: { header: header(name), main: main[p.id] as Instance[], footer: footer(name) },
      },
    };
    g[`route:${p.path}`] = { type: "route", data: { page: p.id } };
  }
  return g;
}

/**
 * The built-in agents' installs: each at L1 (it proposes; a person publishes), with only the
 * capabilities its work needs. packages/next/test/website-starter.test.ts checks each grant is one
 * its manifest asks for, on a running app.
 */
export const BUILTIN_INSTALLS = [
  {
    node: "agent:site-manager",
    agent: "enid.site-manager@1.0.0",
    grants: ["graph.read", "pages.write"],
    why: "Turns your requests into proposed page changes. It reads the pages and proposes edits to them; it cannot publish.",
  },
  {
    node: "agent:seo-manager",
    agent: "enid.seo-manager@1.0.0",
    grants: ["graph.read", "pages.write"],
    why: "Turns the daily SEO scan's findings into proposed fixes: broken internal links with no model; titles, descriptions, and alt text with one.",
  },
  {
    node: "agent:api-maintenance",
    agent: "enid.api-maintenance@1.0.0",
    grants: ["graph.read", "analytics.read", "pages.write", "data.write"],
    why: "Turns regressions the API Monitor finds into a failing test and a proposed restore. No components.write or modules.write: code fixes stay with you.",
  },
] as const;

function agentsFile(): string {
  const entries = BUILTIN_INSTALLS.map(
    (a) => `  // ${a.why}
  ${JSON.stringify(a.node)}: { type: "agent", data: { agent: ${JSON.stringify(a.agent)}, grants: ${JSON.stringify(a.grants)}, autonomy: "L1" } },`,
  ).join("\n");
  return `/**
 * Enid's built-in agents, installed with the site's first content (create-enid-app).
 *
 * Each install grants an agent some of what it asks for, at autonomy L1: it proposes, and every
 * change it proposes waits for a person at /_enid/approvals. None calls a model until you set a
 * model key and a budget; until then the SEO Manager and API Maintenance do what needs no model,
 * and nothing spends tokens. The API Monitor, the SEO scanner, and the weekly report need no
 * install: they always run, with no model.
 *
 * These lines take effect once, on the first start. To not install one, delete its line before
 * then. Afterwards an install changes only by a change set an owner approves (a security change):
 * enid pull graph, edit graph/agent/..., enid push graph. See the docs: agents.md.
 *
 * See them with npx enid agents, or on /_enid/approvals.
 */
import type { EnidAppOptions } from "@enidjs/next";

type InitialGraph = ReturnType<NonNullable<EnidAppOptions["initialGraph"]>>;

export const builtinAgents: InitialGraph = {
${entries}
};
`;
}

export function websiteFiles(name: string): Record<string, string> {
  const siteName = siteNameOf(name);
  return {
    "enid/starter.json": `${JSON.stringify(websiteGraph(siteName), null, 2)}\n`,
    "enid/agents.ts": agentsFile(),
    "enid/seed.ts": `/**
 * The site's first content (create-enid-app): the website in starter.json and the built-in agents
 * in agents.ts, published once, on the first start, in place of the welcome page. After that the
 * site changes only through change sets (enid push, MCP, the operator API, the Site Manager), and
 * editing these files changes nothing on a site that has content: pull the live graph with
 * enid pull graph instead.
 */
import type { EnidAppOptions } from "@enidjs/next";
import { builtinAgents } from "./agents";
import starter from "./starter.json";

type InitialGraph = NonNullable<EnidAppOptions["initialGraph"]>;

export const initialGraph: InitialGraph = () => ({ ...(structuredClone(starter) as unknown as ReturnType<InitialGraph>), ...builtinAgents });
`,
    "enid/site.ts": `/**
 * Enid for this site (create-enid-app).
 *
 * In development (npm run dev) it uses the dev store and development sign-in. In production
 * (docker compose up) it uses PostgreSQL, set up first by enid-postgres setup, and the token-only
 * owner sign-in (enid owner token). docker/entrypoint.sh checks the values before it starts:
 *   ENID_DATABASE_URL   the app's own login (a member of enid_app)
 *   ENID_ORG_ID         the organization's id, ENID_PROJECT_ID the project's (UUIDs chosen once)
 *   ENID_OWNER_SECRET   for enid owner token; ENID_RECORDS_KEY for the forms' personal fields
 */
import { createEnidApp } from "@enidjs/next";
import { connectAsApp, postgresAdapter } from "@enidjs/postgres";
import { conventions } from "../enid.gen";
import { initialGraph } from "./seed";

// next dev reads .env too: the database and the public address are used in production only.
const production = process.env.NODE_ENV === "production";
const database = production ? process.env.ENID_DATABASE_URL : undefined;
const orgId = process.env.ENID_ORG_ID;
const projectId = process.env.ENID_PROJECT_ID;
if (database && (!orgId || !projectId))
  throw new Error("ENID_DATABASE_URL is set, so ENID_ORG_ID and ENID_PROJECT_ID must be too: the ids enid-postgres setup was given.");

export const enid = createEnidApp({
  conventions,
  ...(database && orgId && projectId ? { projectId, storage: async () => postgresAdapter(await connectAsApp(database), orgId) } : {}),
  ...(production ? {} : { resource: \`http://localhost:\${process.env.PORT ?? "3000"}\` }),
  initialGraph,
  // Your site's name: page titles read "Services and how we work | ${siteName}".
  seo: { siteName: ${JSON.stringify(siteName)}, titleTemplate: ${JSON.stringify(`%s | ${siteName}`)} },
});
`,
    ...productionFiles(name, "website"),
  };
}

/** The website template's README section, after the development steps. */
export const WEBSITE_README = `
## What you start with

- **A designed site** in \`enid/starter.json\`: a home page, services, about, and contact (with a form), styled only by the theme tokens (\`/_enid/theme.css\`). Change the colours and fonts in the theme node, and the words on the pages, with change sets.
- **Enid's built-in agents**, installed at L1 in \`enid/agents.ts\`: the Site Manager, the SEO Manager, and API Maintenance. They propose; you approve at \`/_enid/approvals\`. List them with \`npx enid agents\`.
- **Checks that always run**, with no model and no tokens: the API Monitor (every 15 minutes), the SEO scanner (daily), and the weekly report. Run the checks now with \`npx enid monitor run\`.

With no model key the agents do what needs no model, and nothing spends tokens. To let them write (the Site Manager's plans, the SEO Manager's titles and descriptions), set a model key and a budget: see the docs, models.md and budgets.md.

## In production

\`\`\`bash
cp .env.example .env    # then fill in every value; each line says how to make it
docker compose up       # PostgreSQL, the database setup, the site on http://localhost:3000, and the tick
\`\`\`

Make the owner's passkey with \`npx enid owner invite --url http://localhost:3000\` (it reads \`ENID_OWNER_SECRET\` from the environment), or mint a token for the CLI or MCP with \`npx enid owner token --url http://localhost:3000\`.

The site starts with placeholder words: replace them, and the contact details, before going live.
`;
