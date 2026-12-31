# Enid — Build Specification

**Version 2.2 · November 23, 2026 · Status: ready to build**

This is the single source of truth for what is being built. It replaces plan versions 1.0–1.4 and build specification 2.0, which used the working name AgentWeb. It states decisions, not history. The words **must**, **must not**, and **may** are requirements.

| File | Purpose |
|---|---|
| `SPEC.md` (this file) | What the framework is and how it works |
| `SECURITY-MODEL.md` | Trust boundaries, policy, threat catalog (T-01…T-35), security gates |
| `BUILD_PLAN.md` | Milestones M0–M9, tasks, acceptance tests |
| `contracts.ts` | Core types and the reference classification and policy logic (typechecked, tested) |
| `schema.sql` | Core database schema with its invariants (applied and tested) |
| `AGENTS.md` | Rules for coding agents working in the repository |

"Enid" is the confirmed name (O1, closed 2026-12-04): the npm scope `@enidjs`, the GitHub organization `enidjs`, and the docs at `enidjs.org`; the hosted platform is Nidlo (`nidlo.io`). Every package name, CLI name, and URL prefix is still defined in one constants file, so a change remains one commit.

---

## 1. What We Are Building

**Enid is an open-source framework, layered on Next.js, in which the application is live data instead of a build artifact.** You deploy the runtime once. After that the app is a typed, versioned graph that a stable runtime interprets, and a change takes effect in seconds with preview, policy, and rollback.

Three properties follow from that one choice:

| Property | Meaning | Section |
|---|---|---|
| **Live** | Content, structure, design, data models, and logic change without a build or deploy | §5, §6 |
| **Legible** | Agents understand the app by querying its graph, not by reading source | §4 |
| **Connectable** | Any agent can read, query, and act on the app under the owner's rules, and apps link to each other with no integration code | §11 |

**AI-native** means both directions: agents can *build* on the framework correctly (typed contracts, machine-readable diagnostics, bundled docs), and agents can *operate* a deployed app safely (typed, permissioned, versioned actions).

**AI-native, not AI-dependent.** Conventional code serves visitors and runs routine work. A model is called only for judgment, synthesis, or creation, under a hard budget. A model-provider outage must not affect a public site.

**Self-operating software.** Enid's line is "the open-source framework for self-operating software": every application describes itself (its graph, actions, contracts, tests, metrics, and history), so people and agents can observe it, change it safely, and keep it working, within permissions, budgets, and tests. §19 states what that adds to the framework and where each part is built.

**Nidlo** is the hosted operation of the framework, as a hosting platform is to Next.js. Everything Nidlo does goes through the framework's public APIs.

**First proof.** A lead-generation marketing site that operates itself: the reference application, the first starter template, and the first hosted product (§15).

### Naming

- **Enid** is the framework. The name is a human first name, usually traced to Welsh *enaid*, "soul" or "life": an app with a life of its own.
- **Products are named plainly:** Enid Studio, Enid Network. The hosting service has a name of its own: **Nidlo**.
- **Packages and commands:** `@enidjs/core`, `@enidjs/next`, `create-enid-app`, and the `enid` CLI.
- **Autonomy levels carry editorial names** so an owner can read the trust level from the word (§9): Reader, Proofreader, Copy Editor, Editor. The owner is the Publisher.
- **Edition** is the owner-facing word for a published version; rollback is "restore an edition." Code and APIs keep `version`.

### Non-goals

- A new bundler, router, or rendering engine.
- A proprietary agent protocol. The edge speaks open standards.
- A general durable-execution runtime. A minimal runner ships; heavier executors plug in.
- A promise that nothing ever needs a deploy. Upgrading the host does.
- E-commerce, SaaS application templates, and a public marketplace in the first twelve weeks.

---

## 2. Design Rules

Every package and every pull request is held to these.

1. **Everything is discoverable.** If the app can do it, `inspect` can describe it.
2. **Every write is a change set.** No code path mutates the published app any other way.
3. **Policy is code.** Permissions, approvals, and budgets are decided by `decide()` in `contracts.ts`, never by a prompt.
4. **Deny by default.** A capability not granted is refused. An action not exposed is private.
5. **Strict over lenient.** Unknown components, props, fields, and operations are rejected.
6. **Errors are instructions.** Each says what was expected and how to fix it, in structured form.
7. **Stable ids.** Nodes and instances are addressed by id, never by position.
8. **Deterministic first.** A plain function runs before a model is considered. Routine work costs zero tokens.
9. **Live by default.** A change that can be expressed as data ships as data.
10. **Untrusted by default.** Anything from a visitor, an imported page, another agent, or a model is data, never instruction.
11. **Costs are visible.** Every run records tokens, compute, and dollars.
12. **Public APIs only.** Studio, Nidlo, and the starter use the same APIs as any developer.

---

## 3. Architecture

### 3.1 Packages

```text
packages/
  core/               contracts, graph operations, classify, conflicts, decide,
                      validation engine, expression language. Pure TypeScript. No host imports.
  server/             Web-standard handlers (Request -> Response): API, forms, ask, MCP,
                      A2A, links, tick. Depends on core and adapter interfaces only.
  postgres/           StorageAdapter and SQL migrations (schema.sql is migration 0001).
  identity/           Enid Auth's types and rules: accounts, passkeys, sessions, email links,
                      recovery codes, step-up. Pure TypeScript with no dependencies at all.
  auth/               Enid Auth: WebAuthn verification, sessions, email links, recovery codes,
                      the default AuthAdapter, and the sign-in pages. Web-standard, like server.
  identity-react/     Sign-in components for apps that build their own sign-in page.
  react/              Primitives, page-tree renderer, defineComponent bindings.
  next/               Host adapter: withEnid, route mounting, cache tags, preview.
  runner/             Executor implementations: inline (dev), tick (cron), queue (later).
  agents/             Agent SDK, ModelGateway adapter, built-in agents.
  connect/            Identity keys, request signing and verification, links,
                      front-door generators (agent card, catalog, llms.txt), ask.
  cli/                The enid command.
  create-enid-app/
  starter-marketing/  Composite components and the marketing template.
  testing/            Eval harness and security test corpora.
apps/
  docs/               Documentation site (built on the framework).
  example-marketing/  The reference application.
  studio/             Later (M6).
  cloud/              Later (M7).
```

`core` **must not** import from `next`, `react-dom`, `node:*`, or any database driver. CI enforces this.

### 3.2 Deployment modes

| Mode | What runs | Executor | Notes |
|---|---|---|---|
| **Self-hosted, single app** | One Next.js app with the adapter, one Postgres | `tick` (a cron call to `/_enid/tick`) or `enid worker` | No other service required. This mode must always work |
| **Nidlo** (hosted) | Many projects, a control plane, shared workers | `queue` | Adds the Network (directory, identity verification, metering) and fleet learning |

### 3.3 Processes and boundaries

```text
 visitors ── outside agents ── linked apps ── owners ── CLI / coding agents
     │             │               │            │              │
     ▼             ▼               ▼            ▼              ▼
 ┌──────────────────────────── host process (Next.js) ──────────────────────────────┐
 │  renderer        front door            server handlers      owner API / MCP      │
 │  (page trees)    (ask, MCP public,     (forms, links)       (change sets,        │
 │                   A2A, catalog)                              approvals)          │
 │                      └────────── policy engine: decide() ──────────┘             │
 └───────────────┬──────────────────────────┬────────────────────────┬──────────────┘
                 ▼                          ▼                        ▼
            Postgres (RLS)            worker / tick            secret store
        graph, versions, audit,     agent runs, outbox,
        records, budgets, links     probes
                                         │
                                         ▼
                             model provider (ModelGateway)      isolates (rung 6, M8)
```

The public site's request path touches the renderer and Postgres (through cache) only. Agents, models, and the worker are never on it.

### 3.4 Routes

Mounted by the adapter under one prefix:

| Route | Purpose | Caller |
|---|---|---|
| `app/[[...page]]/page.tsx` | Renders published page trees | Visitors |
| `POST /_enid/forms/:id` | Form submission | Visitors |
| `/_enid/api/graph/*` | `GET nodes[?type=&version=]` (query), `GET node?id=` (inspect), `GET diff?from=&to=` (the operations between two versions) | Owner session or scoped token |
| `/_enid/api/change-sets/*` | `POST` (propose; validated on proposal; answers with `approvalUrl` and `previewUrl`), `GET <id>`, `POST <id>/approve \| reject \| preview \| publish`. Approving takes a signed-in session, never a token. Preview commits an unpublished version; publish checks the caller may publish, then decides again for the change's principal | Owner session or scoped token |
| `/_enid/approvals`, `/_enid/approvals/<id>` | What waits for a person, and one change with every value it changes; buttons to approve and publish, approve, publish, preview, and reject | People, by session only |
| `POST /_enid/api/rollback` | Roll back to a version; refused if the version fails the check | Owner session or scoped token |
| `GET /_enid/api/check` | Check a version against this deployment's components (drift); `enid check --json` | Owner session or scoped token |
| `GET, POST /_enid/api/freeze` | Read or flip the kill switch; unfreezing needs step-up; `enid freeze \| unfreeze` | Owner session or scoped token |
| `POST /_enid/api/actions/:id` | Call an action | Owner session or scoped token |
| `/_enid/preview/:changeSetId/*` | Preview render; `noindex`; authenticated | Owner |
| `/_enid/sign-in`, `/_enid/sign-in/email`, `/_enid/sign-in/enroll`, `/_enid/sign-in/host`, `/_enid/account` | Enid Auth's pages: sign in (passkey, email link, recovery code), where links land, and the account (passkeys, sessions, recovery codes) | People |
| `POST /_enid/auth/*`, `GET /_enid/auth/me` | Enid Auth's routes (§12): passkey sign-in and registration, enrollment, email links, recovery codes, sessions, invites; `owner/invite` and `owner/sign-in` with the owner secret | People; the owner secret for `owner/invite` and `owner/sign-in` |
| `/_enid/mcp` | Operator MCP server: what an agent reads before it proposes (pages, one node, components and node types with their schemas, waiting changes), the platform's operations, and the full action set, under policy. Results that hold other people's text say so in their first field. MCP 2026-07-28 and 2025-11-25 over Streamable HTTP, JSON responses | Operator token (`Authorization: Bearer`) only |
| `/_enid/mcp/public` | Front-door MCP server: exposed actions and `ask` only | Any agent, by tier |
| `GET, POST /_enid/tokens`, `POST /_enid/tokens/revoke` | List, mint, and revoke operator tokens: one project, one deployment (audience), scopes within the user's current grants, 24 hours at most, stored as a hash | Signed-in session (minting); session or the token's own user (revoking) |
| `/.well-known/oauth-protected-resource/_enid/mcp` | Protected-resource metadata (RFC 9728) for the operator MCP endpoint | Public |
| `/_enid/connect`, `/_enid/connect/authorize` | Agents connected to the site, and the page where a person allows one: who asks, where the answer goes, what it may do | Signed-in session |
| `POST /_enid/connect/token`, `/register`, `/revoke`; `/.well-known/oauth-authorization-server` | The authorization server for outside agents (MCP authorization 2025-11-25): authorization code with PKCE, client ID metadata documents or dynamic registration, 15-minute bearer tokens for this site only, refresh tokens that work once | Outside agents (public clients) |
| `/_enid/ask` | Natural-language question endpoint | Any agent, by tier |
| `/_enid/a2a` | A2A endpoint for delegated tasks | Identified or linked |
| `/_enid/links/*` | Link requests and signed app-to-app calls | Other apps |
| `/_enid/jwks.json` | This app's public keys | Public |
| `POST /_enid/tick` | Runs due work; authenticated by a secret header | Cron |
| `/.well-known/agent-card.json` | A2A agent card | Public |
| `/.well-known/ai-catalog.json` | ARD catalog | Public |
| `/llms.txt`, `/<path>.md` | Agent-readable index and page text | Public |

The operator MCP and the public MCP are separate endpoints with separate tool lists, so a configuration mistake cannot expose operator tools to the public.

---

## 4. The Application Graph

The graph is a set of typed nodes. A **version** is an immutable manifest mapping each node id to one immutable node revision. An **environment** points at one published version.

| Node type | Holds | Live-ladder rung |
|---|---|---|
| `asset`, `fact` | Media references; sourced statements | 0 |
| `page` | Metadata and a tree of component instances | 0 (fields, props), 1 (tree, create, delete) |
| `route`, `redirect` | URL mapping | 1 |
| `theme` | Design tokens | 2 |
| `collection`, `form`, `tool` | Data models, forms, calculators | 3 |
| `rule`, `action` | Logic as data; actions composed from existing actions | 4 |
| `agent`, `policy`, `link` | Agent installs, policy, app-to-app grants | 4, always security class |
| `component` | Composite component: a named tree of primitives with typed props | 5 |
| `module` | A code module loaded into an isolate | 6 |

- A page's component tree lives inside the page node's data. Each instance has a stable id, a `component@version` reference, props, and named slots.
- Secrets never appear in the graph. Nodes reference them by id.
- Operations: `inspect`, `query`, `diff`, `propose`, `validate`, `preview`, `publish`, `rollback`.
- Storage: `node_revs`, `versions`, `environments` in `schema.sql`, and `published_versions` (migration 0028), the record of what each environment has served. Revisions, versions and that record are append-only at the database level.
- Environments: `staging` and `production`. A preview is a version rendered at an authenticated URL, not a deployment. Promotion between environments is a change set.

**Git and the graph.** Code (coded components, actions, agents) lives in git. The graph is the source of truth for the app's content, structure, design, data shape, and declarative logic. `enid pull` writes a snapshot to files; `enid push` turns file edits into a change set through the normal pipeline. The host declares which component and action versions it provides, and a graph that references something missing fails validation, not rendering.

---

## 5. Change Sets

Every edit by any actor is a change set against a known base version. Types are in `contracts.ts`.

### 5.1 Lifecycle

```text
proposed ──validate──► validated ──policy──► approved ──commit + publish──► published ──► rolled_back
    │                      │                    ▲
    └──► invalid           └──► awaiting_approval ──► rejected
                                                 conflict (rebase failed)
```

### 5.2 Classification

The platform computes `rung`, `riskClass`, `destructive`, `routing`, and `touched` from the operations with `classify()`. The author never supplies them; a change set carrying its own risk class is rejected by schema.

### 5.3 Validation ladder

1. **Structural.** Schemas, component and prop validity, links resolve, assets exist, size and depth limits.
2. **Deterministic quality.** Accessibility checks, performance budget, SEO lint, visual-regression diff, spelling, leftover template artifacts.
3. **Policy.** Classification, facts-registry coverage for regulated statements, brand rules, consistency of repeated claims. Testimonial components accept only records from the reviews collection.
4. **Model review, content class only.** A second model checks claims against supplied sources. Disagreement routes to approval.
5. **Human approval** where `decide()` returns `require_approval`.

Budget for steps 1–3 on rungs 0–2: under 5 seconds at p95.

### 5.4 Publish algorithm

1. Load the change set; require status `approved`.
2. Call `decide()` again with the actor's current grants. Authorization is checked at proposal *and* at publish.
3. If the base version is no longer the published one, collect the change sets that make the two differ: those published since, and those a rollback has undone. If `conflicts()` is true for any, set status `conflict` and return it to the author. Otherwise rebase onto the published version and re-validate. The rebase (`rebaseOperations`) compares the two trees:
   - **A removal** is a conflict if anything inside what it removes was edited, added, moved in, moved out, or reordered since the base. Newer work is never lost with it. Something removed inside it since is no conflict: nothing would be lost.
   - **An index** (an added or moved component) stands for a place between two neighbours. If the list has changed, the component goes between the nearest of those neighbours still there. If something else now stands between them, or none is left in a list that is not empty, it is a conflict, never a guess. The operations are stored as they were published.
4. In one database transaction (`publishChange`): write node revisions and a new immutable version, compare-and-swap the environment pointer, set status `published` with that version and the inverse operations, and write the audit entry. Until it commits, the change set is `approved` and nothing is written, so a process that stops at any point leaves the change live and published, or approved and ready to publish again. If the pointer has moved, retry from step 3, at most three times.
5. Purge cache tags for the affected nodes; warm critical routes.
6. For agent-authored changes, start the post-publish watch.

**A preview is not a publish.** `commit` writes a version no environment serves. It changes nothing on its change set, no other change conflicts with it, and a rollback cannot go to it.

**What was live** is a record of its own: the database adds a row for every move of an environment's pointer (`published_versions`), and nothing else can add one. A change set's status is not proof. The version a change set went live as is read from this record too.

**Rollback** is the same pointer move, to a version that record names, followed by a purge.

**Post-publish watch.** For 15 minutes after an agent-authored publish, automated checks watch error rate, form-submission success, and the performance budget. A breach rolls back automatically, demotes that change class for the agent, and notifies the owner. A publish made from the watched version carries the watch forward: a break is still found, and attributed by probing the watched version beside the live one, but nothing is rolled back, since a later publish is never undone. While a watch is open, no agent publishes by itself: its change stays `approved`. A person's publish never waits.

**Targets.** Approval to live under 10 seconds at p95. Rollback under 60 seconds.

### 5.5 Data changes

- Collections and forms change by expand → migrate → contract. New fields are additive first.
- Destructive steps wait out a retention window and always need approval.
- Rolling back content never rolls back records.
- A form opened before a change still submits: the previous schema and action version are accepted for a grace window.

### 5.6 Rendering

A request resolves its route in the published version, loads the page node, validates the tree against the registry (cached per version), and renders. Each render reads exactly one version id at its start, so a response never mixes versions. Output is cached with a tag per node; publish purges the tags of affected nodes. A page tree is compiled to a render plan once per version. Target: no measurable difference in Core Web Vitals against the same pages built statically.

A route may name parameters (`route:/todos/:id`): an exact route wins, then the route with more fixed segments, and a value is 1 to 64 id characters, never a path. The renderer receives the values and, read once per request when a component asks, the signed-in visitor. Hosted components show and change that visitor's own records (`list@1`, `record@1`, `form@1` with `record` or `owner`, and the archive button) from strict props with `{ "$field" }` and `{ "$param" }` bindings, never code; their posts need this site's origin and the session token (T-45). Param routes are noindex and are not in the sitemap or the front door.

The host's tag-based invalidation API is used through the adapter. Confirm the exact Next.js API against the version-matched docs bundled with the installed release at implementation time; these APIs changed in Next.js 16.

---

## 6. The Live Ladder

| Rung | What changes | How it goes live | Default for agents | Lands in |
|---|---|---|---|---|
| 0 | Content: copy, images, metadata, facts | Change set, pointer flip | By autonomy level | M1 |
| 1 | Structure: sections, pages, routes, redirects | Same | By autonomy level; new pages need approval | M1 |
| 2 | Design: theme tokens, layout rules | Same, plus visual-regression diff | Approval | M3 |
| 3 | Data shape: collections, forms, calculators | Declarative; expand → migrate → contract | Approval, always | M3 |
| 4 | Logic as data: rules, declarative actions | Interpreted by the runtime | Approval, always | M6 |
| 5 | Composite components | Stored as data | Approval, always | M3 |
| 6 | Code modules | Built in a sandbox, loaded into an isolate; no redeploy | Approval, always; never automatic | M8 |
| 7 | The host: framework, dependencies, adapter | Conventional build and deploy | Not a change set | — |

Rungs 0–5 are data and use §5.4. Rung 6 never runs in the host process. Rung 7 is the only thing that needs a deploy; the target is at most two a month, none for a product change.

---

## 7. Components

- **`defineComponent`** registers a React component with a typed prop schema, a version, and an optional prop migration.
- **Primitives**, always available: box, stack, grid, text, image, link, button, input, icon, plus theme tokens and data bindings.
- **Composite components** are named, versioned trees of primitives and other components with their own typed props, stored as `component` nodes. To the editor, agents, and pages they are indistinguishable from coded components. A composite can be promoted to code under the same id and prop schema.
- **No prop type accepts raw HTML or script.** Rich text is a structured document sanitized against an allowlist. URL props accept `https:`, `mailto:`, `tel:`, and same-site paths only. Embeds come from an allowlist of providers, and a page loads a player only when a visitor presses its placeholder. (T-05)
- An unknown component or prop is rejected at validation. It is never silently dropped.

---

## 8. Actions

`defineAction` declares an id, a description, an input schema, the capability it requires, and optionally an exposure, a shared-vocabulary schema name, and the data classes it handles.

- One definition serves every surface: React forms, agents (as tools), HTTP, the CLI, and MCP, with the same validation, policy check, and audit entry.
- Every call carries an idempotency key. Writes are safe to retry.
- `expose` defaults to `private`. `anonymous`, `identified`, or `linked` publishes the action at the front door for that tier and above.
- An action that changes the app does so by proposing a change set. It cannot write the graph directly.
- Declarative actions (rung 4) compose existing actions with conditions and mappings in the expression language. They add no new code.

**Expression language.** Calculators, rules, and declarative actions use one small expression language: arithmetic, comparison, boolean logic, conditionals, and a fixed function list. It is parsed to an AST and interpreted with step and depth limits. There is no `eval`, no `Function`, and no dynamic property access. (T-12)

---

## 9. Policy and Autonomy

All authorization goes through `decide()` (reference implementation and tests in `contracts.ts`). `SECURITY-MODEL.md` §4 is its complete specification, rule by rule, and a second version written from that text is compared with it in CI. This section is the outline.

- **Roles** for people: owner, admin, editor, viewer. Owners and admins need step-up authentication (a recent sign-in) to publish or approve rung 3 and above, code, and security-class changes. Without it they may still propose one that is not security class: it is stored and waits (`step_up_to_publish`), and previewing it needs step-up as publishing it does. A security-class change is not stored without it. An operator token never has step-up.
- **Invites** (Enid Auth) are decided by `decide()` as `policy.manage` on a security change, with `grantsRole`: nobody gives a role above their own, whatever their role, and only a person gives one. A role that is not one of the four is no role: it writes nothing, and nobody gives it.
- **Visitors** are an app's own customers with accounts (Enid Auth, actor type `visitor`). They are never staff: `decide()` allows a visitor `records.create` (a form) when granted, and their own records (`records.own.read`, `records.own.write`) only where the collection's `access` rule for that operation is `"own"`; it refuses every other capability, whatever is granted. No role or token holds `records.own.*`, and `decide()` refuses it to anyone but a visitor. The records service names the visitor as the owner in every query, so another visitor's record is never read, changed, or archived.
- **Connected agents** (actor type `delegate`) are outside agents a person connects to the site, such as a coding assistant over MCP. Each is its own actor and acts for that person (`Actor.for`). `decide()` refuses it what its person would be refused without step-up, refuses it publishing, rolling back, and approving whatever its person may do, and holds every other write for a person. A connection may hold only `CONNECTION_CAPABILITIES`, lasts at most 90 days, and ends when it is revoked. The audit log names the person beside the agent.
- **How an agent connects.** A person gives it the operator MCP endpoint's address. The site is its own authorization server, so nothing central is involved and a hosted site works like any other. The person signs in, sees the agent's name as its claim, the host that published it and the host the answer goes to, and picks from what they may do themselves; publishing and personal data are never offered. No token is copied. A code or refresh token that comes back after its use ends the connection. `agentSignIn: false` turns it off.
- **Capabilities** for agents: the owner grants a subset of what the manifest requests. The list is `CAPABILITIES` in `contracts.ts`.
- **Autonomy levels** per agent and per change class:

| Level | Name | The agent may |
|---|---|---|
| L0 | Reader | Read and report. It proposes nothing |
| L1 | Proofreader | Create change sets; every publish needs approval. **Default on a new site** |
| L2 | Copy Editor | Auto-publish low-risk rung 0 changes: metadata, alt text, broken-link and internal-link fixes |
| L3 | Editor | Auto-publish rung 0–1 changes that do not create or delete pages |

The owner is the **Publisher**. Code uses the level ids (`L0`–`L3`); the names are what owners see.

- **Never automatic at any level:** rung 3 and above, code, security-class nodes (agents, policy, links), and anything destructive.
- **Removing most of a page** waits for a person at every level, though a removal alone is not destructive. An agent's change is held when it leaves a page with no sections, or when more than half of the page's sections, or more than half of its pieces, are gone from the page. A section is a component at the top of the page; a piece is a component with nothing nested in it, so the content of one wrapping section counts. A component moved within the page is not gone, and one put in its place does not make up for it. The change is measured against the version it would be published on, at proposal and again at publish. One held at publish is stored as it was held: on the version then live, with its operations as they apply there and its warnings, so the approver sees them and previews the page as it would be left. It is a validation warning (`page.emptied`, `page.mostly_removed`), so a person sees it and is not held by it. Several small removals, each under half, are not added up; the one that would leave nothing is held.
- **Promotion** is per site and per change class after 20 consecutive proposals approved without edits. **Demotion** is immediate on a rollback or a rejection marked wrong. An owner can pin a level.
- **Search fixes publish themselves** once an owner lets an agent do it: its install grants `publish` at L2, which is off by default and is a security change. Only a page's `seo.title`, `seo.description`, and `seo.imageAlt`, an instance's `alt`, and an internal `href` do; other low-risk changes (a page's visible title or description, a caption) stay approved until a person publishes them. The tick publishes one at a time, as the agent, so `decide()` rules again, and none while a watch is open, agents are stopped, or the project is frozen. A fix that writes a number the live page does not show waits for a person.
- **A class that never moved** is at the start of the agent version installed now. Once it moved or was pinned, its own level holds.
- **Outside callers** (external agents, linked apps) never publish. Their writes create records or proposals that need approval. A linked app only reads, with one exception: a typed referral with the person's consent adds one record (§11.5).
- **A publish names its change.** `decide()` refuses a publish that comes with no classification to everyone but the system.
- **A frozen project** refuses every write to the app except a system rollback. Freezing is the kill switch. Its owner can still end a link with another site (§11.4), which only takes access away. Form submissions, visitors' own records, and agents' memory are not writes to the app, and go on.
- **Approvals** are batched into a daily digest for low-risk items. Each shows what changes, value by value, old and new, why, and a preview. One press approves and publishes, each step decided with the person's live session; what is approved and not published stays listed until someone publishes it. Only urgent items interrupt. **Only a signed-in person approves a change that waits**, never an operator token, an agent, or the system. A proposal answers with two links to give that person: `/_enid/approvals/<id>`, and `/_enid/approvals/<id>/preview`, which opens the first page the change touches with the change applied.
- **What needs a person is one list** (`/_enid/needs`): changes that wait or are approved and not live, failed runs that are not tried again, rollbacks, breakage still live, repairs left to a person, and backend writes that wait. It is computed from the stores on each read, says in plain words what to press, never shows the words of an untrusted author, and is emailed by default. A site that tells nobody lists that as a problem.

---

## 10. Agents

An installed agent is a definition, state, and permissions. It is not a running process.

- **Manifest** (`AgentManifest`): id, version, triggers (manual, schedule, event, threshold), requested capabilities, autonomy range, limits (turns, tool calls, seconds, concurrency), and an egress allowlist. An empty allowlist means no outbound network.
- **Lifecycle:** observe → diagnose → plan → authorize → execute → validate → measure → retain state. Runs are idempotent, checkpointed, and resumable. The start of a tool call is saved with its run before the action runs, so a call that a crash cut short is `uncertain` and is never repeated on its own.
- **Tools are actions.** An agent's tools are exactly the actions its capabilities allow, each checked by `decide()` on every call.
- **Cost tiers.** Each task runs at the cheapest reliable tier:

| Tier | Mechanism | Model call |
|---|---|---|
| 0 | Cached or static | No |
| 1 | Deterministic application logic | No |
| 2 | Rules and scheduled checks | No |
| 3 | Small model: classify, summarize | Only when useful |
| 4 | Advanced model: plan, debug, create | Yes |

- **ModelGateway.** The only path to a model. Before each call it checks that the remaining budget covers the call's worst-case cost and refuses otherwise. After each call it records actual cost with `try_spend`. Untrusted content goes in a delimited data slot, never in the system position. Worst-case overshoot is one call per concurrent run, and concurrency is capped in the manifest.
- **Budgets** exist per project, per agent, for the ask endpoint, and per link. They come from the plan, not from the agent author. Exhaustion stops the run with status `budget_stopped`; an agent run first waits for the budget to open again, a set number of times, spending nothing meanwhile.
- **Taint.** A run that reads untrusted content is marked tainted and loses the capabilities in `TAINT_REVOKED` for the rest of the run. Its output is a proposal that passes the full validation ladder.
- **Workflow compiler.** A recurring request that succeeded with a model is saved as a tested deterministic workflow; later runs use plain code and escalate only on exceptions.
- **Evals.** Each agent has a golden task suite in `evals/`. `enid eval` runs it on every change to the agent's prompt, tools, or model. A regression, or any unauthorized-action attempt, blocks release.
- **Agent-to-agent rules.** Typed before free-form. Inside an app, agents coordinate through events and change sets, not conversation. Exchanges have turn and budget caps on both sides. No transitive delegation.

**Built-in agents**

| Agent | First version | Routine cost |
|---|---|---|
| API Monitor | M3: synthetic form and calculator tests, endpoint probes | Zero tokens |
| SEO Manager | M3: deterministic scanner. M4: proposals for selected fixes | Zero tokens for scans |
| Site Manager | M4: edits pages through change sets | Tokens per requested edit |
| Content Manager, Conversion Manager | M6 and later | Event and schedule based |

---

## 11. Connectivity

### 11.1 The front door

Generated from the graph for every app, with no developer work:

| An outside agent wants to… | Artifact | Standard |
|---|---|---|
| Read the site | Structured data, `/llms.txt`, a Markdown version of every page | schema.org; `llms.txt` |
| Ask a question | `/_enid/ask`, also a tool on the public MCP server | NLWeb-style ask |
| Use a capability | `/_enid/mcp/public` listing exposed actions | MCP |
| Work on the site for a person | `/_enid/mcp`, after that person allows it | MCP authorization (OAuth 2.1) |
| Delegate a task | `/.well-known/agent-card.json` and `/_enid/a2a` | A2A 1.x |
| Find the site | `/.well-known/ai-catalog.json` | ARD (draft) |

Each standard is implemented through its official SDK where one exists, behind Enid's own types. A2A and ARD are still moving; one adapter per format contains a change.

**The ask endpoint** answers from published content and approved facts by retrieval, with sources, and no model call. A capped model fallback exists per plan. Target: at least 80% of answers with no model call.

### 11.2 Trust tiers

| Tier | Who | May | Controls |
|---|---|---|---|
| Anonymous | Any agent | Read public content; ask questions | Rate limits; deterministic answers first; small capped budget; never personal data |
| Identified | An agent with a verifiable identity | Also call actions exposed to `identified` | Per-identity quotas; audit |
| Linked | An app holding an active link | Scoped actions including writes | Scopes, data classes, expiry, audit on both sides |

### 11.3 Identity and signing

- Each app has an Ed25519 key pair. The private key is held by the secret store; the database holds a reference. Public keys are served at `/_enid/jwks.json` and referenced from the agent card. The key is made on first need, derived in the secret broker from the site's root secret (`ENID_RECORDS_KEY`) and a random salt, so there is nothing to set up.
- An app is named by its domain: `https`, the usual port, no path. Its keys count only when read from that domain, and are kept for 5 minutes at most; when they cannot be read, its requests are refused.
- App-to-app requests are signed with HTTP Message Signatures (RFC 9421). Covered: method, target URI, content digest, created, expires, nonce, key id. Maximum validity 300 seconds; allowed clock skew 60 seconds.
- The receiver verifies the signature against the peer's published keys, checks the time window, and inserts the nonce. A duplicate nonce is a replay and is refused.
- Keys rotate with an overlap period: `active` → `retiring` → `revoked`. The overlap is 24 hours. Rotating needs step-up; revoking a key that may have leaked is immediate and needs none.

### 11.4 Links

1. Owner A names B's domain, sees what B offers (a signed question, answered from B's actions with `expose: "linked"`), and chooses the scopes (action ids) each side gets. The data classes follow from the actions chosen. Asking is A's approval, and needs step-up.
2. A sends B a signed link request over HTTPS, through the egress guard.
3. B records it as `requested` and shows B's owner the request in business language.
4. On approval (step-up) both sides hold an `active` link with scopes, data classes, and an expiry of at most a year. A's side becomes active when B's signed approval arrives, and only for the terms A asked for. A request nobody answers lapses after 14 days.
5. Either side can revoke with one action, without step-up. Revocation is immediate on the side that revokes, whether or not the other can be told. A link that ended never becomes active again; a new request is needed.

**Three rings.** Within an app, agents coordinate through events and change sets. Within an organization, links between its own projects are approved automatically by organization policy, when the owner turned it on (`links: { sameOrganization: "approve" }`), but are still signed and scoped. Across owners, both must approve.

### 11.5 Exchanges

- **Typed path.** When both sides use a shared schema from the network vocabulary (lead, booking, availability, request, offer, deal, listing, order, review), the call is typed, signed, and validated, with no model on either side.
- **Negotiated path.** When schemas differ, the caller maps its intent onto the peer's descriptions with a model. A successful mapping is saved by the workflow compiler as a tested adapter. First contact may cost inference; steady state does not.
- **Deals.** Two sites agree on work in three shared formats: a request, an offer, and the steps of a deal (`packages/core/src/deals.ts`). A yes is a signature over the exact request and offer. Where a deal stands is computed from the signed steps. A person approves each yes; no payment is part of a deal. The formats exist; sending and taking them is BUILD_PLAN Track D.
- Every inbound call is evaluated by the receiver's `decide()` as an `app` or `external-agent` actor.
- Personal data crosses a link only if the link carries the `personal` data class and a consent record is attached to the exchange.
- Peer descriptions and messages are untrusted content and taint the run that reads them.

### 11.6 Improving the site for agents

Agent visits are recorded (`agent_visits`): tier, surface, question, whether it was answered, whether a model was used. Agent-readiness checks run as ordinary code. Gaps become proposals from the SEO and Content Managers and appear in the weekly report.

---

## 12. The Next.js Adapter

- `withEnid(nextConfig)` and one catch-all route. Existing routes are untouched; a team adopts route by route.
- The Next.js project is a thin, stable host. It supplies the runtime, the adapter, and coded components. Routes left as ordinary Next.js code keep the normal deploy cycle.
- The adapter implements `HostAdapter` (purge, warm), mounts the `server` handlers, and provides preview.
- Sign-in is built in (D9 as amended by I1). Enid Auth (`@enidjs/auth`, rules in `@enidjs/identity`) is the default `AuthAdapter`: passkeys first, email links and recovery codes as fallbacks, sessions kept in the app's own PostgreSQL under row-level security. It signs in the app's staff (the four roles) and, when the app turns it on, the app's own visitors, each an `Actor` that `decide()` evaluates. An app that already has sign-in passes its own `AuthAdapter`, which maps the host's session to an `Actor`; Enid Auth's routes are then off. An adapter that keeps sessions names the session in each `Session` (`sessionId`), and the policy context re-reads it on every decision, so a revoked session stops at once and step-up is never cached. The optional `stepUpUrl` is the step-up hook: refusals for `step_up_required` carry it, so a UI or the CLI can send the user to re-authenticate.
- A service that hosts a site may sign its owner in (T-65), when the site names it. With the owner secret it gets a one-time link, a minute long, that signs the owner's browser in here. It says whether it checked a passkey for this request: only then is the session a recent sign-in, and only then may it add a passkey. It signs in the owner account the secret made, and nobody else.
- Every mutation route checks cross-site requests before anything else: a browser request must be same-origin (Sec-Fetch-Site and Origin) and, when it carries cookies, must echo the per-session token the proxy issues in the `__Host-enid-csrf` cookie as the `X-Enid-CSRF` header. The CLI and MCP use bearer tokens instead.
- The adapter boundary is the mitigation for platform risk. A second adapter is built only when a real user needs one.

---

## 13. Developer Experience

```bash
npx create-enid-app my-site --template marketing     # new project
npx @enidjs/cli init                                    # existing Next.js app (scoped: npx enid would fetch another package)
```

```text
my-site/
├── enid.config.ts        defineApp: modules, policies, budgets
├── app/[[...page]]/page.tsx  renders published page trees
├── components/               defineComponent
├── actions/                  defineAction
├── agents/<name>/agent.ts    defineAgent (declared here; installed later by an owner)
├── enid.gen.ts               written by `enid generate`: imports every file in components/,
│                             actions/, and agents/; the app builds its registry, actions,
│                             and host manifest from it
├── collections/  tools/  facts/  evals/
├── policy.ts
├── .mcp.json                 the site's own tools, for coding agents; no token in it
├── .claude/skills/change-an-enid-site/SKILL.md   managed skill: how an agent changes the site
└── AGENTS.md                 managed section for coding agents
```

| Command | Purpose |
|---|---|
| `enid dev` | Host dev server, inline executor, operator MCP endpoint, graph explorer. Listens on this machine only unless a host is named; development sign-in answers only requests addressed to this machine or to a host in `ENID_DEV_HOSTS` |
| `enid init [--with-proxy]` | Add Enid to an existing Next.js app: adds files and never overwrites one; edits only package.json, next.config, and .gitignore. The proxy (CSP on every route) is opt-in for an existing app |
| `enid token --dev-user <id> [--agent <name>]` | Mint an operator token on a local development site (development sign-in only) |
| `enid generate [--check]` | Write `enid.gen.ts` from the convention folders; `--check` fails CI when it is stale |
| `enid docs` | Print where the installed version's docs are (`node_modules/@enidjs/next/docs/`, indexed by `llms.txt`) |
| `enid agents-md [--check]` | Write or refresh Enid's managed section in `AGENTS.md` and its managed skill, naming the installed version; `--check` fails CI when either is missing or stale |
| `enid graph inspect \| query \| diff` | Read the graph |
| `enid propose \| approve \| reject \| preview \| publish \| rollback \| history` | Change-set lifecycle |
| `enid pull \| push` | Snapshot the graph to files; turn file edits into a change set |
| `enid agent run <name> --dry-run` | Show intended actions and cost without applying |
| `enid eval` | Run golden tasks; fail on regression |
| `enid check --json` | Machine-readable diagnostics for coding agents and CI |
| (configuration) | `ENID_URL` (or `--url`) and `ENID_TOKEN`, an operator token: never a flag, never printed, sent only over https or to this machine. Exit codes: 0 done, 1 refused or problems found, 2 usage or configuration |
| `enid link request \| list \| revoke` | Manage links |
| `enid freeze \| unfreeze` | Kill switch |
| `enid worker` | Run the executor as a process |

**Documentation for two readers.** Every page is available as Markdown with an `llms.txt` index. Version-matched docs ship in the package, and `enid init` writes a managed section into the project's `AGENTS.md`, and a skill that says how to change the site through its own tools. A docs eval runs in CI: a coding agent given only the bundled docs must complete the quickstart. A failure blocks release.

**Versioning.** Semantic versioning. Public from the first usable alpha as `0.x` with no stability promise. The four contracts (graph schema, action, component, agent manifest) carry their own versions; each app pins them. Upgrades ship with codemods.

---

## 14. Data Model

`schema.sql` is the authoritative first migration. It enforces seven invariants in the database so an application bug cannot break them:

| | Invariant |
|---|---|
| I1 | Every table carries `org_id` and has row-level security. The app role has no delete privilege |
| I2 | Node revisions, versions, the record of published versions (migration 0028), the audit log, and the cost ledger are append-only |
| I3 | Publishing is a compare-and-swap on one pointer, refused on a frozen project |
| I4 | The audit log is hash-chained per organization |
| I5 | A budget cannot be overspent. The app role cannot open a budget period with a limit of its own or write a budget's limit; a limit changes only with an audit entry, in the same transaction, naming the person who set it (migration 0008) |
| I6 | A lead and its delivery job commit in one transaction |
| I7 | A signed cross-app request cannot be replayed |

Migration 0022 adds Enid Auth's six tables, under the same rules: `auth_accounts`, `auth_passkeys`, `auth_sessions`, `auth_email_tokens`, `auth_recovery_codes`, and `auth_challenges`. Secrets are stored only as SHA-256 hashes; each ending (revoked, consumed, used, disabled) is set once; a passkey's counter never goes back; lifetimes are capped in the database (a session 30 days, an email token 72 hours, a challenge 5 minutes); ended sessions, links, and challenges are pruned without a delete grant. Migration 0033 (validated in 0034) adds the hosting service's two values to sessions and links: staff only, 12 hours and 5 minutes at most.

The application connects as `enid_app`, never as a superuser or table owner, and sets the tenant per transaction. The open-source framework requires only standard PostgreSQL.

---

## 15. The Marketing Starter

The reference application and first hosted product. Built only on public APIs.

- **Components:** about 15, as composites wherever possible: hero, services, steps, testimonials (records only), FAQ, calls to action, state selector, pricing, video embed, trust badges, footer.
- **Pages:** home, service pages, programmatic state and topic pages, blog, guides, glossary, FAQ, legal.
- **Forms:** multi-step with branching, save and resume, consent capture, anti-spam. Durable lead capture through the outbox; a daily synthetic submission per form.
- **Calculators:** declarative, with test vectors re-run on a schedule.
- **Facts registry:** regulated statements live as sourced facts with a reviewer and a review-by date. Pages reference facts by key. An agent cannot publish a regulated statement that is not backed by an approved fact.
- **Programmatic page guardrails:** a combination page publishes only with a minimum number of approved facts specific to it; thin combinations are consolidated or set to `noindex`; batches are capped per week.
- **SEO and answer-engine visibility:** metadata, canonical URLs, structured data, sitemap, redirects, `llms.txt`, agent-readiness checks.
- **Operating loop:** API Monitor, SEO scanner, and a weekly report: checks run, problems found and fixed, changes published, leads, agent visitors, spend against budget.

---

## 16. Observability, Cost, and Service Levels

- OpenTelemetry traces across request, run, and publish. Error tracking.
- The cost ledger records every billable unit per run. Margin is reviewed per site.
- The audit log records every policy decision, including denials.

| Objective | Target |
|---|---|
| Public site availability | 99.9% monthly |
| Lead durability | Zero acknowledged-but-lost submissions |
| Approval to live / rollback | Under 10 s p95 / under 60 s |
| Model-provider outage | Public sites and forms unaffected; fault-injected monthly. Agent runs wait and are tried again a set number of times |
| Recovery | Recovery point ≤ 1 hour; recovery time ≤ 4 hours; restore tested quarterly |
| Routine and idle agent runs | Zero model tokens |

---

## 17. Cloud (from M7)

- **Control plane:** organizations, projects, billing, plan-derived budgets, domains with ownership verification.
- **Agent Cloud:** the queue executor, scheduling, metering.
- **Network:** directory and search across apps, identity verification, reputation, shared schemas, abuse handling.
- **Studio:** approvals, visual editor, data manager, owner dashboard.
- **Fleet learning:** aggregated outcomes of change types across opted-in sites in a vertical inform which improvement to try first. No personal data crosses tenants.
- **Unit economics:** at a 70% gross-margin target, cost ceilings are $8.70 (Starter, $29), $23.70 (Growth, $79), and $59.70 (Business, $199) per site per month before payment fees. Agent and ask-endpoint budgets are derived from these.

---

## 18. Decisions

### Locked for the build

| # | Decision |
|---|---|
| D1 | Layer on Next.js through an adapter; `core` is host-agnostic |
| D2 | The application is data in a versioned graph; the graph is the source of truth for content, structure, and declarative logic; code stays in git |
| D3 | The framework runs inside the host app plus Postgres. No separate service is required for a self-hosted app |
| D4 | TypeScript, pnpm workspaces, Turborepo, Zod for schemas |
| D5 | PostgreSQL only. SQL migrations are authoritative. Tenant isolation by row-level security with a per-transaction tenant setting |
| D6 | All authorization goes through `decide()`. New sites start at autonomy L1 |
| D7 | The edge speaks open protocols only: MCP, A2A, ARD, an NLWeb-style ask endpoint. Nothing proprietary on the wire |
| D8 | App identity is Ed25519; requests are signed with RFC 9421 |
| D9 | Enid Auth is built in and is the default `AuthAdapter`; an app that brings its own sign-in keeps it through the adapter (I1, approved December 1, 2026, in `docs/proposals/2026-12-01-enid-identity.md`). It replaces "the framework does not own authentication" |
| D10 | One model path, the `ModelGateway`, with budget checks before every call |
| D11 | Executors: `inline` and `tick` first; `queue` with Cloud |
| D12 | Visual editor: adopt an MIT-licensed editor behind own types after a spike in M6. Not in the first twelve weeks |
| D13 | Rung 6 (live code modules) ships in M8 with the isolate work |
| D14 | Open source under Apache-2.0, pending legal review. Public `0.x` at the end of M2 |
| D15 | First vertical: lead-generation service businesses. The starter is a marketing site |
| D16 | Security work is part of each milestone's exit criteria, not a later phase |
| D17 | The self-operation features (§19) are built under the Enid name, in the milestones that already cover each one; M3 is finished first, and nothing is built ahead of its milestone |
| D18 | Autonomy defaults stay as in §9: a new site starts at L1 and earns more per change class. The owner-facing presets Conservative, Balanced, and Advanced are L1, L2, and L3 |
| D19 | Agents repair what is data through change sets. For application code they open a pull request with a failing regression test and the fix; deploying code stays a human step (rung 7), and rung 6 modules wait for M8 |
| D20 | The application graph in PostgreSQL is the digital twin. No separate graph database; observed runtime relationships supplement the declared graph and never override it |

### Open

| # | Open item | Needed by |
|---|---|---|
| O2 | Whether the portfolio's existing products are the first network (sites as apps, an existing MCP server as a peer) | M4 |
| O3 | Model provider and model choices for tiers 3 and 4 | M4 |
| O4 | Hosting target for the hosted starter | M5 |
| O5 | Isolate runtime for rung 6, hosted and self-hosted | M8 |
| O6 | Legal review: license, privacy terms, data processing agreement | Before M5 (design partners) |
| O7 | Durable workflow engine for Cloud's queue executor (Temporal or equivalent) versus the built-in runner | M7 |
| O8 | Which browser and UI agent standards to adopt directly (WebMCP, AG-UI, A2UI) versus wrap in adapters | M6 |
| O9 | Trace format for agent and model spans (OpenTelemetry GenAI conventions) and where traces are kept | M4 |
| O10 | The benchmark a developer would choose Enid on: publish time, runtime overhead, agent cost per site, repair success rate | M5 |

### Closed

| # | Item | Closed |
|---|---|---|
| O1 | Confirm Enid: domain, trademark, GitHub organization; claim the npm scope. The framework is Enid: npm organization `enidjs` (scope `@enidjs`, 2026-11-23), GitHub organization `enidjs` with the repository `enidjs/enid`, docs at `enidjs.org`. The hosted platform is Nidlo (`nidlo.io`). Known risk, accepted by the owner pending counsel (O6): the ENID filings in class 42 by DLB Designs. | 2026-12-04, by the owner |

---

## 19. Self-Operation

An Enid application can be observed, changed, and kept working by people and agents through the same typed contracts. Ordinary traffic never needs a model (§1). This section lists the parts, what exists, and where the rest is built (BUILD_PLAN task ids). It merges the self-operation addendum of November 23, 2026 (`docs/proposals/2026-11-23-self-operation.md`) under decisions D17–D20.

### 19.1 The application twin

The versioned graph (§4) is the twin: pages, routes, redirects, components, collections, forms, calculators, facts, assets, theme, policy, agents, and links, with every version and change set.

- **Impact analysis.** Before a change, `analyzeChange` lists what it affects: renaming or retiring a collection field reaches its forms, the pages that place them, actions that read the collection, and delivery jobs; a component change reaches every composite and page that uses it. Dependencies the twin cannot see (custom code reading a field by a computed name) are reported as risks, not ignored. Today the publish pipeline already refuses the known cases (expand-only collections, forms, assets, calculators, facts, canonicals, composites); M4-12 makes the analysis a query any agent or person can run before proposing.
- **Observed relationships.** Traces (§16) add which actions, endpoints, and pages call which, as evidence beside the declared graph (D20). M4-12.

### 19.2 Capabilities and contracts

`defineAction` (§8) is the capability registry: one typed declaration serves forms, HTTP, MCP, agents, and scheduled steps, with one policy check and one audit entry. It grows a contract:

- An output schema, checked on every call; contract tests generated from the schemas; and service objectives (p95 latency, error rate) with the action. M3-11.
- Telemetry per action: calls, latency, errors, cost. M3-11 records it; the weekly report shows it (M3-12).
- Maintenance settings: whether the API Monitor probes it and what an agent may do when it regresses (`propose` only, or graph-level repair). Declaring them proves nothing about generated behavior; tests and monitors do. M4-13.

### 19.3 Self-maintaining actions and endpoints

A regression is found by deterministic monitoring (the API Monitor, M3-11; the post-publish watch, M4-6), not by a model. Only then does an agent look:

1. It reads the traces and the change history around the regression (tier 1–2 first, a model only for a novel diagnosis).
2. It writes a failing regression test that reproduces the problem on synthetic or sanitized fixtures, never by replaying real transactions.
3. It proposes the fix: a change set for what is data (configuration, cache settings, a calculator, a redirect), or a pull request with the test for code (D19).
4. The fix passes the validation ladder, is published or merged under policy, and is watched; a regression rolls it back.

Consequential semantics (money, consent, personal data) are never changed by an automatic repair. M4-13, with M4-6 and M4-14.

### 19.4 Workflows

The workflow compiler (§10) turns a request that recurs into a typed workflow built from existing actions and the expression language: intent → workflow spec → static validation → tests on fixtures → approval → schedule → telemetry → escalation on exceptions. Scheduled runs use no model; an unusual failure escalates. Workflows are graph data (rung 4) and use only typed primitives; generated code is never run in the host (rule 13). M6, on the executors of M3-8.

### 19.5 Agents as a managed operating system

Agents (§10) are definitions, state, and permissions, woken by schedules and events: installs, triggers, capabilities, budgets, concurrency, checkpoints, approvals, and run history exist or are planned for M3-8, M3-10, and M4. The twin adds an agent's working memory as typed records, and event subscriptions (a published change, a failed probe, a new lead) as triggers. M4-15.

### 19.6 Self-healing

Known faults have deterministic remedies: retries with backoff (the outbox), circuit breakers on outbound calls (M3-9), kill switches and freeze, post-publish watch and automatic rollback (M4-6), and a library of tested repair playbooks for recurring incidents (M5-9). A model is asked only about a novel fault. Rollback restores versions, not the outside world: actions with external effects declare their own compensation or are marked irreversible.

### 19.7 Evolution history

Every change set already records who, what, the intent, the classification, findings, decisions, and the version. M4-6 adds the evidence that prompted it (an incident, a probe, a metric), the tests that covered it, its cost, its measured outcome, and whether it was kept or reverted, so a failed attempt is not repeated. The weekly report shows them (M3-12).

### 19.8 Interfaces for agents and people

- **Agent-aware components.** A component declares, besides its props, the operations an agent may perform on it (edit content, reorder, start an experiment), checked as part of validation. M6.
- **Agent-accessible apps.** MCP, A2A, and the ask endpoint (§11). Browser-agent interfaces such as WebMCP are evaluated against O8. Discovery never implies authorization. M3-13, M4-11, M6.
- **Generative UI that persists.** A generated view is a composite (rung 5) or a page: validated, versioned, and edited by the visual editor and by agents through the same representation. M6.

### 19.9 Testing

Contract tests, permission (authorization matrix) tests, visual regression, accessibility, calculator test vectors, synthetic form submissions, and evals exist or are planned (M3, M4-7). Agents add a regression test for each detected failure (M4-14). Replay uses synthetic or sanitized fixtures only.

### 19.10 Data

Collections only expand; destructive steps are delayed and approved (T-34). Query telemetry and index suggestions arrive with Cloud (M7). Agents never receive raw production SQL.

### 19.11 Extensions and marketplace

Signed, versioned packages with permission manifests (components, actions, workflows, agents) run in isolates with network allowlists, scoped secrets, and resource limits (M8). WebAssembly components are evaluated for narrow portable workloads (O5). The marketplace waits for its gate (M9).

### 19.12 Cost-aware execution

The cheapest reliable path runs each operation (§10 cost tiers): pages are rendered or cached, forms and APIs are typed functions, audits are scripts or compiled workflows, classification is rules first, and only complex diagnosis or creation calls an advanced model, in a bounded task. The ledger records tokens, runtime, storage, egress, and outside fees; budgets are hard; a task that may cost more than a set amount shows its estimate first (M3-10).

### 19.13 The managed platform

For owners who configure nothing: automatic setup from a description (a site with pages, forms, lead capture, analytics, and its agents), one-click agent teams with safe defaults, autonomy presets (D18), a time machine over editions that separates reversible state from outside effects, scheduled operations without prompts, a business goal engine for bounded experiments, bring-your-own model keys where practical, and plans with included usage and hard overage limits. M7 and M9 (BUILD_PLAN §8).

### 19.14 Exit tests

- **P0 (M4, A4.8):** an outside authorized agent inspects an application, proposes and publishes a page change, and investigates a seeded API regression to a proposed fix, all with recorded costs and versions.
- **Launch demonstration (M5, A5.5):** create a site from a description; repair a seeded regression in a test environment; an SEO fix applied on schedule with no prompt and its cost reported; a package from another developer that reaches only the capabilities it was granted. Every mutation is policy-checked and logged, ordinary requests make no model call, the budget is visible, and a rollback is shown.
