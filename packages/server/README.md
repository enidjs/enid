# @enid/server

Web-standard services and handlers. Depends on `@enid/core` and adapter interfaces only.

## Change-set service

`changeSetService({ storage, changeSets, policy })` runs the change-set lifecycle (SPEC §5):

- `propose(input, by)` parses `{ projectId, intent, ops, base? }` strictly, applies the ops to the
  base version without writing (structural validation), classifies them, and asks `decide()` for
  the write capability of every node type touched. The result is `invalid` (with findings),
  `approved` (the author may publish it), or `awaiting_approval`. A denial stores nothing.
- `approve(projectId, id, by)` and `reject(...)` need `decide()` to allow `by` to publish.
- `publish(projectId, id, env)` follows SPEC §5.4. It claims the change set first, so two runners
  cannot publish it twice. Then it rebases onto what is live, or returns `conflict` when a change
  published since the base touched the same thing; validates again; asks `decide()` again with the
  approver's (or author's) current grants; commits; and moves the environment pointer with a
  compare-and-swap, retrying up to three times.

Grants are fetched from the `PolicyContextProvider` for every decision, never cached. Every
decision, denials included, writes an audit entry.

Interfaces it needs, from `@enid/core`: `StorageAdapter`, `ChangeSetStore`,
`PolicyContextProvider`. `@enid/postgres` implements the first two.

```bash
pnpm --filter @enid/server test    # against in-memory fakes
```

`packages/postgres/test/service.test.ts` runs it against PostgreSQL with real concurrency.
