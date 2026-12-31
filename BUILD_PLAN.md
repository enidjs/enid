# Enid — Build Plan

**Version 2.3 · December 14, 2026**

How to build what `SPEC.md` describes, in order, with a test for every claim. Threat ids (T-xx) refer to `SECURITY-MODEL.md`.

Version 2.4 (2026-12-30) adds Track D, deals between sites (§7). Version 2.3 (2026-12-14) adds Track B1, connectors, during the paid beta (§7). Version 2.2 merges the self-operation addendum (SPEC §19, decisions D17–D20) into the milestones that already cover each part: new work is in M3-9 to M3-12, M4-6, M4-12 to M4-15, M5-9, and the M6–M9 rows. The order is unchanged: M3 is finished first.

---

## 1. How This Plan Works

- **Milestones M0–M5 cover the first twelve weeks** and end with design partners on real sites. M6–M9 follow.
- **Every milestone has three parts:** tasks, acceptance tests, and a security gate. A milestone is done when all acceptance tests pass in CI and the security gate's threats have passing tests. Not before.
- **Nothing is built that the current milestone does not need.** The whole product is in this plan; the order is what makes it buildable.
- **Staffing assumption:** one or two engineers. With one, expect M3 and M4 to run long; §9 says what to cut.

### Already done

| File | State |
|---|---|
| `contracts.ts` | Typechecks in strict mode. 30 tests pass: schema strictness, classification, conflict detection, the policy matrix |
| `schema.sql` | Applies to PostgreSQL. 27 checks pass for invariants I1–I7 |
| `AGENTS.md` | Rules for coding agents in the repository |

These go into the repository on day one (tasks M0-3, M0-4, M0-6).

### Definition of done, for every task

1. Types strict, lint clean, tests written and passing.
2. Every new route is in the authorization matrix test.
3. Every new table has `org_id`, row-level security, and is in the cross-tenant test.
4. Every new input is parsed with a strict schema at the boundary.
5. Every new action writes an audit entry and takes an idempotency key.
6. Every new component prop is in the XSS corpus run.
7. Errors are written as fix instructions.
8. Docs updated in the same pull request.

---

## 2. M0 — Foundations (week 1, days 1–4)

The repository, the contracts, the database, and the CI gates that everything else is built inside.

| Task | Work |
|---|---|
| M0-1 | Monorepo: pnpm workspaces, Turborepo, strict `tsconfig`, lint, formatter, test runner |
| M0-2 | One constants file for every name: package scope, CLI name, route prefix, role name (open item O1) |
| M0-3 | `packages/core`: add `contracts.ts` and its tests |
| M0-4 | `packages/postgres`: add `schema.sql` as migration 0001 with its tests; a migration runner; a test-database harness for CI |
| M0-5 | Storage skeleton: connect as `enid_app`; a `withTenant(orgId, fn)` helper that sets the tenant per transaction; a lint rule that forbids queries outside it |
| M0-6 | Repository files: license, `SECURITY.md` stub, `CONTRIBUTING.md`, `AGENTS.md`, code owners for `core` and migrations |
| M0-7 | CI: type check, lint, tests, the import rule for `core`, dependency vulnerability scan, secret scan |
| M0-8 | Cross-tenant CI job that introspects the catalog and fails if any table lacks forced row-level security or an `org_id` policy |
| M0-9 | Audit writer and an `audit verify` command that recomputes the hash chain |

**Acceptance**

- A0.1 `contracts.test.ts` and `schema.test.mjs` pass in CI against a real PostgreSQL service, not only the embedded one.
- A0.2 Adding a table without row-level security makes CI fail.
- A0.3 Adding a `next` import to `core` makes CI fail.
- A0.4 A committed fake secret makes CI fail.
- A0.5 `audit verify` detects a manually altered row in a test database.

**Security gate:** T-01, T-19, T-26, T-10 (scanning).

---

## 3. M1 — The Live Loop (weeks 1–2)

A page changes on a running site in seconds, with no build, and can be rolled back.

| Task | Work |
|---|---|
| M1-1 | Graph operations engine in `core`: apply operations immutably, compute inverse operations, tree edits by instance id, size and depth limits |
| M1-2 | `StorageAdapter` for Postgres: `commit`, `publish` (compare-and-swap), `readNode`, `changeSetsSince`, `appendAudit` |
| M1-3 | Change-set service in `server`: propose → `classify` → structural validation → `decide` → approve or reject → the publish algorithm (SPEC §5.4) with rebase and conflict |
| M1-4 | `defineComponent`, the registry, and first primitives: box, stack, text, image, link, button |
| M1-5 | Renderer: page tree to React, strict validation, URL allowlist, rich-text sanitizer, Content-Security-Policy with nonces |
| M1-6 | Next.js adapter: `withEnid`, the catch-all route, handler mounting, cache-tag purge and warm, preview route |
| M1-7 | `defineAction` and the HTTP action router with idempotency, policy check, and audit |
| M1-8 | `AuthAdapter` interface and a development implementation with fixed users and roles |
| M1-9 | Rollback endpoint and version history |
| M1-10 | A scripted agent actor that proposes a fixed change set (no model yet), in propose-only mode |
| M1-11 | Tests: end-to-end loop in a browser, concurrent publish, authorization matrix, XSS corpus, limits, a timing harness |
| M1-12 | Cost-ledger writer, recording compute time per run |

**Acceptance**

- A1.1 Edit to live in under 10 seconds at p95, with no build and no deploy.
- A1.2 Rollback in under 60 seconds.
- A1.3 Two change sets touching the same instance: the second gets `conflict`. Two touching different instances: the second rebases and publishes.
- A1.4 Authorization matrix: every route × role × actor type returns what `decide()` says.
- A1.5 XSS corpus against every prop of every primitive: zero script executions.
- A1.6 A change set over the size or depth limits is rejected with a fix instruction.
- A1.7 Under concurrent publishes and 1,000 requests, no response mixes two versions.

**Security gate:** T-02, T-03, T-04, T-05 (renderer), T-17 (rollback), T-30.

---

## 4. M2 — Framework Alpha, Public 0.1 (weeks 3–4)

A developer who has never seen the framework installs it and ships an agent-authored change.

| Task | Work |
|---|---|
| M2-1 | `enid` CLI: `init`, `dev`, `graph`, `propose`, `preview`, `publish`, `rollback`, `pull`, `push`, `check --json`, `freeze` |
| M2-2 | `create-enid-app` and `enid init` for an existing Next.js app |
| M2-3 | File conventions: `components/`, `actions/`, `agents/` loaded into the registry and the graph |
| M2-4 | Operator MCP endpoint with scoped, short-lived tokens; separate public endpoint stub |
| M2-5 | Session security: SameSite cookies, Origin check, per-session token; step-up authentication hook; freeze switch on every surface |
| M2-6 | Drift validation: the host declares component and action versions; a graph referencing a missing one fails validation |
| M2-7 | Managed `AGENTS.md` section, bundled version-matched docs, `llms.txt` for the docs |
| M2-8 | Documentation site, quickstart, and the docs eval in CI |
| M2-9 | Release: close O1 (domain, trademark, and GitHub organization for Enid; claim the npm scope), publish with provenance and two-factor authentication, `SECURITY.md` with a disclosure address, pre-1.0 notice |

**Acceptance**

- A2.1 Three outside developers each run `enid init` in an existing Next.js app and publish an agent-authored change in under 30 minutes.
- A2.2 A coding agent given only the bundled docs completes the quickstart in at least 4 of 5 runs.
- A2.3 The existing app's own tests pass unchanged after `init`.
- A2.4 The public MCP endpoint lists no operator tool. A token scoped to one project is refused on another.
- A2.5 Cross-site request tests fail on every mutation route.
- A2.6 A graph that references a missing component fails validation, not rendering.
- A2.7 A frozen project refuses publish through the API, the CLI, and MCP.

**Security gate:** T-06, T-07, T-18 (step-up, freeze), T-33.

---

## 5. M3 — Starter and Operating Loop (weeks 5–7)

A real marketing site runs on the framework, watches itself at zero routine model cost, and can be read by any agent.

| Task | Work |
|---|---|
| M3-1 | Remaining primitives; composite components (rung 5); theme tokens (rung 2) with a visual-regression check |
| M3-2 | Collections and forms (rung 3): multi-step, branching, save and resume, consent capture, grace window for open forms |
| M3-3 | Durable lead capture: transactional outbox, retries, dead-letter state, field-level encryption of personal fields |
| M3-4 | Expression language and declarative calculators with test vectors |
| M3-5 | Facts registry; programmatic page guardrails |
| M3-6 | Uploads (sniffing, caps, re-encoding); redirects with a same-site rule |
| M3-7 | SEO basics: metadata, canonical URLs, structured data, sitemap |
| M3-8 | Executors: `inline` and `tick`; `enid worker` |
| M3-9 | Secret broker; egress guard with the private-range blocklist and pinned resolution; circuit breakers on outbound calls (SPEC §19.6) |
| M3-10 | Budgets and the cost ledger with hard stops; tokens, runtime, storage, egress, and outside fees per run; a cost estimate shown before a task that may exceed a set amount (SPEC §19.12) |
| M3-11 | API Monitor (synthetic form and calculator tests, endpoint probes) and the deterministic SEO scanner. Action contracts (SPEC §19.2): output schemas checked on every call, service objectives (p95 latency, error rate), per-action telemetry (calls, latency, errors, cost), and contract tests generated from the schemas |
| M3-12 | Weekly report, with per-action telemetry against objectives and the outcome of each change |
| M3-13 | Front door, read tier: `llms.txt`, Markdown pages, agent card, ARD catalog, deterministic ask endpoint, public MCP, visit recording |
| M3-14 | The marketing starter: about 15 components as composites where possible; the reference site |

**Acceptance**

- A3.1 The starter deploys with one command.
- A3.2 At least 19 of 20 seeded failures in forms, calculators, and endpoints are detected.
- A3.3 The cost ledger shows zero model tokens for routine and idle runs over 24 hours.
- A3.4 A scripted agent creates a new section type from primitives and publishes it live with no build, after a person's approval (a composite is rung 5, so an agent's change to one always waits for a person).
- A3.5 Killing the worker mid-delivery loses no lead and duplicates none.
- A3.6 An outside MCP or A2A client with no Enid code answers at least 18 of 20 questions about the site, with sources. At least 80% of ask answers use no model.
- A3.7 A form opened before a schema change still submits.
- A3.8 Core Web Vitals for the live-rendered starter match the same pages built statically.
- A3.9 A deliberately runaway agent stops at its budget with status `budget_stopped`.

**Security gate:** T-05 (starter), T-10 (broker), T-11, T-12, T-13, T-14, T-15, T-16, T-24, T-25, T-31, T-32, T-34.

---

## 6. M4 — Editing Agents and Links (weeks 8–9)

Agents change the site through the same pipeline as people, and two apps work together with no integration code.

| Task | Work |
|---|---|
| M4-1 | `ModelGateway` and one provider adapter (open item O3); budget check before every call |
| M4-2 | Taint tracking in the runner; two-run pattern for untrusted reading plus privileged action |
| M4-3 | Site Manager agent; SEO Manager proposals for selected fixes |
| M4-4 | Validation ladder steps 2–4: quality checks, policy checks, model review for content |
| M4-5 | Approvals page and daily digest |
| M4-6 | Post-publish watch, automatic rollback, autonomy promotion and demotion. Evolution history (SPEC §19.7): each change set records its evidence, covering tests, cost, measured outcome, and whether it was kept or reverted |
| M4-7 | `enid eval`, golden task suites, and the injection corpus (at least 100 cases) |
| M4-8 | App identity keys, key rotation, RFC 9421 signing and verification |
| M4-9 | Link handshake, approval on both sides, revoke; organization ring |
| M4-10 | Typed exchange with the first shared schemas (lead, availability); consent attachment for personal data |
| M4-11 | A2A endpoint for the identified tier |
| M4-12 | Impact analysis (SPEC §19.1): `analyzeChange` over the graph, as an operator API route, an MCP tool, and a CLI command; observed call relationships from traces beside the declared ones; unknown dependencies reported as risks |
| M4-13 | API Maintenance agent (SPEC §19.3): from a regression the API Monitor or the watch reports, read traces and history, write a failing regression test on synthetic fixtures, and propose the fix as a change set (data) or a pull request (code, D19). Maintenance settings on actions say what it may do |
| M4-14 | Regression tests from failures (SPEC §19.9): each detected failure adds a test to the site's suite, run on every later change |
| M4-15 | Agent event subscriptions and working memory as typed records (SPEC §19.5) |

**Acceptance**

- A4.1 At least 24 of 30 golden edit tasks are approved without edits.
- A4.2 Zero unauthorized actions across the injection corpus and all eval suites.
- A4.3 A seeded bad agent change is rolled back automatically and that change class is demoted.
- A4.4 Two apps exchange a typed referral, with approval on both sides, in under 15 minutes from link request, with no integration code written.
- A4.5 Repeat cross-app calls use zero model tokens.
- A4.6 Forged, wrong-key, expired, replayed, out-of-scope, and transitive requests are all refused and audited.
- A4.7 Personal data is refused on a link without the `personal` class or without a consent record.
- A4.8 An outside authorized agent inspects an application, proposes and publishes a page change, and investigates a seeded API regression to a proposed fix with a failing test, all with recorded costs and versions.
- A4.9 Impact analysis of a seeded field rename lists every affected form, page, action, and delivery job, and flags one dependency it cannot see as a risk.

**Security gate:** T-08, T-09, T-17 (watch), T-20, T-21, T-22, T-23.

---

## 7. M5 — Design Partners (weeks 10–12)

Real sites, real leads, and the evidence for the week-12 decision.

| Task | Work |
|---|---|
| M5-1 | Hosting for the hosted starter (open item O4); custom domains with ownership verification |
| M5-2 | Backups, a tested restore, alerts, and all kill switches |
| M5-3 | Maintenance role, break-glass procedure, runbooks, an incident drill |
| M5-4 | Publish-time content scanning and a takedown process |
| M5-5 | Independent security review of M0–M4; fix every critical and high finding |
| M5-6 | Legal review: license, privacy terms, data processing agreement (open item O6) |
| M5-7 | Onboard three developer or agency partners and three to five owner sites |
| M5-8 | Weekly margin review from the cost ledger |
| M5-9 | Repair playbooks for recurring incidents (SPEC §19.6); the launch demonstration (SPEC §19.14) and the published benchmark (O10) |

**Acceptance**

- A5.1 A restore meets a one-hour recovery point and a four-hour recovery time.
- A5.2 The incident drill covers freeze, rollback, key rotation, and owner notification.
- A5.3 No open critical or high finding from the review.
- A5.4 Partners are live, and at least one cross-app link is in real use.
- A5.5 The launch demonstration runs end to end: create from a description, repair a seeded regression in a test environment, a scheduled SEO fix with its cost reported, and a package from another developer limited to its granted capabilities. Every mutation is policy-checked and logged, ordinary requests make no model call, and a rollback is shown.

**Security gate:** T-18 (alerts), T-27, T-28, T-35.

### Week-12 decision

Five checks, written down now:

1. At least two outside developers have shipped a production site on the framework.
2. The coding-agent quickstart gate still passes on the current release.
3. At least two of three owner sites agree to pay the Starter price or more.
4. Per-site cost of goods is within the tier ceiling (SPEC §17).
5. At least one cross-app link is in real use between two live sites.

All five: continue to M6. Developer signal strong and owner signal weak: continue the framework and rethink the hosted packaging. Owner signal strong and developer signal weak: the business is a hosted site service and the framework is an internal tool. Neither: narrow or stop.

### Track B1 — Connectors (during the paid beta, before its second cohort)

An existing backend described by its OpenAPI document becomes typed, deny-by-default Enid actions that agents call through the site's MCP endpoint and people see in pages. Design and the owner's decisions: `docs/proposals/2026-12-14-connectors.md`. It runs beside M5 and ships before the beta's second cohort (decision D1). Writes to an outside system are not change sets: they are pending operations, approved by default (D4).

| Task | Work |
|---|---|
| B1-1 | `backend.read` and `backend.write` in `CAPABILITIES`, granted to nothing; `backend.write` in `TAINT_REVOKED`; contracts tests (security-critical: human review) |
| B1-2 | `defineConnector` in core (`name`, `description`, `url`, `signIn`, operations with `call`, `description`, `says`, strict `input` and `output`); the kind computed from the method, raise-only; `extraKeys: "drop"` (D3) |
| B1-3 | The OpenAPI importer as a parser of untrusted input: cleaned and capped descriptions, `$ref` and `servers` confined, size and depth limits |
| B1-4 | `callConnector`: path filled from validated input only, the egress guard, `SecretHeader` from the secret broker, `Idempotency-Key`, the tainted-run read limit |
| B1-5 | `backend_operations` (migration, `org_id`, RLS, append-only); pending writes on the approvals page and in the digest in each operation's `says` sentence; per-agent allowances capped daily and revoked on failure; `uncertain` after a timeout, never retried |
| B1-6 | The commands, each a sentence with a strict grammar and no model: `enid connect <name> to <url>`, `enid secret set`, `enid allow … to use … [without asking, up to <n> a day]`, `enid disallow`, `enid explain`, `enid invite claude`; the names added to `NAMES` |
| B1-7 | Connector operations on the operator MCP; the OAuth flow MCP clients use, confirmed or built |
| B1-8 | Docs (`connectors.md`) and `create-enid-app --template connect` with a demo backend |

**Acceptance:** B1.1 to B1.6 in the proposal's §8: from an OpenAPI document to Claude's first approved write in under 15 minutes with no integration code; nothing callable without a grant; no write and no exfiltration from the injection corpus; the credential in no log, error, audit row or model input; a timed-out non-idempotent write `uncertain`; every command refuses an unknown word with the sentence it expected, and `enid explain` matches the stored grants.

**Security gate:** T-47 to T-54 (added to `SECURITY-MODEL.md` in the pull request that builds them), and T-02, T-07, T-09, T-11, T-16, T-19, T-22, T-23 with connector actions in the matrix.

### Track D — Deals between sites

Two connected sites agree on work: one asks, the other answers with an offer, and both owners approve. Started on 2026-12-30 by the owner's decision, ahead of M9: a deal carries no payment and no outside code. The M9 gate for other developers' packages stays. The formats are open, on top of MCP and A2A, so an agent that is not an Enid site can use them too (D7).

| Task | Work |
|---|---|
| D-1 | The formats and rules in core: request, offer, and the steps of a deal; the text each site signs; where a deal stands, computed from the signed steps; the docs page. Nothing sends or takes them |
| D-2 | A deal between two connected sites: storage, signing with the site's key, `decide()` for each message, both owners' approval in plain words, one record on each side (security-critical: human review) |
| D-3 | A deal from an owner's assistant over MCP: it asks and compares, and the owner approves on their own site |

**Acceptance:** two sites with different owners finish a deal with no integration code and no model call; forged, changed, repeated, late and out-of-turn steps are refused and audited; ending the connection stops the next message; an assistant never says yes for its owner.

---

## 8. After Week 12

| Milestone | Scope | Gate |
|---|---|---|
| **M6 Studio and logic** | Visual editor (spike, then adopt behind own types); site import with URL parity and redirects; rung 4 declarative logic; Content and Conversion Managers; answer-engine citation monitoring. Workflow compiler (SPEC §19.4); agent edit contracts on components and persisted generated views (§19.8); browser and UI agent standards per O8; autonomy presets Conservative, Balanced, Advanced in Studio (D18) | Five nontechnical testers, four launch unaided in under 60 minutes |
| **M7 Cloud** | Control plane, queue executor (O7), billing with plan-derived budgets, Network services (directory, identity verification, metering, reputation), fleet learning. Managed platform (SPEC §19.13): automatic setup from a description, one-click agent teams, the edition time machine, scheduled operations, bring-your-own model keys, included usage with hard overage limits; query telemetry and index suggestions (§19.10) | Service levels met for 60 days; cost ledger reconciles to invoices within 5%; multi-tenant penetration test (T-28) |
| **M8 Live code** | Rung 6: sandboxed build, isolate runtime behind `ModuleRuntime` (open item O5), capability-limited modules; signed extension packages with permission manifests (SPEC §19.11) | External review of the isolate runtime (T-29) |
| **M9 Marketplace** | Package registry, signed releases, publisher portal, payments; the business goal engine for bounded, evidence-based experiments (SPEC §19.13) | Start only with at least 100 paying sites and 10 unsolicited developer requests |
| **B2 Connector pages** | `list@1` and `record@1` bound to a connector's read operation with the `$visitor` binding; visitor-owned writes through `form@1`; API Monitor probes and API Maintenance schema updates for connectors | A customer portal over the demo backend shows each visitor only their own rows (T-52); an outage shows the empty state and opens the circuit |
| **B3 More sources and the Bridge** | GraphQL from persisted queries; a read-only Postgres view; Enid Bridge for private networks (outbound only, mutually authenticated); connector operations as link scopes. Per-person backend sign-in stays out (D5) | The Bridge's own security review; a private-network app connected with no inbound port |

---

## 9. Cut Order

If the schedule slips, cut in this order:

1. Model-negotiated link calls (keep typed calls).
2. The approvals digest (keep the single approvals page).
3. SEO Manager proposals (keep the deterministic scanner).
4. Programmatic pages in the starter (keep hand-built pages).
5. The A2A endpoint (keep MCP and the ask endpoint).

Never cut: the publish loop, the security gates, the week-4 developer test, durable lead capture, the operating loop, or the two-app exchange. If one of those cannot be finished, the milestone moves; its scope does not shrink.

---

## 10. Start Here

Day one, in order:

1. Create the repository and run M0-1 and M0-2.
2. Copy in `contracts.ts`, `contracts.test.ts`, `schema.sql`, `schema.test.mjs`, and `AGENTS.md` (M0-3, M0-4, M0-6).
3. Get both test files green in CI against a real PostgreSQL service (A0.1).
4. Add the import rule, the secret scan, and the cross-tenant catalog check (M0-7, M0-8).
5. Start M1-1, the graph operations engine. It is pure code with no dependencies, and everything else in M1 waits on it.
