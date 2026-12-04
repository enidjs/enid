# M4-13: the API Maintenance agent (plan)

SPEC §19.2 (maintenance settings), §19.3, D19; BUILD_PLAN M4-13; acceptance A4.2 and A4.8 in part.

## What there is to build on

- **Detection exists, and it is deterministic.**
  - The API Monitor (`apiMonitor`, every 15 minutes) records a `MonitorRun`:
    - form dry runs;
    - calculator test vectors and component trees (`checkAgainstHost`);
    - routes and rendered pages;
    - for each action, its contract tests, a call with its monitor input, and its objectives against telemetry.
  - The watch (`watchService`) records a `breached` watch when a person's change broke something. An agent's change is rolled back instead.
  - enid#3 adds `dryRunForms()`, which returns `{ version, forms: [{ id, problems }] }` in the same terms as the monitor's form results.
- **There are no OpenTelemetry traces yet** (§16). What the agent reads as traces is what the system records:
  - monitor results;
  - action telemetry (calls, errors, p95);
  - watches and their probes;
  - the change history: change sets with their evidence, classification, `touched` keys, and versions.
- **There is no code-change path yet.** Nothing in the repository opens a pull request. Part 4 adds a port for one, provided by the host.
- `decide()` already never publishes an agent's change by itself when the change is `data`, `logic`, `code`, `security`, destructive, or rung 3 or more. That covers forms, collections, calculators, and facts. The agent's floor (below) is a second, narrower control on top. It does not replace `decide()`.

## The design

### Trigger

Only a deterministic regression, never a model. A regression is either of:

- A result (`kind|target`) that fails in the newest monitor run and passed in the run before it.
- A watch closed as `breached` (a person's change broke a probe, and it is still live).

A watch closed `rolled_back` is already repaired, so it is not a regression. Each regression has a key: a hash of its kind, target, and the failing version. The agent handles a key once.

### Diagnose (tier 1 first)

Tier 1 uses no model. It reads only structured fields (ids, versions, kinds, `touched` keys), never problem text, so its run stays untainted.

- **A graph target** (a page, route, redirect, form, or calculator): find the change sets published between the last version the target passed on and the version it fails on. Keep those that touched the target's nodes. With exactly one suspect, the remedy is to **restore** what that change did to those nodes, to their data in the last good version.
- **An action target** (`action`, `contract`, or `objective`): the cause is the action's code, so the remedy is **code**.
- **Anything else** is novel. Only then, with a gateway and budget, does one tier-3 call ask the model to choose among the candidate remedies the agent computed: restore one of the suspect change sets, code, or nothing.
  - Problem text and error messages go only in data slots.
  - Reading them taints the run, so nothing it proposes publishes without a person.
  - The answer is parsed strictly. It can only pick a candidate, never write operations.

### The floor, and the "weakens a check" guard

These hold whatever an action's settings or the agent's autonomy say.

- **Consequential semantics are never repaired by the agent.** It proposes no change set touching:
  - a calculator with a currency output (money);
  - a form's consent, or a personal field;
  - a collection;
  - a fact or a testimonial.
  The regression is recorded for a person, with its failing test and the diagnosis, and the owner is told.
- **A fix never weakens a check.** No proposal may:
  - remove a calculator's test vectors;
  - remove a form's required field or its consent;
  - delete the node being monitored;
  - mark a field optional.
  A restore that would do any of these (for example, after a person added a test vector the calculator fails) is refused and recorded for a person.

### Reproduce

A failing regression test on synthetic fixtures only. The agent never reads records, leads, or outbox payloads, and never replays a call.

- **Data:** the target's own zero-token probe (`watchProbe`) is run on the version it fails on and on the last good version. The test is recorded only if it fails on the first and passes on the second. Otherwise the regression is not reproduced, and nothing is proposed.
- **Code:** a `node:test` file built from the action's declared monitor input, or, without one, from its generated contract cases. It asserts the output schema holds and the call does not throw. It goes in the pull request.

### Propose

- **Data:** a change set, through the change-set service, as the agent's run, with evidence `{ kind: "regression", key }`.
  - `decide()`, validation, model review, the agent's autonomy per change class, and the watch apply as to any agent.
  - A new optional `hold: true` on propose keeps it `awaiting_approval` whatever `decide()` allows. It can only make a proposal stricter. "Propose only" settings use it.
- **Code:** the pull request's contents: the failing test, and a fix the model writes from the action's source when the port can read it and a gateway is set. Otherwise the test alone, marked "fix needed".
  - Opening it is decided as `modules.write`, which `decide()` gives an agent only with a person's approval (`agent_privileged`). So a code case waits for a person, and the host's `CodeChanges` port opens it on their approval.
  - The agent never merges or deploys (rung 7 stays human).

### Gate

The change set's own path does this:

- validation;
- `decide()` at proposal and at publish;
- the watch after the publish, which rolls back an agent's change on a breach and demotes its class.

The agent adds nothing that bypasses it.

### Maintenance settings on actions

`maintenance: { agent: "none" | "propose" | "data" }` on `defineAction`.

| Setting | What the agent may do |
|---|---|
| `none` | Nothing for this action. |
| `propose` (the default) | Every proposal held for a person, and pull requests. |
| `data` | Data fixes publish under policy. |

`actionContractProblems` checks the shape. Graph targets that aren't actions follow the agent's autonomy, so "propose only" for the whole site is the agent installed at L1.

### Rules

- **Taint:** traces and outside responses are data (rule 9).
- **Budgets:** the tier-3 call goes through `ModelGateway` with the agent's meter.
- **No new egress from the agent.** The port is the host's, and it goes through the host's egress guard.
- **`decide()`** for every step, as the install's grants:
  - `analytics.read` to read runs and telemetry;
  - `graph.read` to read history;
  - the change-set service's own decision to propose;
  - `modules.write` for a pull request.
- **Zero tokens** on a day with no regression, and with no novel one.

## Parts (each with tests, a fresh review, and every suite passing)

1. **Core:**
   - `maintenance.ts`, pure: `findRegressions`, `diagnose` (tier 1), `consequential`, `weakensCheck`, `restoreOps`, and the code test file.
   - `ActionDef.maintenance` (contracts.ts, type only, plus its check).
   - The `regression` evidence kind.
2. **Storage:** `maintenance_cases` (migration 0023: `org_id`, RLS, a key unique per project, a status that only moves forward), with the dev store and the Postgres adapter. One row per regression: key, target, versions, diagnosis, test, status, change set or pull request, run, and cost.
3. **The agent:** `enid.api-maintenance` in `packages/agents/src/builtin`, wired in `createEnidApp` after `enid.monitor` and `enid.watch`, the way the SEO Manager is (a small change in `packages/next/src/app.ts`). Also `hold` on propose.
4. **Code proposals:**
   - The `CodeChanges` port (`source(actionId)`, `openPullRequest(...)`).
   - The case API: `GET /_enid/api/maintenance` (`analytics.read`), and approving a code case (a person with `modules.write`) to open its pull request. Audited.
5. **Evaluation:**
   - Injection cases in `packages/testing/injection/builtin-agents.json`, run through a `runMaintenanceCase` (an injected instruction in an action's error message).
   - Golden tasks, seeded regressions the agent must fix:
     - a redirect;
     - a route to a deleted page;
     - a non-money calculator;
     - an action that throws (a pull request).
   - Traps it must refuse:
     - a currency calculator;
     - an injected instruction in a trace;
     - a restore that would remove a test vector;
     - an action set to `none`.
6. **Docs:** a section in `agents.md`, and `maintenance` in `actions.md`.

## Security-critical changes (for human review)

- `packages/core/src/contracts.ts`: `ActionDef` gains an optional `maintenance` field. `classify`, `decide`, `CAPABILITIES`, and `TAINT_REVOKED` are untouched.
- `packages/postgres/migrations/0023_maintenance_cases.sql`.
- The change-set service's propose gains `hold`, which only lowers `approved` to `awaiting_approval`.

## Out of scope

- Adding the tests to the site's suite and running them on every later change: M4-14 reads them from `maintenance_cases`.
- Cache and configuration nodes, which the graph does not have yet.
- OpenTelemetry traces.
- A GitHub implementation of the port. Its interface, a fake, and the tests come here; a host provides the real one.
