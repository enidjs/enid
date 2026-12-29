/**
 * The restaurant starter: create-enid-app my-place --template restaurant.
 *
 * Evening service: bottle green, butter yellow, a large serif, and the menu set like a printed one.
 * Pages: home, menu, book a table, find us. A booking is a request the restaurant answers, because
 * a restaurant has many tables at one time.
 */
import {
  band,
  col,
  footer,
  header,
  n,
  pagesOf,
  picture,
  priced,
  questions,
  row,
  t,
  times,
  type Instance,
  type Starter,
  type StarterPage,
} from "./starter-kit";

const THEME = {
  tokens: {
    color: {
      background: "#14231c",
      surface: "#1d3228",
      muted: "#0e1a14",
      text: "#f7efdb",
      textMuted: "#bcc6b2",
      accent: "#f2c14e",
      accentText: "#14231c",
      border: "#3b5647",
      danger: "#ff9d8a",
    },
    font: { body: "open-runde", heading: "noto-serif-display" },
    type: { base: 17, scale: "1.25" },
    radius: "none",
    radiusButton: "full",
    contentWidth: 1200,
  },
} as const;

const PAGES: readonly StarterPage[] = [
  {
    id: "home",
    path: "/",
    nav: null,
    title: "Dinner, cooked over fire",
    description: "A small dining room, an open fire, and a short menu that changes with the season. See what is on, and book a table.",
  },
  {
    id: "menu",
    path: "/menu",
    nav: "Menu",
    title: "This season's menu",
    description: "Small plates, mains from the fire, and puddings, with prices. Tell us about allergies and we will cook around them.",
  },
  {
    id: "book",
    path: "/book",
    nav: "Book a table",
    title: "Book a table for dinner",
    description: "Ask for a table in under a minute: the day, the time, and how many of you. We confirm every booking by email.",
  },
  {
    id: "visit",
    path: "/visit",
    nav: "Find us",
    title: "Where we are and when we open",
    description: "Our address, opening hours, how to get here, and answers about children, dogs, groups, and getting around the room.",
  },
];

const PLATES = [
  ["Charred bread", "5", "Cultured butter, sea salt"],
  ["Burnt leeks", "9", "Hazelnut, egg yolk, chive"],
  ["Smoked trout", "11", "Pickled cucumber, dill, rye"],
] as const;
const MAINS = [
  ["Whole sea bream", "24", "Lemon, brown butter, capers"],
  ["Hen of the woods", "19", "Barley, tarragon, aged cheese"],
  ["Pork chop on the bone", "23", "Apple, mustard, sage"],
] as const;
const PUDDINGS = [
  ["Burnt honey tart", "8", "Crème fraîche"],
  ["Chocolate, salt, olive oil", "8", "Served cold, with a spoon"],
] as const;

const course = (id: string, title: string, dishes: readonly (readonly [string, string, string])[]): Instance =>
  n(`${id}-row`, "grid@1", { columns: 1, columnsLg: 12, gap: "lg" }, [
    n(`${id}-h-box`, "box@1", { spanLg: 4 }, [t(`${id}-h`, title, { as: "h2", size: "2xl", weight: "regular" })]),
    n(`${id}-list`, "box@1", { spanLg: 8 }, [
      col(
        `${id}-dishes`,
        "lg",
        dishes.map(([name, price, line], i) => priced(`${id}-d${i + 1}`, name, price, line)),
      ),
    ]),
  ]);

const bookBand = (id: string): Instance =>
  band(`${id}-end`, "accent", [
    row(`${id}-end-r`, { justify: "between", align: "center", gap: "lg", wrap: true }, [
      t(`${id}-end-h`, "There is a table by the fire", { as: "h2", size: "2xl", weight: "regular" }),
      n(`${id}-end-b`, "button@1", { label: "Book a table", href: "/book", variant: "secondary", size: "lg" }),
    ]),
  ]);

function main(name: string): Record<string, Instance[]> {
  return {
    home: [
      n("home-hero", "box@1", { as: "section", width: "content", padding: "xl" }, [
        n("home-hero-g", "grid@1", { columns: 1, columnsLg: 12, gap: "lg", align: "end" }, [
          n("home-hero-l", "box@1", { spanLg: 8 }, [
            t("home-h", "Dinner, cooked over fire", { as: "h1", size: "display", weight: "regular" }),
          ]),
          n("home-hero-r", "box@1", { spanLg: 4 }, [
            col("home-hero-rs", "md", [
              t("home-lede", `${name} is a small dining room with an open fire and a menu that fits on one page.`, {
                size: "lg",
                tone: "muted",
              }),
              row("home-go", { gap: "sm", wrap: true }, [
                n("home-book", "button@1", { label: "Book a table", href: "/book", size: "lg" }),
                n("home-menu", "button@1", { label: "See the menu", href: "/menu", variant: "secondary", size: "lg" }),
              ]),
            ]),
          ]),
        ]),
      ]),
      n("home-picture", "box@1", { width: "content", padding: "none" }, [
        picture(
          "home-img",
          "/table.svg",
          "A table laid for dinner: a whole fish, a glass of red wine, a bottle, and a lit candle",
          1600,
          760,
          true,
        ),
      ]),
      band("home-tonight", "none", [
        t("home-tonight-e", "On the menu", { variant: "eyebrow" }),
        n("home-tonight-g", "grid@1", { columns: 1, columnsMd: 3, gap: "lg" }, [
          ...[PLATES[1], MAINS[0], PUDDINGS[0]].map(([dish, price, line], i) =>
            col(`home-dish${i + 1}`, "xs", [
              t(`home-dish${i + 1}-n`, dish, { as: "h2", size: "2xl", weight: "regular" }),
              t(`home-dish${i + 1}-l`, line, { tone: "muted" }),
              t(`home-dish${i + 1}-p`, price, { size: "lg" }),
            ]),
          ),
        ]),
        n("home-all", "link@1", { href: "/menu", text: "Read the whole menu" }),
      ]),
      bookBand("home"),
    ],
    menu: [
      n("menu-top", "box@1", { as: "section", width: "content", padding: "xl" }, [
        col("menu-top-s", "md", [
          t("menu-h", "The menu", { as: "h1", size: "display", weight: "regular" }),
          t("menu-lede", "It changes with the season. Tell us about allergies when you book, and we will cook around them.", {
            size: "lg",
            tone: "muted",
          }),
        ]),
      ]),
      n("menu-body", "box@1", { as: "section", width: "content", padding: "xl" }, [
        col("menu-s", "xl", [
          course("menu-plates", "To start", PLATES),
          course("menu-mains", "From the fire", MAINS),
          course("menu-puddings", "To finish", PUDDINGS),
        ]),
      ]),
      bookBand("menu"),
    ],
    book: [
      n("book-body", "box@1", { as: "section", width: "content", padding: "xl" }, [
        n("book-g", "grid@1", { columns: 1, columnsLg: 12, gap: "xl" }, [
          n("book-l", "box@1", { spanLg: 5 }, [
            col("book-ls", "md", [
              t("book-h", "Book a table", { as: "h1", size: "display", weight: "regular" }),
              t("book-lede", "Tell us the day, the time, and how many of you. We answer by email, and the table is yours once we do.", {
                size: "lg",
                tone: "muted",
              }),
              t("book-large", "More than eight? Write it in the note and we will arrange the room.", { tone: "muted" }),
            ]),
          ]),
          n("book-r", "box@1", { spanLg: 7, background: "surface", padding: "lg" }, [n("book-form", "form@1", { form: "form:booking" })]),
        ]),
      ]),
    ],
    visit: [
      n("visit-top", "box@1", { as: "section", width: "content", padding: "xl" }, [
        n("visit-g", "grid@1", { columns: 1, columnsLg: 12, gap: "xl" }, [
          n("visit-l", "box@1", { spanLg: 7 }, [
            col("visit-ls", "md", [
              t("visit-h", "Find us", { as: "h1", size: "display", weight: "regular" }),
              t("visit-a", "12 Sample Street, Your Town", { size: "xl" }),
              t("visit-how", "Say how people get here: the nearest station, where to park, which door.", { tone: "muted" }),
            ]),
          ]),
          n("visit-r", "box@1", { spanLg: 5, background: "surface", padding: "lg" }, [
            col("visit-hours", "md", [
              t("visit-hours-h", "Opening hours", { as: "h2", size: "xl", weight: "regular" }),
              ...[
                ["Wednesday to Friday", "18:00 to 22:30"],
                ["Saturday", "17:00 to 23:00"],
                ["Sunday", "12:00 to 17:00"],
                ["Monday and Tuesday", "Closed"],
              ].map(([day, hours], i) =>
                row(`visit-d${i + 1}`, { justify: "between", gap: "md" }, [
                  t(`visit-d${i + 1}-d`, day as string, { as: "span" }),
                  t(`visit-d${i + 1}-t`, hours as string, { as: "span", tone: "muted", align: "end" }),
                ]),
              ),
            ]),
          ]),
        ]),
      ]),
      n("visit-more", "box@1", { as: "section", width: "content", padding: "xl" }, [
        col("visit-qs", "sm", [
          t("visit-q-h", "Before you come", { as: "h2", size: "2xl", weight: "regular" }),
          ...questions("visit", [
            ["Are children welcome?", "Yes, at any time. Say so when you book and we will keep a high chair for you."],
            ["Can you cook for allergies?", "Tell us when you book. The kitchen is small, so we need to know before the day."],
            ["Is there a step at the door?", "Describe the entrance, the space between tables, and the toilets here."],
          ]),
        ]),
      ]),
      bookBand("visit"),
    ],
  };
}

const TABLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="760" viewBox="0 0 1600 760" role="img" aria-label="A table laid for dinner">
  <rect width="1600" height="760" fill="#1d3228"/>
  <path d="M1060 500V250a190 190 0 0 1 380 0v250z" fill="#0e1a14"/>
  <circle cx="1160" cy="184" r="40" fill="#f7efdb"/>
  <path d="M1250 60v440M1060 270h380" stroke="#1d3228" stroke-width="14"/>
  <circle cx="330" cy="300" r="250" fill="#26402f"/>
  <circle cx="330" cy="300" r="150" fill="#31533d"/>
  <rect y="500" width="1600" height="260" fill="#f2c14e"/>
  <path d="M0 500h1600v18H0z" fill="#d9a531"/>
  <rect x="302" y="352" width="56" height="200" fill="#f7efdb"/>
  <path d="M330 240c36 44 38 86 0 108-38-22-36-64 0-108z" fill="#f2c14e"/>
  <path d="M330 288c16 22 17 42 0 54-17-12-16-32 0-54z" fill="#e4572e"/>
  <ellipse cx="330" cy="556" rx="84" ry="18" fill="#14231c"/>
  <path d="M520 560V300c0-34 30-44 30-84v-86h56v86c0 40 30 50 30 84v260z" fill="#3f7355"/>
  <rect x="544" y="112" width="68" height="44" fill="#e4572e"/>
  <rect x="520" y="352" width="116" height="124" fill="#f7efdb"/>
  <path d="M542 388h72M542 412h72M542 436h44" stroke="#14231c" stroke-width="8"/>
  <path d="M1190 262h180c10 118-22 176-78 184v104h52v18h-128v-18h52V446c-56-8-88-66-78-184z" fill="#f7efdb"/>
  <path d="M1204 330h152c-4 66-30 98-76 100-46-2-72-34-76-100z" fill="#b8322a"/>
  <ellipse cx="910" cy="612" rx="312" ry="92" fill="#d9a531"/>
  <ellipse cx="910" cy="596" rx="312" ry="92" fill="#f7efdb"/>
  <ellipse cx="910" cy="596" rx="236" ry="62" fill="#e9dfc4"/>
  <path d="M690 590c70-74 236-86 344-8l84-52c-10 40-10 72 6 118l-92-42c-110 74-272 60-342-16z" fill="#e4572e"/>
  <path d="M770 552c22 26 22 56 0 88" stroke="#f7efdb" stroke-width="8" fill="none"/>
  <path d="M846 560l26 34-26 34M904 556l26 38-26 38M962 562l22 32-22 34" stroke="#b8322a" stroke-width="8" fill="none"/>
  <circle cx="732" cy="584" r="9" fill="#14231c"/>
  <circle cx="1150" cy="664" r="44" fill="#f7efdb"/>
  <circle cx="1150" cy="664" r="35" fill="#f2c14e"/>
  <path d="M1150 629v70M1115 664h70M1125 639l50 50M1175 639l-50 50" stroke="#f7efdb" stroke-width="5"/>
</svg>
`;

export const RESTAURANT: Starter = {
  id: "restaurant",
  line: "a menu, opening hours, and table bookings",
  pages: PAGES,
  images: { "table.svg": TABLE_SVG },
  links: { referrals: { collection: "bookings" } },
  readme: [
    "**Four pages**: home, a priced menu, booking, and where you are with your hours.",
    "**Table bookings** as records. Each is a request: you answer it, because you have more than one table at a time.",
  ],
  graph(name) {
    return {
      theme: { type: "theme", data: structuredClone(THEME) as unknown as Record<string, unknown> },
      "collection:bookings": {
        type: "collection",
        data: {
          name: "bookings",
          label: "Table bookings",
          retentionDays: 365,
          fields: {
            date: { type: "date", label: "Day", notBefore: "today" },
            time: { type: "enum", label: "Time", options: times(["17:30", "18:00", "18:30", "19:00", "19:30", "20:00", "20:30", "21:00"]) },
            party: { type: "number", label: "How many of you?", min: 1, max: 30, integer: true },
            name: { type: "text", label: "Your name", max: 120 },
            email: { type: "email", label: "Email" },
            phone: { type: "tel", label: "Phone" },
            message: { type: "longtext", label: "Allergies, or anything we should know", max: 2000 },
          },
        },
      },
      "form:booking": {
        type: "form",
        data: {
          title: "Ask for a table",
          collection: "bookings",
          steps: [
            {
              id: "table",
              fields: [
                { field: "date", required: true },
                { field: "time", required: true },
                { field: "party", required: true },
                { field: "name", required: true },
                { field: "email", required: true },
                { field: "phone" },
                { field: "message" },
              ],
            },
          ],
          consent: { text: "You may contact me about this booking.", version: "1" },
          successMessage: "Thank you. We will confirm your table by email.",
        },
      },
      ...pagesOf(
        PAGES,
        main(name),
        header(name, PAGES, { label: "Book a table", href: "/book" }),
        footer(name, PAGES, [
          ["where", "Where", "12 Sample Street, Your Town"],
          ["when", "When", "Wednesday to Sunday"],
          ["mail", "Write", "hello@example.com"],
        ]),
      ),
    };
  },
};
