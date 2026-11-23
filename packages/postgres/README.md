# @enidjs/postgres

Storage for Enid on standard PostgreSQL 14+: the SQL migrations, a migration runner, and the
only code allowed to open a database connection.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

## Migrations

`migrations/NNNN_name.sql`, numbered from `0001` with no gaps. `0001_core.sql` is the core
schema and enforces invariants I1–I7 (SPEC §14).

```ts
import { migrateDatabase } from "@enidjs/postgres";
await migrateDatabase(process.env.MIGRATION_DATABASE_URL); // the schema owner, never enid_app
```

- Each pending file runs in its own transaction and is recorded in `enid.schema_migrations`
  with a SHA-256 checksum. A failed file is rolled back and not recorded.
- An applied file never changes. Put the change in a new migration.
- The runner refuses a database that has a migration the build does not include.
- Concurrent runners are serialized by an advisory lock.
- A file must not contain its own `BEGIN`/`COMMIT` or statements that cannot run in a
  transaction, such as `CREATE INDEX CONCURRENTLY`.

The ledger is runner state, not tenant data, so it has no `org_id`. `enid_app` has no
privileges on it, and it has row-level security with no policy.

## Storage adapter

`postgresAdapter(storage, orgId)` implements core's `StorageAdapter` for one organization. Every
method runs in its own `withTenant` transaction, so another tenant's projects are not found.

- `bootstrap(projectId)` creates a project's empty first version and points `staging` and
  `production` at it. It runs once.
- `commit(projectId, base, changeSetId, ops)` applies the operations to the base version with
  core's graph engine. It writes a revision only for nodes that changed, shares the rest, and
  records the new version and the inverse operations on the change set, whose row must exist.
  A refused commit throws `CommitRefusedError` with the engine's finding and writes nothing.
  It does not publish.
- `publish(projectId, env, next, expected)` is a compare-and-swap (`enid.publish`), refused on a
  frozen project or a version from another project. Rollback is the same call.
- `changeSetsSince(projectId, base)` lists every change set with a version committed after the
  base, published or not, with its conflict keys. It can over-report, never miss one; callers
  drop their own change set.
- `trySpend(projectId, scope, amount)` charges today's and this month's budgets for the scope
  (UTC) together or not at all. No budget means no spend.

## Tenant isolation check

`checkTenancy(session)` reads the catalog and reports every way `enid_app` could reach another
tenant's rows. The tests run it on every engine, so CI fails on any violation (BUILD_PLAN A0.2).

Every table, in every non-system schema, must have:

- a `uuid` `org_id` that is not null;
- row-level security enabled and forced;
- exactly one permissive policy that reaches `enid_app`:
  `for all using (org_id = enid.current_org()) with check (org_id = enid.current_org())`.
  Permissive policies are OR-ed, so add further limits `as restrictive`;
- no `DELETE` or `TRUNCATE` for `enid_app`.

No view readable by `enid_app` may run with its owner's rights (use `security_invoker`), and no
`SECURITY DEFINER` function may be executable by it. Each violation comes with the SQL that fixes it.

A table that holds no tenant data goes in `TENANCY_EXEMPT` in `src/tenancy.ts`, which needs a
code owner's review. `enid_app` must have no privileges on an exempt table.

## Audit log

`appendAudit(tx, event)` writes one entry inside `withTenant`. The event must match core's strict
`AuditEvent` contract; the organization comes from the transaction, and the database sets the
time, the entry's position in its organization's chain, and the hash. `inputHash` must be a
SHA-256 digest: raw input never goes in the log.

`verifyAudit(tx)` recomputes every chain it can see, independently of the database trigger:
positions must run 1, 2, 3, ... per organization, each `prev_hash` must be the previous entry's
hash, and each hash must match its fields. Removing or rewriting the newest entries is only
detectable against an anchor, a head recorded earlier, so pass anchors when you have them.

```bash
DATABASE_URL=<the application login> pnpm --filter @enidjs/postgres audit verify <org-uuid> [...]
```

Exit code 0 means every chain is intact, 1 that one was altered, 2 a usage or connection error.

Hash version 1 (0001) covers the entry's fields joined with `|`. Version 2 (0002, used for every
entry written since) also covers the position and the time, and length-prefixes each field.
`src/audit.ts` and the migrations must change together.

## Connecting as the application

The application logs in as a role that is a member of `enid_app` and nothing more:

```sql
create role my_app login password '...' in role enid_app;
```

```ts
import { connectAsApp } from "@enidjs/postgres";

const storage = await connectAsApp(process.env.DATABASE_URL);
const projects = await storage.withTenant(orgId, async (tx) => {
  return (await tx.query("select id, slug from projects")).rows;
});
```

- `connectAsApp` refuses a superuser, a `BYPASSRLS` or `CREATEROLE` role, the owner of any
  table or schema, and a role outside `enid_app`.
- `withTenant(orgId, fn)` runs `fn` in one transaction, as `enid_app`, with the tenant set for
  that transaction only. Return to commit; throw to roll back.
- `tx.query` runs one statement with bound parameters. It refuses transaction control,
  `SET`/`RESET`, and `set_config()`. Tenant isolation itself is enforced by row-level
  security in the database; this check catches mistakes.
- `tx` stops working when `fn` returns.

Outside this package's `src/connect.ts`, importing a database driver is a lint error.

## Tests

```bash
pnpm test      # embedded PostgreSQL (PGlite): schema invariants, migration runner, guard
```

```bash
pnpm test:pg   # real PostgreSQL: the same, plus connectAsApp and withTenant
```

`pnpm test:pg` starts a private server with `initdb` (no TCP port) unless `DATABASE_URL`
points at one. `PG_BIN` can name the folder holding `initdb` and `pg_ctl`.
