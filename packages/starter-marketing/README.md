# @enidjs/starter-marketing

The marketing starter for Enid: sixteen composite components, stored as graph data, and the seed
content of a lead-generation site for a service business.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

```ts
import { createEnidApp } from "@enidjs/next";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";

export const enid = createEnidApp({ initialGraph: () => starterGraph(), embeds: STARTER_EMBEDS });
```

- `STARTER_COMPONENTS`: the composites, as `component` nodes: `marketing.hero`, `services` and
  `service`, `steps` and `step`, `faq` and `faq-item`, `cta`, `pricing` and `price`, `badges` and
  `badge`, `states`, `video`, `testimonials`, and `footer`. Sections that repeat take their items
  in an `items` slot, so each item is its own instance.
- `starterGraph()`: the template: pages, components, the quote and testimonial forms, and a
  calculator. Its facts are drafts and its state pages are `noindex` until a person reviews
  them; it has no testimonials.
  **Replace its sample copy before you publish.** The business name, address, and phone, the trust
  badges ("Licensed and insured", "Emergency calls around the clock"), the prices, the warranty, and
  the privacy and terms pages are placeholders, not claims about your business.
- `starterGraph({ demo: true })`: the reference site, a fictional plumbing business, with
  approved facts and a video.
- `citeTestimonial(recordId)`: the one change that cites a testimonial record. A person
  approves it; its words stay in the record.

See `starter.md` in the docs that ship with `@enidjs/next`. License: Apache-2.0.
