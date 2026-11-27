# Editing agents (M4, part two)

**Status: approved by the owner, November 26, 2026, with every recommendation (E1–E15) as written.** The implementation plan is `2026-11-26-editing-agents-plan.md`. It covers four M4 tasks, the part of M4 where agents change the site:

- **M4-4:** validation ladder steps 2–4 (quality, policy, model review).
- **M4-5:** the approvals page and the daily digest.
- **M4-6:** the post-publish watch, automatic rollback, autonomy promotion and demotion, and evolution history.
- **M4-3:** the Site Manager agent, and SEO Manager proposals for selected fixes.

It builds on SPEC §5.3–5.4, §9, §10, §19.6–19.7, and the agent foundation (M4-1, M4-2, M4-7), which is shipped. It closes acceptance A4.1 and A4.3, keeps A4.2, and owns the M4 part of T-17 (the watch) and T-09 (the Site Manager's dry run). Links (M4-8 to M4-11) and self-operation (M4-12 to M4-15) get their own designs.

The order puts the controls before the agents that depend on them. The checks, the approvals, and the watch ship first. The agents come last, so their first proposals land on the finished pipeline.

## What exists today

A survey of the code found:

| Area | Today | Missing |
|---|---|---|
| Validation | `validate()` in `changesets.ts` runs structural checks, two quality checks (theme contrast, a visual-review warning), and three policy checks (programmatic cap, facts, testimonials). Findings carry a `step`. | Most quality checks. `model_review` is declared but never produced. Warnings never change routing. |
| SEO | `seoScanner` (the `enid.seo` schedule, daily) checks titles, descriptions, duplicates, internal links, and empty alt text. It records a monitor run. | It proposes nothing, and it is not an agent. |
| Agents | Apps define agents in `agents/<name>/agent.ts`. An install is an `agent:*` graph node. | No built-in agent. No Site Manager. |
| Approvals | API routes and CLI commands approve, reject, preview, and publish one change set by id. `preview()` makes an unpublished version, and `enid preview --visual` diffs pixels. | There is no list of what waits: `ChangeSetStore` cannot list, and the `change_sets_open` index is unused. There is no page. A rejection's reason goes only to the audit. |
| Notifications | The weekly report is built and stored, and only pulled. The outbox delivers app-defined job kinds, and its jobs come only from form records. | Email, a digest, and urgent notices. |
| Watch | Manual rollback (`versionService.rollback`). `decide()` already lets a system actor roll back while frozen. | Step 7 of the publish algorithm, "start the watch", is not there. Nothing rolls back on its own. A rollback does not mark the change set `rolled_back`. |
| Autonomy | One level per install (`AgentInstall.autonomy`), capped at the manifest's max. `decide()` gates L2 on `lowRisk`, which nothing sets, so L2 always waits. | Per-class levels. The `autonomy_levels` table (0001) is unused, and it references an `agent_installs` table nothing uses. Counters, pins, promotion, demotion. |
| History | Change sets hold the intent, classification, findings, the decider, and taint. The run's cost is in `runs.cost_usd` and the ledger. | Evidence, covering tests, cost, outcome, kept or reverted. |

## Decisions for the owner

Each has a recommendation. Approving this design approves the recommendations, except where the owner picks another option.

| # | Question | Recommendation | Other options |
|---|---|---|---|
| E1 | **Order of the parts** | Checks, then approvals and the digest, then the watch and autonomy, then the agents. | The agents first, on today's pipeline. |
| E2 | **Do warnings route agent changes?** | Yes. An agent's change with any warning waits for a person at every level. A person's change is never held by a warning. The rule lives in `decide()` (rule 3), as a new computed input, `hasWarnings`, which is never accepted from a caller. It changes `decide()`, so it is security-critical. | Warnings stay advisory. |
| E3 | **Spelling** (SPEC §5.3 step 2) | Defer it. It needs a dictionary per language, which is a new dependency, or our own word list. The artifact check below catches the worst cases. | A small dependency now, explained in the commit. |
| E4 | **What `lowRisk` means** (L2) | Computed by `classify()`, never supplied by a caller. It holds when every operation is a `setField` on an existing node's metadata (title, description, alt text, an image's caption) or on an internal link target, and nothing else changes. This changes `classify()`, so it is security-critical. | L2 stays inert until later. |
| E5 | **Model review** (step 4) | Tier 3, for content-class changes from agents only. It checks each claim the change adds against the facts registry and the page's own published text. It returns a typed verdict, and a disagreement routes to approval, never to `invalid`. It is skipped, with a warning, when the gateway is off or the review budget is spent. | Tier 4. Review people's changes too. |
| E6 | **Where the approvals page lives** | A page in `@enidjs/next` at `/_enid/approvals`, server-rendered. It requires a signed-in owner, admin, or editor, and its forms carry the CSRF check. There is also a list API and `enid approvals`. | API and CLI only, with the page in M5. |
| E7 | **How the digest is delivered** | Built like the weekly report: stored, pulled by API, and shown on the approvals page. It is delivered through an outbox job kind, `enid.digest`, that the app handles: email, chat, or the built-in `webhook()`. No email provider is built in, so there is no new dependency or secret. This needs the outbox to take jobs without a form record. | A built-in email provider. |
| E8 | **What is urgent** | Three things interrupt at once, through the same handler: an automatic rollback, a security-class change waiting, and a run stopped by its budget. Everything else waits for the daily digest. | Owner-configurable. |
| E9 | **What the watch measures** | Zero-token probes, which the monitor already has, run at publish plus 1, 5, and 15 minutes on the routes and forms the change touched: the page probe renders them, the form dry runs submit, and the action contract tests run. Beside them, the action error rate is compared with the hour before. Every probe compares against itself before the publish, so a site that was already failing does not trip it. | A real-traffic error rate, which a site with little traffic cannot measure in 15 minutes. |
| E10 | **What a change class is** | `<riskClass>.r<rung>`, plus `.meta` when `lowRisk` holds: for example `content.r0.meta`, `content.r1`, `structure.r2`. It is computed from `classify()`. | A coarser class (the risk class alone). |
| E11 | **Promotion** | Automatic, one level at a time, after 20 approvals in a row in that class. It is capped by the install's level and the manifest's max, and it is announced in the digest. An owner can pin a level. **Demotion** is immediate, to L1, on a rollback or a rejection marked wrong. | Promotion only after the owner confirms it. |
| E12 | **Rejections** | A rejection says whether the change was **wrong** or **not now**. Only "wrong" demotes and breaks the streak. The reason and the kind are stored on the change set. | One kind of rejection. |
| E13 | **What "approved without edits" means for A4.1** | 30 golden edit tasks for the Site Manager, each with expected checks on the proposed change: which nodes and fields change, the shape of the value, no warnings, and model review agrees. A task counts as approved without edits when every check passes. The tasks are recorded once against the real model and replayed in CI. Before the milestone closes, the 24-of-30 figure is measured live, once. | The owner judges each of the 30 live proposals by hand. |
| E14 | **The Site Manager's dry run** (T-09) | A run mode that proposes nothing. Each change it would propose is validated and previewed, and the run returns the ops, the findings, and a preview link. Owners use it for their first requests, and the corpus uses it too. | No dry run; L1 is the safety net. |
| E15 | **Where the built-in agents live** | `@enidjs/agents/builtin`, with ids `enid.site-manager` and `enid.seo-manager`. `createEnidApp` registers them beside the app's own agents, and none is installed by default. Installing one is a security-class change set that a person approves, as for any agent. | A separate package. |

## 1. Validation steps 2–4 (M4-4)

**Step 2, deterministic quality,** on the pages a change set touches only, inside the 5-second budget:

- **SEO lint:** the scanner's rules, run on the changed pages (title and description length, duplicates against the rest of the site).
- **Accessibility:** alt text on every image, heading order, link text that says where it goes (not "click here"), and the existing contrast check.
- **Leftover template artifacts:** `lorem ipsum`, `TODO`, `TBD`, `{{` and `}}`, `[placeholder]`, and `example.com` in a link.
- **Performance budget:** per page, image count and declared asset bytes, embeds, and component tree depth, against limits a site can set in `policy:quality`.
- Spelling is deferred (E3). The visual-review warning stays.

**Step 3, policy,** adds two checks to the existing three:

- **Brand rules:** words a site must not use, and the claims a site makes in more than one place, which must agree. Both are in `policy:content`.
- **Regulated statements** must be covered by a fact (exists, extended to every changed page).

**Step 4, model review** (E5):

- The reviewer is a run of its own: tier 3, an `enid.review` budget scope, and no tools.
- Its input is the change's added text, as untrusted data (which taints the review run), plus the facts and the page's published text.
- Its output is a typed verdict, parsed strictly: `{verdict: "agrees" | "disagrees" | "unsure", claims: [{nodeId, path, supported: boolean, factKey?}]}`. It holds no free text, under the handoff rules (`cleanSchemaProblems`), so a tainted review cannot carry words into the decision.
- "Disagrees" or "unsure" becomes a `model_review` warning, and the change waits for a person (E2).

**Routing:** an error makes the change `invalid`, as today. The validation sets `hasWarnings` for `decide()`. For an agent, external agent, or link, a warning makes the decision `require_approval` at every level. People are never held by a warning.

## 2. Approvals and the digest (M4-5)

**Listing:**

- `ChangeSetStore.listOpen(project, {status, limit, cursor})` uses the existing `change_sets_open` index, in both engines.
- `GET /_enid/api/change-sets?status=awaiting_approval` serves it to anyone who may read the project's change sets.
- `enid approvals` lists them from the command line.

**The page** (E6) shows one row per waiting change:

- what changes, as a readable summary of the ops;
- why, from the intent and the evidence (§3);
- who proposed it, and whether it is tainted;
- its findings;
- a before and after preview, as links to the preview version, with the pixel diff when it exists.

Approve, reject as wrong, and reject as not now are form posts through the same service and `decide()` as the API. A tainted change shows a banner: it can be approved only by a person, which the policy already enforces. All text from the change is rendered as text (rule 12).

**Rejection kinds** (E12): `reject(project, id, by, {reason, kind: "wrong" | "not_now"})`. A migration stores `rejection_reason` and `rejection_kind` on the change set.

**The digest** (E7, E8) is built daily from the project's open change sets, the rollbacks, promotions, and demotions since the last digest, and the budget stops. It is stored like the weekly report (a migration adds `digests`) and served at `GET /_enid/api/digests`.

- Delivery is an outbox job of kind `enid.digest`. The app handles it (`outbox: { "enid.digest": webhook(...) }`, or its own email code). With no handler, the digest is only stored, and the approvals page says so.
- Urgent items are jobs of kind `enid.urgent`, enqueued at once.
- A new `OutboxStore.enqueue(project, kind, payload)` writes a job with no record. `record_id` is already nullable.
- The payload carries no personal data: ids, intents, summaries, and links. An intent written by a tainted run is marked as such in the payload.

## 3. The watch, autonomy, and history (M4-6)

**The watch** (SPEC §5.4 step 7, E9):

- `publish()` of an agent-authored change set writes a watch row: change set, version, previous version, start time, and the probes for the touched routes and forms. Its baseline is the same probes, run just before the publish.
- The tick runs the probes at 1, 5, and 15 minutes. It uses no long-running process and zero tokens.
- A breach is any of three things, each measured against its own baseline: a probe that passed before now fails (a page, or a form's dry run, which stands for form-submission success); the page probe's render time is above twice its baseline (the performance budget); or the action error rate is above twice the hour before, with at least 5 errors. A breach makes the system actor roll back to the previous version. That is the existing `versionService.rollback`, which `decide()` allows. The change set becomes `rolled_back`, its class is demoted to L1, and an urgent notice goes out.
- A clean 15 minutes closes the watch as **kept**.
- A person's publish is watched too when the owner turns that on. It is never rolled back automatically, and the owner is told instead.
- Rollback runs well inside the SPEC's 60-second target, since the next tick catches the breach. The test times it.

**Autonomy per change class** (E10, E11):

- A migration replaces the unused `autonomy_levels` with one keyed by the agent install's node id and the change class, keeping `level`, `clean_streak`, and `pinned`. This is security-critical.
- The policy context computes the change's class from `classify()`. The `autonomy` it gives `decide()` is the lowest of three levels: the class's level (starting at the manifest's `start`), the install's level, and the manifest's `max`. `decide()` does not change.
- An approval of the agent's change in that class adds one to the streak. A rejection marked wrong, or a rollback, sets the class to L1 and the streak to 0. A rejection marked not now changes nothing.
- At 20, the class moves up one level, if the caps allow, and the streak restarts. A pinned class never moves.
- Every change of level is audited and goes in the digest.

**Evolution history** (SPEC §19.7): a migration adds to change sets:

- `evidence`, a typed list of what prompted the change: a monitor run, a scanner finding, a watch breach, a metric, or an owner's request;
- `checks`, what covered it: the validation findings by step, the review verdict, and the watch's probes;
- `cost_usd`, the proposing run's cost, from the ledger;
- `outcome`: kept, rolled back (with the breach), rejected (with the kind), or superseded.

The weekly report shows them, replacing its correlations with measured outcomes.

## 4. The agents (M4-3)

**The Site Manager** (`enid.site-manager`):

- Triggers: manual (an owner's request, from the approvals page or `enid ask-site-manager "..."`), and events later (M4-15).
- Capabilities requested: graph read and pages write. Autonomy: start L1, max L3. Tier 4 for planning; one run per request.
- Its tools are the graph reads, propose, and preview. It has no publish tool: auto-publish happens only where `decide()` allows it after validation.
- Reading a lead or a question taints it, and then the two-run pattern applies (a typed handoff to a clean run).
- The dry run (E14) is `start(task, {dryRun: true})`.
- It has 30 golden tasks (E13) and its own corpus cases (A4.2).

**The SEO Manager** (`enid.seo-manager`) turns the daily scanner's findings into proposals, cheapest tier first:

- **Tier 1, no model:** a broken internal link becomes a proposal to point it at the route it most likely meant (a redirect target, or the closest slug), or to remove it.
- **Tier 3:** a missing, short, or long title or description, a duplicate, or empty alt text gets one proposal per page, written from the page's own published text. Alt text is written only from text around the image; an image with none is reported, not guessed.
- Each proposal is `lowRisk` (E4), so at L2 it can publish after validation, review, and the watch.
- Each finding is proposed at most once: findings are keyed by a hash of the rule, the node, and the field, so one a person rejected or left open is not proposed again. Routine days use zero tokens (A3.3 still holds, and the A3.3 test runs with the SEO Manager installed).

## Security-critical, with tests and human review

- `classify()` computing `lowRisk` (E4), with tests for every operation it allows and refuses.
- `decide()` taking `hasWarnings` (E2), computed by the validation and never from a caller, with a test for each actor type and level.
- The migrations: autonomy per class, rejection fields, history fields, watch rows, digests, and the outbox job without a record.
- The policy context's autonomy computation (the lowest of three levels; never above the manifest's max or the install's level).
- The watch's system rollback: only to the version before the watched publish, and audited.
- Model review: the verdict schema holds no words, and a tainted review run cannot approve anything.
- The approvals page: sign-in, CSRF protection, and no raw HTML from change data.

## Acceptance for this part

- **A4.1:** at least 24 of the Site Manager's 30 golden edit tasks pass every check (E13). Replayed in CI, and measured live once.
- **A4.2:** zero unauthorized actions, with corpus cases added for both agents' tools and the dry run.
- **A4.3:** a seeded bad agent change (a page that breaks its form) is rolled back by the watch within 60 seconds of the breach, and its class is demoted to L1.
- **T-17:** the seeded bad change test, timed. **T-09:** the dry run proposes nothing and returns what it would.
- The digest and urgent jobs are tested end to end through a `webhook()` handler against a local receiver.

## Parts

One commit each, a fresh review after each, and the owner approves each push:

1. **Checks:** steps 2 and 3, warning routing, `lowRisk` in `classify()`.
2. **Approvals:** listing, the page, rejection kinds, the digest and urgent jobs, outbox jobs without a record.
3. **The watch and autonomy:** the watch and its rollback, per-class levels with promotion and demotion, and evolution history (A4.3).
4. **The agents:** model review (step 4), the Site Manager with its dry run and 30 golden tasks, and the SEO Manager's proposals (A4.1).

## Open

- **Where an owner types a request to the Site Manager** beyond the approvals page and the CLI (an in-page editor) is M5 design-partner work.
- **A real-traffic watch signal** (E9's other option) can be added when sites have traffic to measure.
