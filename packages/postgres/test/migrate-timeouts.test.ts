/**
 * Migration timeouts (production audit finding 9): every transaction the runner opens sets
 * lock_timeout and statement_timeout with SET LOCAL, so a migration queued behind a long
 * transaction gives up instead of making every query on the table queue behind it.
 * Run: tsx test/migrate-timeouts.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/migrate-timeouts.test.ts  real PostgreSQL: also holds a
 *                                                               conflicting lock from another session
 */
import assert from "node:assert/strict";
import pg from "pg";
import {
  migrate,
  migrationTimeouts,
  parseMigration,
  parseMigrationTimeout,
  MigrationError,
  type Migration,
  type MigrationSession,
} from "../src/migrate";
import { migrateDatabase } from "../src/connect";
import { openTestDb } from "./harness.mjs";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const isMigrationError = (pattern: RegExp) => (e: Error) => {
  assert.ok(e instanceof MigrationError, `expected a MigrationError, got ${e.name}: ${e.message}`);
  assert.match(e.message, pattern);
  return true;
};

/* ---------- parsing ---------- */
for (const [value, ms] of [
  ["5s", 5000],
  ["15min", 900_000],
  ["250ms", 250],
  ["2h", 7_200_000],
  ["5000", 5000],
  ["0", 0],
  ["0s", 0],
  [5000, 5000],
  [0, 0],
  [2_147_483_647, 2_147_483_647],
] as const) {
  assert.equal(parseMigrationTimeout(value, "test").ms, ms, String(value));
}
ok("timeouts parse as whole milliseconds or a whole number with ms, s, min, or h; 0 is accepted when given");

for (const bad of [
  "",
  " 5s",
  "5s ",
  "5 s",
  "5S",
  "5sec",
  "1.5s",
  "-1",
  "+5",
  "01s",
  "5d",
  "abc",
  "5s; set role postgres",
  "2147483648",
  "597h",
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  2_147_483_648,
]) {
  assert.throws(
    () => parseMigrationTimeout(bad, "ENID_MIGRATE_LOCK_TIMEOUT"),
    isMigrationError(
      /^ENID_MIGRATE_LOCK_TIMEOUT is .* which is not a timeout the runner accepts\. Write whole milliseconds \(5000\).*15min.*0 means no timeout/,
    ),
    String(bad),
  );
}
ok("anything else is refused with an error that names the setting and says what to write");

/* ---------- where the values come from ---------- */
const ms = (t: ReturnType<typeof migrationTimeouts>) => [t.lock.ms, t.statement.ms];
assert.deepEqual(ms(migrationTimeouts({ env: {} })), [5000, 900_000]);
assert.deepEqual(ms(migrationTimeouts({ env: { ENID_MIGRATE_LOCK_TIMEOUT: " ", ENID_MIGRATE_STATEMENT_TIMEOUT: "" } })), [5000, 900_000]);
ok("the defaults are 5s for locks and 15min per statement, and a blank variable means the default");

assert.deepEqual(
  ms(migrationTimeouts({ env: { ENID_MIGRATE_LOCK_TIMEOUT: "30s", ENID_MIGRATE_STATEMENT_TIMEOUT: "1h" } })),
  [30_000, 3_600_000],
);
assert.deepEqual(
  ms(
    migrationTimeouts({
      lockTimeout: "2s",
      statementTimeout: 0,
      env: { ENID_MIGRATE_LOCK_TIMEOUT: "30s", ENID_MIGRATE_STATEMENT_TIMEOUT: "1h" },
    }),
  ),
  [2000, 0],
);
assert.deepEqual(ms(migrationTimeouts({ env: { ENID_MIGRATE_LOCK_TIMEOUT: "0", ENID_MIGRATE_STATEMENT_TIMEOUT: "0" } })), [0, 0]);
ok("an option wins over the environment, the environment over the default, and 0 (no timeout) only when written");

assert.throws(
  () => migrationTimeouts({ env: { ENID_MIGRATE_STATEMENT_TIMEOUT: "15 minutes" } }),
  isMigrationError(/^ENID_MIGRATE_STATEMENT_TIMEOUT is "15 minutes"/),
);
assert.throws(() => migrationTimeouts({ lockTimeout: "soon" }), isMigrationError(/^The lockTimeout option is "soon"/));
ok("a bad option or variable is named in the error");

/* ---------- the error says what happened, and the transaction is rolled back ---------- */
for (const [code, message, pattern] of [
  [
    "55P03",
    "canceling statement due to lock timeout",
    /^migrations\/0001_slow\.sql was cancelled and rolled back: canceling statement due to lock timeout\. It was not recorded and changed nothing\. It waited longer than lock_timeout \(5s\) for a lock that another session holds.*Run it again when the database is quieter.*ENID_MIGRATE_LOCK_TIMEOUT or the lockTimeout option/s,
  ],
  [
    "57014",
    "canceling statement due to statement timeout",
    /^migrations\/0001_slow\.sql was cancelled and rolled back: .*statement_timeout \(15min\).*quiet window.*ENID_MIGRATE_STATEMENT_TIMEOUT or the statementTimeout option.*README\.md lists the migrations that are heavy/s,
  ],
  [
    "40P01",
    "deadlock detected",
    /^migrations\/0001_slow\.sql was cancelled and rolled back: deadlock detected\. It was not recorded and changed nothing\. It and another session each held a lock the other needed.*Nothing in the file needs fixing: run it again/s,
  ],
] as const) {
  const log: string[] = [];
  const fake: MigrationSession = {
    exec: async (sql) => {
      log.push(sql);
      if (sql === "alter table big add column c int") throw Object.assign(new Error(message), { code });
    },
    query: async <R>(sql: string) => {
      log.push(sql);
      return [] as R[];
    },
  };
  await assert.rejects(
    migrate(fake, [parseMigration("0001_slow.sql", "alter table big add column c int")], { env: {} }),
    isMigrationError(pattern),
  );
  const at = log.indexOf("alter table big add column c int");
  assert.match(log[at - 1] ?? "", /^begin; set local lock_timeout = 5000; set local statement_timeout = 900000$/);
  assert.deepEqual(log.slice(at + 1), ["rollback", "select pg_advisory_unlock($1, $2)"]);
  assert.ok(!log.some((s) => s.startsWith("insert into")));
}
ok(
  "a lock timeout, a statement timeout, or a deadlock is reported with what to do, after a rollback, without recording the file, and the lock is released",
);

/* ---------- on a database ---------- */
const db = await openTestDb();
console.log(`# engine: ${db.label}`);
const session: MigrationSession = {
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, params: readonly unknown[] = []) => (await db.query(sql, [...params])).rows as R[],
};
const one = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as R;
const exists = async (rel: string) => (await one<{ e: boolean }>("select to_regclass($1) is not null as e", [rel])).e;
const settings = () =>
  one<{ lock: string; stmt: string }>("select current_setting('lock_timeout') as lock, current_setting('statement_timeout') as stmt");
const advisoryLocks = async () => (await one<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory'")).n;

await assert.rejects(
  migrate(session, [parseMigration("0001_never.sql", "create table never_run (id int)")], { env: { ENID_MIGRATE_LOCK_TIMEOUT: "5 s" } }),
  isMigrationError(/ENID_MIGRATE_LOCK_TIMEOUT is "5 s"/),
);
assert.equal(await exists("enid.schema_migrations"), false);
assert.equal(await exists("public.never_run"), false);
assert.equal(await advisoryLocks(), 0);
ok("a bad timeout is refused before the runner takes its lock or touches the database");

const applied: Migration[] = [];
const next = (name: string, sql: string) => parseMigration(`${String(applied.length + 1).padStart(4, "0")}_${name}.sql`, sql);
const probe = (table: string) =>
  `create table ${table} as select current_setting('lock_timeout') as lock, current_setting('statement_timeout') as stmt;`;
const seen = (table: string) => one<{ lock: string; stmt: string }>(`select lock, stmt from ${table}`);

const before = await settings();
let m = next("probe_defaults", probe("probe_defaults"));
assert.deepEqual((await migrate(session, [...applied, m], { env: {} })).applied, [m.file]);
applied.push(m);
assert.deepEqual(await seen("probe_defaults"), { lock: "5s", stmt: "15min" });
assert.deepEqual(await settings(), before);
ok("inside the migration's transaction lock_timeout is 5s and statement_timeout 15min; afterwards the session's own values are back");

m = next("probe_env", probe("probe_env"));
await migrate(session, [...applied, m], { env: { ENID_MIGRATE_LOCK_TIMEOUT: "30s", ENID_MIGRATE_STATEMENT_TIMEOUT: "1h" } });
applied.push(m);
assert.deepEqual(await seen("probe_env"), { lock: "30s", stmt: "1h" });
m = next("probe_options", probe("probe_options"));
await migrate(session, [...applied, m], { lockTimeout: 1500, statementTimeout: "0", env: { ENID_MIGRATE_LOCK_TIMEOUT: "30s" } });
applied.push(m);
assert.deepEqual(await seen("probe_options"), { lock: "1500ms", stmt: "0" });
ok("the environment and the options reach the migration's transaction");

await db.exec("set lock_timeout = '7s'; set statement_timeout = '3min'");
m = next("probe_session", probe("probe_session"));
await migrate(session, [...applied, m], { env: {} });
applied.push(m);
assert.deepEqual(await seen("probe_session"), { lock: "5s", stmt: "15min" });
assert.deepEqual(await settings(), { lock: "7s", stmt: "3min" });
await db.exec("reset lock_timeout; reset statement_timeout");
ok(
  "a session's own settings are overridden only inside the transaction (SET LOCAL), never replaced: nothing leaks into a pooled connection",
);

/* ---------- a conflicting lock in another session (real PostgreSQL only) ---------- */
if (db.engine === "postgres") {
  const ledger = async () => (await one<{ n: number }>("select count(*)::int as n from enid.schema_migrations")).n;
  m = next("contended", "create table contended (id int); insert into contended values (1);");
  await migrate(session, [...applied, m], { env: {} });
  applied.push(m);

  const other = new pg.Client(db.adminConfig);
  await other.connect();
  try {
    // A long transaction that has read the table: it holds ACCESS SHARE until it ends.
    await other.query("begin; select * from contended;");
    const blocked = next("blocked", "create table partial_probe (id int); alter table contended add column extra int;");
    const rows = await ledger();
    const started = Date.now();
    await assert.rejects(
      migrate(session, [...applied, blocked], { lockTimeout: "300ms", env: {} }),
      isMigrationError(
        /^migrations\/\d{4}_blocked\.sql was cancelled and rolled back: canceling statement due to lock timeout\. It was not recorded and changed nothing\. It waited longer than lock_timeout \(300ms\)/,
      ),
    );
    const waited = Date.now() - started;
    assert.ok(waited < 5000, `the migration gave up after ${waited}ms; it should give up soon after 300ms`);
    assert.equal(await exists("public.partial_probe"), false, "the statement before the blocked one was rolled back");
    assert.equal(
      (
        await one<{ n: number }>(
          "select count(*)::int as n from information_schema.columns where table_name = 'contended' and column_name = 'extra'",
        )
      ).n,
      0,
    );
    assert.equal(await ledger(), rows, "nothing was recorded");
    assert.equal(await advisoryLocks(), 0, "the runner's advisory lock was released");
    assert.deepEqual(await settings(), before, "the timeouts did not leak into the session");
    // The table is still readable and writable by others: the migration no longer holds a place in its lock queue.
    await db.query("insert into contended values (2)");
    ok("a migration that waits on another session's lock fails fast with the clear error, and leaves no partial state");

    await other.query("commit");
    assert.deepEqual((await migrate(session, [...applied, blocked], { env: {} })).applied, [blocked.file]);
    applied.push(blocked);
    assert.equal(await exists("public.partial_probe"), true);
    ok("run again once the other transaction ends, the same migration applies");
  } finally {
    await other.end();
  }

  // enid-postgres setup applies migrations through migrateDatabase, which reads the variables.
  m = next("probe_setup_path", probe("probe_setup_path"));
  process.env.ENID_MIGRATE_LOCK_TIMEOUT = "42s";
  process.env.ENID_MIGRATE_STATEMENT_TIMEOUT = "2h";
  try {
    assert.deepEqual((await migrateDatabase(db.adminConfig, [...applied, m])).applied, [m.file]);
  } finally {
    delete process.env.ENID_MIGRATE_LOCK_TIMEOUT;
    delete process.env.ENID_MIGRATE_STATEMENT_TIMEOUT;
  }
  applied.push(m);
  assert.deepEqual(await seen("probe_setup_path"), { lock: "42s", stmt: "2h" });
  ok("migrateDatabase, the path enid-postgres setup takes, uses ENID_MIGRATE_LOCK_TIMEOUT and ENID_MIGRATE_STATEMENT_TIMEOUT");

  // Audit 4: migrateDatabase takes the runner's options too, and they win over the variables.
  m = next("probe_setup_options", probe("probe_setup_options"));
  process.env.ENID_MIGRATE_LOCK_TIMEOUT = "42s";
  try {
    assert.deepEqual((await migrateDatabase(db.adminConfig, [...applied, m], { lockTimeout: "7s", statementTimeout: 90_000 })).applied, [
      m.file,
    ]);
  } finally {
    delete process.env.ENID_MIGRATE_LOCK_TIMEOUT;
  }
  applied.push(m);
  assert.deepEqual(await seen("probe_setup_options"), { lock: "7s", stmt: "90s" });
  await assert.rejects(
    migrateDatabase({ ...db.adminConfig, port: 1 }, [...applied], { statementTimeout: "soon" }),
    isMigrationError(/^The statementTimeout option is "soon"/),
    "a bad option is refused before any connection",
  );
  ok("migrateDatabase takes lockTimeout and statementTimeout as options, over the variables, and refuses a bad one before connecting");

  const slow = next("slow", "create table slow_probe (id int); select pg_sleep(2);");
  await assert.rejects(
    migrate(session, [...applied, slow], { statementTimeout: "200ms", env: {} }),
    isMigrationError(
      /^migrations\/\d{4}_slow\.sql was cancelled and rolled back: canceling statement due to statement timeout\..*statement_timeout \(200ms\)/s,
    ),
  );
  assert.equal(await exists("public.slow_probe"), false);
  assert.equal(await advisoryLocks(), 0);
  ok("a statement that runs past statement_timeout is cancelled, rolled back, and reported");
}

console.log(`\n${passed} checks passed`);
await db.close();
