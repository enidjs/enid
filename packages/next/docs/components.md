# Components

A component is referenced from a page as `"name@version"`. Pages may use the primitives below and any component your app defines in `components/`.

## Primitives

| Component | Props | Slots |
|---|---|---|
| `box@1` | `as`: div, section, article, header, footer, main, aside, nav (default div); `padding`: none, xs, sm, md, lg, xl; `background`: none, surface, muted, accent; `width`: full, content, narrow (content and narrow center it at the theme's content width); `border`: boolean (a border with the theme's `radius`); `rounded`: boolean (the theme's `radius` without a border: a card on a background); `span`, `spanMd`, `spanLg`: 1 to 12, how many columns of its `grid@1` it spans (at all widths, from 768px, from 1024px), never more than the grid has at that width; `showOn`: all, mobile, desktop (mobile: only under 768px wide; desktop: only from 768px) | `children` |
| `stack@1` | `direction`: vertical, horizontal (default vertical); `gap`: none, xs, sm, md, lg, xl; `align`: start, center, end, stretch; `justify`: start, center, end, between; `wrap`: boolean | `children` |
| `text@1` | `text` (required, plain text, up to 10,000 characters); `as`: p, span, h1 to h6, strong, em, small (default p); `size`: sm, md, lg, xl, 2xl, display (a fluid headline in the heading font, about 44px on a phone to 88px on a wide screen); `weight`: regular, medium, bold; `align`: start, center, end; `tone`: default, muted; `variant`: plain, eyebrow (a small uppercase label over a section, in the secondary colour), pill (a short label in a rounded outline) | none |
| `grid@1` | `columns`: 1 to 12 (default 1); `columnsMd`: 1 to 12, from 768px wide; `columnsLg`: 1 to 12, from 1024px wide; `gap`: none, xs, sm, md, lg, xl; `align`: start, center, end, stretch | `children` |
| `image@1` | `src` (required, an image URL); `alt` (required, plain text; "" only for decoration); `width`, `height`: 1 to 4096; `fit`: cover, contain; `loading`: lazy, eager (default lazy) | none |
| `link@1` | `href` (required, a safe URL); `text` (plain text); `newTab`: boolean | `children` |
| `button@1` | `label` (required, plain text); `href` (a safe URL; renders a link styled as a button); `variant`: primary, secondary, ghost; `size`: sm, md, lg; `action`: archive (archives one of the signed-in visitor's own records with a plain form post; needs `collection` and `record`, `{ "$param": "id" }`; `then` is the path to go to after, `:id` allowed). See [Records an app can use](forms.md#records-an-app-can-use) | none |
| `input@1` | `name` (required: letters, digits, and underscores, starting with a letter); `label` (required, plain text; always shown); `type`: text, email, tel, number, url, date, textarea (default text); `required`: boolean; `placeholder`, `help` (plain text); `autocomplete`: off, name, given-name, family-name, email, tel, organization, street-address, postal-code, address-level2, address-level1, country; `rows`: 2 to 20, for textarea | none |
| `icon@1` | `name` (required, one of the icons below); `size`: sm, md, lg, xl; `tone`: default, accent, muted; `label` (plain text: give it when the icon means something on its own; without it the icon is decorative) | none |
| `form@1` | `form` (required, the id of a form node; see [Forms](forms.md)); `record` (`{ "$param": "id" }`: changes that one of the visitor's own records, every field on one page, filled from it); `owner`: visitor (stores what is sent as a record the signed-in visitor owns); `set` (fields the page fills in, not the visitor, at most 4: `{ "ticket": { "$param": "id" } }`; the form must ask for them) | none |
| `list@1` | `collection` (required); `mine` (required, `true`: only the signed-in visitor's own records); `primary` (required, `{ "$field": "title" }`, the text of each item); `secondary` (up to four field bindings); `link` (a path with `:id`, like `/todos/:id`); `where` (field values to match, non-personal fields only, at most 8; `{ "$param": "id" }` is the record this page shows); `limit` (1 to 100, default 50); `title`; `empty` (shown when there are none). See [Records an app can use](forms.md#records-an-app-can-use) | none |
| `record@1` | `collection` (required); `id` (required, `{ "$param": "id" }`, the route's parameter); `fields` (required, 1 to 20 `{ "field", "label"? }`); `title` (a field binding shown as the heading); `missing` (shown when the record is not the visitor's or is gone). Here and in `list@1`, a choice shows its option's label, and a boolean Yes or No | none |
| `calculator@1` | `tool` (required, the id of a calculator node; see [Calculators](calculators.md)) | none |
| `fact@1` | `fact` (required, the key of an approved fact; see [Facts](facts.md)), `as` (`p` or `span`, default `p`) | none |
| `embed@1` | `provider` (required): youtube, vimeo; `id` (required, the video's id: 11 letters, digits, - and _ for YouTube; digits for Vimeo); `title` (required, plain text, what the video shows); `start`: 0 to 86400 seconds; `poster`: an image shown until the video is played (a same-site path or one of the site's image hosts). The page shows a button named by the title, and loads the player only when a visitor presses it. The site must allow the provider: see [Configuration](configuration.md) | none |
| `testimonial@1` | `testimonial` (required, the id of an approved testimonial node). The words are read from its record when the page renders, and show only while the record exists and its consent lets the site publish them; see [Forms](forms.md#testimonials) | none |
| `richtext@1` | `doc` (required, a rich-text document, below); `size`: sm, md, lg | none |
| `disclosure@1` | `summary` (required, plain text, up to 500 characters: the line that is always shown, such as a question or "Menu"); `open`: boolean (open when the page loads); `variant`: line, card, plain (default line: a rule under it, for a list of questions; card: a box with the theme's radius; plain: neither, for a menu). It is a `<details>` element: it opens and closes with no script, keyboard and screen readers included | `children` (what it opens) |

### Marketing layouts

These props cover the usual landing-page sections with primitives only:

- **A hero**: `text@1` with `size: "display"`, `as: "h1"` (and often `weight: "regular"` with a serif heading font), an eyebrow above it, and buttons below.
- **An eyebrow** over each section: `text@1` with `variant: "eyebrow"` before the section's `h2`.
- **Feature pills**: several `text@1` with `as: "span"` and `variant: "pill"` in a `stack@1` with `direction: "horizontal"` and `wrap: true`.
- **A bento grid** with one wide card: a `grid@1` (`columns: 1`, `columnsMd: 2`, `columnsLg: 3`) of `box@1` cards (`background: "surface"`, `rounded: true`, `padding: "lg"`), the wide one with `spanMd: 2`.
- **FAQs**: one `disclosure@1` per question, its answer in the slot.
- **A mobile menu**: the links in a `box@1` with `showOn: "desktop"`, and the same links inside a `disclosure@1` (summary "Menu", `variant: "plain"`) in a `box@1` with `showOn: "mobile"`.

### Icons

`icon@1` draws one of these by name: arrow-left, arrow-right, calendar, check, chevron-down, chevron-right, circle-alert, clock, download, external-link, heart, info, mail, map-pin, menu, minus, phone, plus, quote, search, shield-check, star, user, x. They come from Lucide (ISC license). The graph only ever names an icon; it never supplies SVG.

### URLs

- A **safe URL** (`href`) is `https:`, `mailto:`, `tel:`, a same-site path (`/pricing`), or an anchor (`#plans`). Nothing a browser would run as script, and nothing that reads as another site (`//host`), is accepted.
- An **image URL** (`src`) is `https:` or a same-site path, and an `https:` host must be in the site's allowed image hosts (see [Configuration](configuration.md)).

### Rich text

Rich text is a structured document, never HTML:

```json
{
  "type": "doc",
  "content": [
    { "type": "heading", "level": 2, "content": [{ "type": "text", "text": "Plans" }] },
    {
      "type": "paragraph",
      "content": [
        { "type": "text", "text": "Read the " },
        { "type": "text", "text": "terms", "marks": [{ "type": "link", "href": "/terms" }] },
        { "type": "break" }
      ]
    },
    { "type": "list", "ordered": false, "items": [{ "type": "listItem", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "One" }] }] }] },
    { "type": "quote", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "Quoted" }] }] }
  ]
}
```

Blocks: `paragraph`, `heading` (levels 2 to 4), `list` (with `listItem`s), `quote`. Inline: `text` (with marks `bold`, `italic`, `code`, `link`; each at most once per run) and `break`. Up to 6 levels of nesting, 2,000 nodes, and 50,000 characters.

## Theme

The site's look comes from one `theme` node, with id `theme`. Its data is `{ "tokens": { ... } }`; every token is optional and falls back to the default:

```json
{
  "tokens": {
    "color": { "accent": "#0f766e", "accentText": "#ffffff" },
    "font": { "body": "open-runde", "heading": "noto-serif-display" },
    "type": { "base": 17, "scale": "1.25" },
    "space": { "unit": 4 },
    "radius": "xl",
    "radiusButton": "full",
    "contentWidth": 1200
  }
}
```

| Token | Values |
|---|---|
| `color.background`, `surface`, `muted`, `text`, `textMuted`, `accent`, `accentText`, `border` | Six-digit hex colours, like `#1d4ed8` |
| `font.body`, `font.heading` | Installed system fonts: sans, serif, mono, rounded, humanist. Fonts that ship inside Enid: open-runde (a rounded sans, weights 400 to 700), noto-serif-display (a display serif, variable weight and width; used for headings set at 28px or more, smaller headings take the body font) |
| `type.base` | Body text size, 14 to 20 (pixels) |
| `type.scale` | Ratio between heading sizes: "1.125", "1.2", "1.25", "1.333" |
| `space.unit` | Spacing unit, 2 to 8 (pixels); xs to xl are 1, 2, 4, 6, and 10 units |
| `radius` | Corners of boxes with a border or `rounded`, disclosure cards, images, and fields: none, sm, md, lg, xl, full (0, 4, 8, 14, 24px, round) |
| `radiusButton` | Corners of buttons, the same values. Without it, buttons use `radius`, so a theme from before it looks the same |
| `contentWidth` | 640 to 1600 (pixels), used by boxes with `width` content or narrow |

- Create it with `createNode` (type `theme`, id `theme`) or change one token with `setField`, for example path `["tokens", "color", "accent"]`. Another theme id, an unknown token, or a value of the wrong type is refused.
- Text must stay readable: text, secondary text, and accent text each need a contrast of at least 4.5:1 against what they sit on (WCAG 2 AA). The finding gives the ratio and which colour to change.
- A theme change is design (rung 2): an agent's theme change always waits for approval. Before approving, compare every page as it is and as it would be with `enid preview <change set id> --visual` (see [CLI](cli.md)); the change set carries a `visual.review` finding that says so.
- The site serves the theme and the primitives' styles at `/_enid/theme.css`, from its own origin, and every page links the stylesheet of the version it shows.
- **Fonts that ship inside Enid** are served from the site's own origin at `/_enid/fonts/`, so a page never fetches from another host and the Content-Security-Policy keeps `font-src 'self'`. A theme names a font; it never names a file or URL. The stylesheet declares a font's files only when the theme uses it, and a browser downloads only the weights a page shows. The files are subset to Latin (with Latin Extended-A); other characters fall back to the system font behind each (rounded for open-runde, serif for noto-serif-display). Both are under the SIL Open Font License 1.1; the licences ship in `@enidjs/react/fonts/`. noto-serif-display has hairline strokes drawn for large type, which vanish below 28px on screens that do not darken thin strokes (Chrome on Linux and Android). A heading the theme sets smaller than that takes the body font instead, so it is safe to name as `font.heading` at any type scale.

## Composite components

A composite is a component made of other components, stored as data in a `component` node, so it can be created and changed through change sets with no deploy. Pages use it like any other component, as `"name@version"`.

```json
{
  "name": "site.callout",
  "version": 1,
  "description": "A shaded box with a heading",
  "props": {
    "title": { "type": "text", "max": 80 },
    "tone": { "type": "enum", "options": ["surface", "muted"], "default": "muted" }
  },
  "accepts": ["children"],
  "slots": {
    "root": [
      {
        "id": "frame",
        "component": "box@1",
        "props": { "background": { "$prop": "tone" }, "padding": "md" },
        "slots": {
          "children": [
            { "id": "heading", "component": "text@1", "props": { "text": { "$prop": "title" }, "as": "h2" } },
            { "id": "rest", "component": "outlet@1", "props": { "slot": "children" } }
          ]
        }
      }
    ]
  }
}
```

A page then uses it as `{ "id": "c1", "component": "site.callout@1", "props": { "title": "Who we are" }, "slots": { "children": [ ... ] } }`.

- `name`: lowercase letters, digits, dots, and dashes; it may not be the name of a coded component. `version`: a whole number from 1. Each name and version is defined once.
- `props`: up to 32. Each has a `type`, and may be `optional` or have a `default`:

| Type | Fields | Values |
|---|---|---|
| `text` | `max` (1 to 10,000; default 500) | Plain text |
| `url` | | A safe URL, as for `link@1` |
| `image` | | An image URL, as for `image@1` |
| `enum` | `options` (lowercase words) | One of the options |
| `boolean` | | true or false |
| `number` | `min`, `max`, `integer` | A number in range |
| `richtext` | | A rich-text document |

- In the tree, `{ "$prop": "title" }` as a prop value fills that prop from the composite's own props. A binding must fit what it fills: every value the composite's prop allows must be valid there. Text up to 500 characters cannot fill a prop that takes 200, an optional prop can only fill an optional one, and a `url` cannot fill an image. The finding says which value is refused.
- `accepts` lists the slots a page may fill. `outlet@1` with `{ "slot": "children" }` marks where that slot's children go. An outlet has no children of its own, and only composites can use it.
- A composite may use other composites, up to 8 deep, but never itself, directly or through others.
- The tree is in the node's `slots.root`. Change it with the instance operations (`addInstance`, `setProp`, and the rest) on the component node, and its other fields with `setField`.
- A composite is rung 5: an agent's change to one always waits for approval. A change to a composite is checked against every page and composite that uses it, so it cannot break a page that is already live.

## Your own components

Put each in `components/` (subfolders are fine; files starting with `_` or `.` and `*.test.*` files are skipped):

```tsx
// components/hero.tsx
import type { ReactNode } from "react";
import { z } from "zod";
import { defineComponent, PlainText, SafeUrl } from "@enidjs/core";

export const hero = defineComponent({
  id: "marketing.hero",
  version: 1,
  props: z.object({
    title: PlainText(120),
    cta: PlainText(40).optional(),
    href: SafeUrl.optional(),
  }),
  slots: ["body"],
  render: (props, slots) => (
    <section className="hero">
      <h1>{props.title}</h1>
      {slots.body as ReactNode}
      {props.cta && props.href ? <a href={props.href}>{props.cta}</a> : null}
    </section>
  ),
});
```

- `id`: lowercase letters, digits, dots, and dashes. `version`: a whole number from 1.
- `props` must be `z.object({...})`. Use `PlainText(max)` for text, `SafeUrl` for links, and `ImageUrl` for images. There is no HTML prop type; never use `dangerouslySetInnerHTML` with prop values.
- `slots` lists the named slots it accepts; `render` receives each slot's rendered children (typed `unknown`, so cast to `ReactNode` where you place them).
- To change a component's props incompatibly, keep the old version and add the next (`version: 2`): pages that use `@1` keep working, and nothing renders a version the code no longer provides (see [drift](publish-and-rollback.md#drift)).

`npm run dev` and `npm run build` run `enid generate`, which writes `enid.gen.ts` from your folders; a mistake (no component exported, a duplicate id and version) fails with the file and a fix.
