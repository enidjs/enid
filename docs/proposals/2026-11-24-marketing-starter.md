# The marketing starter (design, November 24, 2026)

**Status: approved by the owner, November 24, 2026.** The implementation plan is `2026-11-24-marketing-starter-plan.md`. BUILD_PLAN M3-14; SPEC §15. Acceptance A3.1 (deploys with one command) and A3.8 (Core Web Vitals of the live-rendered starter match the same pages built statically). Security gate: T-05 (starter).

## Intent

The first proof of Enid is a lead-generation marketing site that operates itself (SPEC §1). M3-1 to M3-13 built the machinery: composites, forms, the outbox, calculators, facts, uploads, SEO, the executor, budgets, the monitor, the weekly report, and the front door. M3-14 packages it into something a service business can start from: about 15 components that look finished, a reference site that uses every feature, and one command to run it in production.

It is built only on public APIs (SPEC principle 12): anything the starter needs that the framework lacks is added to the framework, not special-cased in the starter.

## Goals

- About 15 marketing components, as composites wherever possible: hero, services, steps, testimonials, FAQ, calls to action, state selector, pricing, video, trust badges, footer.
- A reference site (`apps/example-marketing`) for a fictional plumbing business. Pages: home, service pages, programmatic state pages backed by facts, a guide, a glossary, FAQ, contact, privacy, and terms. It uses a multi-step form with branching, a calculator, and facts.
- `npx create-enid-app my-site --template marketing` gives that site, and `docker compose up` runs it in production mode with PostgreSQL.
- Agents can build new sections from the same primitives, and edit one item of a section at a time (A3.4 shape).

## Non-goals

- A visual editor (Studio is M6).
- A blog engine. Guides and articles are ordinary pages.
- A hosted deployment target. That is open item O4, decided at M5.
- New structured data types beyond the closed set from M3-7.

## Anti-goals (a failure even if it works)

- A testimonial that no real person gave. The spec says "records only" for this reason.
- Any component that takes HTML, or an embed from an arbitrary URL (T-05).
- A starter that needs its own private hooks into the framework.
- Pages that are slower live than built statically (A3.8).

## Approaches (decided)

| Question | Options considered | Picked |
|---|---|---|
| Repeating items (services, steps, FAQ, pricing, badges) | Section and item composites with an outlet; a new list prop type for composites; coded components | **Section and item composites.** It works with today's composites, with no core change. Each item is an instance with a stable id, so an agent edits one item without rewriting the section. |
| Where testimonials come from | A graph node citing a record; live records read at render; defer | **A graph node citing a record.** Publish refuses one that no consented record backs. |
| Where a testimonial's text lives | It stays in the record and is read when the page renders; it is copied into the graph; defer | **It stays in the record.** The node holds only the record id and a status. Erasing the record, or withdrawing consent, removes the testimonial everywhere. A rollback cannot bring it back, and agents reading the graph never see lead text (rule 9). |
| Production sign-in | Token-only owner; built-in browser sign-in; public site only | **Token-only owner.** Production has no browser sign-in. The owner mints a short-lived owner token with a secret from `.env`, and works through the CLI and MCP. Browser sign-in stays the host app's job (SPEC D9) until Studio. |
| Video | An allowlisted iframe; a thumbnail that links out; defer | **An allowlisted iframe** for YouTube (youtube-nocookie.com) and Vimeo, by video id, lazy-loaded. |
| "Deploys with one command" | `docker compose up`; Vercel and Neon; local production only | **`docker compose up`**, with the app and PostgreSQL. No account is needed, and hosted targets come at M5. |

## The design

### Components

All of them live in a new package, `@enidjs/starter-marketing`. Composites are shipped as `component` nodes, as data, so an agent can read, copy, and change them like any other content.

| Component | Kind | Props and slots |
|---|---|---|
| `marketing.hero` | composite | `headline`, `subhead`, `image`, `primaryLabel`/`primaryHref`, `secondaryLabel`/`secondaryHref` |
| `marketing.services` and `marketing.service` | composites | Section: `heading`, `intro`, and an `items` outlet. Item: `title`, `text`, `icon`, `href` |
| `marketing.steps` and `marketing.step` | composites | Section: `heading` and `items`. Item: `title`, `text` (the number comes from the order) |
| `marketing.faq` and `marketing.faq-item` | composites | Section: `heading` and `items`. Item: `question`, `answer` (rich text) |
| `marketing.cta` | composite | `heading`, `text`, `label`, `href`, `tone` |
| `marketing.pricing` and `marketing.price` | composites | Section: `heading` and `items`. Item: `name`, `price` (text, such as "$89"), `period`, `features` (rich text), `label`, `href`, `featured` |
| `marketing.badges` and `marketing.badge` | composites | Section: `items`. Item: `icon` or `image`, `label` |
| `marketing.states` | composite | `heading` and an `items` outlet of `link@1`, for the programmatic state pages |
| `marketing.video` | composite | `heading`, `caption`, and an `embed@1` |
| `marketing.testimonials` | composite | `heading` and `items` of `testimonial@1` |
| `marketing.footer` | composite | `name`, `address`, `phone`, `email`, and a `links` outlet |
| `embed@1` | new primitive (`@enidjs/react`) | `provider` (`youtube` or `vimeo`), `id` (checked per provider), `title` (required, for accessibility), `start` |
| `testimonial@1` | new primitive (`@enidjs/react`) | `testimonial` (a testimonial node id). The host renders it from its record (below) |

The step numbers and the "featured" price card are expressed with existing primitive props (an ordered stack, a box tone). If something cannot be, it is added to a primitive as a general prop, not as a starter special case.

### Testimonials

- **Where the words come from.** A testimonial is given through a form, into a collection marked `testimonials: true`. Its fields:
  - `quote`, long text;
  - `displayName`, asked as "How should we show your name?", for example "Maria G.";
  - optionally `location`.
  - These fields are marked non-personal, since the person gives them to be published. The record can still be erased like any record.
- **Consent for publication.** The form's consent gains `publish: true`. At submission it is stamped on the record's consent as `{text, version, acceptedAt, publish}`, so the record itself says what was agreed, whatever the form says later. This changes the record shape from M3-2, and needs a migration if the stored shape requires one.
- **A new node type, `testimonial`.** Its data:
  - `record`, the id of a record;
  - `status` (`draft`, `approved`, or `retired`).
  - No text. Adding a type to `NodeType` changes `contracts.ts`, which is security-critical, so it gets a test and human review.
- **Classification.** The same as facts: risk class `data`, so a person always approves it, at any autonomy level. *(My call.)*
- **The check at proposal and at publish.** The record must exist in this project, in a `testimonials: true` collection, with consent where `publish` is true. Otherwise the finding says what is missing. Validation of the version alone checks only that each `testimonial@1` names an existing `testimonial` node.
- **Creating one.** An action, `marketing.testimonial.cite`, takes a record id and proposes the node through a change set. It needs `leads.read` and the same write capability as facts. It is `private`.
- **On pages.** `testimonial@1` renders an `approved` node by reading its record at request time, through the tenant's record store. It renders nothing when any of these hold:
  - the record is gone, or its consent no longer allows publication;
  - the node is not approved.
  - The rest of the page is still one version. Only the testimonial's words are read live, by design.
- **The front door.** Markdown pages, llms.txt, and ask leave testimonials out; they read only the graph. *(My call.)*
- **Erasure and rollback.** Erasing the record removes the testimonial from every version, including ones rolled back to.

### Video

- `embed@1` renders `<iframe loading="lazy">` with:
  - the source built by the server from the provider and id, never taken from the graph;
  - `sandbox="allow-scripts allow-same-origin allow-presentation"`, `referrerpolicy="strict-origin-when-cross-origin"`, a `title`, and a fixed 16:9 box so layout does not shift.
- **Ids are checked per provider:**
  - YouTube: 11 characters, letters, digits, `-` and `_`;
  - Vimeo: digits only.
- **The Content-Security-Policy is site-wide and opt-in.** *(My call.)* The proxy sets the header before the page is known and cannot read the graph, so the setting is not per page:
  - The host lists the providers it allows: `createEnidApp({ embeds: ["youtube", "vimeo"] })`, and the same list in `enidProxy`.
  - With the list, `frame-src` names those hosts on every page.
  - Without it, `frame-src` stays `'none'`, and validation refuses `embed@1` for a provider that is not on the list, so a page cannot ask for a frame the policy blocks.
- The XSS corpus runs over both props. A3.8 measures the page with the iframe.

### Production sign-in: the token-only owner

- **The adapter.** `ownerTokenAuth()` is an `AuthAdapter` for production:
  - a browser session never authenticates;
  - `policyContext` gives the owner's grants to the `owner` principal, through operator tokens only.
- **Getting a token.** `POST /_enid/api/owner/token`:
  - **Request:** a header `X-Enid-Owner-Secret` equal to `ENID_OWNER_SECRET`, at least 32 characters.
  - **Response:** a short-lived owner token from the token service, with the scopes asked for.
  - **Checks:** the secret is compared in constant time, attempts are rate limited per address, and every attempt is audited.
  - **Off by default:** without the secret set, the route is off.
- **The command.** `enid owner token --url <site>` reads the secret from the environment and prints the token.
- **Step-up.** A token is never a recent sign-in, so unfreezing still needs a person at a real sign-in. The docs say so, and say how a host adds its own.
- **Security-critical.** This is a new authentication path, so it gets the authorization matrix, the audit, and human review.

### Content: the template and the reference site *(my call)*

- **The reference site** (`apps/example-marketing`) is a clearly fictional business:
  - its facts are approved, with a fictional reviewer;
  - its two testimonials come from records made by submitting its own testimonial form in its seed script. There is no API that inserts records.
- **The template** (`--template marketing`) has the same pages, components, form, and calculator. A real business does not start with invented claims:
  - its facts start as drafts, so the state pages are `noindex` until a person reviews them;
  - it has no testimonials: the section is on the home page but renders nothing until one is cited.

### The reference site and the template

- **Content.** `apps/example-marketing` is a Next.js app built with `createEnidApp`. Its content comes from a seed graph in the starter package: `starterGraph({ demo: true })` for the reference site, and `starterGraph()` for the template, as described above.
- **The plumbing site's pages:**
  - home;
  - three service pages;
  - five programmatic state pages, each with enough approved facts that they are indexed, and a sixth with too few, which is `noindex`;
  - a water-heater cost calculator;
  - a guide and a glossary;
  - FAQ;
  - contact, with the two-step quote form that branches;
  - privacy and terms.
- **Template.** `create-enid-app my-site --template marketing` writes the app as today, plus:
  - `enid/seed.ts`, which publishes `starterGraph()` on first run in place of the welcome page;
  - `Dockerfile` and `compose.yaml`: the app on port 3000, PostgreSQL 17 with a volume, the tick every minute, and the migrations on start;
  - `.env.example`, listing `ENID_RECORDS_KEY`, `ENID_TICK_SECRET`, `ENID_OWNER_SECRET`, `ENID_RESOURCE`, and the database URL. A `docker compose up` with no `.env` refuses to start and says which values to set and how to make them.

### Acceptance

- **A3.1.** A CI job, `starter-e2e`:
  - creates a site with `--template marketing`;
  - runs `docker compose up --wait`;
  - checks the home page, a state page, and `/llms.txt`;
  - posts a lead through the form, mints an owner token with `enid owner token`, and reads the lead back through the operator API;
  - then runs `docker compose down -v`.
- **A3.8.** A test builds the reference site twice: live-rendered (the normal app) and as a static export of the same pages. It measures LCP, CLS, and total blocking time with Lighthouse on home, a service page, and a state page, under the same throttling. Live must be within 10% of static, plus 100 ms on LCP, and CLS must be 0.1 or less on both. Lighthouse is a dev dependency of the test only.
- **T-05.** The XSS corpus runs over every prop of every starter composite and of both new primitives, as it does for the others.

## Constraints

- Every rule in AGENTS.md. Notably:
  - no HTML in any prop;
  - every write a change set;
  - deny by default: the testimonial action is `private`, and there is no new capability.
- Security-critical changes in this milestone:
  - the `testimonial` node type and its classification in `contracts.ts`;
  - the testimonial check in the publish path;
  - the record's consent shape, and its migration if one is needed;
  - the CSP change;
  - the token-only owner sign-in and its route.
- Composites cannot take lists, so long sections are many instances. This is accepted.
- The docs site's Markdown subset (no nested lists).

## Open

- **Decided with the owner (November 24):** production sign-in is the token-only owner, and a testimonial's text stays in its record.
- **Calls made in writing this, for the owner to check (each marked "my call" above):**
  - testimonials are classified like facts;
  - the front door leaves testimonials out;
  - embeds are allowed site-wide, per provider;
  - the template starts with draft facts and no testimonials;
  - the reference site makes its testimonial records through its own form.
- **Left to the builder:**
  - the visual details of each composite, within the theme tokens;
  - the plumbing site's copy;
  - the exact Lighthouse settings, which go in the test, not here.
