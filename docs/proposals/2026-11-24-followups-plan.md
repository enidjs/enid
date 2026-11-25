# M3-14 follow-ups: implementation plan

**Status:** decided with the owner on November 24, 2026. These are the follow-ups left open by M3-14 (the marketing starter). Each one is its own commit, with its tests in the same commit.

**Owner's decisions:**

- Actions may propose change sets, never publish them.
- Agent visits are pruned after 90 days by a database function. The application role keeps no DELETE right.
- The contracts files are formatted in a formatting-only commit.

## Global constraints

- AGENTS.md rules 1 to 14 hold. Every write is a change set. Authorization goes through `decide()`. New capabilities are granted to nothing.
- **Security-critical:** each of these carries a test and "Needs review" in its commit message:
  - `contracts.ts`;
  - migrations 0013 and 0014;
  - the fact check in the change-set service;
  - the action runner's new handle.
- Never weaken a security test. Where a test pins "the app role cannot delete", it stays true.
- Every suite passes before each commit.

## 1. Format the contracts files

- Run Prettier on `packages/core/src/contracts.ts` and `contracts.test.ts`, and nothing else.
- **Proof that nothing changed:** TypeScript's emitted JavaScript, comments removed, is identical before and after. The diff is three places in `contracts.ts` and some line breaks in the test.
- `pnpm format:check` is then clean, except for files outside the repository's own tree.

## 2. A storage connection that failed is tried again; health reports it

- **Today:** `createEnidApp` calls `options.storage()` once (app.ts:320). A rejected connection is kept for the life of the process, and `/_enid/health` always answers 200.
- **Change:** the storage promise is memoized while it succeeds. A rejected attempt is forgotten, so the next call tries again, at most once a second. Everything that awaited the one promise awaits the current attempt instead:
  - the setup;
  - the lazy storage proxies;
  - the per-store accessors;
  - the tick.
- **Health:** `/_enid/health` answers 200 `{ "ok": true }` when the storage is connected and set up, and 503 `{ "ok": false }` otherwise. It waits at most 2 seconds for an attempt in progress. The body never says why; the reason goes to the server log. Concurrent health checks share one attempt.
- **Tests:**
  - a storage factory that fails twice, then succeeds: pages and health recover without a restart, and the factory is called no faster than the backoff;
  - health is 503 while it fails and 200 after;
  - the existing health assertions still hold.

## 3. Fact keys bound through a composite prop are checked

- **Today:** inside a composite tree, `fact@1` with `{ "fact": { "$prop": "k" } }` is not collected (`factRefs` takes literal strings only). So a page that passes an unknown or draft key to the composite publishes. A change to a fact does not re-check pages that reach it through a composite.
- **Change:** `factRefs` resolves composites: for an instance of a composite, it maps the instance's props, with the spec's defaults, through the composite's bindings to the `fact` props in its tree, nested composites included. It reports the same findings (`fact.unknown`, `fact.unapproved`, `fact.stale`) on the page instance. A composite's own default bound to `fact` is checked on the component node. The re-check on a fact change includes pages that reach the fact through a composite.
- **Tests:** a page passing an unknown, a draft, and an approved key through a composite; nested composites; a default; a fact change that re-checks such a page.

## 4. Migration 0013: a project's rows belong to its organization

- **Today:** every table with `org_id` and `project_id` references `projects(id)` alone. So a row's `org_id` can differ from its project's, and row-level security checks only `org_id`.
- **Change:**
  - add `unique (id, org_id)` to `projects`;
  - on each of the 24 tables, replace the single-column foreign key with `foreign key (project_id, org_id) references projects (id, org_id)`.
- **Before the change:** a pre-check stops the migration with the table and the count of mismatched rows, and says what to fix.
- `audit_log` (project_id nullable, no foreign key) is left as it is: it records events about projects that may be gone.
- **Tests:** schema tests that a mismatched insert is refused on each table, and the migration's pre-check on a database with a mismatched row.

## 5. Migration 0014 and the enid.prune task: agent visits kept 90 days

- **Function:** `enid.prune_agent_visits(project uuid, older_than interval)` is `SECURITY DEFINER`, owned by the migration owner, with `search_path` pinned. It deletes only:
  - rows of the current organization (`enid.current_org()`) and the given project;
  - rows older than `greatest(older_than, interval '30 days')`.

  It returns the count. `enid_app` gets EXECUTE on it and still no DELETE on the table.
- **Server:** `VisitStore` gains an optional `pruneVisits(projectId, olderThanDays)`, implemented by the Postgres adapter (the function) and the dev store.
- **The task:** a framework task `enid.prune` runs daily at 05:00 and calls it with 90 days. The number of rows deleted is audited.
- **Tests:**
  - the app role still cannot DELETE;
  - the function deletes only old rows of its own organization and project, even when it is asked for 1 day;
  - another organization's rows are untouched;
  - the task runs on the tick.

## 6. Actions propose change sets; marketing.testimonial.cite

- **ActionContext gains `propose(input)`.** It calls the change-set service's `propose` with the run's own principal (the caller, never the system). So the change is authorized by `decide()` for that caller, classified, validated, audited, and refused if it is denied. A tainted run's proposal is a proposal as always, and it cannot publish. The handle has no publish, rollback, or graph write.
- **Wiring:**
  - `actionRunner` takes the change-set service and builds `propose` per run;
  - `createEnidApp` passes the same service the API uses.
- **The starter:** it gains `marketing.testimonial.cite`, as a convention file in the template and the reference site. It is `private` and requires `data.write`. It takes a record id, an instance id, a page, a parent, and a slot, and proposes the testimonial node and its instance in one change set, returning its id and status. The owner then publishes it.
- **Tests:**
  - an action that proposes as its caller: an allowed caller gets a change set made by that caller, and a caller without the write capability is refused;
  - a tainted run's proposal cannot be published by that run;
  - the cite action end to end in the reference e2e.
