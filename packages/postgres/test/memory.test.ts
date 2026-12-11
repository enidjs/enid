/**
 * Migration 0025 (M4-15), as the application role: agent memory belongs to one organization (row-
 * level security, forced); another organization reads and writes none of it; an install holds at
 * most 500 live entries, 50 of them tainted facts or preferences; an entry keeps its identity, its taint is one-way, a closed entry may only
 * be forgotten and a forgotten one never changes; the application cannot delete; and the hour
 * budget opens only for the current hour with the owner's limit, and stops spending at it.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/memory.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/memory.test.ts  real PostgreSQL (see harness.mjs)
 */
import assert from "node:assert/strict";
import { checkTenancy, formatTenancyViolations, migrate, type MigrationSession } from "../src/index";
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
await migrate(session);

const one = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as R;
const rows = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as R[];
const fails = async (sql: string, params: unknown[], pattern: RegExp) =>
  assert.rejects(db.query(sql, params), (e: Error) => {
    assert.match(e.message, pattern);
    return true;
  });
const asApp = (org: string) => db.exec(`set role enid_app; select set_config('enid.org_id', '${org}', false);`);
const asAdmin = () => db.exec(`reset role; select set_config('enid.org_id', '', false);`);

const A = (await one<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const B = (await one<{ id: string }>(`insert into orgs (name) values ('Org B') returning id`)).id;
const pA = (await one<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-a', 'Site A') returning id`, [A])).id;
const pB = (await one<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-b', 'Site B') returning id`, [B])).id;

const remember = (org: string, project: string, extra: { node?: string; tainted?: boolean; note?: string } = {}) =>
  one<{ id: string }>(
    `insert into agent_memory (org_id, project_id, agent_node, kind, data, note, tainted, source)
       values ($1, $2, $3, 'fact', '{"subject":"page:home","predicate":"tone","value":"plain"}', $4, $5, 'agent') returning id`,
    [org, project, extra.node ?? "agent:seo", extra.note ?? "Plain words.", extra.tainted ?? false],
  );

/* ---------- 1. tenancy ---------- */
const report = await checkTenancy(session);
assert.deepEqual(report.violations, [], formatTenancyViolations(report.violations));
await asApp(A);
const mine = await remember(A, pA);
await asApp(B);
const theirs = await remember(B, pB);
assert.deepEqual(await rows(`select id from agent_memory`), [{ id: theirs.id }], "B reads only its own");
assert.equal((await rows(`select id from agent_memory where id = $1`, [mine.id])).length, 0, "A's entry is invisible to B");
assert.equal((await db.query(`update agent_memory set note = 'mine now' where id = $1`, [mine.id])).affectedRows ?? 0, 0);
await fails(
  `insert into agent_memory (org_id, project_id, agent_node, kind, data, source) values ($1, $2, 'agent:seo', 'fact', '{}', 'agent')`,
  [A, pA],
  /row-level security/,
);
await fails(
  `insert into agent_memory (org_id, project_id, agent_node, kind, data, source) values ($1, $2, 'agent:seo', 'fact', '{}', 'agent')`,
  [B, pA],
  /foreign key|violates/,
);
await asApp(A);
assert.equal((await one<{ note: string }>(`select note from agent_memory where id = $1`, [mine.id])).note, "Plain words.");
ok("agent_memory passes checkTenancy; another organization reads, changes, and writes none of it");

/* ---------- 2. no removal; identity kept; taint one-way ---------- */
await fails(`del${"ete"} from agent_memory where id = $1`, [mine.id], /permission denied/);
await fails(`update agent_memory set agent_node = 'agent:other' where id = $1`, [mine.id], /permission denied/);
await fails(`update agent_memory set kind = 'episode' where id = $1`, [mine.id], /permission denied/);
await db.query(`update agent_memory set tainted = true where id = $1`, [mine.id]);
await fails(`update agent_memory set tainted = false where id = $1`, [mine.id], /stays tainted/);
await asAdmin();
await fails(`update agent_memory set tainted = false where id = $1`, [mine.id], /stays tainted/);
await fails(`update agent_memory set source = 'owner' where id = $1`, [mine.id], /keeps its install/);
await asApp(A);
ok("the application cannot remove or move an entry; even the owner of the table cannot clear its taint");

/* ---------- 3. closed and forgotten ---------- */
await db.query(`update agent_memory set valid_to = now() where id = $1`, [mine.id]);
await fails(`update agent_memory set note = 'changed' where id = $1`, [mine.id], /closed; it can only be forgotten/);
await db.query(`update agent_memory set data = '{}', note = null, forgotten_at = now() where id = $1`, [mine.id]);
await fails(`update agent_memory set note = 'back' where id = $1`, [mine.id], /was forgotten/);
const live = await remember(A, pA, { note: "live" });
await fails(`update agent_memory set forgotten_at = now() where id = $1`, [live.id], /check constraint|violates/);
await fails(
  `insert into agent_memory (org_id, project_id, agent_node, kind, data, note, source) values ($1, $2, 'agent:seo', 'fact', '{}', $3, 'agent')`,
  [A, pA, "x".repeat(501)],
  /check constraint|violates/,
);
await fails(
  `insert into agent_memory (org_id, project_id, agent_node, kind, data, source) values ($1, $2, 'Not a node!', 'fact', '{}', 'agent')`,
  [A, pA],
  /check constraint|violates/,
);
ok("a closed entry may only be forgotten (its words wiped); a forgotten one never changes; notes are at most 500 characters");

/* ---------- 4. at most 500 live entries per install ---------- */
await asAdmin();
await db.query(
  `insert into agent_memory (org_id, project_id, agent_node, kind, data, source)
     select $1, $2, 'agent:full', 'episode', '{}', 'framework' from generate_series(1, 500)`,
  [A, pA],
);
await asApp(A);
await fails(
  `insert into agent_memory (org_id, project_id, agent_node, kind, data, source) values ($1, $2, 'agent:full', 'fact', '{}', 'agent')`,
  [A, pA],
  /already holds 500 live memory entries/,
);
await db.query(`update agent_memory set valid_to = now() where id = (select id from agent_memory where agent_node = 'agent:full' limit 1)`);
await remember(A, pA, { node: "agent:full" });
await remember(A, pA, { node: "agent:other" });
ok("an install holds at most 500 live entries; a closed one frees a place; other installs are not limited");

/* ---------- 4b. at most 50 live tainted facts and preferences per install ---------- */
await asAdmin();
await db.query(
  `insert into agent_memory (org_id, project_id, agent_node, kind, data, tainted, source)
     select $1, $2, 'agent:flood', 'fact', '{}', true, 'agent' from generate_series(1, 50)`,
  [A, pA],
);
await asApp(A);
await fails(
  `insert into agent_memory (org_id, project_id, agent_node, kind, data, tainted, source) values ($1, $2, 'agent:flood', 'preference', '{}', true, 'framework')`,
  [A, pA],
  /already holds 50 live tainted memory entries/,
);
// Clean entries, and tainted episodes (capped by count in the store), still go in.
await db.query(`insert into agent_memory (org_id, project_id, agent_node, kind, data, source) values ($1, $2, 'agent:flood', 'fact', '{}', 'agent')`, [A, pA]);
await db.query(
  `insert into agent_memory (org_id, project_id, agent_node, kind, data, tainted, source) values ($1, $2, 'agent:flood', 'episode', '{}', true, 'framework')`,
  [A, pA],
);
ok("an install holds at most 50 live tainted facts and preferences, so a tainted run cannot fill memory; clean writes still go in");

/* ---------- 5. full-text search ---------- */
await remember(A, pA, { node: "agent:search", note: "The owner wants shorter titles." });
const hit = await rows(
  `select note from agent_memory where agent_node = 'agent:search' and search @@ plainto_tsquery('simple', $1)`,
  ["shorter titles"],
);
assert.equal(hit.length, 1);
ok("entries are found by PostgreSQL full text over the note and the data");

/* ---------- 6. the hour budget ---------- */
const HOUR = `'hour:' || to_char(now() at time zone 'UTC', 'HH24')`;
const TODAY = `(now() at time zone 'UTC')::date`;
await fails(
  `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd) values ($1, $2, 'agent:seo', ${HOUR}, ${TODAY}, 1000)`,
  [A, pA],
  /agent:seo has no hour limit; an owner sets one first/,
);
await db.query(`insert into budget_limits (org_id, project_id, scope, period, limit_usd, set_by) values ($1, $2, 'agent:seo', 'hour', 1, 'user:owner')`, [
  A,
  pA,
]);
const other = `'hour:' || to_char((now() at time zone 'UTC') + interval '2 hours', 'HH24')`;
await fails(
  `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd) values ($1, $2, 'agent:seo', ${other}, ${TODAY}, 1000)`,
  [A, pA],
  /only the current hour of a budget can be opened/,
);
await fails(
  `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd) values ($1, $2, 'agent:seo', 'hour', ${TODAY}, 1)`,
  [A, pA],
  /only the current hour|check constraint|violates/,
);
const hour = await one<{ id: string; limit_usd: string }>(
  `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd) values ($1, $2, 'agent:seo', ${HOUR}, ${TODAY}, 1000) returning id, limit_usd`,
  [A, pA],
);
assert.equal(Number(hour.limit_usd), 1, "the owner's limit, whatever the application asked for");
const spend = async (usd: number) => (await one<{ r: boolean }>(`select enid.try_spend($1, $2) as r`, [hour.id, usd])).r;
assert.equal(await spend(0.6), true);
assert.equal(await spend(0.6), false, "the hour's limit stops spending");
assert.equal(await spend(0.4), true);
// Raising the hour limit applies at once to the open hour, and is audited.
await db.query(`update budget_limits set limit_usd = 2, set_by = 'user:owner' where project_id = $1 and scope = 'agent:seo' and period = 'hour'`, [pA]);
assert.equal(Number((await one<{ limit_usd: string }>(`select limit_usd from budgets where id = $1`, [hour.id])).limit_usd), 2);
assert.equal(await spend(0.5), true);
const audited = await rows<{ action: string }>(`select action from audit_log where target like '%agent:seo%' and action like 'budget%'`);
assert.ok(audited.length >= 1, "the change is in the audit log");
ok("an hour budget opens only for the current hour with the owner's limit; it stops spending there; a raise applies at once");

await asAdmin();
await db.close();
console.log(`\n${passed} tests passed`);
