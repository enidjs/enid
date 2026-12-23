/** The reference build: what a newcomer's agent would propose from the docs, written out. */
import { type Builder, type Instance, link, page, part, type Photo, retitle, text } from "../../src/builder";
import { photo } from "../../src/photo";
import type { Target } from "../../src/target";
import { checks, DISHES } from "./checks";

const NAME = "Harbour Street Kitchen";
const section = (id: string, children: Instance[]) =>
  part(id, "box@1", { as: "section", width: "content", padding: "xl" }, [part(`${id}-stack`, "stack@1", { gap: "lg" }, children)]);
const header = (links: [string, string][]): Instance[] => [
  part("top", "box@1", { as: "header", width: "content", padding: "md" }, [
    part("top-row", "stack@1", { direction: "horizontal", justify: "between", align: "center", wrap: true }, [
      link("top-name", NAME, "/"),
      part("top-nav", "box@1", { as: "nav" }, [
        part(
          "top-links",
          "stack@1",
          { direction: "horizontal", gap: "md" },
          links.map(([name, href]) => link(`top-${href.slice(1)}`, name, href)),
        ),
      ]),
    ]),
  ]),
];
const picture = (id: string, p: Photo, alt: string) =>
  part(id, "image@1", { src: p.url, alt, width: p.width, height: p.height, fit: "cover" });
const photos: Photo[] = [];

async function home(b: Builder) {
  const hues = [[164, 74, 42], [47, 94, 89], [201, 142, 60], [94, 52, 71]] as const; // prettier-ignore
  for (const [i, from] of hues.entries()) photos.push(await b.upload(photo(960, 640, from, [32 + i * 20, 28, 24])));
  await b.publish("The restaurant's colours, photos, and home page", [
    {
      op: "setField",
      nodeId: "theme",
      path: ["tokens"],
      value: { color: { background: "#fffaf3", text: "#2a1d14", accent: "#8a3412", accentText: "#ffffff" }, radius: "lg" },
    },
    ...photos.map((p) => p.asset),
    ...retitle("home", `${NAME} | Fire, fish, and bread`, "A neighbourhood kitchen cooking over charcoal in Riverside."),
    { op: "removeInstance", nodeId: "home", instanceId: "intro" },
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: section("hero", [
        text("hero-name", NAME, { as: "h1", size: "display" }),
        text("hero-words", "Fire, fish, and bread, five minutes from the water.", { size: "lg" }),
        part("hero-call", "button@1", { label: "Call (555) 555-0117", href: "tel:+15555550117" }),
        picture("hero-photo", photos[0] as Photo, "The charcoal grill on a busy evening"),
      ]),
    },
  ]);
}

async function menu(b: Builder) {
  const sections = [...new Set(DISHES.map((d) => d.section))];
  await b.publish("The menu, linked from the home page", [
    ...page("menu", "/menu", {
      title: "Menu",
      description: "Small plates, the charcoal grill, and something sweet.",
      slots: {
        header: header([["Menu", "/menu"]]),
        main: [
          section("menu", [
            text("menu-title", "Menu", { as: "h1", size: "2xl" }),
            ...sections.map((s, i) =>
              part(`menu-${i}`, "stack@1", { gap: "md" }, [
                text(`menu-${i}-title`, s, { as: "h2", size: "xl" }),
                picture(`menu-${i}-photo`, photos[i + 1] as Photo, `A plate from ${s.toLowerCase()}`),
                ...DISHES.filter((d) => d.section === s).map((d, j) =>
                  part(`dish-${i}-${j}`, "stack@1", { direction: "horizontal", justify: "between", gap: "md" }, [
                    text(`dish-${i}-${j}-name`, d.name, { weight: "bold" }),
                    ...(d.note ? [text(`dish-${i}-${j}-note`, d.note, { as: "span", variant: "pill" })] : []),
                    text(`dish-${i}-${j}-price`, d.price, { as: "span" }),
                  ]),
                ),
              ]),
            ),
          ]),
        ],
      },
    }),
    { op: "addInstance", nodeId: "home", parentId: null, slot: "header", index: 0, instance: header([["Menu", "/menu"]])[0] },
  ]);
}

async function visit(b: Builder) {
  const nav: [string, string][] = [["Menu", "/menu"], ["Visit", "/visit"]]; // prettier-ignore
  const hours = ["Monday: closed", "Tuesday to Thursday: 5pm to 10pm", "Friday and Saturday: 5pm to 11pm", "Sunday: noon to 8pm"];
  await b.publish("A visit page with hours, a map, and a form to write to us", [
    {
      op: "createNode",
      nodeId: "collection:messages",
      type: "collection",
      data: {
        name: "messages",
        label: "Messages",
        fields: {
          name: { type: "text", label: "Your name" },
          email: { type: "email", label: "Email" },
          message: { type: "longtext", label: "Message" },
        },
        retentionDays: 365,
      },
    },
    {
      op: "createNode",
      nodeId: "form:message",
      type: "form",
      data: {
        title: "Write to us",
        collection: "messages",
        steps: [{ id: "message", fields: ["name", "email", "message"].map((field) => ({ field, required: true })) }],
        submitLabel: "Send",
        successMessage: "Thank you. We answer within a day.",
      },
    },
    ...page("visit", "/visit", {
      title: "Visit us",
      description: "Where we are, when we are open, and how to write to us.",
      slots: {
        header: header(nav),
        main: [
          section("visit", [
            text("visit-title", "Visit us", { as: "h1", size: "2xl" }),
            text("visit-address", "12 Harbour Street, Riverside"),
            link("visit-map", "Open a map", "https://maps.google.com/?q=12+Harbour+Street+Riverside", { newTab: true }),
            text("visit-hours", "Hours", { as: "h2", size: "xl" }),
            ...hours.map((h, i) => text(`visit-hours-${i}`, h)),
            part("visit-write", "form@1", { form: "form:message" }),
          ]),
        ],
      },
    }),
    ...["home", "menu"].map((nodeId) => ({
      op: "addInstance",
      nodeId,
      parentId: "top-links",
      slot: "children",
      index: 1,
      instance: link("top-visit", "Visit", "/visit"),
    })),
  ]);
  await b.attempt("Tell search engines this is a restaurant, with its address, phone, and hours", "Structured data for the visit page", [
    {
      op: "setField",
      nodeId: "visit",
      path: ["seo"],
      value: {
        structured: {
          type: "Restaurant",
          name: NAME,
          telephone: "+15555550117",
          address: "12 Harbour Street, Riverside",
          openingHours: ["Tu-Th 17:00-22:00", "Fr-Sa 17:00-23:00", "Su 12:00-20:00"],
        },
      },
    },
  ]);
}

export const restaurant: Target = {
  name: "Restaurant website",
  template: "blank",
  steps: [
    { title: "a home page", build: home },
    { title: "the menu", build: menu },
    { title: "the visit page", build: visit },
  ],
  checks,
};
