# Components

A component is referenced from a page as `"name@version"`. Pages may use the primitives below and any component your app defines in `components/`.

## Primitives

| Component | Props | Slots |
|---|---|---|
| `box@1` | `as`: div, section, article, header, footer, main, aside, nav (default div); `padding`: none, xs, sm, md, lg, xl; `background`: none, surface, muted, accent | `children` |
| `stack@1` | `direction`: vertical, horizontal (default vertical); `gap`: none, xs, sm, md, lg, xl; `align`: start, center, end, stretch; `justify`: start, center, end, between; `wrap`: boolean | `children` |
| `text@1` | `text` (required, plain text, up to 10,000 characters); `as`: p, span, h1 to h6, strong, em, small (default p); `size`: sm, md, lg, xl, 2xl; `weight`: regular, medium, bold; `align`: start, center, end | none |
| `image@1` | `src` (required, an image URL); `alt` (required, plain text; "" only for decoration); `width`, `height`: 1 to 4096; `fit`: cover, contain; `loading`: lazy, eager (default lazy) | none |
| `link@1` | `href` (required, a safe URL); `text` (plain text); `newTab`: boolean | `children` |
| `button@1` | `label` (required, plain text); `href` (a safe URL; renders a link styled as a button); `variant`: primary, secondary, ghost; `size`: sm, md, lg | none |
| `richtext@1` | `doc` (required, a rich-text document, below); `size`: sm, md, lg | none |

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
- To change a component's props incompatibly, keep the old version and add the next (`version: 2`): pages that use `@1` keep working, and nothing renders a version the code no longer provides (see drift in [Concepts](concepts.md)).

`npm run dev` and `npm run build` run `enid generate`, which writes `enid.gen.ts` from your folders; a mistake (no component exported, a duplicate id and version) fails with the file and a fix.
