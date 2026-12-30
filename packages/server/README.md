# @enidjs/server

Web-standard services and handlers. Depends on `@enidjs/core` and adapter interfaces only.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

## Actions

`actionRunner({ projectId, actions, policy, idempotency, audit })` runs actions defined with
`defineAction` (SPEC §8). Every surface (forms, agents, the CLI, MCP, HTTP) calls
`runner.call(actionId, input, actor, idempotencyKey)`, so all of them get the same checks:

1. the action exists and its input parses with its strict schema (unknown fields are rejected);
2. `decide()` allows the action's required capability for the caller's current grants;
3. the idempotency key, scoped to project, actor, and action, is claimed: the same key with the
   same input replays the stored result, different input is refused (422), and a call still
   running makes a second one retry (409);
4. the action runs and its output is checked against its output schema;
5. every decision is audited, with the input stored only as a SHA-256 hash.

Expected failures are thrown as `ActionError(status, message)` and stored for replay; any other
error frees the key so a retry can run, and its details never reach the caller.

`actionRouter(runner, { authenticate, exposure })` is the HTTP surface: `POST
/_enid/actions/<id>` with `{"input": {...}}`, `Content-Type: application/json`, an
`Idempotency-Key` header, and at most 64 KB. A caller must be signed in unless the action is
exposed to anonymous callers. `@enidjs/next` mounts it.

`memoryIdempotencyStore({ maxAgeMs, maxBytes })` keeps results in the memory of one process, for 24
hours and up to about 16 MB unless you say otherwise. Short of room it forgets reads first, then the
oldest results of the caller that holds the most, and never a call that is still running. A durable
store is still to come.

## Change-set service

`changeSetService({ storage, changeSets, policy })` runs the change-set lifecycle (SPEC §5):

- `propose(input, by)` parses `{ projectId, intent, ops, base? }` strictly, applies the ops to the
  base version without writing (structural validation), classifies them, and asks `decide()` for
  the write capability of every node type touched. The result is `invalid` (with findings),
  `approved` (the author may publish it), or `awaiting_approval`. A denial stores nothing.
- `approve(projectId, id, by)` and `reject(...)` need `decide()` to allow `by` to publish.
- `publish(projectId, id, env)` follows SPEC §5.4. It rebases onto what is live, or returns
  `conflict` when a change published since the base touched the same thing, when a removal would
  take newer work with it, or when a position is no longer clear; validates again; and asks
  `decide()` again with the approver's (or author's) current grants. Then the store's
  `publishChange` commits the version, moves the environment pointer with a compare-and-swap,
  marks the change set published and audits it, all in one step, retrying up to three times when
  the pointer moved. Until that step the change set stays `approved`, so a process that stops
  leaves it retryable, and two runners cannot publish it twice.

Grants are fetched from the `PolicyContextProvider` for every decision, never cached. Every
decision, denials included, writes an audit entry.

Interfaces it needs, from `@enidjs/core`: `StorageAdapter`, `ChangeSetStore`,
`PolicyContextProvider`. `@enidjs/postgres` implements the first two.

```bash
pnpm --filter @enidjs/server test    # against in-memory fakes
```

`packages/postgres/test/service.test.ts` runs it against PostgreSQL with real concurrency.
