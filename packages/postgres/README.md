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

### Timeouts

A migration that needs a lock another session holds (an `ALTER TABLE` behind a long
transaction) waits in the table's lock queue, and every later query on that table queues
behind it: the site stops until the migration gets its lock. So each transaction the runner
opens sets two limits with `SET LOCAL`, which end with the transaction and never stay on the
connection:

| Setting | Default | Environment | `migrate()` and `migrateDatabase()` option |
| --- | --- | --- | --- |
| `lock_timeout`, how long one statement may wait for a lock | `5s` | `ENID_MIGRATE_LOCK_TIMEOUT` | `lockTimeout` |
| `statement_timeout`, how long one statement may run | `15min` | `ENID_MIGRATE_STATEMENT_TIMEOUT` | `statementTimeout` |

A value is whole milliseconds (`5000`) or a whole number with one of the units `ms`, `s`,
`min`, `h` and no space (`5s`, `15min`, `2h`). `0` means no limit, and is used only when
written. Anything else stops the run before it touches the database. The option wins over the
variable, and the variable over the default. `migrateDatabase` and `enid-postgres setup` read
the variables; `migrate(session, migrations, { lockTimeout, statementTimeout })` also takes the
options. The runner's advisory lock (one runner at a time) has no timeout: a second runner waits
for the first.

When a limit is reached, the migration is rolled back, is not recorded, and the error says which
limit and what to do: run it again when the database is quieter, or raise the limit. Prefer
retrying to a much longer `lock_timeout`: while a migration waits, writers queue behind it. A
deadlock with another session is rolled back the same way: run it again.

### Migrations that are heavy on a large database

These hold `ACCESS EXCLUSIVE` (no reads or writes on the table) or block writes while they
rewrite, scan, or index a table that grows with use. On a small database they take
milliseconds. On a large one, run them in a quiet window (no long transactions, writes paused if
you can), with a larger `ENID_MIGRATE_STATEMENT_TIMEOUT` (e.g. `2h`), and check the time on a
copy of the database first.

| Migration | What makes it heavy |
| --- | --- |
| `0002_audit_chain` | Backfills `chain_pos` on every `audit_log` row (an `UPDATE` of the whole table), then `SET NOT NULL` and two `CHECK`s scan it and `unique (org_id, chain_pos)` builds an index, all under `ACCESS EXCLUSIVE`. |
| `0003_operator_tokens` | Adds a column with a foreign key and a `CHECK` to `change_sets`; both are validated against every row. |
| `0008_budgets` | `task_runs.id` has the volatile default `gen_random_uuid()`, which rewrites the whole table; `unique (id)` builds an index; the replaced `CHECK`s scan it. |
| `0011_agent_visits_limits` | Two `CHECK`s scan `agent_visits` (a row per front-door hit), and `agent_visits_unanswered` is built without `CONCURRENTLY`, blocking every visit insert while it builds. |
| `0012_testimonial_node_type` | The replaced `node_revs_type_check` validates every node revision (append-only, so it only grows). |
| `0013_project_org_keys` | Counts mismatched rows in, and replaces and validates the project foreign key of, every tenant table with a `project_id`: a full scan of each, and every table stays locked until the migration commits. The longest on a large database. |
| `0016_taint` | `runs`: new `CHECK`s scan every row (one measures each checkpoint's size), and `runs_live_leases` is built without `CONCURRENTLY`. Its added columns with constant defaults on `change_sets`, `node_revs`, and `projects` change metadata only. |
| `0018_audit_call_key_validate` | Validates three constraints by scanning `audit_log`. It takes `SHARE UPDATE EXCLUSIVE`, which lets appends go on, but the scan is still bound by `statement_timeout`. |
| `0019_rejections_digests` | Adds two columns with `CHECK`s and a third `CHECK` to `change_sets`; each is validated against every row. |
| `0020_watches` | `unique (id, project_id)` on `change_sets` and on `versions` builds two indexes without `CONCURRENTLY`, blocking writes to both. |
| `0021_autonomy_history` | Adds four columns with `CHECK`s to `change_sets`; each is validated against every row under `ACCESS EXCLUSIVE`. |
| `0028_published_versions` | Reads all of `audit_log` once, and the versions back from each one that was live, to record what was published before it. No environment's pointer can move until it commits. A migration role that is not a superuser also takes `ACCESS EXCLUSIVE` on `environments`, `versions`, `audit_log` and `watches` for that time. |

`0017_audit_call_key` and `0018_audit_call_key_validate` set their own `lock_timeout = '5s'`,
which overrides `ENID_MIGRATE_LOCK_TIMEOUT` inside them: if one gives up on a lock, retry when
`audit_log` is quieter. The others create new tables, functions, or triggers, and are quick at
any size. A shipped migration never changes (its checksum is recorded), so a heavy one cannot be
rewritten as several light ones; a future migration should use `NOT VALID` then `VALIDATE`, and
avoid volatile defaults on existing tables, as `0017` and `0018` do.

## Storage adapter

`postgresAdapter(storage, orgId)` implements core's `StorageAdapter` for one organization. Every
method runs in its own `withTenant` transaction, so another tenant's projects are not found.

- `bootstrap(projectId)` creates a project's empty first version and points `staging` and
  `production` at it. It runs once.
- `commit(projectId, base, changeSetId, ops)` applies the operations to the base version with
  core's graph engine. It writes a revision only for nodes that changed and shares the rest. The
  change set's row must exist, and is left as it was: the version is a preview. A refused commit
  throws `CommitRefusedError` with the engine's finding and writes nothing.
- `publishChange(change)` puts an approved change set live in one transaction: the same write as
  `commit`, the pointer move, the change set's status, version and inverse operations, and the
  audit entry. It answers `moved` (the environment no longer serves `base`, or the project is
  frozen) or `not_approved`, having written nothing.
- `publish(projectId, env, next, expected)` is a compare-and-swap (`enid.publish`), refused on a
  frozen project or a version from another project. Rollback is the same call.
- `changeSetsSince(projectId, base, current)` lists the change sets that make the two versions
  differ, with their conflict keys: those published on the way to `current`, and those on the way
  to `base` that a rollback has undone. Previews are on neither way.
- `wasPublished(projectId, version)` reads `published_versions` (`0028`), which a trigger on
  `environments` fills each time a pointer moves. `enid_app` can read it and not write it. It is
  append-only. A change set's `resultVersion` is read from it too, not from
  `change_sets.result_version_id`, which an earlier release also sets for previews.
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
