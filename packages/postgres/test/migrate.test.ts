/**
 * Migration runner tests (BUILD_PLAN M0-4).
 * Run: tsx test/migrate.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/migrate.test.ts  real PostgreSQL (see harness.mjs)
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { loadMigrations, migrate, parseMigration, MigrationError, type MigrationSession } from "../src/migrate";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
console.log(`# engine: ${db.label}`);

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const asSession = (q: {
  exec(sql: string): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}): MigrationSession => ({
  exec: (sql) => q.exec(sql),
  query: async <R>(sql: string, params: readonly unknown[] = []) => (await q.query(sql, [...params])).rows as R[],
});
const session = asSession(db);
const one = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as R;
const ledger = async () => (await db.query("select version, name, checksum from enid.schema_migrations order by version")).rows;
const exists = async (rel: string) => (await one<{ e: boolean }>("select to_regclass($1) is not null as e", [rel])).e;
const rejects = (p: Promise<unknown>, pattern: RegExp) =>
  assert.rejects(p, (e: Error) => e instanceof MigrationError && pattern.test(e.message));

const shipped = loadMigrations();
assert.deepEqual(
  shipped.map((m) => m.file),
  [
    "0001_core.sql",
    "0002_audit_chain.sql",
    "0003_operator_tokens.sql",
    "0004_records_create_scope.sql",
    "0005_form_drafts.sql",
    "0006_blobs.sql",
    "0007_task_runs.sql",
    "0008_budgets.sql",
    "0009_monitoring.sql",
    "0010_weekly_reports.sql",
    "0011_agent_visits_limits.sql",
    "0012_testimonial_node_type.sql",
    "0013_project_org_keys.sql",
    "0014_agent_visits_retention.sql",
    "0015_budget_reservations.sql",
    "0016_taint.sql",
    "0017_audit_call_key.sql",
    "0018_audit_call_key_validate.sql",
    "0019_rejections_digests.sql",
    "0020_watches.sql",
    "0021_autonomy_history.sql",
    "0022_identity.sql",
    "0023_maintenance_cases.sql",
    "0024_app_records.sql",
    "0025_agent_memory.sql",
    "0026_backend_scopes.sql",
    "0027_backend_operations.sql",
    "0028_published_versions.sql",
    "0029_agent_connections.sql",
    "0030_agent_connections_validate.sql",
    "0031_agent_sign_in.sql",
    "0032_site_links.sql",
    "0033_host_sign_in.sql",
    "0034_host_sign_in_validate.sql",
  ],
);
const core = shipped[0];
assert.ok(core);
// The runner's behaviour does not depend on which files ship, so these checks start from 0001 alone.
// Every other database test applies all of them.
const files = [core];

/* ---------- applying ---------- */
if (db.engine === "postgres") {
  const other = new pg.Client(db.adminConfig);
  await other.connect();
  const [a, b] = await Promise.all([
    migrate(session, files),
    migrate(asSession({ exec: (s) => other.query(s), query: (s, p) => other.query(s, p) }), files),
  ]);
  await other.end();
  assert.deepEqual([...a.applied, ...b.applied], ["0001_core.sql"]);
  ok("two runners started together apply 0001 exactly once");
} else {
  assert.deepEqual((await migrate(session, files)).applied, ["0001_core.sql"]);
  ok("a fresh database gets 0001");
}
assert.deepEqual(await ledger(), [{ version: 1, name: "core", checksum: core.checksum }]);
assert.ok(await exists("public.projects"));
ok("the ledger records version, name, and checksum, and the schema exists");

assert.deepEqual(await migrate(session, files), { applied: [], version: 1 });
ok("running again applies nothing");

const priv = await one<{ any: boolean; rls: boolean }>(
  `select has_table_privilege('enid_app', 'enid.schema_migrations', 'select, insert, update, delete, truncate') as any,
          (select relrowsecurity from pg_class where oid = 'enid.schema_migrations'::regclass) as rls`,
);
assert.deepEqual(priv, { any: false, rls: true });
ok("enid_app has no privileges on the ledger, and it has row-level security");

assert.equal((await one<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory'")).n, 0);
ok("the advisory lock is released after a run");

/* ---------- applied migrations are immutable ---------- */
await rejects(migrate(session, [parseMigration("0001_core.sql", core.sql + "\n-- an edit\n")]), /changed after it was applied/);
ok("an edited applied migration is refused");

assert.deepEqual((await migrate(session, [parseMigration("0001_core.sql", core.sql.replace(/\n/g, "\r\n"))])).applied, []);
ok("CRLF line endings are not an edit");

/* ---------- numbering ---------- */
await rejects(migrate(session, [core, parseMigration("0003_skip.sql", "select 1")]), /Expected migration 0002 but found 0003_skip\.sql/);
await rejects(migrate(session, [core, parseMigration("0001_again.sql", "select 1")]), /Expected migration 0002/);
await rejects(migrate(session, []), /No migrations found/);
assert.equal((await ledger()).length, 1);
ok("gaps, duplicates, and an empty folder are refused before anything runs");

for (const bad of ["2_forms.sql", "0002-forms.sql", "0002_Add_Forms.sql", "0002_.sql"]) {
  assert.throws(
    () => parseMigration(bad, ""),
    (e: Error) => e instanceof MigrationError && /NNNN_name\.sql/.test(e.message),
    bad,
  );
}
const dir = mkdtempSync(join(tmpdir(), "enid-migrations-"));
try {
  writeFileSync(join(dir, "0001_core.sql"), "select 1");
  writeFileSync(join(dir, "notes.txt"), "ignored");
  assert.deepEqual(
    loadMigrations(dir).map((m) => m.file),
    ["0001_core.sql"],
  );
  writeFileSync(join(dir, "0002 forms.sql"), "select 1");
  assert.throws(() => loadMigrations(dir), /0002 forms\.sql does not match/);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
ok("file names must be NNNN_name.sql; other files are ignored");

/* ---------- failure ---------- */
await rejects(
  migrate(session, [core, parseMigration("0002_broken.sql", "create table enid_probe (org_id uuid); select * from no_such_table;")]),
  /0002_broken\.sql failed and was rolled back: .*no_such_table/,
);
assert.equal(await exists("public.enid_probe"), false);
assert.equal((await ledger()).length, 1);
assert.equal((await one<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory'")).n, 0);
ok("a failing migration is rolled back, not recorded, and releases the lock");

/* ---------- next migration, and a database ahead of the build ---------- */
assert.deepEqual((await migrate(session, [core, parseMigration("0002_probe.sql", "create table enid_probe (org_id uuid);")])).applied, [
  "0002_probe.sql",
]);
ok("the next migration applies on top");

await rejects(migrate(session, [core]), /has migration 0002_probe, which this build does not include/);
ok("a database ahead of the build is refused");

/* ---------- 0013 refuses a database with a row whose org_id is not its project's ---------- */
{
  const fresh = await openTestDb();
  const s2 = asSession(fresh);
  await migrate(
    s2,
    shipped.filter((m) => m.version < 13),
  );
  const q = async <R>(sql: string) => (await fresh.query(sql)).rows[0] as R;
  const orgA = (await q<{ id: string }>(`insert into orgs (name) values ('A') returning id`)).id;
  const orgB = (await q<{ id: string }>(`insert into orgs (name) values ('B') returning id`)).id;
  const projectB = (await q<{ id: string }>(`insert into projects (org_id, slug, name) values ('${orgB}', 'b', 'B') returning id`)).id;
  // Possible before 0013: org A's row, B's project.
  await fresh.exec(`insert into versions (org_id, project_id, manifest) values ('${orgA}', '${projectB}', '{}')`);
  await rejects(
    migrate(s2, shipped),
    /versions has 1 row\(s\) whose org_id is not their project's organization\..*correct or remove those rows/s,
  );
  const at = (await fresh.query("select max(version)::int as v from enid.schema_migrations")).rows[0] as { v: number };
  assert.equal(at.v, 12, "0013 is not recorded: its transaction rolled back");
  await fresh.close();
  ok("0013 stops on a row whose org_id is not its project's, says what to fix, and changes nothing");
}

console.log(`\n${passed} checks passed`);
await db.close();
