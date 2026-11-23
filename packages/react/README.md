# @enidjs/react

React bindings: the primitives, the page-tree renderer, and the Content-Security-Policy.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

## Primitives

`box@1`, `stack@1`, `text@1`, `image@1`, `link@1`, `button@1`, `richtext@1`, exported together as `PRIMITIVES`
for `createRegistry` (from `@enidjs/core`).

| Primitive | Props | Slots |
|---|---|---|
| box | `as` (div, section, article, header, footer, main, aside, nav), `padding`, `background` | children |
| stack | `direction`, `gap`, `align`, `justify`, `wrap` | children |
| text | `text` (plain text), `as` (p, span, h1–h6, strong, em, small), `size`, `weight`, `align` | none |
| image | `src` (https: or a same-site path), `alt` (required), `width`, `height`, `fit`, `loading` | none |
| link | `href`, `text`, `newTab` (always `rel="noopener noreferrer"`) | children |
| button | `label`, `href` (renders a link styled as a button), `variant`, `size` | none |
| richtext | `doc` (a structured rich-text document, never HTML), `size` | none |

Every prop is an enum, plain text, a safe URL, a boolean, or a bounded number (SPEC §7, T-05).
There is no class, style, HTML, or event-handler prop: styling comes from fixed `enid-*` class
names chosen by enum values, and text is always rendered as text. URL props accept `https:`,
`mailto:`, `tel:`, same-site paths, and anchors only (`SafeUrl` in `@enidjs/core`).

## Rich text

`RichText` (in `@enidjs/core`) is the sanitizer: a strict schema for a structured document with an
allowlist of nodes (paragraph, heading 2 to 4, list, list item, quote, text, line break) and marks
(bold, italic, code, link). Anything else is rejected, never dropped. Link targets must pass
`SafeUrl`. Depth, node count, and text length are capped.

## Renderer

```ts
const compiled = compileTree(registry, page.data.slots, { imageHosts: ["cdn.example.com"] }, "home");
if (!compiled.ok) return compiled.findings; // nothing is rendered
const slots = renderPlan(compiled.plan); // { main: ReactNode, footer: ReactNode, ... }
```

`compileTree` validates the whole tree first and returns every finding, or a frozen plan whose
props are the schemas' parsed output. A tree with one finding renders nothing. Image URL props must
be a same-site path or on the site's image hosts. A plan depends only on the tree, so compile it
once per version. `renderTree` does both and throws `RenderError` on findings.

## Content-Security-Policy

```ts
const nonce = createNonce(); // new for every response
headers.set("Content-Security-Policy", contentSecurityPolicy({ nonce, imageHosts, reportPath: "/_enid/csp-report" }));
```

Scripts run only with the response's nonce (`'strict-dynamic'`); there is no `'unsafe-inline'` or
`'unsafe-eval'`. Images load from the site and its image hosts, the same list the renderer
enforces. No plugins, frames, `<base>` rewriting, or framing by other sites. Host names and paths
are validated so they cannot inject a directive.

## Tests

```bash
pnpm --filter @enidjs/react test
```

`test/xss.test.tsx` runs an XSS corpus through every prop of every primitive: each payload is
refused by the prop schema or renders with no script vector. Add every new prop to it.
