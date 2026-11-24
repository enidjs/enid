# The Marketing Starter Implementation Plan (M3-14)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** about 15 marketing components (16 composites, plus `embed@1` and `testimonial@1`), the reference site, and `create-enid-app --template marketing` that runs in production with `docker compose up`.

**Architecture:** Framework additions first (part 1: the embed, testimonials whose words stay in their record, consent for publication, and the token-only owner sign-in). Then a `@enidjs/starter-marketing` package whose composites are `component` node data and whose seed graph feeds both the reference app and the template (part 2). Then the template with Docker, and the A3.1 and A3.8 checks (part 3). Each part is one commit.

**Tech stack:** TypeScript strict, Node 24, zod 4, React 19, Next.js 16.4.5, PostgreSQL 17, pnpm and turbo, tsx tests, Docker Compose, Lighthouse (test-only dev dependency).

**Spec:** `docs/proposals/2026-11-24-marketing-starter.md` (approved). Executors read it with this plan.

## Global constraints

- AGENTS.md rules 1 to 14 hold. Notably:
  - core stays host-agnostic, with no new dependency;
  - every write is a change set;
  - `decide()` only;
  - deny by default: new actions are `private`, and there is no new capability;
  - strict schemas;
  - no HTML in any prop.
- **Security-critical:** every change to these files carries a test in the same commit, and the commit message says "Needs review":
  - `contracts.ts` (and never run prettier on `contracts.ts` or `contracts.test.ts`);
  - the testimonial check in `changesets.ts`;
  - `csp.ts`;
  - the owner sign-in and its route.
- Errors are fix instructions.
- Ids are stable.
- Docs are updated in the same commit as the behaviour, in the docs site's Markdown subset: no nested lists, no indented content.
- **Exact values from the design:**
  - Embed hosts: `https://www.youtube-nocookie.com` and `https://player.vimeo.com`.
  - Embed ids: YouTube `^[A-Za-z0-9_-]{11}$`; Vimeo `^[0-9]{1,12}$`.
  - Iframe attributes: `sandbox="allow-scripts allow-same-origin allow-presentation"`, `referrerpolicy="strict-origin-when-cross-origin"`, `loading="lazy"`, a 16:9 box.
  - `ENID_OWNER_SECRET` is at least 32 characters.
  - A3.8: live within 10% of static, plus 100 ms on LCP; CLS of 0.1 or less on both.
- Every suite passes before each commit:
  - lint, typecheck, test, test:pg, test:security, e2e, fresh, the docs site;
  - format: no new warnings (the six existing ones stay).

## Review focus

1. **A cited testimonial whose record is erased after publishing.** The page still renders, with that testimonial gone, and nothing throws. Pinned in Task 5.
2. **The embed lists differ** between `createEnidApp({ embeds })` and `enidProxy({ embeds })`. The page should not silently show a blocked frame, so the reference app's e2e asserts that the CSP header names the same hosts the page embeds. Pinned in Task 8.
3. **Guessing the owner secret:** wrong secret, short secret, secret unset, and the 11th try in a minute. Each gets 401, 404, or 429 with nothing leaked, and each is audited. Pinned in Task 6.
4. **`docker compose up` with no `.env`** stops with the list of values to set and how to make each. Pinned in Task 9.
5. **The template's draft facts:** its state pages are `noindex`, out of the sitemap, and out of llms.txt until a person approves them. Pinned in Tasks 7 and 9.

---

## Part 1: framework additions

### Task 1: `embed@1` and the embed policy

**Files:**
- Create: `packages/react/src/embed.tsx`
- Modify:
  - `packages/react/src/primitives.tsx` (add to `PRIMITIVES`)
  - `packages/react/src/render.tsx` (`SitePolicy.embeds`, and the refusal in `compileTree`)
  - `packages/react/src/csp.ts` (`CspOptions.embeds`)
  - `packages/react/src/index.ts`
  - `packages/next/src/proxy.ts` (`EnidProxyOptions.embeds`)
  - `packages/next/src/app.ts` (`EnidAppOptions.embeds`, fed to `SitePolicy`)
  - `packages/next/docs/components.md`, `configuration.md`, `security.md`
- Test:
  - `packages/react/test/primitives.test.tsx`
  - `packages/react/test/render.test.tsx`
  - the CSP checks wherever `contentSecurityPolicy` is tested today
  - the XSS corpus runs on its own (it loops over `PRIMITIVES`)
  - the visual gallery in `packages/next/test/app/site.ts` gains an embed, so its baselines are regenerated per platform as in M3-1

**Interfaces:**
- Produces:
  - `export const EMBED_PROVIDERS = ["youtube", "vimeo"] as const; export type EmbedProvider`
  - `export const EMBED_HOSTS: Record<EmbedProvider, string>`
  - `embed` (id `"embed"`, version 1; props `{ provider: EmbedProvider, id: string, title: PlainText(120), start?: int 0 to 86400 }`, strict)
  - `embedSrc(provider: EmbedProvider, id: string, start?: number): string`
  - `SitePolicy.embeds?: readonly EmbedProvider[]`
  - `CspOptions.embeds?: readonly EmbedProvider[]`
  - `EnidProxyOptions.embeds`
  - `EnidAppOptions.embeds`

- [ ] **Step 1: Write the failing tests.** The cases:
  - `embedSrc("youtube", "dQw4w9WgXcQ", 30) === "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=30"`;
  - `embedSrc("vimeo", "76979871") === "https://player.vimeo.com/video/76979871"`;
  - an id of the wrong shape for its provider fails the props schema, and the issue names the provider's format;
  - the rendered HTML has the iframe with the exact attributes from Global constraints and a wrapper with `aspect-ratio: 16 / 9`;
  - `compileTree` with `policy.embeds` missing or lacking the provider gives a finding: "embed@1 uses youtube, which this site does not allow. Add it to embeds in createEnidApp and enidProxy.";
  - `contentSecurityPolicy({ nonce, embeds: ["youtube"] })` contains `frame-src https://www.youtube-nocookie.com`;
  - without `embeds` it still contains `frame-src 'none'`.
- [ ] **Step 2: Run the tests and see them fail.** Run `pnpm --filter @enidjs/react test`. Expected: FAIL with `embedSrc` not exported.
- [ ] **Step 3: Implement.**
  - The props schema uses a `superRefine` on provider and id.
  - The source is always `embedSrc(...)`, never a prop.
  - The proxy passes `embeds` to `contentSecurityPolicy`.
  - `createEnidApp` puts `embeds` into its `SitePolicy`.
- [ ] **Step 4: Run the react and security suites.** `pnpm --filter @enidjs/react test && pnpm test:security`. Expected: PASS. The corpus reports the embed props as all refused.
- [ ] **Step 5: Update the docs**, including that `embeds` must match in `createEnidApp` and `enidProxy`.

### Task 2: consent for publication and testimonial collections

**Files:**
- Modify:
  - `packages/core/src/forms.ts`: `CollectionData.testimonials?: boolean`; `FormData.consent.publish?: boolean`; `NewRecord.consent` and `StoredRecord.consent` gain `publish?: true`
  - `packages/server/src/forms.ts`: the submission stamps `publish: true` from the form's consent
  - `packages/next/docs/forms.md`
- Test: `packages/core/src/forms.test.ts`, `packages/server/test/forms.test.ts`, `packages/postgres/test/adapter.test.ts`

**Interfaces:**
- Produces:
  - `StoredRecord.consent: { text; version; acceptedAt; publish?: true } | null`
  - `isTestimonialCollection(c: CollectionData): boolean`

- [ ] **Step 1: Write the failing tests.** The cases:
  - a collection with `testimonials: true` parses, and an unknown key is still refused;
  - a form's consent with `publish: true` parses;
  - when a form with `publish: true` is submitted and accepted, the stored record's `consent.publish === true`;
  - with `publish` absent, the stored consent has no `publish` key;
  - the Postgres round trip keeps `publish` (consent is `jsonb`, so there is no migration).
- [ ] **Step 2: Run them and see them fail.** Run `cd packages/core && npx tsx src/forms.test.ts`. Expected: FAIL on the unknown key `testimonials`.
- [ ] **Step 3: Implement the schema fields and the stamp in `formService.submit`.**
- [ ] **Step 4: Run** `pnpm --filter @enidjs/core test && pnpm --filter @enidjs/server test && pnpm test:pg`. Expected: PASS.

### Task 3: the `testimonial` node type and its findings

**Files:**
- Modify:
  - `packages/core/src/contracts.ts`: `"testimonial"` in `NodeType`; `riskOf` returns `"data"` for it, beside `fact`. Security-critical, no prettier.
- Create: `packages/core/src/testimonials.ts`
- Modify:
  - `packages/core/src/index.ts`
  - none beyond these: testimonial data is parsed in `buildTestimonials` (below), the way `buildFacts` in `packages/core/src/facts.ts` parses facts, and Task 4 calls it from the change-set check
- Test:
  - `packages/core/src/contracts.test.ts`
  - `packages/core/src/testimonials.test.ts` (added to core's test script)

**Interfaces:**
- Produces:
  - `TestimonialData = z.object({ record: z.string().uuid(), status: z.enum(["draft", "approved", "retired"]) }).strict()`
  - `TESTIMONIAL_COMPONENT = "testimonial@1"`
  - `buildTestimonials(nodes: readonly { id: Id; type: NodeType; data: unknown }[]): { testimonials: Map<Id, TestimonialData>; findings: Finding[] }`, where a node whose data fails the schema is a finding naming the node
  - `testimonialRefs(slots): { instanceId: string; testimonial: string }[]`
  - `testimonialReferenceFindings(treeId: string, slots, nodes: ReadonlyMap<string, { type: string; data: unknown }>): Finding[]`
  - `recordProblem(record: StoredRecord | null, collection: CollectionData | null): string | null`

- [ ] **Step 1: Write the failing tests.** The cases:
  - `classify` of a change set that creates a testimonial is `riskClass: "data"`;
  - `decide` with L3 autonomy and that classification still requires approval (copy the fact case);
  - `TestimonialData` refuses `quote` or `name` (strict: no text in the graph);
  - `testimonialReferenceFindings` reports a missing node, a node of another type, and a draft or retired node, and passes an approved one;
  - `recordProblem` returns a fix instruction for each of: no record; the collection is not `testimonials: true`; `consent?.publish !== true`. It returns null for a good record.
- [ ] **Step 2: Run them and see them fail.** Run `cd packages/core && npx tsx src/testimonials.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @enidjs/core test`. Expected: PASS.

### Task 4: the testimonial check in the change-set service

**Files:**
- Modify:
  - `packages/server/src/changesets.ts`: optional dependency `records?: Pick<RecordStore, "getRecord">`. The check runs at proposal and at publish, beside the fact check that calls `buildFacts` (security-critical).
  - `packages/next/src/app.ts`: pass the records store.
- Test: `packages/server/test/changesets.test.ts`, `packages/server/test/matrix.test.ts` (no new route; it confirms decide still runs)

**Interfaces:**
- Consumes: Task 3's `recordProblem` and `testimonialReferenceFindings`.
- Produces: findings with code `testimonial.record` and `testimonial.reference`.

- [ ] **Step 1: Write the failing tests.** A change set that creates or approves a testimonial is `invalid`, with a finding naming the fix, when:
  - its record is absent;
  - its record is in a collection without `testimonials: true`;
  - its record lacks `consent.publish`;
  - the service has no `records` dependency ("This deployment cannot check testimonials. Pass the records store to changeSetService.").

  It is valid with a good record. A page whose `testimonial@1` names a draft node is invalid. The publish of an approved change set re-checks the record, so a record erased in between makes the publish fail.
- [ ] **Step 2: Run** `cd packages/server && npx tsx test/changesets.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the check, reading each touched testimonial's record once.**
- [ ] **Step 4: Run the server, Postgres, and security suites.** Expected: PASS.

### Task 5: `testimonial@1` and rendering from the record

**Files:**
- Create: `packages/react/src/testimonials.tsx`
- Modify:
  - `packages/react/src/primitives.tsx`
  - `packages/react/src/index.ts`
  - `packages/next/src/site.tsx`: a `TestimonialHost`, like `FactHost`; `EnidSiteConfig.testimonials?: Pick<RecordStore, "getRecord">`
  - `packages/next/src/app.ts`
  - `packages/next/test/app/site.ts` and `packages/next/test/e2e.test.mjs`
  - `packages/next/docs/components.md`
- Test: `packages/react/test/render.test.tsx`, the next e2e

**Interfaces:**
- Consumes: Task 3's `TestimonialData` and `recordProblem`; Task 2's `StoredRecord.consent.publish`.
- Produces:
  - `testimonial` (id `"testimonial"`, version 1, props `{ testimonial: Id }`)
  - `renderTestimonial(t: { quote: string; displayName: string; location?: string }): ReactNode`

- [ ] **Step 1: Write the failing tests.**
  - `renderTestimonial` gives a `<figure>` with a `<blockquote>` and a `<figcaption>`, as text only.
  - In the e2e:
    - an approved testimonial whose record has publish consent shows its quote;
    - after the record is erased, the same page returns 200 without it (Review focus 1);
    - a record without publish consent never shows;
    - `/index.md` never contains the quote.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
  - The host reads the node from the request's version, then `getRecord`, then `recordProblem` again at render.
  - It renders nothing on any problem, and logs nothing personal.
  - The record's fields come from `data.quote`, `data.displayName`, and `data.location`, which are non-personal by Task 2's collection.
- [ ] **Step 4: Run the react tests, `test:security`, and the next e2e.** Expected: PASS.

### Task 6: the token-only owner sign-in

**Files:**
- Create: `packages/server/src/owner.ts`
- Modify:
  - `packages/server/src/index.ts`
  - `packages/next/src/site.tsx`: `POST /_enid/api/owner/token`; `EnidSiteConfig.owner?: OwnerSignIn`
  - `packages/next/src/app.ts`: in production, without `auth` and with `ENID_OWNER_SECRET`, use `ownerTokenAuth`; with neither, keep today's error, adding "or set ENID_OWNER_SECRET"
  - `packages/cli/src/main.ts`: `enid owner token [--scopes a,b] [--ttl 3600]`
  - `packages/next/docs/security.md`, `cli.md`, `configuration.md`, `operator-api.md`
- Test:
  - `packages/server/test/owner.test.ts` (added to the server test and test:security scripts)
  - `packages/server/test/matrix.test.ts`
  - the next e2e
  - a case in the CLI's tests

**Interfaces:**
- Consumes: `tokenService.mint(projectId, { type: "user", id: "owner" }, input)` (unchanged).
- Produces:
  - `ownerTokenAuth(): AuthAdapter & PolicyContextProvider`. `authenticate` always returns null; `policyContext` gives owner grants to the user `owner` and returns null otherwise.
  - `ownerSignIn({ secret: string | undefined, tokens: TokenService, audit, now? }): OwnerSignIn | null`. It returns null when the secret is unset, and throws when the secret is shorter than 32 characters ("ENID_OWNER_SECRET is shorter than 32 characters. Use openssl rand -base64 32.").
  - `OwnerSignIn.mint(projectId: Id, presented: string | null, address: string, input: unknown): Promise<{ status: 201 | 401 | 429; body: unknown; retryAfter?: number }>`

- [ ] **Step 1: Write the failing tests** (Review focus 3).
  - **Responses:**
    - the route is 404 when the secret is unset;
    - a wrong or missing secret is 401 `{error}`, without saying which;
    - the 11th attempt in a minute from one address is 429 with `Retry-After`;
    - the right secret gives 201 with a token whose scopes are what was asked, within owner grants.
  - **Audit:** every attempt writes `owner.token` allow or deny, and the secret is never in the audit, a log, or the response.
  - **Sessions:** a browser session never authenticates.
  - **Step-up:** unfreezing with the token is refused with `step_up_required`.
  - **Matrix:** a row for the route.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
  - The comparison is in constant time, digest-based, like `sameSecret` in `site.tsx`.
  - The limiter is `windowLimiter({ limit: 10 })` from the server's front door.
  - The CLI posts with the secret from `ENID_OWNER_SECRET` and prints only the token.
- [ ] **Step 4: Run every suite.** Expected: PASS.
- [ ] **Step 5: Commit part 1.** Message: "M3-14 (part 1): embeds, testimonials from records, consent for publication, owner sign-in". It lists "Needs review": `contracts.ts`, `changesets.ts`, `csp.ts`, `owner.ts` and its route.

## Part 2: the starter package and the reference site

### Task 7: `@enidjs/starter-marketing`

**Files:**
- Create:
  - `packages/starter-marketing/package.json` (like `@enidjs/react`'s; dependencies `@enidjs/core`, `@enidjs/react`, `zod`)
  - `packages/starter-marketing/tsconfig.json` and `tsconfig.test.json`
  - `src/components.ts`
  - `src/graph.ts`
  - `src/actions.ts`
  - `src/index.ts`
  - `test/starter.test.ts`
  - `README.md`
- Modify: the lists in `tools/` that enumerate packages, if any (`tools/repo-files.test.mjs` and `tools/release-check.mjs` say which).

**Interfaces:**
- Produces:
  - `STARTER_COMPONENTS: Readonly<Record<Id, { type: "component"; data: JsonObject }>>`. These are the 16 composites from the design's table (hero, services, service, steps, step, faq, faq-item, cta, pricing, price, badges, badge, states, video, testimonials, footer), with ids `component:marketing.<name>`.
  - `starterGraph(options?: { demo?: boolean; embeds?: readonly EmbedProvider[] }): Record<Id, { type: NodeType; data: JsonObject }>`
  - `citeTestimonial`, a `defineAction` with id `marketing.testimonial.cite`, input `{ record: uuid }`, requires `leads.read`, `private`, proposing one `createNode` of type `testimonial` with status `draft`
  - `STARTER_COLLECTIONS`, the `leads` and `testimonials` collection ids

- [ ] **Step 1: Write the failing tests.** The cases:
  - `buildComposites(createRegistry(PRIMITIVES), ...)` gives no findings, and all 16 are in the registry;
  - `starterGraph()` and `starterGraph({ demo: true })` each pass `graphFrom` and the whole-version check against the primitives (no drift);
  - the corpus over every prop of every starter composite gives only refusals or inert renders (copy react's composite corpus test);
  - with the template (no `demo`), every fact is `draft`, there is no `testimonial` node, and every state page is `noindex` (Review focus 5);
  - with `demo`, five state pages are indexed with approved facts, and the sixth is `noindex`;
  - the contact form branches;
  - the calculator's test vectors pass;
  - `citeTestimonial` with a record id proposes exactly one draft testimonial node.
- [ ] **Step 2: Run** `pnpm --filter @enidjs/starter-marketing test`. Expected: FAIL.
- [ ] **Step 3: Build the composites, the plumbing content, and the action.**
  - Numbering and the featured price card use existing primitive props; anything missing becomes a general primitive prop, with its own corpus run.
  - The visuals stay within the theme tokens.
- [ ] **Step 4: Run** the package's tests and `pnpm test`. Expected: PASS.

### Task 8: `apps/example-marketing` and seeding a first graph

**Files:**
- Modify: `packages/next/src/app.ts`: `EnidAppOptions.initialGraph?: () => Record<Id, { type: NodeType; data: JsonObject }>`, published in place of the welcome page on an empty project, through one change set as today.
- Create:
  - `apps/example-marketing/` (`package.json`, `next.config.ts`, `proxy.ts` with `embeds`, `enid/site.ts`, the app routes as `create-enid-app` writes them)
  - `scripts/seed-testimonials.mjs`, which submits the testimonial form twice over HTTP and cites both through the CLI with an owner token
  - `test/e2e.test.mjs`
- Modify: `.github/workflows/ci.yml` (a step for this e2e)

**Interfaces:**
- Consumes: Task 7's `starterGraph({ demo: true, embeds })` and `citeTestimonial`; Task 6's `enid owner token`; Task 1's `embeds`.

- [ ] **Step 1: Write the failing e2e test.** Build, then start in production mode against PGlite or PostgreSQL, then check:
  - every seeded page returns 200 with its heading;
  - one state page is `noindex`;
  - the quote form posts a lead;
  - the seeded testimonials show on the home page;
  - the CSP header's `frame-src` names exactly the hosts of the embeds on the page (Review focus 2);
  - `/llms.txt` lists the indexed pages;
  - ask answers "How much does a water heater cost?" from the calculator's page or the pricing page.
- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement `initialGraph`, the app, and the seed script.**
- [ ] **Step 4: Run it and every suite.** Expected: PASS.
- [ ] **Step 5: Commit part 2.**

## Part 3: the template, Docker, and acceptance

### Task 9: `create-enid-app --template marketing` with Docker

**Files:**
- Modify: `packages/create-enid-app/src/main.ts`: `--template marketing`; writes `enid/seed.ts` (`initialGraph: () => starterGraph()`), `Dockerfile`, `compose.yaml`, `.env.example`, `docker/entrypoint.sh`, and adds `@enidjs/starter-marketing` to the dependencies.
- Create:
  - `packages/create-enid-app/test/template.test.mjs`
  - a `starter-e2e` job in `.github/workflows/ci.yml`
  - `tools/starter-e2e.mjs`
  - `packages/next/docs/starter.md` (linked from `llms.txt` and `index.md`)

**Interfaces:**
- Consumes: Task 8's `initialGraph`; Task 6's owner sign-in; the existing migrate command of `@enidjs/postgres`.

- [ ] **Step 1: Write the failing tests.**
  - **Template files:** the writer produces exactly the listed files.
  - **Entrypoint:** it exits 1 when `ENID_RECORDS_KEY`, `ENID_TICK_SECRET`, `ENID_OWNER_SECRET`, `ENID_RESOURCE`, or `DATABASE_URL` is unset, printing each missing name with "openssl rand -base64 32" where it applies (Review focus 4).
  - **Compose services:**
    - `db`, PostgreSQL 17 with a named volume and a healthcheck;
    - `app`, depending on a healthy `db`, which migrates on start;
    - `tick`, curl every 60 seconds with the tick secret.
  - **`tools/starter-e2e.mjs`:**
    1. create a site from the packed packages;
    2. write a `.env` from generated values;
    3. `docker compose up --wait`;
    4. check home, a state page, and that `/llms.txt` and `/sitemap.xml` leave out the draft-fact state pages;
    5. post the form, run `enid owner token`, and read the lead from `/_enid/api/records?collection=leads`;
    6. `docker compose down -v`.
- [ ] **Step 2: Run the template test and see it fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the template test, then `node tools/starter-e2e.mjs` locally with Docker.** Expected: all checks pass, and the containers are removed.

### Task 10: A3.8, Core Web Vitals live against static

**Files:**
- Create:
  - `apps/example-marketing/test/cwv.test.mjs`
  - a `cwv` job in `.github/workflows/ci.yml`
- Modify: `apps/example-marketing/package.json` (`lighthouse` and `chrome-launcher` as dev dependencies, pinned to a release at least two weeks old, with the reason in the commit)

- [ ] **Step 1: Write the test.**
  1. Start the production build.
  2. Save the HTML of `/`, `/services/water-heaters`, and `/plumbing/texas`, with every same-site asset they reference and each response's headers (its CSP, with the nonce already in the HTML, included), to a temporary directory.
  3. Serve that directory statically on another port, replaying the saved headers.
  4. Run Lighthouse three times per page per server, with mobile throttling, and take the medians.
  5. Assert that live LCP is at most static LCP × 1.1 + 100 ms, that live TBT is at most static TBT × 1.1 + 50 ms, and that CLS is 0.1 or less on both.
- [ ] **Step 2: Run it.** Expected: PASS. If live is slower, profile the page (no relaxing the threshold) and fix the cause in the renderer or the starter.
- [ ] **Step 3: Run every suite, update the docs (`starter.md`, `README.md`), and commit part 3.**
