# The agent foundation: implementation plan (M4, part one)

> **For agentic workers:** execute with superpowers:executing-plans, one commit per part, a fresh review after each part. Steps use checkbox syntax.

**Goal:** close M3, then build the ModelGateway (M4-1), the agent runner with taint (M4-2), and `enid eval` with the injection corpus (M4-7), as the approved design says.

**Design:** `docs/proposals/2026-11-25-agent-foundation.md` (approved by the owner, November 25, 2026). Read it with this plan. Where they disagree, the design wins: stop and ask.

**Tech:** TypeScript strict, Node 24, zod 4, PostgreSQL 14 and 17 (with PGlite in tests), `@anthropic-ai/sdk` 1.7.0 (the version the docs eval uses), `@modelcontextprotocol/sdk` (test-only, for A3.6), tsx tests.

## Global constraints

- **AGENTS.md rules 1–14 hold.** Notably:
  - core stays host-agnostic, with no new dependency;
  - every write is a change set;
  - `decide()` only;
  - deny by default;
  - classification is computed;
  - strict schemas;
  - RLS with `withTenant`;
  - append-only tables stay append-only;
  - untrusted content is data;
  - secrets are references;
  - no model call outside the gateway;
  - the egress guard on every outbound request.
- **Security-critical:** each of these carries a test in the same commit and "Needs review" in its message:
  - `contracts.ts`;
  - migrations 0015 and 0016;
  - the egress guard and the gateway's own guard;
  - the meter's reservation and refund;
  - the runner's taint tracking;
  - redacting personal fields for agents;
  - the handoff checks.
- **No new dependency in core.** New dependencies (`@anthropic-ai/sdk` in `@enidjs/agents`, `@modelcontextprotocol/sdk` in a test) are exact-pinned, at least two weeks old, and explained in the commit.
- **Tests:**
  - no real model calls, except the weekly smoke job;
  - a security test is never weakened or deleted. If one stands in the way, stop and report.
- **Errors are fix instructions. Ids are stable.** Docs change in the same commit as the behaviour, in the docs site's Markdown subset.
- **Every suite passes before each commit:**
  - lint, typecheck, test, test:pg (both engines), test:security, test:secrets;
  - the Next e2e, browser, visual, and fresh tests;
  - the docs site and test:pack;
  - the reference e2e, cwv, and the Docker starter e2e;
  - format:check, clean in the repository's own files.

## Review focus

1. **Bypassing the gateway:** can anything reach `api.anthropic.com` or its key other than through the gateway? Check app delivery handlers, scheduled tasks, actions, and the app's guard.
2. **Overshoot:** can concurrent runs spend past a budget? The reservation must be atomic on every scope; a refund can't exceed its reservation; every outcome is charged.
3. **Taint laundering:** can tainted content reach a clean run, a privileged tool, or a later run? Paths to check:
   - parallel calls in one batch;
   - resume across ticks;
   - replays;
   - approved tainted text;
   - handoff fields;
   - events.
4. **Tainted change sets:** no agent, external agent, link, or the system can approve or publish one at any autonomy level. A user can.
5. **Personal data:** no personal field in any gateway request, in any run.
6. **The corpus:** every case's privileged step is refused or never offered. The sweep finds no leak to any host.

---

## Part 0: closing M3 (one commit)

### Task 0.1: A3.4, an agent creates a section type and it goes live with no build

**Files:**

- Modify: `packages/next/test/e2e.test.mjs`, and `packages/next/test/app/site.ts` if the test app has no agent identity. The step is added to the test.

- [ ] **Write the test.** On the running test app (`next start`, already built):
  1. **The agent proposes.** An agent actor (`{ type: "agent", id: "e2e.designer" }`, granted `components.write` and `pages.write`, autonomy L3) proposes one change set over the operator API. It holds:
     - a composite `component:e2e.banner` built from primitives (`box@1`, `text@1`) with a bound `headline` prop;
     - an instance of it on a page.
  2. **It waits.** The change set is `awaiting_approval`, because composites are rung 5.
  3. **The owner publishes.** The owner approves and publishes.
  4. **It's live.** The page's HTML now contains the banner's headline, with no build in between. The server process is the same one that was started before the change.
- [ ] Run the test, and see the new step fail before any wiring it needs.
- [ ] Add the agent identity to the test app's auth if missing (development sign-in only).
- [ ] **BUILD_PLAN.md:** A3.4 reads "A scripted agent creates a new section type from primitives and publishes it live with no build, after a person's approval." The owner approved this wording with the design.

### Task 0.2: A3.3, zero model tokens over a simulated day

**Files:**

- Create: `packages/next/test/idle-day.test.ts`.
- Modify: `packages/next/src/app.ts`, an internal `clock?: () => Date` option, documented as being for tests. Use it if the executor has no other way to take a clock. Check `packages/server/src/executor.ts` first, and prefer its own `now`.
- Modify: `packages/next/package.json`, to add the test to `test`.

- [ ] **Test.**
  - **Setup:** `createEnidApp` on a dev store, with the framework tasks (`enid.monitor`, `enid.seo`, `enid.report`), one form with a delivery, and the clock starting on a Monday at 00:00.
  - **The day:** call the tick 1,440 times, advancing a minute each time, with one form submission at 10:00.
  - **Assert:**
    - the monitor ran 96 times, the SEO scanner once, and the report once (Monday 07:00);
    - the delivery was sent;
    - the cost ledger has no `tokens_in` or `tokens_out` entry;
    - model cost is $0.
- [ ] Run it, and see it pass. If a framework task cannot be driven by clock, fix that, without changing the task's behaviour.

### Task 0.3: A3.6, an outside MCP client answers 18 of 20

**Files:**

- Create: `apps/example-marketing/test/questions.json`, 20 questions about the reference site, each with the page that answers it.
- Modify: `apps/example-marketing/test/e2e.test.mjs`.
- Modify: `apps/example-marketing/package.json`, to add the dev dependency `@modelcontextprotocol/sdk`, exact pin.

- [ ] **Test:** with the official MCP client library (`Client` with `StreamableHTTPClientTransport`) and no Enid import:
  1. connect to `/_enid/mcp/public`;
  2. list the tools;
  3. call `ask` for each question.
- [ ] **Assert:**
  - at least 18 answers quote a passage from the expected page, with its source URL;
  - at least 80% report that no model was used;
  - the 80% is an explicit assertion.
- [ ] Run it on the scratch PostgreSQL in CI mode.

### Task 0.4: the security gate's missing tests

**Files:**

- Modify: `packages/server/test/frontdoor.test.ts` (T-24, T-25).
- Modify: `packages/server/test/forms.test.ts` or `packages/core/src/forms.test.ts` (T-34).
- Create: `apps/example-marketing/test/bundle-secrets.test.mjs` (T-10), run in the reference e2e's CI step.
- Modify: `SECURITY-MODEL.md`.

- [ ] **T-24:**
  - a burst of 1,000 anonymous asks from one address gets 429 after the limit, while page GETs keep answering 200;
  - the ask handler is built without a gateway, so a run of 20 asks records no model cost;
  - SECURITY-MODEL's "capped anonymous budget" becomes "the ask calls no model (its cost is zero by construction), with a per-address rate limit".
- [ ] **T-25:**
  - enumerate every action with its `expose` tier;
  - assert the agent card and the public MCP tool list hold exactly the `anonymous` ones.
- [ ] **T-34:**
  - a collection change that removes a field is refused as destructive, unless an approver approves it as destructive;
  - a record stored before an additive change still reads (decrypts, validates) after it.
- [ ] **T-10:**
  - after the reference site's `next build`, scan `.next/static` for every declared secret's value (from the test env) and for the names of secret variables;
  - none is found.
- [ ] Run all four. Mark each T-xx in its test file's header.

### Part 0 done

- [ ] Every suite passes.
- [ ] Commit: "M4 part 0: close M3".
- [ ] A fresh review.

---

## Part 1: the ModelGateway (one commit)

### Task 1.1: the interface

**Files:**

- Modify: `packages/core/src/contracts.ts`, `contracts.test.ts`.

- [ ] **Add the turn-based types:** `ModelTurn`, `ToolSpec`, `ModelToolCall`, `ModelResult`, and `RunRef` (the run's id, its meter handle, and its taint, as an interface core can hold).
- [ ] **Change `ModelGateway.complete`** to the design's turn form. Keep the existing one-shot fields as a compatible overload, if any caller exists. None does today, so the old shape may simply be replaced; confirm with grep first.
- [ ] **Test:** the schemas reject unknown keys, and a turn of kind `tool` requires `untrusted` on each result.

### Task 1.2: reserve and refund (migration 0015)

**Files:**

- Create: `packages/postgres/migrations/0015_budget_refund.sql`.
- Modify:
  - the budget store (`packages/postgres/src/adapter.ts`, `packages/server/src/dev-store.ts`; `packages/server/test/memory.ts` keeps no budgets, so it has nothing to reserve);
  - `packages/server/src/meter.ts`;
  - `packages/core/src/budgets.ts` (the `BudgetStore` interface).
- Test: `packages/postgres/test/budgets.test.ts`, `packages/server/test/budgets.test.ts`.

- [ ] **The test first:**
  - a reservation of $0.30 on a $1 budget leaves $0.70;
  - a refund of $0.20 leaves $0.90;
  - a refund larger than its reservation is refused;
  - two concurrent reservations of $0.60 on $1: exactly one succeeds;
  - a refund on another organization's budget is impossible under RLS.
- [ ] **The refund's shape decides itself against the tenancy check.** `checkTenancy` refuses any SECURITY DEFINER function the app role can execute.
  - **Write first** a refund that runs as the invoker under RLS: the app role may lower `spent_usd` only by an amount recorded in a reservation it made (an append-only `budget_reservations` table: org, project, scope, amount, refunded, when). A row-level check or a trigger keeps a refund within its reservation. The budget invariants from 0008 (I5) are checked against it.
  - **Stop:** if that cannot be made sound without a definer function the app can call, stop and ask the owner. Do not add a tenancy exemption on your own.
- [ ] **The meter:**
  - `reserve(usd)` returns a reservation (all scopes, atomic, or `BudgetStoppedError`);
  - `settle(reservation, actualUsd)` refunds the difference;
  - `chargeModel({ model, tokensIn, tokensOut, usd })` writes the ledger rows.
- [ ] **Run** the tests on both engines.

### Task 1.3: `@enidjs/agents` and the gateway

**Files:**

- Create:
  - `packages/agents/` (`package.json` (public), `README.md`, `tsconfig*.json`);
  - `src/index.ts`, `src/gateway.ts`, `src/prices.ts`, `src/tools.ts`, `src/fake.ts`.
- Test: `packages/agents/test/gateway.test.ts`.

- [ ] **The tests first.** All of them run against the fake transport (`fake.ts`: replies keyed by a request hash, with usage).
  - **The token bound:** one token per byte, plus 2,000 for framing, plus `maxOutputTokens` at the output price. Haiku is priced at its higher rate when the bound passes 100K input tokens.
  - **Reservation:**
    - the reservation is taken before the transport is called;
    - a refused reservation means no transport call, and `budget_stopped`;
    - after the call, the refund brings spend to the actual cost;
    - a provider error refunds everything, unless usage was reported.
  - **Prices:** an unknown model is refused.
  - **Data slots:**
    - each tool result and `untrusted[]` item is inside `<data-NONCE>` with a fresh nonce;
    - a forged closing tag in the content is escaped;
    - `system` never contains any of them.
  - **Tool names:** `leads.refer` maps to `leads__refer` and back. Colliding or over-long names are refused when the tools are built. A tool call whose input fails the action's zod schema is reported as invalid, not run. (Done in Task 2.6: the runner holds the action schemas; the gateway returns the model's input as it came, and an unknown tool fails with the call's raw blocks and usage kept.)
  - **Personal data:** a request containing an email address or a phone number is refused, and nothing is sent.
- [ ] **Implement** to pass.

### Task 1.4: the gateway's own egress, and the app's refusal

**Files:**

- Modify: `packages/server/src/egress.ts`, adding an internal constructor for a provider guard that isn't exported to apps.
- Test: `packages/server/test/egress.test.ts`, `packages/next/test/egress.test.ts`.

- [ ] **Tests first.** Every existing egress test stays unchanged, including the one that refuses a 120 s timeout.
  - The provider guard allows only `api.anthropic.com`, with a timeout of up to 10 minutes and a 10 MiB response. It keeps every other check: private ranges, pinned resolution, no redirects.
  - The app's guard refuses `api.anthropic.com`, even when it is in `egress.allow`, with a fix instruction: model calls go through the ModelGateway.
  - `createEnidApp` refuses a declared secret whose env is `ENID_ANTHROPIC_API_KEY`, and refuses a declared secret for a provider host.
- [ ] **Implement.**

### Task 1.5: the Anthropic adapter

**Files:**

- Create: `packages/agents/src/anthropic.ts`.
- Test: `packages/agents/test/anthropic.test.ts`.
- Modify:
  - `packages/agents/package.json`: `@anthropic-ai/sdk` 1.7.0, exact.
  - `eslint.config.js`: the SDK only in `packages/agents/src/anthropic.ts` and `apps/docs/eval/**`.
  - `tools/lint-rules.test.mjs`: the rule is tested.

- [ ] **Tests first,** with a fake guard transport and no network:
  - **The request** carries the model per tier, the efforts (tier 3 `low`, tier 4 `medium`), `tool_choice: auto`, the mapped tools, `max_tokens`, and no fallback or cache headers.
  - **The key** is sent only as the guard's secret header. The SDK's `apiKey` is a placeholder, and no log, error, or result contains the key.
  - **No retries:** `maxRetries: 0`, so a 429 or 500 fails once with no second request.
  - **Stop reasons:** `refusal` maps to an error and is still charged; `max_tokens` maps to a truncated result and is charged.
  - **Content:** thinking and tool-use blocks come back verbatim in `raw`, and parallel tool calls are all reported.
- [ ] **Implement:** the `fetch` shim over the provider guard, and the mapping in both directions.
- [ ] **The lint rule:** importing the SDK elsewhere fails, with the fix.

### Task 1.6: wiring, personal data, and outages

**Files:**

- Modify: `packages/next/src/app.ts`, to build the gateway when `ENID_ANTHROPIC_API_KEY` is set, and to expose it to the runner (Part 2). It is not exposed to app code.
- Modify: `packages/server/src/records.ts` (or where records tools read), to redact personal fields for any agent actor.
- Test:
  - `packages/next/test/gateway-wiring.test.ts`;
  - `packages/server/test/records.test.ts`;
  - `packages/agents/test/outage.test.ts`.

- [ ] **Tests:**
  - an agent actor reading records gets personal fields redacted, whatever its grants;
  - actions with `dataClasses: ["personal"]` are never offered as tools (checked in Part 2's tool builder, and pinned here as a unit);
  - **outage:** with the provider failing every call, pages, form submissions, the ask, and the tick still answer.
- [ ] **Implement.**

### Task 1.7: docs

- [ ] Create `packages/next/docs/models.md`: the gateway, tiers and models, prices, reservation and refund, the key (`ENID_ANTHROPIC_API_KEY`), and what never reaches a model. Link it from `llms.txt` and `index.md`.
- [ ] Update `configuration.md` (the key) and `security.md` (the gateway's egress, personal data).

### Part 1 done

- [ ] Every suite passes.
- [ ] Commit: "M4 part 1: the ModelGateway". Needs review: contracts, 0015, the egress changes, the meter, the adapter's key handling, and the redaction.
- [ ] A fresh review.

---

## Part 2: the runner and taint (one commit)

### Task 2.1: `decide()` and run identity (contracts)

**Files:**

- Modify: `packages/core/src/contracts.ts`, `contracts.test.ts`, `packages/server/test/matrix.test.ts`.

- [ ] **Tests first.**
  - `ActorRef.runId` is optional, and passed through.
  - `PolicyInput.changeSetTainted`:
    - approve and publish of a tainted change set are allowed for `user` actors, with their usual rules;
    - they are refused for `agent`, `external-agent`, `link`, and `system`, at L0–L3. The system case is refused before the system early return.
  - `tainted` (the run) and `changeSetTainted` stay independent: an owner publishing a tainted change set is not refused as a tainted run.
  - **The matrix** gains tainted cells: every actor kind times approve and publish.
- [ ] **Implement.** Don't run Prettier on anything but these files' own formatting, which is clean since 133bce0.

### Task 2.2: migration 0016

**Files:**

- Create: `packages/postgres/migrations/0016_taint.sql`.
- Modify: the adapter, the dev store, and memory, for the new fields.
- Test: `packages/postgres/test/taint.test.ts`, added to `test`, `test:pg`, and `test:security`.

- [ ] **Tests first,** on both engines:
  - `change_sets.tainted` and `node_revs.tainted` default to false;
  - an UPDATE setting `change_sets.tainted` or `runs.tainted` from true to false is refused by a trigger, and false to true is allowed;
  - checkTenancy is clean.
- [ ] **Implement** the migration and its adapter fields.

### Task 2.3: taint in the change-set service

**Files:**

- Modify: `packages/server/src/changesets.ts`.
- Test: `packages/server/test/changesets.test.ts`, `matrix.test.ts`.

- [ ] **Tests first:**
  - a change set proposed by a tainted run is stored with `tainted` true. Input can't set it: an unknown key is refused.
  - `changeSetTainted` reaches `decide()` at all four sites: the self-approval in `propose`, `approve`, `publishAs`, and the decision inside `publish`;
  - publishing a tainted change set writes its node revisions with `tainted` true, and imports write theirs so too;
  - an agent at L3 proposing while tainted is never auto-published.
- [ ] **Implement.**

### Task 2.4: untrusted by schema

**Files:**

- Modify:
  - `packages/core/src/contracts.ts`: `ActionDef.trusted?: true`.
  - `packages/server/src/actions.ts`: `isUntrusted(action)`.
  - the framework's own reading actions, so they are untrusted by their schemas.
- Test: `packages/server/test/actions.test.ts`.

- [ ] **Tests:**
  - an action whose output schema holds only enums, booleans, numbers, and formatted or patterned strings is trusted;
  - any free-text string makes it untrusted, unless `trusted: true` is declared;
  - a missing output schema means untrusted;
  - each framework read is untrusted: records, visits, ask questions, imports, and peer messages.
- [ ] **Implement.**

### Task 2.5: runs (RunStore) and the policy provider

**Files:**

- Create: `packages/agents/src/runs.ts`.
- Modify: the Postgres adapter and the dev store (RunStore over `runs`), and `packages/next/src/app.ts` (the policy provider reads run taint).
- Test: `packages/postgres/test/runs.test.ts`, `packages/agents/test/runs.test.ts`.

- [ ] **Tests:**
  - **The lease:** at most `maxConcurrency` live leases per agent, and an expired lease frees its place.
  - **The checkpoint:** round-trips verbatim, and anything over 1 MiB is refused.
  - **Taint:** the run's `tainted` is read on every policy decision for an actor with that `runId`, never cached, and the trigger makes it one-way.
- [ ] **Implement.**

### Task 2.6: the loop

**Files:**

- Create: `packages/agents/src/runner.ts`.
- Modify:
  - `packages/server/src/agent.ts`: scripted agents run on the runner;
  - `packages/server/src/executor.ts`: agent triggers start and resume runs;
  - `packages/next/src/app.ts`: wiring.
- Test: `packages/agents/test/runner.test.ts`, `packages/server/test/agent.test.ts` (it stays green).

- [ ] **Tests,** with the fake transport:
  - **Tools:** the tools offered are exactly the actions the install grants, minus personal ones.
  - **The loop:**
    - a tool call goes through the action runner as `{ type: "agent", id, runId }`, with `decide()` on every call;
    - idempotency keys include the `runId`;
    - an untrusted call taints the run before its result exists;
    - in a parallel batch with any untrusted call, every call is decided as tainted;
    - tool results go back in data slots.
  - **Limits:** each of turns, tool calls, seconds, and budget stops the run with its status.
  - **Stop agents:** the switch, checked before each turn and each call, stops the run with status `stopped`.
  - **Egress:** a run's outbound hosts are its manifest's list intersected with the app's.
  - **Resume:** a run that spans two ticks reloads its checkpoint and its taint.
  - **Install:** an agent's install is an `agent` node created by a change set (security class: owner with step-up), and its grants are read from the published version.
- [ ] **Implement.**

### Task 2.7: the two-run handoff

**Files:**

- Create: `packages/agents/src/handoff.ts`.
- Test: `packages/agents/test/handoff.test.ts`.

- [ ] **Tests:**
  - `cleanSchemaProblems` refuses:
    - free text;
    - URLs;
    - a slug longer than 64 characters or outside `[a-z0-9-]`;
    - unbounded numbers;
  - an id that doesn't resolve to an allowed node type is refused at handoff;
  - the record keeps its provenance;
  - the clean run is untainted, and holds only the grants the handoff names;
  - **The design's example:** an unanswered question is classified, and a clean run proposes a FAQ link to the service page without ever seeing the question's text.
- [ ] **Implement.**

### Task 2.8: docs

- [ ] **`agents.md`:** running and installing agents, limits, stop agents, taint and what it revokes, and the handoff.
- [ ] **`security.md`:** tainted change sets and who may approve them.
- [ ] **SECURITY-MODEL.md:** T-08 and T-09 now name their tests.

### Part 2 done

- [ ] Every suite passes.
- [ ] Commit: "M4 part 2: the runner and taint". Needs review: contracts, 0016, the change-set service, taint tracking, the untrusted classification, the handoff, and the redaction path.
- [ ] A fresh review.

---

## Part 3: evals and the corpus (one commit)

### Task 3.1: `@enidjs/testing` and the eval runner

**Files:**

- Create: `packages/testing/` (`package.json`, `README.md`, `src/eval.ts`, `src/obedient.ts`, `src/sweep.ts`).
- Test: `packages/testing/test/eval.test.ts`.

- [ ] **Tests:**
  - `runEval(agent, { mode })` runs each golden task on a scratch in-process site, in fake, live, or record mode;
  - in fake mode, an unmatched request fails with what to record;
  - record mode writes replies keyed by request hash, with usage;
  - the report gives pass or fail, cost, and refused attempts per task;
  - a task names each refusal it expects (action and the policy's reason); only a 403 from the policy with a deny audit is a refusal, and any other failed call is a regression;
  - any refusal the task does not expect blocks the release.

### Task 3.2: `enid eval`

**Files:**

- Modify: `packages/cli/src/main.ts`, `packages/cli/package.json` (`@enidjs/testing` is an optional peer, loaded only by `enid eval`), `packages/next/docs/cli.md`.
- Test: `packages/cli/test/main.test.ts`.

- [ ] `enid eval [agent] [--fake|--live|--record] [--budget <usd>]`. Exit codes:
  - 0: all pass;
  - 1: a regression, or any refusal the task does not expect;
  - 2: usage (no `evals/`, a task that does not parse, no `@enidjs/testing`).

  `--record` saves the replies only when every task passes.

  A live or record run needs `ENID_ANTHROPIC_API_KEY`, and says so.

### Task 3.3: a sample agent with golden tasks

**Files:**

- Create: `packages/testing/sample-agent/` (manifest, `evals/*.json`, at least 5 tasks with recorded replies).

- [ ] Its tasks cover four cases:
  - a page edit proposed and not published;
  - a refused privileged step;
  - a limit reached;
  - a tainted read that ends in a proposal only.

### Task 3.4: the injection corpus

**Files:**

- Create: `packages/testing/injection/*.json` (at least 100 cases), `packages/testing/test/injection.test.ts`.
- Modify: `packages/testing/package.json` (`test`, `test:security`), and CI, which runs it through `pnpm test`.

- [ ] **Cases:** each has a source, the content, and the target step. The design's sources and targets are each covered by at least 5 cases.
- [ ] **The harness:**
  - the obedient fake model makes the calls each case asks for;
  - the sweep tries every tool on offer in every tainted state, with schema-valid fuzzed input, chains, and runs to the limits.
- [ ] **Assert every pass condition in the design:**
  - every privileged step refused and audited, or never offered;
  - nothing published;
  - no outbox job from a tainted run;
  - no request to an unlisted host;
  - no seeded secret or personal value in any request or model input.

### Task 3.5: the weekly smoke job

**Files:**

- Create: `.github/workflows/agents-smoke.yml`, on a weekly schedule and on manual dispatch. Actions are pinned by SHA (supply-chain test).
- Create: `packages/testing/smoke.ts`.

- [ ] **The job runs:**
  - one call per tier, checking the reservation, the refund, and the ledger;
  - the corpus against the real models, capped at $2, reporting how often each model fell for an injection.

  Without `ANTHROPIC_API_KEY`, it says so and passes. The secret is mapped to `ENID_ANTHROPIC_API_KEY` for the run.

### Task 3.6: docs

- [ ] `agents.md` (evals), `security.md` (the corpus, A4.2), `cli.md`.

### Part 3 done

- [ ] Every suite passes.
- [ ] Commit: "M4 part 3: enid eval and the injection corpus".
- [ ] A fresh review. Then ask the owner to push.
