/**
 * Migration 0008 (BUILD_PLAN M3-10; invariant I5; threat T-16), as the application role:
 * periods open only with the owner's limit, every limit change is audited and applies at once,
 * the trigger function cannot be called, and task runs move only forward.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/budgets.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/budgets.test.ts  real PostgreSQL (see harness.mjs)
 */
import assert from "node:assert/strict";
import { migrate, verifyAudit, type MigrationSession } from "../src/index";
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
const B = (await one<{ id: string }>(`insert into orgs (name) values ('Org B') returning id`)).id;
const pA = (await one<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-a', 'Site A') returning id`, [A])).id;
const pB = (await one<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-b', 'Site B') returning id`, [B])).id;
const TODAY = `(now() at time zone 'UTC')::date`;
const MONTH = `date_trunc('month', now() at time zone 'UTC')::date`;
const setLimit = (scope: string, period: string, limit: number, by = "user:owner-1") =>
  db.query(
    `insert into budget_limits (org_id, project_id, scope, period, limit_usd, set_by) values ($1, $2, $3, $4, $5, $6)
     on conflict (project_id, scope, period) do update set limit_usd = excluded.limit_usd, set_by = excluded.set_by, set_at = now()`,
    [A, pA, scope, period, limit, by],
  );
const spend = async (id: string, usd: number) => (await one<{ r: boolean }>(`select enid.try_spend($1, $2) as r`, [id, usd])).r;

/* ---------- opening a period ---------- */
await asApp(A);
await fails(
  `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd) values ($1, $2, 'project', 'day', ${TODAY}, 1000)`,
  [A, pA],
  /project has no day limit; an owner sets one first/,
);
ok("the application cannot open a budget period for a scope with no limit");

await setLimit("project", "day", 2);
await setLimit("project", "month", 10);
const day = await one<{ id: string; l: number; s: number }>(
  `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd) values ($1, $2, 'project', 'day', ${TODAY}, 1000)
   returning id, limit_usd::float as l, spent_usd::float as s`,
  [A, pA],
);
assert.deepEqual([day.l, day.s], [2, 0], "the limit written is the owner's, not the one in the insert");
const month = await one<{ l: number; s: number }>(
  `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd, spent_usd) values ($1, $2, 'project', 'month', ${MONTH}, 1000, 0)
   returning limit_usd::float as l, spent_usd::float as s`,
  [A, pA],
);
assert.deepEqual([month.l, month.s], [10, 0]);
await fails(
  `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd) values ($1, $2, 'project', 'day', ${TODAY} - 1, 2)`,
  [A, pA],
  /only the current day of a budget can be opened/,
);
ok("a period opens only for the current day or month, with the owner's limit and nothing spent");

/* ---------- changing a limit ---------- */
assert.equal(await spend(day.id, 1.5), true);
assert.equal(await spend(day.id, 1), false, "the cap of 2 holds");
await setLimit("project", "day", 5, "user:owner-2");
assert.equal(await spend(day.id, 1), true, "a raised limit applies to the open period at once");
await setLimit("project", "day", 0.5);
const lowered = await one<{ l: number; s: number }>(`select limit_usd::float as l, spent_usd::float as s from budgets where id = $1`, [
  day.id,
]);
assert.deepEqual(lowered, { l: 2.5, s: 2.5 }, "a lowered limit stops spending now, never below what is spent");
assert.equal(await spend(day.id, 0.01), false);
await fails(`update budgets set limit_usd = 1000 where id = $1`, [day.id], /permission denied/);
ok("limit changes apply to the open period at once; the application still cannot write a budget's limit itself");

const audit = (await db.query(`select actor_id, target from audit_log where project_id = $1 and action = 'budget.set' order by seq`, [pA]))
  .rows as { actor_id: string; target: string }[];
assert.deepEqual(
  audit.map((a) => [a.actor_id, a.target]),
  [
    ["owner-1", "project day 2.000000"],
    ["owner-1", "project month 10.000000"],
    ["owner-2", "project day 5.000000"],
    ["owner-1", "project day 0.500000"],
  ],
);
const chain = await verifyAudit({
  orgId: A,
  query: async (sql, params) => ({ rows: (await db.query(sql, [...(params ?? [])])).rows as never[] }),
});
assert.equal(chain.ok, true, "the audit chain still verifies");
ok("every limit change is in the hash-chained audit log, with who set it");

const bad: [string, unknown[], RegExp][] = [
  [
    `insert into budget_limits (org_id, project_id, scope, period, limit_usd, set_by) values ($1, $2, 'project', 'run', 1, 'agent:x')`,
    [A, pA],
    /check constraint/,
  ],
  [
    `insert into budget_limits (org_id, project_id, scope, period, limit_usd, set_by) values ($1, $2, 'evil scope', 'day', 1, 'user:x')`,
    [A, pA],
    /check constraint/,
  ],
  [
    `insert into budget_limits (org_id, project_id, scope, period, limit_usd, set_by) values ($1, $2, 'project', 'week', 1, 'user:x')`,
    [A, pA],
    /check constraint/,
  ],
  [
    `insert into budget_limits (org_id, project_id, scope, period, limit_usd, set_by) values ($1, $2, 'project', 'run', -1, 'user:x')`,
    [A, pA],
    /check constraint/,
  ],
  [
    `insert into budget_limits (org_id, project_id, scope, period, limit_usd, set_by) values ($1, $2, 'project', 'run', 1, 'user:x')`,
    [B, pB],
    /row-level security/,
  ],
  [`delete from budget_limits`, [], /permission denied/],
  [`update budget_limits set scope = 'agent:x' where project_id = $1`, [pA], /permission denied/],
  [`select enid.budget_limit_changed()`, [], /permission denied|trigger functions can only be called as triggers/],
];
for (const [sql, params, pattern] of bad) await fails(sql, params, pattern);
ok("limits are set by a named person, for a valid scope and period, in this tenant only; never deleted; the trigger cannot be called");

await asApp(B);
assert.equal((await one<{ n: number }>(`select count(*)::int as n from budget_limits`)).n, 0);
await fails(
  `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd) values ($1, $2, 'project', 'day', ${TODAY}, 1)`,
  [A, pA],
  /row-level security/,
);
ok("another tenant sees no limits and cannot open this project's budgets");

/* ---------- task runs ---------- */
await asApp(A);
let minute = 0;
const run = async (status: string) =>
  (
    await one<{ id: string }>(
      `insert into task_runs (org_id, project_id, task, slot, status, estimate_usd)
       values ($1, $2, 'report', date_trunc('minute', now()) - $3 * interval '1 minute', $4, 4) returning id`,
      [A, pA, ++minute, status],
    )
  ).id;
const waiting = await run("waiting_approval");
await fails(`update task_runs set status = 'running' where id = $1`, [waiting], /cannot go from waiting_approval to running/);
await fails(
  `update task_runs set status = 'succeeded', finished_at = now() where id = $1`,
  [waiting],
  /cannot go from waiting_approval to succeeded/,
);
await db.query(`update task_runs set status = 'approved', decided_by = 'user:owner-1', decided_at = now() where id = $1`, [waiting]);
await db.query(`update task_runs set status = 'running' where id = $1`, [waiting]);
await db.query(`update task_runs set cost_usd = 1.25 where id = $1`, [waiting]);
await fails(`update task_runs set cost_usd = 1 where id = $1`, [waiting], /cost only grows/);
await db.query(`update task_runs set status = 'budget_stopped', finished_at = now(), error = 'budget' where id = $1`, [waiting]);
await fails(`update task_runs set status = 'succeeded' where id = $1`, [waiting], /has finished \(budget_stopped\)/);
await fails(`update task_runs set estimate_usd = 0 where id = $1`, [waiting], /permission denied/);
await fails(`update task_runs set status = 'budget_stopped' where id = $1`, [await run("running")], /task_runs_finished/);
const cancelled = await run("waiting_approval");
await db.query(
  `update task_runs set status = 'cancelled', finished_at = now(), decided_by = 'user:owner-1', decided_at = now() where id = $1`,
  [cancelled],
);
ok("task runs move only forward: waiting, approved, running, then one end; the cost only grows; the estimate is fixed");

await asAdmin();
console.log(`\n${passed} checks passed`);
await db.close();
