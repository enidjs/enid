/**
 * The marketing starter's content (BUILD_PLAN M3-14): a lead-generation site for a plumbing
 * business, as one seed graph, published on a new project's first run (createEnidApp's
 * initialGraph).
 *
 * starterGraph() is the template a real business starts from: the pages, components, forms, and
 * calculator, with no invented claims. Its facts are drafts, so its state pages are noindex
 * until a person reviews them, and it has no testimonials: those are cited from real records.
 *
 * starterGraph({ demo: true }) is the reference site, a clearly fictional business, Riverside
 * Plumbing: its facts are approved (with a fictional reviewer and example.com sources), five
 * state pages are indexed with enough facts each, and a sixth is too thin and noindex. It has a
 * video and a testimonials section; its testimonials come from records submitted through its own
 * form and cited afterwards, never seeded.
 */
import type { Id, JsonObject, NodeType, Operation } from "@enidjs/core";
import { STARTER_COMPONENTS } from "./components";

/** The video players the starter's pages may embed: pass them as embeds to createEnidApp and enidProxy. */
export const STARTER_EMBEDS = ["youtube", "vimeo"] as const;

export type SeedGraph = Record<Id, { type: NodeType; data: JsonObject }>;

type Inst = { id: string; component: string; props: JsonObject; slots?: Record<string, Inst[]> };
const i = (id: string, component: string, props: JsonObject = {}, slots?: Record<string, Inst[]>): Inst =>
  slots ? { id, component, props, slots } : { id, component, props };
const doc = (...paragraphs: string[]) => ({
  type: "doc",
  content: paragraphs.map((t) => ({ type: "paragraph", content: [{ type: "text", text: t }] })),
});
const list = (...items: string[]) => ({
  type: "doc",
  content: [
    {
      type: "list",
      ordered: false,
      items: items.map((t) => ({ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] })),
    },
  ],
});

const BUSINESS = {
  name: "Riverside Plumbing",
  phone: "(555) 010-0199",
  email: "hello@riverside-plumbing.example",
  address: "100 River Road, Springfield",
};

const header = (): Inst[] => [
  i(
    "nav",
    "box@1",
    { as: "header", padding: "md", width: "content" },
    {
      children: [
        i(
          "nav-row",
          "stack@1",
          { direction: "horizontal", gap: "md", justify: "between", align: "center", wrap: true },
          {
            children: [
              i("nav-home", "link@1", { href: "/", text: BUSINESS.name }),
              i(
                "nav-links",
                "stack@1",
                { direction: "horizontal", gap: "md", wrap: true },
                {
                  children: [
                    i("nav-services", "link@1", { href: "/services/water-heaters", text: "Services" }),
                    i("nav-pricing", "link@1", { href: "/pricing", text: "Pricing" }),
                    i("nav-areas", "link@1", { href: "/areas", text: "Areas" }),
                    i("nav-faq", "link@1", { href: "/faq", text: "FAQ" }),
                    i("nav-quote", "button@1", { label: "Get a quote", href: "/contact", size: "sm" }),
                  ],
                },
              ),
            ],
          },
        ),
      ],
    },
  ),
];
const footer = (): Inst[] => [
  i(
    "footer",
    "marketing.footer@1",
    { name: BUSINESS.name, address: BUSINESS.address, phone: BUSINESS.phone, email: BUSINESS.email },
    {
      links: [
        i("f-privacy", "link@1", { href: "/privacy", text: "Privacy" }),
        i("f-terms", "link@1", { href: "/terms", text: "Terms" }),
        i("f-guide", "link@1", { href: "/guides/choosing-a-water-heater", text: "Water heater guide" }),
        i("f-glossary", "link@1", { href: "/glossary", text: "Glossary" }),
        i("f-share", "link@1", { href: "/share", text: "Share your experience" }),
      ],
    },
  ),
];
const cta = (id: string) =>
  i(id, "marketing.cta@1", {
    heading: "Need a plumber this week?",
    text: "Tell us what is going on and we will send a quote within one business day.",
    label: "Get a quote",
    href: "/contact",
    tone: "accent",
  });
function page(title: string, description: string, main: Inst[], extra: JsonObject = {}) {
  return {
    type: "page" as const,
    data: {
      title,
      description,
      seo: { title, description },
      slots: { header: header(), main, footer: footer() },
      ...extra,
    } as unknown as JsonObject,
  };
}
const text = (id: string, t: string, as = "p", extra: JsonObject = {}) => i(id, "text@1", { text: t, as, ...extra });
const article = (id: string, children: Inst[]) =>
  i(
    id,
    "box@1",
    { as: "article", padding: "xl", width: "narrow" },
    { children: [i(`${id}-stack`, "stack@1", { gap: "md" }, { children })] },
  );

const SERVICES = [
  {
    slug: "water-heaters",
    title: "Water heater repair and installation",
    short: "Tank and tankless heaters repaired or replaced, usually the same day.",
    icon: "clock",
    faq: [
      ["How long does a new water heater take?", "Most tank heaters are replaced in three to four hours. Tankless installs take a day."],
      ["Do you take the old heater away?", "Yes. We drain it, take it away, and recycle it."],
    ],
  },
  {
    slug: "drain-cleaning",
    title: "Drain cleaning",
    short: "Slow and blocked drains cleared, with a camera check of the line.",
    icon: "search",
    faq: [
      ["Will you use chemicals?", "No. We clear drains with augers and water jetting, which do not harm pipes."],
      ["Can you find the cause?", "Yes. A camera inspection shows roots, breaks, and buildup, and you get the recording."],
    ],
  },
  {
    slug: "leak-detection",
    title: "Leak detection",
    short: "Hidden leaks found without opening walls, then fixed.",
    icon: "shield-check",
    faq: [
      ["How do you find a leak behind a wall?", "With acoustic and thermal tools, so we open only the spot that needs repair."],
      ["Is a leak an emergency?", "If water is running where you can see it, shut the main valve and call us. We answer around the clock."],
    ],
  },
] as const;

const STATES: { slug: string; name: string; towns: number; thin?: boolean }[] = [
  { slug: "texas", name: "Texas", towns: 14 },
  { slug: "oklahoma", name: "Oklahoma", towns: 9 },
  { slug: "louisiana", name: "Louisiana", towns: 7 },
  { slug: "arkansas", name: "Arkansas", towns: 6 },
  { slug: "new-mexico", name: "New Mexico", towns: 5 },
  { slug: "kansas", name: "Kansas", towns: 2, thin: true },
];
const stateKeys = (s: (typeof STATES)[number]) => [`${s.slug}.towns`, `${s.slug}.licensed`, `${s.slug}.response`].slice(0, s.thin ? 1 : 3);

/** Three facts specific to each state; the thin one has one. Approved in the demo only. */
function stateFacts(demo: boolean): SeedGraph {
  const out: SeedGraph = {};
  for (const s of STATES) {
    const statements = [
      `Riverside Plumbing serves ${s.towns} towns in ${s.name}.`,
      `Every Riverside Plumbing crew in ${s.name} holds the state's plumbing license.`,
      `In ${s.name}, Riverside Plumbing answers emergency calls around the clock.`,
    ];
    stateKeys(s).forEach((key, n) => {
      out[`fact:${key}`] = {
        type: "fact",
        data: {
          key,
          statement: statements[n],
          scope: { state: s.slug },
          ...(demo
            ? {
                status: "approved",
                source: {
                  url: `https://example.com/riverside/${s.slug}`,
                  title: `Riverside Plumbing in ${s.name}`,
                  retrievedAt: "2026-11-01",
                },
                reviewer: "Sam Rivera, operations (fictional)",
                reviewBy: "2099-01-01",
              }
            : { status: "draft" }),
        } as unknown as JsonObject,
      };
    });
  }
  return out;
}

function statePage(s: (typeof STATES)[number], demo: boolean) {
  // The template places no facts: they are drafts until a person reviews them, and only approved
  // facts may be shown. Without them, the page is too thin to index.
  const facts = demo ? stateKeys(s).map((k, n) => i(`fact-${n}`, "fact@1", { fact: k })) : [];
  return page(
    `Plumbers in ${s.name}`,
    `Licensed plumbers for repairs, drains, and water heaters across ${s.name}.`,
    [
      article("state", [
        text("state-h", `Plumbers in ${s.name}`, "h1", { size: "2xl", weight: "bold" }),
        text("state-intro", `Riverside Plumbing works across ${s.name}: repairs, drain cleaning, leak detection, and water heaters.`),
        ...facts,
      ]),
      cta("state-cta"),
    ],
    { combination: { state: s.slug }, ...(demo && !s.thin ? {} : { noindex: true }) },
  );
}

export function starterGraph(options: { demo?: boolean } = {}): SeedGraph {
  const demo = options.demo === true;
  const g: SeedGraph = { ...STARTER_COMPONENTS };
  const route = (path: string, pageId: string) => (g[`route:${path}`] = { type: "route", data: { page: pageId } });

  g.theme = { type: "theme", data: { tokens: { color: { accent: "#0369a1" }, radius: "md" } } as unknown as JsonObject };

  // Forms: a quote that branches on the kind of job, and a testimonial given to be published.
  g["collection:leads"] = {
    type: "collection",
    data: {
      name: "leads",
      label: "Quote requests",
      retentionDays: 730,
      fields: {
        service: {
          type: "enum",
          label: "What do you need?",
          options: [
            { value: "water-heater", label: "A water heater" },
            { value: "drain", label: "A blocked drain" },
            { value: "leak", label: "A leak" },
            { value: "other", label: "Something else" },
          ],
        },
        when: {
          type: "enum",
          label: "How soon?",
          options: [
            { value: "today", label: "Today" },
            { value: "week", label: "This week" },
            { value: "later", label: "Later" },
          ],
        },
        details: { type: "longtext", label: "Tell us more", max: 2000 },
        name: { type: "text", label: "Your name", max: 120 },
        email: { type: "email", label: "Email" },
        phone: { type: "tel", label: "Phone" },
      },
    } as unknown as JsonObject,
  };
  g["form:quote"] = {
    type: "form",
    data: {
      title: "Get a quote",
      collection: "leads",
      steps: [
        {
          id: "service",
          fields: [{ field: "service", required: true }],
          next: [{ if: { field: "service", equals: "other" }, goto: "details" }],
        },
        { id: "when", title: "Timing", fields: [{ field: "when", required: true }], next: [{ goto: "contact" }] },
        { id: "details", title: "What is going on?", fields: [{ field: "details", required: true }] },
        {
          id: "contact",
          title: "How do we reach you?",
          fields: [{ field: "name", required: true }, { field: "email", required: true }, { field: "phone" }],
        },
      ],
      consent: { text: "You may contact me about this request.", version: "2026-11" },
      successMessage: "Thanks. We will send your quote within one business day.",
    } as unknown as JsonObject,
  };
  g["collection:testimonials"] = {
    type: "collection",
    data: {
      name: "testimonials",
      label: "Testimonials",
      testimonials: true,
      fields: {
        quote: { type: "longtext", label: "What would you tell a neighbour about us?", max: 600, personal: false },
        displayName: { type: "text", label: "How should we show your name? (for example, Maria G.)", max: 60, personal: false },
        location: { type: "text", label: "Your town (optional)", max: 60, personal: false },
      },
    } as unknown as JsonObject,
  };
  g["form:testimonial"] = {
    type: "form",
    data: {
      title: "Share your experience",
      collection: "testimonials",
      steps: [
        {
          id: "words",
          fields: [{ field: "quote", required: true }, { field: "displayName", required: true }, { field: "location" }],
        },
      ],
      consent: {
        text: "Riverside Plumbing may publish what I wrote, with the name and town I gave, on its website.",
        version: "2026-11",
        publish: true,
      },
      successMessage: "Thank you. We read every one before it goes on the site.",
    } as unknown as JsonObject,
  };

  // The calculator: a water heater's installed cost, from its type and size.
  g["tool:water-heater"] = {
    type: "tool",
    data: {
      title: "Water heater cost",
      inputs: {
        kind: {
          type: "enum",
          label: "Type",
          options: [
            { value: "tank", label: "Tank" },
            { value: "tankless", label: "Tankless" },
          ],
          default: "tank",
        },
        gallons: { type: "number", label: "Tank size", min: 30, max: 80, step: 10, default: 50, suffix: " gal" },
      },
      outputs: [
        { name: "unit", label: "Heater", formula: 'if(kind == "tankless", 1400, 450 + gallons * 9)', hidden: true },
        { name: "labor", label: "Installation", formula: 'if(kind == "tankless", 1100, 600)', hidden: true },
        {
          name: "total",
          label: "Estimated total, old heater taken away",
          formula: "unit + labor + 75",
          format: { style: "currency", currency: "USD" },
        },
      ],
      tests: [
        { inputs: { kind: "tank", gallons: 50 }, expect: { total: 1575 } },
        { inputs: { kind: "tankless", gallons: 50 }, expect: { total: 2575 } },
      ],
    } as unknown as JsonObject,
  };

  Object.assign(g, stateFacts(demo));

  // Pages.
  const services = SERVICES.map((s) =>
    i(`svc-${s.slug}`, "marketing.service@1", {
      title: s.title,
      text: s.short,
      icon: s.icon,
      href: `/services/${s.slug}`,
      // Says where it goes (a "Learn more" link does not: validation step 2).
      linkLabel: `Our ${s.slug.replace(/-/g, " ")} service`,
    }),
  );
  g.home = page("Licensed plumbers", "Licensed plumbers for repairs, drains, leaks, and water heaters. Quotes within one business day.", [
    i("hero", "marketing.hero@1", {
      headline: "Plumbing fixed right, the first time",
      subhead: "Repairs, drains, leaks, and water heaters, with an upfront price before we start.",
      image: "/hero.svg",
      imageAlt: "A plumber fitting a new water heater",
      primaryLabel: "Get a quote",
      primaryHref: "/contact",
      secondaryLabel: "See prices",
      secondaryHref: "/pricing",
    }),
    i(
      "trust",
      "marketing.badges@1",
      {},
      {
        items: [
          i("b-licensed", "marketing.badge@1", { icon: "shield-check", label: "Licensed and insured" }),
          i("b-price", "marketing.badge@1", { icon: "check", label: "Upfront prices" }),
          i("b-hours", "marketing.badge@1", { icon: "clock", label: "Emergency calls around the clock" }),
        ],
      },
    ),
    i("services", "marketing.services@1", { heading: "What we do", intro: "Most jobs are done in one visit." }, { items: services }),
    i(
      "how",
      "marketing.steps@1",
      { heading: "How it works" },
      {
        items: [
          i("s1", "marketing.step@1", {
            number: "1",
            title: "Tell us what is wrong",
            text: "Use the quote form or call. It takes two minutes.",
          }),
          i("s2", "marketing.step@1", { number: "2", title: "Get a fixed price", text: "We send a quote within one business day." }),
          i("s3", "marketing.step@1", { number: "3", title: "We fix it", text: "At a time that suits you, with a one-year warranty." }),
        ],
      },
    ),
    ...(demo
      ? [
          i(
            "video",
            "marketing.video@1",
            { heading: "See our work", caption: "An example video." },
            {
              video: [i("video-embed", "embed@1", { provider: "youtube", id: "aqz-KE-bpKQ", title: "An example video" })],
            },
          ),
          // Filled with testimonial@1 instances once real customers' records are cited.
          i("reviews", "marketing.testimonials@1", { heading: "What customers say" }),
        ]
      : []),
    cta("home-cta"),
  ]);
  route("/", "home");

  for (const s of SERVICES) {
    const id = `service-${s.slug}`;
    g[id] = page(s.title, s.short, [
      article("svc", [text("svc-h", s.title, "h1", { size: "2xl", weight: "bold" }), text("svc-intro", s.short, "p", { size: "lg" })]),
      i(
        "svc-faq",
        "marketing.faq@1",
        { heading: "Questions" },
        {
          items: s.faq.map(([q, a], n) => i(`q${n}`, "marketing.faq-item@1", { question: q, answer: doc(a) })),
        },
      ),
      cta("svc-cta"),
    ]);
    route(`/services/${s.slug}`, id);
  }

  for (const s of STATES) {
    g[`state-${s.slug}`] = statePage(s, demo);
    route(`/plumbing/${s.slug}`, `state-${s.slug}`);
  }
  g.areas = page("Areas we serve", "The states Riverside Plumbing works in.", [
    i(
      "areas",
      "marketing.states@1",
      { heading: "Areas we serve", intro: "Pick your state to see what we do there." },
      {
        items: STATES.map((s) => i(`a-${s.slug}`, "link@1", { href: `/plumbing/${s.slug}`, text: s.name })),
      },
    ),
  ]);
  route("/areas", "areas");

  g.pricing = page("Prices", "Our prices, and what a new water heater costs installed.", [
    i(
      "prices",
      "marketing.pricing@1",
      { heading: "Prices", intro: "Every job gets a fixed price before we start." },
      {
        items: [
          i("p-visit", "marketing.price@1", {
            name: "Call-out",
            price: "$89",
            period: "per visit",
            features: list("The first 30 minutes of work", "A written quote for anything more"),
            label: "Book a visit",
            href: "/contact",
          }),
          i("p-drain", "marketing.price@1", {
            name: "Drain clearing",
            price: "$189",
            period: "per drain",
            features: list("Auger or water jetting", "A camera check of the line"),
            label: "Get a quote",
            href: "/contact",
            tone: "accent",
          }),
          i("p-heater", "marketing.price@1", {
            name: "Water heater",
            price: "From $1,050",
            period: "installed",
            features: list(
              "A new tank heater costs from $1,050 installed",
              "A tankless heater costs from $2,500 installed",
              "The old heater taken away",
            ),
            label: "Get a quote",
            href: "/contact",
          }),
        ],
      },
    ),
    article("calc", [
      text("calc-h", "What a water heater costs", "h2", { size: "xl", weight: "bold" }),
      i("calc-tool", "calculator@1", { tool: "tool:water-heater" }),
    ]),
  ]);
  route("/pricing", "pricing");

  g.guide = page("Choosing a water heater", "Tank or tankless, which size, and what each costs to run.", [
    article("guide", [
      text("guide-h", "Choosing a water heater", "h1", { size: "2xl", weight: "bold" }),
      i("guide-body", "richtext@1", {
        doc: doc(
          "A tank heater keeps 40 to 80 gallons hot and costs less to buy. A tankless heater heats water as it flows and costs less to run.",
          "For two people, 40 gallons is usually enough; for a family of four, 50 to 60.",
          "If you are not sure, use our cost calculator on the prices page, or ask us for a quote.",
        ),
      }),
    ]),
    cta("guide-cta"),
  ]);
  route("/guides/choosing-a-water-heater", "guide");

  const qa = (prefix: string, pairs: readonly (readonly [string, string])[]) =>
    pairs.map(([q, a], n) => i(`${prefix}${n}`, "marketing.faq-item@1", { question: q, answer: doc(a) }));
  g.glossary = page("Plumbing glossary", "Plumbing words, in plain English.", [
    i(
      "glossary",
      "marketing.faq@1",
      { heading: "Plumbing glossary" },
      {
        items: qa("g", [
          ["Shut-off valve", "The valve that stops water to the house or to one fixture."],
          ["P-trap", "The U-shaped pipe under a sink that holds water and keeps sewer gas out."],
          ["Anode rod", "A metal rod in a tank heater that corrodes so the tank does not."],
          ["Water jetting", "Clearing a drain with water at high pressure."],
        ]),
      },
    ),
  ]);
  route("/glossary", "glossary");

  g.faq = page("Frequently asked questions", "Prices, timing, warranties, and areas.", [
    i(
      "faq",
      "marketing.faq@1",
      { heading: "Frequently asked questions" },
      {
        items: qa("f", [
          ["How much is a call-out?", "$89, which covers the first 30 minutes of work."],
          ["Do you work weekends?", "Yes, for emergencies. Other jobs are booked Monday to Saturday."],
          ["Is the work guaranteed?", "Every repair has a one-year warranty on parts and labour."],
          ["Which payment methods do you take?", "Cards, bank transfer, and cash."],
        ]),
      },
    ),
    cta("faq-cta"),
  ]);
  route("/faq", "faq");

  g.contact = page("Get a quote", "Tell us what you need, and we send a quote within one business day.", [
    article("contact", [
      text("contact-h", "Get a quote", "h1", { size: "2xl", weight: "bold" }),
      text("contact-intro", `Or call ${BUSINESS.phone}.`),
      i("contact-form", "form@1", { form: "form:quote" }),
    ]),
  ]);
  route("/contact", "contact");

  g.share = page("Share your experience", "Tell other customers what it was like to work with us.", [
    article("share", [
      text("share-h", "Share your experience", "h1", { size: "2xl", weight: "bold" }),
      i("share-form", "form@1", { form: "form:testimonial" }),
    ]),
  ]);
  route("/share", "share");

  const legal = [
    [
      "privacy",
      "Privacy",
      "We keep what you send us to answer your request and do the work, and delete it after two years. We never sell it.",
    ],
    ["terms", "Terms", "Quotes are valid for 30 days. Work is guaranteed for one year on parts and labour."],
  ] as const;
  for (const [slug, title, body] of legal) {
    g[slug] = page(title, `${title} at ${BUSINESS.name}.`, [
      article(slug, [text(`${slug}-h`, title, "h1", { size: "2xl", weight: "bold" }), i(`${slug}-body`, "richtext@1", { doc: doc(body) })]),
    ]);
    route(`/${slug}`, slug);
  }
  return g;
}

/**
 * The node that cites a testimonial's record, as a draft. Shown only once approved: approve it in a
 * later change, or (as marketing.testimonial.cite does) mark it approved in the change that places
 * it, so that change set's own approval is the person's review of the words.
 */
export function citeTestimonial(record: string): Operation[] {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record))
    throw new Error(
      `"${record}" is not a record id. Use the id of a record in the testimonials collection (GET /_enid/api/records?collection=testimonials).`,
    );
  return [{ op: "createNode", nodeId: `testimonial:${record}`, type: "testimonial", data: { record, status: "draft" } }];
}
