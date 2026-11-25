/**
 * Front-door visits are kept 90 days (migration 0014, M3-14 follow-up): each new visit removes at
 * most 100 of its own organization's and project's visits older than 90 days. The application
 * role still cannot delete, and cannot call the function that does.
 * Run: tsx test/visits-retention.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/visits-retention.test.ts  real PostgreSQL (see harness.mjs)
 */
import assert from "node:assert/strict";
import { checkTenancy, formatTenancyViolations, migrate, type CatalogSession } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
console.log(`# engine: ${db.label}`);
let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const session: CatalogSession & { exec(sql: string): Promise<unknown> } = {
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, params: readonly unknown[] = []) => (await db.query(sql, [...params])).rows as R[],
};
const one = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as R;
await migrate(session);

const A = (await one<{ id: string }>(`insert into orgs (name) values ('A') returning id`)).id;
const B = (await one<{ id: string }>(`insert into orgs (name) values ('B') returning id`)).id;
const project = async (org: string, slug: string) =>
  (await one<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, $2, $2) returning id`, [org, slug])).id;
const a1 = await project(A, "a-one");
const a2 = await project(A, "a-two");
const b1 = await project(B, "b-one");

// Seed as the migration owner, with the trigger off: inserting old rows would otherwise prune them at once.
const seed = async (org: string, proj: string, n: number, daysAgo: number) =>
  db.exec(
    `insert into agent_visits (org_id, project_id, tier, caller, surface, at)
     select '${org}', '${proj}', 'anonymous', 'seed', 'ask', now() - interval '${daysAgo} days' - g * interval '1 second'
       from generate_series(1, ${n}) g`,
  );
await db.exec(`alter table agent_visits disable trigger agent_visits_retention`);
await seed(A, a1, 150, 100);
await seed(A, a1, 5, 89);
await seed(A, a2, 10, 100);
await seed(B, b1, 10, 100);
await db.exec(`alter table agent_visits enable trigger agent_visits_retention`);

const count = async (proj: string, older: boolean) =>
  (
    await one<{ n: number }>(
      `select count(*)::int as n from agent_visits where project_id = $1 and at ${older ? "<" : ">="} now() - interval '90 days'`,
      [proj],
    )
  ).n;
const asApp = async (org: string) => db.exec(`set role enid_app; select set_config('enid.org_id', '${org}', false);`);
const asOwner = async () => db.exec(`reset role; select set_config('enid.org_id', '', false);`);
const visit = async (org: string, proj: string) => {
  await asApp(org);
  await db.exec(
    `insert into agent_visits (org_id, project_id, tier, caller, surface) values ('${org}', '${proj}', 'anonymous', 'a', 'ask')`,
  );
  await asOwner();
};

try {
  await visit(A, a1);
  assert.equal(await count(a1, true), 50, "the first visit removes the 100 oldest");
  assert.equal(await count(a1, false), 6, "visits of the last 90 days stay, the new one included");
  await visit(A, a1);
  assert.equal(await count(a1, true), 0, "the next removes the rest");
  assert.equal(await count(a1, false), 7);
  assert.equal(await count(a2, true), 10, "another project's old visits wait for that project's next visit");
  assert.equal(await count(b1, true), 10, "another organization's are never touched");
  await visit(B, b1);
  assert.equal(await count(b1, true), 0);
  ok("each new visit removes up to 100 of its own project's visits older than 90 days, and nothing else");

  await asApp(A);
  await assert.rejects(db.exec(`delete from agent_visits`), /permission denied/);
  await assert.rejects(db.exec(`select enid.prune_old_visits()`), /permission denied|can only be called as triggers/);
  await asOwner();
  const callable = await one<{ x: boolean }>(`select has_function_privilege('enid_app', 'enid.prune_old_visits()', 'EXECUTE') as x`);
  assert.equal(callable.x, false);
  const report = await checkTenancy(session);
  assert.deepEqual(report.violations, [], formatTenancyViolations(report.violations));
  ok("the application role still cannot delete, cannot call the function, and the tenancy check is clean");
} finally {
  await asOwner().catch(() => undefined);
}
console.log(`\n${passed} checks passed`);
await db.close();
