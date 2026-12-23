/**
 * Migrations 0029 and 0030 (R1-2; threats T-07, T-19, T-63): connected agents, as the application
 * role. A connection belongs to one organization and one person, lives at most 90 days, holds only
 * what an agent may, and changes only by being revoked, once; a token is held to its connection; and
 * an audit entry by an agent names the person it acted for, from the connection, under the hash.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/agent-connections.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/agent-connections.test.ts  real PostgreSQL (see harness.mjs)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { checkTenancy, formatTenancyViolations, migrate, verifyAudit, type MigrationSession } from "../src/index";
import { loadMigrations } from "../src/migrate";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
console.log(`# engine: ${db.label}`);

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const session: MigrationSession = {
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, params: readonly unknown[] = []) => (await db.query(sql, [...params])).rows as R[],
};
const one = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as R;
const rows = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as R[];
const fails = async (sql: string, params: unknown[], pattern: RegExp) =>
  assert.rejects(db.query(sql, params), (e: Error) => {
    assert.match(e.message, pattern);
    return true;
  });
const asApp = (org: string) => db.exec(`set role enid_app; select set_config('enid.org_id', '${org}', false);`);
const asAdmin = () => db.exec(`reset role; select set_config('enid.org_id', '', false);`);
const reader = { query: async <R>(sql: string, params: readonly unknown[] = []) => ({ rows: await rows<R>(sql, [...params]) }) };
const verify = () => verifyAudit(reader as Parameters<typeof verifyAudit>[0]);

/* ---------- upgrade: a database at 0028 with entries of hash version 3 ---------- */
const all = loadMigrations();
const at = all.findIndex((m) => m.file === "0029_agent_connections.sql");
assert.ok(at > 0);
await migrate(session, all.slice(0, at));
const A = (await one<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const B = (await one<{ id: string }>(`insert into orgs (name) values ('Org B') returning id`)).id;
const project = async (org: string, slug: string) =>
  (await one<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, $2, $2) returning id`, [org, slug])).id;
const pA = await project(A, "site-a");
const pA2 = await project(A, "site-a2");
const pB = await project(B, "site-b");
const AUDIT = `insert into audit_log (org_id, project_id, actor_type, actor_id, action, decision) values ($1, $2, $3, $4, $5, 'allow')`;
await asApp(A);
await db.query(AUDIT, [A, pA, "user", "owner", "before.0029"]);
await asAdmin();
const LOCKED = ["orgs", "projects", "watches", "backend_operations", "change_sets", "operator_tokens", "audit_log"];
if (db.engine === "postgres") {
  // Beside a site's transaction that has written to one of these tables and goes on to each other
  // one: the migration holds nothing while it waits, so the site is never stopped or kept waiting.
  const file = all[at];
  assert.ok(file);
  const site = new pg.Client(db.adminConfig);
  const migrator = new pg.Client(db.adminConfig);
  await site.connect();
  await migrator.connect();
  const pid = (await migrator.query<{ pid: number }>(`select pg_backend_pid() as pid`)).rows[0]?.pid;
  for (const held of LOCKED) {
    await site.query(`begin; set local lock_timeout = '1s'; lock table ${held} in row exclusive mode`);
    await migrator.query(`begin`);
    const migrated: Promise<string> = migrator.query(file.sql).then(
      () => "applied",
      (e: unknown) => (e as Error).message,
    );
    const retrying = async () => (await rows(`select 1 from pg_stat_activity where pid = $1 and wait_event = 'PgSleep'`, [pid])).length;
    let seen = false;
    for (let i = 0; i < 200 && !seen; i++) {
      seen = (await retrying()) > 0;
      if (!seen) await new Promise((done) => setTimeout(done, 10));
    }
    assert.ok(seen, `the migration waits for ${held}`);
    for (const next of LOCKED) await site.query(`lock table ${next} in row exclusive mode`);
    await site.query(`commit`);
    assert.equal(await migrated, "applied", held);
    await migrator.query(`rollback`);
  }
  await site.end();
  await migrator.end();
  ok("0029 never holds one table while it waits for another, so it cannot deadlock with a running site");
}
await migrate(session, all);
assert.deepEqual(
  await rows(
    `select conname from pg_constraint where not convalidated and conrelid in
       ('audit_log'::regclass, 'change_sets'::regclass, 'watches'::regclass, 'operator_tokens'::regclass, 'backend_operations'::regclass)`,
  ),
  [],
  "0030 validated what 0029 added NOT VALID",
);
await asApp(A);
await db.query(AUDIT, [A, pA, "user", "owner", "after.0029"]);
await asAdmin();
assert.deepEqual(
  (await rows<{ v: number }>(`select hash_version::int as v from audit_log order by seq`)).map((r) => r.v),
  [3, 4],
);
assert.deepEqual((await verify()).problems, []);
ok("0029 and 0030 keep version 3 audit entries, which still verify, and write version 4 after them");

/* ---------- connections ---------- */
const report = await checkTenancy(session);
assert.deepEqual(report.violations, [], formatTenancyViolations(report.violations));
const CONNECT = `insert into agent_connections (org_id, project_id, actor_id, name, scopes, expires_at)
  values ($1, $2, $3, $4, $5, now() + $6::interval) returning id::text as id`;
const connect = async (org: string, p: string, person = "owner", scopes = "{graph.read,pages.write}", life = "1 day") =>
  (await one<{ id: string }>(CONNECT, [org, p, person, "Claude Code", scopes, life])).id;
await asApp(B);
const theirs = await connect(B, pB);
await asApp(A);
const mine = await connect(A, pA);
assert.deepEqual(await rows(`select id::text as id from agent_connections`), [{ id: mine }], "A reads only its own");
await fails(CONNECT, [B, pB, "owner", "x", "{graph.read}", "1 day"], /row-level security/);
await fails(CONNECT, [A, pB, "owner", "x", "{graph.read}", "1 day"], /foreign key|violates/);
for (const scope of ["publish", "rollback", "policy.manage", "agents.manage", "records.create", "backend.write", "sudo"])
  await fails(CONNECT, [A, pA, "owner", "x", `{graph.read,${scope}}`, "1 day"], /agent_connections_scopes_check/);
await fails(CONNECT, [A, pA, "owner", "x", "{}", "1 day"], /agent_connections_scopes_check/);
await fails(CONNECT, [A, pA, "owner", "x", "{graph.read}", "91 days"], /agent_connections_lifetime/);
await fails(CONNECT, [A, pA, "owner", "a\nb", "{graph.read}", "1 day"], /agent_connections_name_check/);
await fails(CONNECT, [A, pA, "owner", "", "{graph.read}", "1 day"], /agent_connections_name_check/);
ok("a connection belongs to one organization's project, lives at most 90 days, and holds only what an agent may");

/* ---------- tokens ---------- */
let n = 0;
const TOKEN = `insert into operator_tokens (org_id, project_id, actor_type, actor_id, token_hash, scopes, audience, expires_at, connection_id)
  values ($1, $2, 'user', $3, $4, $5, 'https://a.example', now() + interval '1 hour', $6) returning id::text as id`;
const tokenArgs = (org: string, p: string, person: string, scopes: string, connection: string) => [
  org,
  p,
  person,
  (++n).toString(16).padStart(64, "0"),
  scopes,
  connection,
];
const held = /must belong to a live connection of the same person/;
const token = (await one<{ id: string }>(TOKEN, tokenArgs(A, pA, "owner", "{graph.read}", mine))).id;
await fails(TOKEN, tokenArgs(A, pA, "editor", "{graph.read}", mine), held);
await fails(TOKEN, tokenArgs(A, pA2, "owner", "{graph.read}", mine), held);
await fails(TOKEN, tokenArgs(A, pA, "owner", "{graph.read,data.read}", mine), held);
await fails(TOKEN, tokenArgs(A, pA, "owner", "{graph.read}", theirs), held);
await fails(`update operator_tokens set connection_id = null, revoked_at = now() where id = $1`, [token], /permission denied/);
const ended = await connect(A, pA);
await db.query(`update agent_connections set revoked_at = now() where id = $1`, [ended]);
await fails(TOKEN, tokenArgs(A, pA, "owner", "{graph.read}", ended), held);
await fails(`update agent_connections set revoked_at = now() where id = $1`, [ended], /already revoked/);
await fails(`update agent_connections set scopes = '{data.read}' where id = $1`, [mine], /permission denied/);
await fails(`delete from agent_connections where id = $1`, [mine], /permission denied/);
await asAdmin();
await fails(`update agent_connections set scopes = '{data.read}' where id = $1`, [mine], /only by revocation/);
await fails(`update agent_connections set actor_id = 'editor', revoked_at = now() where id = $1`, [mine], /only by revocation/);
await fails(`delete from agent_connections where id = $1`, [mine], /append-only|not allowed|forbid|cannot/i);
// 90 days are 2160 hours in every time zone, also when the clocks change in between.
await db.exec(`set timezone = 'America/New_York'`);
const LASTING = `insert into agent_connections (org_id, project_id, actor_id, name, scopes, created_at, expires_at)
  values ($1, $2, 'owner', 'x', '{graph.read}', $3::timestamptz, $3::timestamptz + $4::interval)`;
for (const from of ["2026-01-15T00:00:00Z", "2026-09-15T00:00:00Z"]) {
  await db.query(LASTING, [A, pA, from, "2160 hours"]);
  await fails(LASTING, [A, pA, from, "2160 hours 1 second"], /agent_connections_lifetime/);
}
await db.exec(`reset timezone`);
await asApp(A);
ok("a token is held to its live connection: its person, its project, and its scopes; a connection only ever ends, once");

/* ---------- change sets ---------- */
await asAdmin();
const base = (
  await one<{ id: string }>(`insert into versions (org_id, project_id, manifest) values ($1, $2, '{}') returning id::text as id`, [A, pA])
).id;
await asApp(A);
const CHANGE = `insert into change_sets (org_id, project_id, base_version_id, actor_type, actor_id, actor_token_id, intent, ops, rung, risk_class, tainted)
  values ($1, $2, $3, $4, $5, $6, 'x', '[]', 0, 'content', $7)`;
await db.query(CHANGE, [A, pA, base, "delegate", mine, token, true]);
await fails(CHANGE, [A, pA, base, "delegate", mine, token, false], /change_sets_delegate_tainted/);
await fails(CHANGE, [A, pA, base, "agent", "a", token, false], /change_sets_token_actor/);
ok("a change set by a connected agent is stored only as untrusted content");

/* ---------- the audit log ---------- */
await db.query(AUDIT, [A, pA, "delegate", mine, "change.propose"]);
await db.query(
  `insert into audit_log (org_id, project_id, actor_type, actor_id, action, decision, acting_for) values ($1, $2, 'delegate', $3, 'lied', 'allow', 'user:someone.else')`,
  [A, pA, mine],
);
await db.query(
  `insert into audit_log (org_id, project_id, actor_type, actor_id, action, decision, acting_for) values ($1, $2, 'user', 'editor', 'lied.too', 'allow', 'user:owner')`,
  [A, pA],
);
assert.deepEqual(
  await rows(`select action, acting_for from audit_log where action in ('change.propose', 'lied', 'lied.too') order by seq`),
  [
    { action: "change.propose", acting_for: "user:owner" },
    { action: "lied", acting_for: "user:owner" },
    { action: "lied.too", acting_for: null },
  ],
);
for (const [p, id] of [
  [pA, randomUUID()],
  [pA, theirs],
  [pA2, mine],
  [pA, "not-a-uuid"],
])
  await fails(AUDIT, [A, p, "delegate", id, "x"], /audit_log_acting_for_delegate/);
await asAdmin();
assert.deepEqual((await verify()).problems, []);
ok("an audit entry names the person from the connection, whatever the writer says, and refuses an agent nobody connected");

/** Runs `sql` as the table owner with the append-only guard off, verifies, then rolls it all back. */
const tampered = async (sql: string) => {
  await db.exec(`begin; alter table audit_log disable trigger audit_log_immutable;`);
  try {
    await db.exec(sql);
    return (await verify()).problems.map((p) => p.problem).join("\n");
  } finally {
    await db.exec("rollback");
  }
};
assert.match(
  await tampered(`update audit_log set acting_for = 'user:editor' where action = 'change.propose'`),
  /hash does not match its fields/,
);
assert.match(await tampered(`update audit_log set reason = 'edited' where action = 'before.0029'`), /hash does not match its fields/);
await assert.rejects(tampered(`update audit_log set acting_for = null where action = 'change.propose'`), /audit_log_acting_for_delegate/);
const attached = `update audit_log set actor_type = 'delegate', acting_for = 'user:owner' where action = 'before.0029'`;
await assert.rejects(tampered(attached), /audit_log_acting_for_versioned/);
assert.match(
  await tampered(`alter table audit_log drop constraint audit_log_acting_for_versioned; ${attached}`),
  /has an acting_for, but hash version 3 does not cover it/,
);
ok("changing who an agent acted for, or attaching a person to an older entry, is refused or detected");

await db.close();
console.log(`\n${passed} tests passed`);
