# @enid/react

React bindings: the primitives now, the page-tree renderer next (M1-5).

## Primitives

`box@1`, `stack@1`, `text@1`, `image@1`, `link@1`, `button@1`, exported together as `PRIMITIVES`
for `createRegistry` (from `@enid/core`).

| Primitive | Props | Slots |
|---|---|---|
| box | `as` (div, section, article, header, footer, main, aside, nav), `padding`, `background` | children |
| stack | `direction`, `gap`, `align`, `justify`, `wrap` | children |
| text | `text` (plain text), `as` (p, span, h1–h6, strong, em, small), `size`, `weight`, `align` | none |
| image | `src` (https: or a same-site path), `alt` (required), `width`, `height`, `fit`, `loading` | none |
| link | `href`, `text`, `newTab` (always `rel="noopener noreferrer"`) | children |
| button | `label`, `href` (renders a link styled as a button), `variant`, `size` | none |

Every prop is an enum, plain text, a safe URL, a boolean, or a bounded number (SPEC §7, T-05).
There is no class, style, HTML, or event-handler prop: styling comes from fixed `enid-*` class
names chosen by enum values, and text is always rendered as text. URL props accept `https:`,
`mailto:`, `tel:`, same-site paths, and anchors only (`SafeUrl` in `@enid/core`).

## Tests

```bash
pnpm --filter @enid/react test
```

`test/xss.test.tsx` runs an XSS corpus through every prop of every primitive: each payload is
refused by the prop schema or renders with no script vector. Add every new prop to it.
