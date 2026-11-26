# Operator API

Every operator route is under `/_enid/api` and accepts either a signed-in session or `Authorization: Bearer <operator token>`. A token that does not verify gets `401` with a `WWW-Authenticate: Bearer` challenge; it is never treated as a signed-out caller. Tokens are never read from a URL.

Bodies are JSON with exactly the listed keys; unknown keys are rejected. Errors are `{"error": "<what to change>", "reason"?, "code"?}`.

| Route | Body or query | Returns |
|---|---|---|
| `GET /_enid/api/graph/nodes` | `?type=<type>` (repeatable), `?version=` | `{version, nodes: [{id, type, data}]}` |
| `GET /_enid/api/graph/node` | `?id=<node id>`, `?version=` | `{version, node}`; 404 if absent |
| `GET /_enid/api/graph/diff` | `?from=<version>&to=<version>` | `{from, to, ops}` |
| `POST /_enid/api/change-sets` | `{intent, ops, base?}` | 201 `{id, status, findings, reason}`; 422 when invalid |
| `GET /_enid/api/change-sets/<id>` | | the change set |
| `POST /_enid/api/change-sets/<id>/approve` | `{}` | `{status}` |
| `POST /_enid/api/change-sets/<id>/reject` | `{reason}` | `{status}` |
| `POST /_enid/api/change-sets/<id>/preview` | `{}` | `{version, url}` |
| `POST /_enid/api/change-sets/<id>/publish` | `{env?}` | `{status: "published", version}`; 409 for conflict or busy |
| `GET /_enid/api/versions` | | `{versions: [{id, intent, createdAt, liveIn}]}` |
| `GET /_enid/api/check` | `?version=` | `{version, ok, findings, host}` |
| `POST /_enid/api/rollback` | `{version, env?}` | `{from, to, ms}`; 409 when the version fails the check |
| `GET /_enid/api/freeze` | | `{frozen}` |
| `POST /_enid/api/freeze` | `{frozen: true \| false}` | `{frozen, changed}` |
| `GET /_enid/api/agents/stop` | | `{stopped}` |
| `POST /_enid/api/agents/stop` | `{stopped: true \| false}` | `{stopped, changed}` |
| `POST /_enid/api/actions/<id>` | `{input}`, header `Idempotency-Key` | `{output}` |
| `GET /_enid/api/tokens` | | your tokens (never the token values) |
| `POST /_enid/api/tokens` | `{scopes, ttlSeconds?, label?}` | 201 with `token` (shown once) |
| `POST /_enid/api/tokens/revoke` | `{id}` | `{revoked}` |
| `POST /_enid/api/owner/token` | header `X-Enid-Owner-Secret`, body `{scopes, ttlSeconds?, label?}` | 201 `{token, id, scopes, expiresAt, ...}` (as for `POST /_enid/api/tokens`) on a site running the token-only owner sign-in; 401 for a wrong or missing secret; 429 with `Retry-After` after 10 attempts a minute from one address; 404 when it is off. See [Security](security.md#the-token-only-owner-sign-in) |
| `GET /_enid/api/records` | `?collection=<name>`, `?limit=` (at most 200) | `{records: [{id, collection, fields, personal, consent, source, createdAt}]}`; personal fields only with `leads.read` |
| `GET /_enid/api/outbox` | `?status=pending\|sent\|failed\|dead`, `?limit=` | `{jobs: [{id, recordId, kind, status, attempts, nextAttemptAt, lastError}]}` |
| `POST /_enid/api/uploads` | the file as the body (at most 10 MB) | 201 `{sha256, type, width, height, bytes, url, asset}`; 415 for a type that is not accepted, 413 when too large; see [Uploads](uploads.md) |
| `POST /_enid/api/outbox/<id>/retry` | `{}` | `{retried: true}`; 409 unless the job is dead |
| `GET /_enid/api/budgets` | | `{limits: [{scope, period, limitUsd, setBy, setAt}], periods: [{scope, period, start, limitUsd, spentUsd}]}` (`analytics.read`) |
| `POST /_enid/api/budgets` | `{scope, period, limitUsd}` | the same, after the change; 403 unless an owner or admin with step-up. See [Budgets](budgets.md) |
| `GET /_enid/api/runs` | `?status=waiting_approval\|approved\|running\|succeeded\|failed\|cancelled\|budget_stopped`, `?limit=` | `{runs: [{id, task, slot, status, estimateUsd, costUsd, decidedBy, startedAt, finishedAt, error}]}` (`analytics.read`) |
| `POST /_enid/api/runs/<id>/approve` | `{}` | `{decided: true}`; 409 unless the run is waiting for approval; owner or admin with step-up |
| `POST /_enid/api/runs/<id>/cancel` | `{}` | `{decided: true}`; 409 unless the run is waiting for approval |
| `GET /_enid/api/checks` | `?source=monitor\|seo`, `?limit=` | `{runs: [{id, source, at, version, passed, failed, results: [{kind, target, ok, problems, ms}]}]}` (`analytics.read`). See [Monitoring](monitor.md) |
| `POST /_enid/api/checks/run` | `{}` | `{runs}`: the API Monitor and the SEO scanner, run now (`data.write`, audited) |
| `GET /_enid/api/reports` | `?limit=` | `{reports: [{week, generatedAt}]}`, newest first (`analytics.read`). See [Weekly report](report.md) |
| `GET /_enid/api/reports/<week>` | `?format=md` | the stored report for the week named by its Monday, as JSON or Markdown; 404 when none is stored, 400 for a day that is not a Monday |
| `GET /_enid/api/reports/preview` | `?week=` (default: last week), `?format=md` | the report built now from the live data, not stored |
| `GET /_enid/api/actions/metrics` | `?hours=` (default 24) | `{hours, actions: [{action, calls, errors, errorRate, p95Ms, costUsd}]}` (`analytics.read`) |

Other routes under `/_enid`:

| Route | Does |
|---|---|
| `GET /_enid/health` | `200 {ok: true}` when the storage is connected and set up; `503 {ok: false}` otherwise, after waiting up to 2 seconds for a connection in progress. The reason is written to the server's log, never to the response. Once the site has been set up, it answers 200 without asking the database again: watch the database itself for later outages. |
| `POST /_enid/tick` | Runs due work (deliveries and scheduled tasks), with the header `X-Enid-Tick-Secret`; 401 without it, 404 when the site has no `ENID_TICK_SECRET`. See [Scheduled work](configuration.md#scheduled-work). |
| `GET /_enid/assets/<sha256>.<ext>` | An uploaded file, only when the version shown has its asset node; otherwise 404. |
| `GET /_enid/preview?version=<id>&path=/x` | Turns on preview for a signed-in owner, admin, or editor; pages then show that version, `noindex`. `GET /_enid/preview/exit` turns it off. |
| `POST /_enid/mcp`, `POST /_enid/mcp/public` | The MCP endpoints; see [MCP](mcp.md). |

## Status codes

`400` the request is malformed (the message says how); `401` not signed in or the token is invalid; `403` refused (the `reason` says why, e.g. `capability_not_granted`, `step_up_required`, `project_frozen`, or a cross-site refusal); `404` no such route, node, change set, or version; `409` a conflict, a busy pointer, drift, or a change set in the wrong state; `422` an invalid proposal (its `findings` say what to fix).

A `403` with reason `step_up_required` may carry `stepUp`: where to sign in again before retrying.
