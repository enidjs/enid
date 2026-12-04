# @enidjs/starter-blank

The blank starter for Enid: one page with a heading and a short text, and the theme, as the seed
content of a new site. No business, no forms, no claims: nothing to replace before going live,
only things to add.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

```ts
import { createEnidApp } from "@enidjs/next";
import { blankGraph } from "@enidjs/starter-blank";

export const enid = createEnidApp({ initialGraph: () => blankGraph() });
```

- `blankGraph()`: the seed graph, a new copy on each call. The `theme` node sets every token to
  its default, so each one is there to change; `home` is the page, with an `h1` heading and a
  paragraph of text; `route:/` serves it at `/`.
- `BLANK_HOME`: the page's title, description, heading, and text.

`npx create-enid-app my-site --template blank` writes an app that starts from it, with production
on `docker compose up`. See `quickstart.md` in the docs that ship with `@enidjs/next`. License:
Apache-2.0.
