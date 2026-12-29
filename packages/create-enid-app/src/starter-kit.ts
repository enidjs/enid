/**
 * What the business starters share (restaurant.ts, salon.ts, trades.ts): small builders over the
 * framework's primitives. They set no colour, font, or radius: each starter's look is its theme
 * node and its layout, so an owner or an agent restyles the whole site in one change.
 */
export type Instance = { id: string; component: string; props: Record<string, unknown>; slots?: Record<string, Instance[]> };
export type SeedNode = { type: string; data: Record<string, unknown> };

export interface StarterPage {
  id: string;
  path: string;
  /** Its label in the menu, or null when the menu does not list it. */
  nav: string | null;
  title: string;
  description: string;
}

export interface Starter {
  /** The --template value. */
  id: "restaurant" | "salon" | "trades";
  /** What it is for, in one line. */
  line: string;
  pages: readonly StarterPage[];
  graph(name: string): Record<string, SeedNode>;
  /** Files for public/, by name. */
  images: Readonly<Record<string, string>>;
  /** createEnidApp's links: what a connected site may ask for, once the owner approves a connection. */
  links: Readonly<Record<string, { collection: string }>>;
  /** What the README says it comes with. */
  readme: readonly string[];
}

export const n = (id: string, component: string, props: Record<string, unknown> = {}, children?: Instance[]): Instance =>
  children ? { id, component, props, slots: { children } } : { id, component, props };
export const t = (id: string, text: string, props: Record<string, unknown> = {}): Instance => n(id, "text@1", { text, ...props });
export const row = (id: string, props: Record<string, unknown>, children: Instance[]): Instance =>
  n(id, "stack@1", { direction: "horizontal", ...props }, children);
export const col = (id: string, gap: string, children: Instance[], props: Record<string, unknown> = {}): Instance =>
  n(id, "stack@1", { gap, ...props }, children);
export const picture = (id: string, src: string, alt: string, width: number, height: number, first = false): Instance =>
  n(id, "image@1", { src, alt, width, height, loading: first ? "eager" : "lazy" });

/** A band across the whole page, with its parts held to the content width. */
export const band = (id: string, background: "none" | "surface" | "muted" | "accent", parts: Instance[], gap = "lg"): Instance =>
  n(id, "box@1", { as: "section", background, padding: "none" }, [
    n(`${id}-in`, "box@1", { width: "content", padding: "xl" }, [col(`${id}-s`, gap, parts)]),
  ]);

/** The header: the name, the pages, and the one thing a visitor came to do. On a phone, a menu. */
export function header(name: string, pages: readonly StarterPage[], go: { label: string; href: string }): Instance[] {
  const links = (prefix: string) =>
    pages.filter((p) => p.nav && p.path !== go.href).map((p) => n(`${prefix}-${p.id}`, "link@1", { href: p.path, text: p.nav }));
  return [
    n("site-header", "box@1", { as: "header", padding: "xl", width: "content" }, [
      row("site-header-row", { justify: "between", align: "center", gap: "md" }, [
        n("site-brand", "link@1", { href: "/" }, [t("site-brand-t", name, { as: "strong", size: "lg" })]),
        n("site-nav-desktop", "box@1", { as: "nav", showOn: "desktop" }, [
          row("site-nav-d", { gap: "lg", align: "center" }, [
            ...links("site-nav-d"),
            n("site-nav-go", "button@1", { label: go.label, href: go.href, size: "sm" }),
          ]),
        ]),
        n("site-nav-mobile", "box@1", { as: "nav", showOn: "mobile" }, [
          n("site-menu", "disclosure@1", { summary: "Menu", variant: "plain" }, [
            col("site-nav-m", "sm", [...links("site-nav-m"), n("site-nav-m-go", "link@1", { href: go.href, text: go.label })]),
          ]),
        ]),
      ]),
    ]),
  ];
}

/** The footer: where, when, and how to reach the business, then the pages. */
export function footer(name: string, pages: readonly StarterPage[], facts: readonly (readonly [string, string, string])[]): Instance[] {
  return [
    n("site-footer", "box@1", { as: "footer", background: "muted" }, [
      n("site-footer-in", "box@1", { width: "content", padding: "xl" }, [
        col("site-footer-s", "lg", [
          n("site-footer-facts", "grid@1", { columns: 1, columnsMd: 3, gap: "lg" }, [
            ...facts.map(([id, label, value]) =>
              col(`site-footer-${id}`, "xs", [t(`site-footer-${id}-l`, label, { variant: "eyebrow" }), t(`site-footer-${id}-v`, value)]),
            ),
          ]),
          row("site-footer-links", { gap: "md", wrap: true }, [
            t("site-footer-name", name, { as: "strong" }),
            ...pages.filter((p) => p.nav).map((p) => n(`site-footer-to-${p.id}`, "link@1", { href: p.path, text: p.nav })),
          ]),
          t("site-footer-note", "Sample words, prices, and contact details: replace them with your own before you open.", {
            tone: "muted",
            size: "sm",
          }),
        ]),
      ]),
    ]),
  ];
}

/** A name and a price on one line, with what it is underneath. */
export const priced = (id: string, name: string, price: string, line: string, level: "h3" | "strong" = "h3"): Instance =>
  col(id, "xs", [
    row(`${id}-r`, { justify: "between", align: "start", gap: "md" }, [
      t(`${id}-n`, name, { as: level, size: "lg", weight: "medium" }),
      t(`${id}-p`, price, { as: "span", size: "lg", weight: "medium" }),
    ]),
    t(`${id}-l`, line, { tone: "muted" }),
  ]);

/** Questions that open one at a time, with no script. */
export const questions = (id: string, list: readonly (readonly [string, string])[]): Instance[] =>
  list.map(([q, a], i) =>
    n(`${id}-q${i + 1}`, "disclosure@1", { summary: q, ...(i === 0 ? { open: true } : {}) }, [t(`${id}-a${i + 1}`, a)]),
  );

/** The pages and their routes, with the header and footer on each. */
export function pagesOf(
  pages: readonly StarterPage[],
  main: Readonly<Record<string, Instance[]>>,
  head: Instance[],
  foot: Instance[],
): Record<string, SeedNode> {
  const g: Record<string, SeedNode> = {};
  for (const p of pages) {
    const body = main[p.id];
    if (!body) throw new Error(`The starter lists page "${p.id}" and has no content for it. Add it to the starter's main.`);
    g[p.id] = {
      type: "page",
      data: {
        title: p.title,
        description: p.description,
        seo: { title: p.title, description: p.description },
        slots: { header: structuredClone(head), main: body, footer: structuredClone(foot) },
      },
    };
    g[`route:${p.path}`] = { type: "route", data: { page: p.id } };
  }
  return g;
}

/** Times as a form offers them. A connected site reads the free ones from these labels. */
export const times = (list: readonly string[]) => list.map((label) => ({ value: `t${label.replace(":", "")}`, label }));
