/**
 * The trades starter: create-enid-app my-firm --template trades. For plumbers, electricians,
 * builders, cleaners: work at someone's home, priced before it starts.
 *
 * A job sheet in high-visibility yellow: black rules, square corners, a typewriter face for the
 * headings. Pages: home, prices, how we work, get a quote.
 */
import {
  band,
  col,
  footer,
  header,
  n,
  pagesOf,
  picture,
  questions,
  row,
  t,
  type Instance,
  type Starter,
  type StarterPage,
} from "./starter-kit";

const THEME = {
  tokens: {
    color: {
      background: "#ffd42a",
      surface: "#fffdf3",
      muted: "#ffe783",
      text: "#15130c",
      textMuted: "#4a4320",
      accent: "#15130c",
      accentText: "#ffd42a",
      border: "#15130c",
      danger: "#8f1206",
    },
    font: { body: "humanist", heading: "mono" },
    type: { base: 17, scale: "1.2" },
    radius: "none",
    contentWidth: 1200,
  },
} as const;

const PAGES: readonly StarterPage[] = [
  {
    id: "home",
    path: "/",
    nav: null,
    title: "Fixed today, priced before we start",
    description: "Repairs and installations at home, with a written price before any work starts. Tell us what is wrong and get a quote.",
  },
  {
    id: "prices",
    path: "/prices",
    nav: "Prices",
    title: "What each job costs",
    description: "Our call-out, hourly, and fixed prices, and what each one includes. You agree the price before we pick up a tool.",
  },
  {
    id: "work",
    path: "/how-we-work",
    nav: "How we work",
    title: "How a job goes, step by step",
    description: "From your first message to the tidy-up: what happens, when, and what we promise if something is not right afterwards.",
  },
  {
    id: "quote",
    path: "/quote",
    nav: "Get a quote",
    title: "Tell us what needs doing",
    description:
      "Describe the job, say how soon you need it, and we send a written price. Asking costs nothing and commits you to nothing.",
  },
];

const JOBS = [
  ["Repairs", "From £75", "Leaks, faults, and things that stopped working. The first hour is included."],
  ["Installations", "Fixed price", "New fittings and appliances, supplied by you or by us."],
  ["Safety checks", "£95", "A full check with a written report the same day."],
  ["Bigger jobs", "Quoted", "A visit first, then a written price and a start date."],
] as const;

const jobs = (id: string, level: "h2" | "h3"): Instance =>
  n(`${id}-g`, "grid@1", { columns: 1, columnsMd: 2, columnsLg: 4, gap: "md" }, [
    ...JOBS.map(([name, price, line], i) =>
      n(`${id}-${i + 1}`, "box@1", { as: "article", background: "surface", border: true, padding: "lg" }, [
        col(`${id}-${i + 1}-s`, "sm", [
          t(`${id}-${i + 1}-n`, name, { as: level, size: "xl" }),
          t(`${id}-${i + 1}-p`, price, { size: "lg", weight: "bold" }),
          t(`${id}-${i + 1}-l`, line),
        ]),
      ]),
    ),
  ]);

const quoteBand = (id: string): Instance =>
  band(`${id}-end`, "accent", [
    row(`${id}-end-r`, { justify: "between", align: "center", gap: "lg", wrap: true }, [
      t(`${id}-end-h`, "What needs fixing?", { as: "h2", size: "2xl" }),
      n(`${id}-end-b`, "button@1", { label: "Get a quote", href: "/quote", variant: "secondary", size: "lg" }),
    ]),
  ]);

function main(name: string): Record<string, Instance[]> {
  return {
    home: [
      n("home-hero", "box@1", { as: "section", width: "content", padding: "xl" }, [
        col("home-hero-s", "lg", [
          t("home-h", "Fixed today. Priced before we start.", { as: "h1", size: "display", weight: "bold" }),
          n("home-hero-g", "grid@1", { columns: 1, columnsLg: 12, gap: "lg", align: "end" }, [
            n("home-hero-l", "box@1", { spanLg: 7 }, [
              t(
                "home-lede",
                `${name} does repairs and installations at home. You get a written price first, and nothing starts until you say yes.`,
                { size: "xl" },
              ),
            ]),
            n("home-hero-r", "box@1", { spanLg: 5 }, [
              row("home-go", { gap: "sm", wrap: true }, [
                n("home-quote", "button@1", { label: "Get a quote", href: "/quote", size: "lg" }),
                n("home-prices", "button@1", { label: "See prices", href: "/prices", variant: "secondary", size: "lg" }),
              ]),
            ]),
          ]),
        ]),
      ]),
      n("home-picture", "box@1", { padding: "none" }, [
        picture("home-img", "/pipes.svg", "A run of pipes with a valve, a pressure gauge, and one drip", 1920, 520, true),
      ]),
      band("home-jobs", "surface", [t("home-jobs-h", "What we do", { as: "h2", size: "2xl" }), jobs("home-job", "h3")]),
      quoteBand("home"),
    ],
    prices: [
      n("prices-top", "box@1", { as: "section", width: "content", padding: "xl" }, [
        col("prices-s", "lg", [
          t("prices-h", "What it costs", { as: "h1", size: "display", weight: "bold" }),
          t("prices-lede", "You agree a price before we pick up a tool. If we find something else, we stop and ask.", { size: "xl" }),
          jobs("prices-job", "h2"),
        ]),
      ]),
      quoteBand("prices"),
    ],
    work: [
      n("work-top", "box@1", { as: "section", width: "content", padding: "xl" }, [
        col("work-s", "lg", [
          t("work-h", "How a job goes", { as: "h1", size: "display", weight: "bold" }),
          n("work-steps", "grid@1", { columns: 1, columnsMd: 3, gap: "md" }, [
            ...[
              ["1", "You tell us", "What is wrong, where you are, and how soon it matters."],
              ["2", "We price it", "In writing, within one working day. A visit first if we need to see it."],
              ["3", "We fix it", "On the day we said. We test it with you and take the rubbish away."],
            ].map(([num, title, line]) =>
              n(`work-${num}`, "box@1", { as: "article", background: "surface", border: true, padding: "lg" }, [
                col(`work-${num}-s`, "sm", [
                  t(`work-${num}-t`, `${num}. ${title}`, { as: "h2", size: "xl" }),
                  t(`work-${num}-l`, line as string),
                ]),
              ]),
            ),
          ]),
        ]),
      ]),
      band("work-more", "surface", [
        t("work-q-h", "Before you ask", { as: "h2", size: "2xl" }),
        col(
          "work-qs",
          "none",
          questions("work", [
            ["What if it goes wrong again?", "Say how long you guarantee the work, and what you do about it."],
            ["Do you work evenings and weekends?", "Say when, and whether it costs more."],
            ["Which areas do you cover?", "List the towns or postcodes. People look for their own name here."],
          ]),
        ),
      ]),
      quoteBand("work"),
    ],
    quote: [
      n("quote-body", "box@1", { as: "section", width: "content", padding: "xl" }, [
        n("quote-g", "grid@1", { columns: 1, columnsLg: 12, gap: "xl" }, [
          n("quote-l", "box@1", { spanLg: 5 }, [
            col("quote-s", "md", [
              t("quote-h", "Tell us what needs doing", { as: "h1", size: "display", weight: "bold" }),
              t("quote-lede", "We send a written price within one working day. Asking costs nothing.", { size: "lg" }),
              row("quote-phone", { gap: "sm", align: "center" }, [
                n("quote-phone-i", "icon@1", { name: "phone" }),
                t("quote-phone-t", "Urgent? Call 01632 960 000", { as: "strong" }),
              ]),
            ]),
          ]),
          n("quote-r", "box@1", { spanLg: 7, background: "surface", border: true, padding: "lg" }, [
            n("quote-form", "form@1", { form: "form:quote" }),
          ]),
        ]),
      ]),
    ],
  };
}

const PIPES_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="520" viewBox="0 0 1920 520" role="img" aria-label="A run of pipes">
  <rect width="1920" height="520" fill="#15130c"/>
  <g fill="none" stroke-linejoin="round">
    <path d="M-40 150h500a60 60 0 0 1 60 60v110a60 60 0 0 0 60 60h760a60 60 0 0 0 60-60V200a60 60 0 0 1 60-60h520" stroke="#ffd42a" stroke-width="84"/>
    <path d="M-40 136h500a74 74 0 0 1 74 74v110a46 46 0 0 0 46 46h760a46 46 0 0 0 46-46V200a74 74 0 0 1 74-74h520" stroke="#ffe783" stroke-width="16"/>
    <path d="M980 422v140" stroke="#ffd42a" stroke-width="60"/>
  </g>
  <g fill="#fffdf3">
    <rect x="380" y="92" width="44" height="116"/><rect x="462" y="250" width="116" height="44"/>
    <rect x="640" y="322" width="44" height="116"/><rect x="1240" y="322" width="44" height="116"/>
    <rect x="1342" y="226" width="116" height="44"/><rect x="1540" y="82" width="44" height="116"/>
    <rect x="936" y="414" width="88" height="34"/>
  </g>
  <path d="M980 338V236" stroke="#fffdf3" stroke-width="26"/>
  <rect x="880" y="204" width="200" height="46" rx="23" fill="#e5341d"/>
  <path d="M220 108V84" stroke="#fffdf3" stroke-width="30"/>
  <path d="M1720 98V74" stroke="#fffdf3" stroke-width="30"/>
  <g transform="translate(760 246)">
    <path d="M0 100V60" stroke="#fffdf3" stroke-width="26"/>
    <circle r="82" fill="#fffdf3"/><circle r="62" fill="#15130c"/>
    <path d="M-40 20A45 45 0 1 1 40 20" stroke="#ffd42a" stroke-width="10" fill="none"/>
    <path d="M0 0l30-34" stroke="#e5341d" stroke-width="10" stroke-linecap="round"/><circle r="9" fill="#fffdf3"/>
  </g>
  <path d="M1262 452c22 28 24 50 0 60-24-10-22-32 0-60z" fill="#7cc7e8"/>
</svg>
`;

export const TRADES: Starter = {
  id: "trades",
  line: "prices, how you work, and quote requests",
  pages: PAGES,
  images: { "pipes.svg": PIPES_SVG },
  links: { referrals: { collection: "quotes" } },
  readme: [
    "**Four pages**: home, prices, how a job goes, and a quote form.",
    "**Quote requests** as records, with the job, how soon, and where.",
  ],
  graph(name) {
    return {
      theme: { type: "theme", data: structuredClone(THEME) as unknown as Record<string, unknown> },
      "collection:quotes": {
        type: "collection",
        data: {
          name: "quotes",
          label: "Quote requests",
          retentionDays: 365,
          fields: {
            interest: {
              type: "enum",
              label: "What kind of job?",
              options: [
                { value: "repair", label: "A repair" },
                { value: "install", label: "An installation" },
                { value: "check", label: "A safety check" },
                { value: "bigger", label: "Something bigger" },
              ],
            },
            soon: {
              type: "enum",
              label: "How soon?",
              options: [
                { value: "today", label: "Today, if you can" },
                { value: "week", label: "This week" },
                { value: "later", label: "No hurry" },
              ],
            },
            message: { type: "longtext", label: "What needs doing?", max: 4000 },
            name: { type: "text", label: "Your name", max: 120 },
            email: { type: "email", label: "Email" },
            phone: { type: "tel", label: "Phone" },
            postcode: { type: "text", label: "Postcode", max: 12 },
          },
        },
      },
      "form:quote": {
        type: "form",
        data: {
          title: "Get a quote",
          collection: "quotes",
          steps: [
            {
              id: "job",
              fields: [
                { field: "interest", required: true },
                { field: "soon", required: true },
                { field: "message", required: true },
                { field: "name", required: true },
                { field: "email", required: true },
                { field: "phone" },
                { field: "postcode" },
              ],
            },
          ],
          consent: { text: "You may contact me about this job.", version: "1" },
          successMessage: "Thank you. We will send a written price within one working day.",
        },
      },
      ...pagesOf(
        PAGES,
        main(name),
        header(name, PAGES, { label: "Get a quote", href: "/quote" }),
        footer(name, PAGES, [
          ["phone", "Call", "01632 960 000"],
          ["when", "When", "Monday to Saturday, 8 to 6"],
          ["mail", "Write", "hello@example.com"],
        ]),
      ),
    };
  },
};
