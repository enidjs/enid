/**
 * The salon starter: create-enid-app my-salon --template salon. For hair, beauty, barbers, massage:
 * one person's time, booked by the slot.
 *
 * Pink from edge to edge with crimson type, round shapes, and a price list that is the page.
 * Pages: home, prices, book, about. Each time can be booked once (the collection's oneFor), and a
 * connected site can ask which times are free once the owner approves it.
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
      background: "#fbd9dc",
      surface: "#fff5f4",
      muted: "#f5c3c9",
      text: "#3b0a1a",
      textMuted: "#6f2f40",
      accent: "#9c0f36",
      accentText: "#fff5f4",
      border: "#e39daa",
      danger: "#8a1c0a",
    },
    font: { body: "open-runde", heading: "open-runde" },
    type: { base: 17, scale: "1.25" },
    radius: "xl",
    radiusButton: "full",
    contentWidth: 1160,
  },
} as const;

const PAGES: readonly StarterPage[] = [
  {
    id: "home",
    path: "/",
    nav: null,
    title: "Hair that still looks good on day ten",
    description: "Cuts, colour, and care from one pair of hands. See the prices, pick a free time, and book it in under a minute.",
  },
  {
    id: "prices",
    path: "/prices",
    nav: "Prices",
    title: "Prices for cuts, colour, and care",
    description: "Every price in one place, with how long each appointment takes. What you see here is what you pay on the day.",
  },
  {
    id: "book",
    path: "/book",
    nav: "Book",
    title: "Book your appointment",
    description: "Choose a day and a time and it is yours. Nobody else can take the same time, and we write to you before the day.",
  },
  {
    id: "about",
    path: "/about",
    nav: "About",
    title: "Who will be doing your hair",
    description: "Who we are, how an appointment goes, and answers about patch tests, changing a booking, and bringing a photo.",
  },
];

const CUTS = [
  ["Cut and finish", "£48", "60 minutes. Wash, cut, and dry"],
  ["Short cut", "£32", "40 minutes. Clippers, scissors, or both"],
  ["Fringe or tidy-up", "£12", "15 minutes, between cuts"],
] as const;
const COLOUR = [
  ["Roots", "£58", "90 minutes. Includes the finish"],
  ["All-over colour", "£84", "2 hours. Includes the finish"],
  ["Highlights", "From £110", "3 hours. The price is agreed before we start"],
] as const;

const list = (id: string, title: string, items: readonly (readonly [string, string, string])[]): Instance =>
  n(id, "box@1", { as: "article", background: "surface", rounded: true, padding: "xl" }, [
    col(`${id}-s`, "lg", [
      t(`${id}-h`, title, { as: "h2", size: "2xl", weight: "bold" }),
      ...items.map(([a, b, c], i) => priced(`${id}-${i + 1}`, a, b, c)),
    ]),
  ]);

const bookBand = (id: string): Instance =>
  band(`${id}-end`, "accent", [
    row(`${id}-end-r`, { justify: "between", align: "center", gap: "lg", wrap: true }, [
      t(`${id}-end-h`, "Pick a time that is free", { as: "h2", size: "2xl", weight: "bold" }),
      n(`${id}-end-b`, "button@1", { label: "Book now", href: "/book", variant: "secondary", size: "lg" }),
    ]),
  ]);

function main(name: string): Record<string, Instance[]> {
  return {
    home: [
      n("home-hero", "box@1", { as: "section", width: "content", padding: "xl" }, [
        n("home-hero-g", "grid@1", { columns: 1, columnsLg: 12, gap: "xl", align: "center" }, [
          n("home-hero-l", "box@1", { spanLg: 7 }, [
            col("home-hero-s", "md", [
              t("home-h", "Hair that still looks good on day ten", { as: "h1", size: "display", weight: "bold" }),
              t("home-lede", `${name} is one chair and one pair of hands, so you get the same person every time.`, {
                size: "lg",
                tone: "muted",
              }),
              row("home-go", { gap: "sm", wrap: true }, [
                n("home-book", "button@1", { label: "Book now", href: "/book", size: "lg" }),
                n("home-prices", "button@1", { label: "See prices", href: "/prices", variant: "secondary", size: "lg" }),
              ]),
            ]),
          ]),
          n("home-hero-r", "box@1", { spanLg: 5 }, [
            picture("home-img", "/hair.svg", "Long waves of red and pink hair with a comb running through them", 960, 1080, true),
          ]),
        ]),
      ]),
      n("home-lists", "box@1", { as: "section", width: "content", padding: "xl" }, [
        n("home-lists-g", "grid@1", { columns: 1, columnsMd: 2, gap: "md" }, [
          list("home-cuts", "Cuts", CUTS),
          list("home-colour", "Colour", COLOUR),
        ]),
      ]),
      bookBand("home"),
    ],
    prices: [
      n("prices-top", "box@1", { as: "section", width: "content", padding: "xl" }, [
        col("prices-s", "md", [
          t("prices-h", "Prices", { as: "h1", size: "display", weight: "bold" }),
          t("prices-lede", "What you see is what you pay. If your hair needs longer, we agree the price before we start.", {
            size: "lg",
            tone: "muted",
          }),
        ]),
      ]),
      n("prices-body", "box@1", { as: "section", width: "content", padding: "xl" }, [
        n("prices-g", "grid@1", { columns: 1, columnsMd: 2, gap: "md" }, [
          list("prices-cuts", "Cuts", CUTS),
          list("prices-colour", "Colour", COLOUR),
        ]),
      ]),
      bookBand("prices"),
    ],
    book: [
      n("book-body", "box@1", { as: "section", width: "content", padding: "xl" }, [
        n("book-g", "grid@1", { columns: 1, columnsLg: 12, gap: "xl" }, [
          n("book-l", "box@1", { spanLg: 5 }, [
            col("book-s", "md", [
              t("book-h", "Book now", { as: "h1", size: "display", weight: "bold" }),
              t("book-lede", "Choose a day and a time. If someone has it already, the form tells you and you pick another.", {
                size: "lg",
                tone: "muted",
              }),
              row("book-note", { gap: "sm", align: "start" }, [
                n("book-note-i", "icon@1", { name: "clock", tone: "accent" }),
                t("book-note-t", "Colour takes longer. Say so in the note and we will keep enough time."),
              ]),
            ]),
          ]),
          n("book-r", "box@1", { spanLg: 7, background: "surface", rounded: true, padding: "xl" }, [
            n("book-form", "form@1", { form: "form:appointment" }),
          ]),
        ]),
      ]),
    ],
    about: [
      n("about-top", "box@1", { as: "section", width: "content", padding: "xl" }, [
        col("about-s", "md", [
          t("about-h", "One chair, no rush", { as: "h1", size: "display", weight: "bold" }),
          t(
            "about-lede",
            "Say who you are, how long you have done this, and what people come back for. Two or three sentences is enough.",
            { size: "lg", tone: "muted" },
          ),
        ]),
      ]),
      n("about-more", "box@1", { as: "section", width: "content", padding: "xl" }, [
        n("about-box", "box@1", { background: "surface", rounded: true, padding: "xl" }, [
          col("about-qs", "sm", [
            t("about-q-h", "Good to know", { as: "h2", size: "2xl", weight: "bold" }),
            ...questions("about", [
              ["Do I need a patch test?", "Yes, before a first colour. It takes five minutes, two days ahead, and it is free."],
              ["Can I change my booking?", "Yes. Write to us as soon as you know, and we will free the time for someone else."],
              ["Should I bring a photo?", "Please do. A photo you like and one you do not are both useful."],
            ]),
          ]),
        ]),
      ]),
      bookBand("about"),
    ],
  };
}

/** Waves of hair, drawn as thick lines side by side, and a comb. */
function hairSvg(): string {
  const colours = ["#9c0f36", "#c8325a", "#e8798f", "#7a0929", "#d94f70", "#f29aa9"];
  const waves = Array.from({ length: 17 }, (_, i) => {
    const x = -130 + i * 74;
    return `  <path d="M${x} -40C${x + 190} 190 ${x - 150} 360 ${x + 60} 580S${x + 220} 900 ${x + 20} 1130" stroke="${colours[(i * 5) % colours.length]}"/>`;
  });
  const teeth = Array.from(
    { length: 15 },
    (_, i) => `    <rect x="${24 + i * 34}" y="70" width="16" height="${i === 0 || i === 14 ? 190 : 176}" rx="8"/>`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="1080" viewBox="0 0 960 1080" role="img" aria-label="Waves of hair and a comb">
  <rect width="960" height="1080" fill="#7a0929"/>
  <g fill="none" stroke-width="76">
${waves.join("\n")}
  </g>
  <g transform="translate(250 560) rotate(-16)" fill="#fff5f4">
    <rect width="540" height="96" rx="30"/>
${teeth.join("\n")}
  </g>
</svg>
`;
}

export const SALON: Starter = {
  id: "salon",
  line: "a price list and appointments nobody can double-book",
  pages: PAGES,
  images: { "hair.svg": hairSvg() },
  links: { availability: { collection: "bookings" }, referrals: { collection: "bookings" } },
  readme: [
    "**Four pages**: home, prices, booking, and about.",
    "**Appointments** as records. Each day and time can be booked once: a second person is told to choose another. Archive a booking to free its time.",
  ],
  graph(name) {
    return {
      theme: { type: "theme", data: structuredClone(THEME) as unknown as Record<string, unknown> },
      "collection:bookings": {
        type: "collection",
        data: {
          name: "bookings",
          label: "Appointments",
          retentionDays: 365,
          oneFor: ["date", "time"],
          fields: {
            interest: {
              type: "enum",
              label: "What would you like?",
              options: [
                { value: "cut", label: "Cut and finish" },
                { value: "short", label: "Short cut" },
                { value: "tidy", label: "Fringe or tidy-up" },
                { value: "colour", label: "Colour" },
              ],
            },
            date: { type: "date", label: "Day", notBefore: "today" },
            time: { type: "enum", label: "Time", options: times(["09:00", "10:30", "12:00", "13:30", "15:00", "16:30"]) },
            name: { type: "text", label: "Your name", max: 120 },
            email: { type: "email", label: "Email" },
            phone: { type: "tel", label: "Phone" },
            message: { type: "longtext", label: "Anything we should know", max: 2000 },
          },
        },
      },
      "form:appointment": {
        type: "form",
        data: {
          title: "Choose your time",
          collection: "bookings",
          steps: [
            {
              id: "time",
              fields: [
                { field: "interest", required: true },
                { field: "date", required: true },
                { field: "time", required: true },
                { field: "name", required: true },
                { field: "email", required: true },
                { field: "phone" },
                { field: "message" },
              ],
            },
          ],
          consent: { text: "You may contact me about this appointment.", version: "1" },
          successMessage: "That time is yours. We will write to you before the day.",
        },
      },
      ...pagesOf(
        PAGES,
        main(name),
        header(name, PAGES, { label: "Book now", href: "/book" }),
        footer(name, PAGES, [
          ["where", "Where", "12 Sample Street, Your Town"],
          ["when", "When", "Tuesday to Saturday, 9 to 6"],
          ["mail", "Write", "hello@example.com"],
        ]),
      ),
    };
  },
};
