/**
 * Migration 0016 (BUILD_PLAN M4-2; threats T-08, T-09), as the application role: change sets and
 * node revisions carry a taint mark that defaults to false; on change sets and runs the mark is
 * one-way; runs hold an agent node, a whole lease, the new end statuses, and a checkpoint of at
 * most 1 MiB; the schema still passes checkTenancy.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/taint.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/taint.test.ts  real PostgreSQL (see harness.mjs)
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
const fails = async (sql: string, params: unknown[], pattern: RegExp) =>
  assert.rejects(db.query(sql, params), (e: Error) => {
    assert.match(e.message, pattern);
    return true;
  });
const asApp = (org: string) => db.exec(`set role enid_app; select set_config('enid.org_id', '${org}', false);`);
const asAdmin = () => db.exec(`reset role; select set_config('enid.org_id', '', false);`);

const A = (await one<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const pA = (await one<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-a', 'Site A') returning id`, [A])).id;

await asApp(A);
const v0 = (await one<{ id: string }>(`insert into versions (org_id, project_id, manifest) values ($1, $2, '{}') returning id`, [A, pA]))
  .id;
const changeSet = async () =>
  await one<{ id: string; tainted: boolean }>(
    `insert into change_sets (org_id, project_id, base_version_id, actor_type, actor_id, intent, ops, rung, risk_class)
       values ($1, $2, $3, 'agent', 'core.copy', 'x', '[]', 0, 'content') returning id, tainted`,
    [A, pA, v0],
  );

/* ---------- 1. the marks default to false ---------- */
const cs = await changeSet();
assert.equal(cs.tainted, false);
const rev = await one<{ tainted: boolean }>(
  `insert into node_revs (org_id, project_id, node_id, type, data) values ($1, $2, 'home', 'page', '{}') returning tainted`,
  [A, pA],
);
assert.equal(rev.tainted, false);
const marked = await one<{ tainted: boolean }>(
  `insert into node_revs (org_id, project_id, node_id, type, data, tainted) values ($1, $2, 'faq', 'page', '{}', true) returning tainted`,
  [A, pA],
);
assert.equal(marked.tainted, true, "a published tainted change writes its revisions marked");
await fails(`update node_revs set tainted = false where node_id = 'faq'`, [], /permission denied/);
await asAdmin();
await fails(`update node_revs set tainted = false where node_id = 'faq'`, [], /append-only/);
await asApp(A);
ok("change_sets.tainted and node_revs.tainted default to false; a revision's mark never changes");

/* ---------- 2. one-way on change sets and runs ---------- */
await db.query(`update change_sets set tainted = true where id = $1`, [cs.id]);
await db.query(`update change_sets set tainted = true, status = 'awaiting_approval' where id = $1`, [cs.id]);
await fails(`update change_sets set tainted = false where id = $1`, [cs.id], /is tainted, and taint is never cleared/);
const clean = await changeSet();
await db.query(`update change_sets set status = 'approved' where id = $1`, [clean.id]);
assert.equal((await one<{ tainted: boolean }>(`select tainted from change_sets where id = $1`, [clean.id])).tainted, false);

const run = async (extra = "") =>
  await one<{ id: string; tainted: boolean }>(
    `insert into runs (org_id, project_id, agent_node, trigger, idempotency_key${extra ? ", checkpoint" : ""})
       values ($1, $2, 'agent:copy', '{"type":"manual"}', gen_random_uuid()::text${extra ? ", $3::jsonb" : ""}) returning id, tainted`,
    extra ? [A, pA, extra] : [A, pA],
  );
const r = await run();
assert.equal(r.tainted, false);
await db.query(`update runs set tainted = true where id = $1`, [r.id]);
await fails(`update runs set tainted = false where id = $1`, [r.id], /is tainted, and taint is never cleared/);
await fails(`update runs set tainted = false, status = 'succeeded' where id = $1`, [r.id], /never cleared/);
// Even the tables' owner cannot clear it.
await asAdmin();
await fails(`update runs set tainted = false where id = $1`, [r.id], /never cleared/);
await fails(`update change_sets set tainted = false where id = $1`, [cs.id], /never cleared/);
await asApp(A);
ok("taint is one-way on change sets and runs: true to false is refused, false to true is allowed, for every role");

/* ---------- 3. runs for the runner ---------- */
for (const status of ["stopped", "max_turns", "max_tool_calls", "max_seconds", "budget_stopped"]) {
  const x = await run();
  await db.query(`update runs set status = $2 where id = $1`, [x.id, status]);
}
await fails(`update runs set status = 'exploded' where id = $1`, [r.id], /runs_status_check/);
await fails(
  `insert into runs (org_id, project_id, trigger, idempotency_key) values ($1, $2, '{}', 'no-agent')`,
  [A, pA],
  /runs_names_its_agent/,
);
await fails(`update runs set lease_until = now() where id = $1`, [r.id], /runs_lease_whole/);
await db.query(`update runs set lease_holder = gen_random_uuid(), lease_until = now() + interval '1 minute' where id = $1`, [r.id]);
const big = JSON.stringify({ v: 1, blob: "x".repeat(1024 * 1024) });
await fails(
  `insert into runs (org_id, project_id, agent_node, trigger, idempotency_key, checkpoint) values ($1, $2, 'agent:copy', '{}', 'big', $3::jsonb)`,
  [A, pA, big],
  /runs_checkpoint_size/,
);
const fits = await run(JSON.stringify({ v: 1, blob: "x".repeat(1024 * 1024 - 100) }));
assert.ok(fits.id, "a checkpoint just under 1 MiB is kept");
await fails(`update runs set agent_node = 'not a node id!' where id = $1`, [r.id], /check/);
ok("runs name their agent node, hold a whole lease, end with the runner's statuses, and keep at most 1 MiB of checkpoint");

/* ---------- checkTenancy ---------- */
await asAdmin();
const report = await checkTenancy(session);
assert.deepEqual(report.violations, [], formatTenancyViolations(report.violations));
ok("checkTenancy is clean with 0016");

console.log(`\n${passed} checks passed`);
await db.close();
