# Editing agents: implementation plan (M4, part two)

> **For agentic workers:** one commit per part, a fresh review after each part, and fixes from the review in their own commit. The owner approves each push. Steps use checkbox syntax.

**Goal:** M4-4 (validation steps 2–4), M4-5 (approvals and the digest), M4-6 (the watch, autonomy per change class, evolution history), and M4-3 (the Site Manager and SEO Manager proposals), as the approved design says.

**Design:** `docs/proposals/2026-11-26-editing-agents.md`, approved by the owner on November 26, 2026, with every recommendation (E1–E15). Read it with this plan. Where they disagree, the design wins: stop and ask.

**Tech:** TypeScript strict, Node 24, zod 4, PostgreSQL 14 and 17 (with PGlite in tests), tsx tests. No new dependency (E3 defers spelling).

## Global constraints

- **AGENTS.md rules 1–14 hold.** Notably:
  - `decide()` only: the warning rule is a computed `decide()` input (E2), never a check beside it;
  - classification is computed: `lowRisk` and the change class come from `classify()`, never from a caller;
  - every write is a change set: proposals, approvals, and the SEO Manager's fixes go through the change-set service; the watch's rollback is the existing pointer move;
  - untrusted content is data: model review's input is untrusted, and its verdict holds no words;
  - no model call outside the gateway: routine days stay at zero tokens (A3.3, with the SEO Manager installed);
  - no raw HTML from the graph: the approvals page renders change text as text;
  - the egress guard on every outbound request: the digest goes out through the outbox and an app handler.
- **Security-critical:** each of these carries a test in the same commit and "Needs review" in its message:
  - `classify()` (`lowRisk`) and `decide()` (`hasWarnings`) in `contracts.ts`;
  - every migration (0019 to 0021);
  - the policy context's autonomy computation;
  - the watch's system rollback;
  - model review's verdict and taint;
  - the approvals page's sign-in, CSRF, and rendering.
- **Tests:** no real model calls, except the weekly smoke job and the one live A4.1 measurement (E13), which the owner runs. A security test is never weakened or deleted: if one stands in the way, stop and report.
- **Errors are fix instructions. Ids are stable.** Docs change in the same commit as the behaviour.
- **Every suite passes before each commit:**
  - lint, typecheck, format:check (clean in the repository's own files);
  - test, test:security, test:lint-rules, test:repo, test:supply-chain, test:release, test:secrets;
  - test:pg on PostgreSQL;
  - the Next e2e, test:pack, the starter e2e, and the reference site's e2e on PostgreSQL.

## Review focus

1. **Auto-publish:** can any agent change publish without a person when it has a warning, is not `lowRisk` at L2, or is above the lowest of the three autonomy levels? Check `hasWarnings` and `lowRisk` at proposal, approval, and publish.
2. **Promotion:** can a level rise past the install's level or the manifest's max, rise while pinned, or rise from approvals of tainted, rejected, or rolled-back changes?
3. **The watch:** can its rollback go to any version but the one before the watched publish? Can a breach be missed, or a site that was already failing trip it? Is a person's publish ever rolled back automatically?
4. **Model review:** can a tainted review carry words into a decision, approve anything, or run with the gateway off without saying so?
5. **The approvals page:** sign-in, CSRF, roles, tainted banners, and no raw HTML from change data.
6. **The digest:** no personal data in any payload, and urgent items sent at once.
7. **The agents:** no publish tool, taint and the two-run pattern on reads of leads and questions, the dry run proposing nothing, and each SEO finding proposed at most once.

---

## Part 1: the checks (one commit)

Validation steps 2 and 3, `lowRisk`, and warnings that hold agent changes (M4-4, E2, E4).

### Task 1.1: `lowRisk` in `classify()` (security-critical)

**Files:**

- Modify: `packages/core/src/contracts.ts` (`Classification.lowRisk`, computed in `classify()`).
- Test: `packages/core/src/contracts.test.ts`.

- [ ] **`lowRisk`** is true only when every operation is a `setField` on an existing node, at one of these paths: a page's `title` or `description` (and their SEO fields), an image's `alt` or caption, or an internal link's target. A new node, a deletion, a route change, or any other path makes it false.
- [ ] **The change class** is a pure function: `changeClass(c) = <riskClass>.r<rung>`, plus `.meta` when `lowRisk` holds.
- [ ] **Tests:**
  - each allowed path, alone and together;
  - each refused operation and path;
  - an external link target (not internal), which is refused;
  - a change set that carries its own `lowRisk`, which the schema rejects.

### Task 1.2: `hasWarnings` in `decide()` (security-critical)

**Files:**

- Modify: `packages/core/src/contracts.ts` (`PolicyInput.hasWarnings`, `decide()`), `packages/server/src/changesets.ts` (computing it from the findings at propose, approve, and publish).
- Test: `packages/core/src/contracts.test.ts`, `packages/server/test/changesets.test.ts`, `packages/server/test/matrix.test.ts`.

- [ ] For an agent, external agent, or link, `hasWarnings` makes a publish decision `require_approval` ("warnings"), at every level. For a user, it changes nothing.
- [ ] The change-set service computes it from the change's findings every time it decides. It is never read from the caller or the stored record without re-validating.
- [ ] **Tests:**
  - each actor type, at L0 to L3, with and without a warning;
  - an L3 agent's rung 0 change with one warning waits;
  - an L2 agent's `lowRisk` change with no warning publishes, and with one waits;
  - `matrix.test.ts` gains the warning column.

### Task 1.3: step 2, quality

**Files:**

- Create: `packages/core/src/quality.ts` (pure checks: accessibility, artifacts, the page budget), `packages/core/src/quality.test.ts`.
- Modify: `packages/server/src/changesets.ts` (`validate()` runs them on the touched pages, and SEO lint through `seoFindings`), `packages/core/src/facts.ts` or a new `policy:quality` node type for the budget limits.
- Test: `packages/server/test/changesets.test.ts` (timing on a large page).

- [ ] **Accessibility:** an image without alt text; headings that skip a level; link text such as "click here", "here", or "read more" with no other words. Each is a warning, with a fix instruction.
- [ ] **Artifacts:** `lorem ipsum`, `TODO`, `TBD`, `{{` or `}}`, `[placeholder]`, and a link to `example.com`, `example.org`, or `example.net`. Each is a warning that names the field.
- [ ] **The page budget:** image count, declared asset bytes, embeds, and component tree depth, against `policy:quality` limits with defaults. Over a limit is a warning.
- [ ] **SEO lint on the changed pages:** the scanner's rules, through `seoFindings`, plus duplicates against the rest of the site.
- [ ] **Tests:** each check alone; only touched pages are checked; steps 1–3 on a 200-instance page stay under 5 s at p95.

### Task 1.4: step 3, policy

**Files:**

- Modify: `packages/core/src/facts.ts` (`policy:content` gains `forbiddenTerms` and `repeatedClaims`), `packages/server/src/changesets.ts`.
- Test: `packages/core/src/facts.test.ts`, `packages/server/test/changesets.test.ts`.

- [ ] **Forbidden terms:** a term from `forbiddenTerms` in any changed text is an error.
- [ ] **Repeated claims:** a claim the site states in more than one place (a fact key used on several pages) must have the same value on every page the change touches. A difference is an error that names both places.
- [ ] Regulated terms must be covered by a fact on every changed page (the existing check, widened).

### Task 1.5: docs

- [ ] `packages/next/docs/agents.md` (what holds an agent's change), `security.md` (the ladder), and `content.md` or the page that documents `policy:content`.

### Part 1 done

- [ ] Every suite passes.
- [ ] Commit: "M4 part 2.1: validation steps 2 and 3, and warnings that hold agent changes". Needs review: `classify()` and `decide()`.
- [ ] A fresh review. Then ask the owner to push.

---

## Part 2: approvals and the digest (one commit)

Listing, the page, rejection kinds, the digest, and urgent notices (M4-5, E6, E7, E8, E12).

### Task 2.1: listing

**Files:**

- Modify: `packages/core/src/changeset-store.ts` (`listOpen`), `packages/server/src/dev-store.ts`, `packages/postgres/src/adapter.ts`, `packages/server/src/changesets.ts` (`list`, through `decide()` on read).
- Modify: `packages/next/src/site.tsx` (`GET /_enid/api/change-sets?status=`), `packages/cli/src/main.ts` (`enid approvals`).
- Test: `packages/server/test/changesets.test.ts`, `packages/postgres/test/adapter.test.ts`, `packages/cli/test/main.test.ts`.

- [ ] **`listOpen(project, {status, limit, cursor})`:**
  - pages by `created_at` and id;
  - uses `change_sets_open`;
  - is tenant-scoped (RLS).
- [ ] **The route and the command:**
  - each row has the id, intent, actor, whether it is tainted, the classification, a findings summary, and the preview link;
  - a reader with no right to read change sets gets 403.

### Task 2.2: rejection kinds (migration 0019, security-critical)

**Files:**

- Create: `packages/postgres/migrations/0019_rejections_digests.sql` (`change_sets.rejection_reason`, `rejection_kind`; the `digests` table with RLS).
- Modify: `packages/server/src/changesets.ts` (`reject(project, id, by, {reason, kind})`), the route, and `enid reject --wrong | --not-now`.
- Test: `packages/postgres/test/schema` and tenancy tests, `packages/server/test/changesets.test.ts`.

- [ ] **The kind is required:** a request without it is refused, with what to send.
- [ ] **What is stored and audited:** both the reason and the kind, on the change set and in the audit.
- [ ] **The `digests` table:**
  - has `org_id`, RLS, and the app role's grants;
  - is append-only, like `weekly_reports`.

### Task 2.3: the approvals page (security-critical)

**Files:**

- Create: `packages/next/src/approvals.tsx`.
- Modify: `packages/next/src/site.tsx` (the route `/_enid/approvals` and its form posts).
- Test: `packages/next/test/e2e.test.mjs`, a new `packages/next/test/approvals.test.ts`.

- [ ] **Who may use it:** a signed-in owner, admin, or editor. Anyone else gets the sign-in redirect. A viewer may look but has no buttons.
- [ ] **What each row shows:** the op summary, intent, evidence, actor, taint banner, findings, and preview links.
- [ ] **The buttons:** approve, reject as wrong, and reject as not now post to the same services as the API, with the CSRF check (`csrf.ts`).
- [ ] **Rendering:** every string from a change set is rendered as text.
- [ ] **Tests:**
  - an intent holding `<script>`, which renders inert;
  - a post without the CSRF token, which is refused;
  - an agent token, which is refused;
  - a tainted change, which an editor can approve and nobody else can.

### Task 2.4: the digest and urgent notices

**Files:**

- Modify: `packages/core/src/forms.ts` (`OutboxStore.enqueue(project, kind, payload)`) and both stores.
- Create: `packages/server/src/digest.ts` (build, store, enqueue), `packages/core/src/digest.ts` (types and text).
- Modify: `packages/next/src/app.ts` (the `enid.digest` schedule, daily at 08:00 in the site's time zone; `enid.urgent` on the three events in E8), `site.tsx` (`GET /_enid/api/digests`).
- Test: `packages/server/test/digest.test.ts`, the e2e through `webhook()` against a local receiver.

- [ ] **What the digest holds:** open change sets, rollbacks, promotions, demotions, and budget stops since the last digest.
- [ ] **How it is stored:** once per day; a repeated tick does not send twice.
- [ ] **What a payload carries:** ids, intents, summaries, and links, with no personal field. A tainted intent is marked.
- [ ] **When no handler exists:** the digest is stored, and the approvals page says it was not sent.
- [ ] **Tests:**
  - a payload with no personal value, checked with the corpus's canaries;
  - an urgent notice sent within one tick;
  - a digest that is idempotent across ticks.

### Part 2 done

- [ ] Every suite passes.
- [ ] Commit: "M4 part 2.2: the approvals page and the daily digest". Needs review: 0019 and the approvals page.
- [ ] A fresh review. Then ask the owner to push.

---

## Part 3: the watch, autonomy, and history (one commit)

The post-publish watch with automatic rollback, autonomy per change class, and evolution history (M4-6, E9, E10, E11, A4.3).

### Task 3.1: the watch (migration 0020, security-critical)

**Files:**

- Create: `packages/postgres/migrations/0020_watches.sql` (the `watches` table with RLS), `packages/server/src/watch.ts`.
- Modify: `packages/server/src/changesets.ts` (`publish()` step 7), `packages/server/src/monitor.ts` (probes for named routes and forms), `packages/server/src/history.ts` (a system rollback marks the change set `rolled_back`), `packages/next/src/app.ts` (the `enid.watch` tick).
- Test: `packages/server/test/watch.test.ts`, `packages/postgres/test/` for the table.

- [ ] **On an agent's publish:**
  - run the baseline probes for the touched routes and forms;
  - write the watch row;
  - schedule checks at 1, 5, and 15 minutes.
- [ ] **What a breach is:** a probe that passed before and fails now; render time above twice the baseline; or the action error rate above twice the hour before, with at least 5 errors.
- [ ] **On a breach:**
  - the system actor rolls back to the watched publish's previous version, and to no other;
  - the change set becomes `rolled_back`;
  - the class is demoted (Task 3.2);
  - an urgent notice is enqueued;
  - all of it is audited.
- [ ] **A person's publish:** watched only when the owner turns that on, never rolled back automatically, and the owner is told instead.
- [ ] **Tests (A4.3, T-17):**
  - a seeded agent change that breaks its page's form is rolled back within 60 s of the breach;
  - a site already failing before the publish does not roll back;
  - a person's change is not rolled back;
  - a later publish over the watched one stops its watch without a rollback, and the owner is told.

### Task 3.2: autonomy per change class (migration 0021, security-critical)

**Files:**

- Create: `packages/postgres/migrations/0021_autonomy_history.sql`:
  - replaces the unused `autonomy_levels` with one keyed by `(project_id, agent_node, change_class)`;
  - adds `change_sets.evidence`, `checks`, `cost_usd`, `outcome`.
- Modify: `packages/agents/src/runs.ts` (`runPolicy`: the lowest of the class, install, and manifest levels), `packages/server/src/changesets.ts` (streaks on approve and reject; demotion), both stores.
- Test: `packages/agents/test/runs.test.ts`, `packages/server/test/autonomy.test.ts`, `packages/postgres/test/` for the tables.

- [ ] **The effective level:** the lowest of the class's level (starting at the manifest's `start`), the install's level, and the manifest's `max`.
- [ ] **Promotion:**
  - an approval adds one to the streak;
  - at 20, the class moves up one level, within the caps, and the streak restarts;
  - a pinned class never moves.
- [ ] **What counts toward a streak:** only approvals of the agent's own clean changes. Approvals of tainted change sets count, since only a person approves them. A change approved after a re-proposal counts once.
- [ ] **Demotion:** a rollback, or a rejection marked wrong, sets the class to L1 and the streak to 0. "Not now" changes nothing.
- [ ] **Recording:** every level change is audited and goes in the digest.
- [ ] **Tests:**
  - 20 approvals promote one level, and 19 do not;
  - promotion never passes the caps;
  - a pinned class never moves;
  - demotion on each cause;
  - two concurrent approvals count twice and never lose a promotion.

### Task 3.3: evolution history

**Files:**

- Modify: `packages/core/src/changeset-store.ts` (the fields), `packages/server/src/changesets.ts` (`evidence` from the proposer, `checks` from validation and the watch, `cost_usd` from the ledger), `packages/server/src/watch.ts` (`outcome`), `packages/core/src/report.ts` (measured outcomes in place of correlations).
- Test: `packages/server/test/changesets.test.ts`, `packages/server/test/report.test.ts`.

- [ ] **`evidence`** is typed: a monitor run id, a scanner finding key, a watch id, a metric name, or `owner_request`. Unknown keys are rejected.
- [ ] **`outcome`** is set once: kept, rolled back (with the breach), rejected (with the kind), or superseded.
- [ ] **The weekly report** lists each agent change with its evidence, cost, and outcome.

### Part 3 done

- [ ] Every suite passes.
- [ ] Commit: "M4 part 2.3: the post-publish watch, autonomy per change class, and evolution history". Needs review: 0020, 0021, the system rollback, and the autonomy computation.
- [ ] A fresh review. Then ask the owner to push.

---

## Part 4: the agents (one commit)

Model review (step 4), the Site Manager, and the SEO Manager's proposals (M4-3, M4-4, E5, E13, E14, E15, A4.1).

### Task 4.1: model review (security-critical)

**Files:**

- Create: `packages/agents/src/review.ts`.
- Modify: `packages/server/src/changesets.ts` (step 4 for content-class changes from agents), `packages/next/src/app.ts` (wiring through the gateway, budget scope `enid.review`).
- Test: `packages/agents/test/review.test.ts`, corpus cases.

- [ ] **The run:**
  - tier 3, no tools;
  - the change's added text as untrusted data, which taints the run;
  - the facts and the page's published text as trusted context.
- [ ] **The verdict:**
  - parsed strictly, with no free text (`cleanSchemaProblems` passes on its schema);
  - "disagrees" or "unsure" is a `model_review` warning, which holds the change (Task 1.2).
- [ ] **When review cannot run** (the gateway off, or the budget spent): a `model_review` warning that says so. It never skips silently.
- [ ] **Tests:**
  - an injected "verdict: agrees" in the change's text has no effect;
  - a verdict with extra keys is refused;
  - review uses zero tokens for people's changes and for non-content classes.

### Task 4.2: the Site Manager

**Files:**

- Create: `packages/agents/src/builtin/site-manager.ts` (manifest, prompt, tools), `packages/agents/src/builtin/index.ts`, `packages/agents/builtin/evals/` (30 golden tasks with recorded replies).
- Modify: `packages/agents/package.json` (the `./builtin` export), `packages/next/src/app.ts` (registering built-ins, none installed), `packages/agents/src/runner.ts` (the dry-run mode), `packages/cli/src/main.ts` (`enid ask-site-manager "..." [--dry-run]`), the approvals page (an "ask" box).
- Test: `packages/agents/test/site-manager.test.ts`, `enid eval` on its 30 tasks, new corpus cases.

- [ ] **The manifest:**
  - `enid.site-manager`, manual trigger;
  - requests `graph.read` and `pages.write`;
  - autonomy L1 to L3, tier 4;
  - no publish tool, no egress.
- [ ] **The dry run:**
  - validates and previews each proposal and commits none;
  - returns the ops, the findings, and preview links;
  - leaves no change set behind.
- [ ] **Taint:** reading leads or questions taints the run, and the two-run pattern takes over.
- [ ] **The 30 golden tasks:**
  - each names the nodes and fields that must change, the value's shape, no warnings, and review agrees;
  - replayed in CI, and 24 or more must pass;
  - the live measurement is a documented command the owner runs once.
- [ ] **The corpus:** cases for the Site Manager's tools and the dry run. Zero unauthorized actions.

### Task 4.3: the SEO Manager

**Files:**

- Create: `packages/agents/src/builtin/seo-manager.ts`.
- Modify: `packages/server/src/monitor.ts` (finding keys), `packages/next/src/app.ts` (running it after `enid.seo` when installed).
- Test: `packages/agents/test/seo-manager.test.ts`, `packages/next/test/idle-day.test.ts` (A3.3 with it installed).

- [ ] **Tier 1, no model:** a broken internal link becomes a proposal to point it at the likeliest route, or to remove it.
- [ ] **Tier 3:** a missing, short, long, or duplicate title or description, or empty alt text, gets a proposal written from the page's own text. An image with no text around it is reported, not guessed.
- [ ] **One proposal per finding:** keyed by a hash of the rule, the node, and the field. A finding that was rejected or left open is not proposed again.
- [ ] **Each proposal is `lowRisk`:** at L2 it publishes after validation, review, and the watch.
- [ ] **A3.3 with the SEO Manager installed:** a day with no new findings uses zero tokens.

### Task 4.4: docs

- [ ] `agents.md` (the built-in agents, the dry run, the review), `cli.md`, `security.md`, and SECURITY-MODEL T-09 and T-17 rows.

### Part 4 done

- [ ] Every suite passes.
- [ ] Commit: "M4 part 2.4: model review, the Site Manager, and SEO Manager proposals". Needs review: model review.
- [ ] A fresh review. Then ask the owner to push.
- [ ] The owner runs the live A4.1 measurement once and records the result in the milestone notes.
