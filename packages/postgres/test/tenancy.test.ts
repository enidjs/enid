/**
 * Cross-tenant catalog check (BUILD_PLAN M0-8, T-01, A0.2).
 * Run: tsx test/tenancy.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/tenancy.test.ts  real PostgreSQL (see harness.mjs)
 */
import assert from "node:assert/strict";
import { checkTenancy, formatTenancyViolations, migrate, TENANCY_EXEMPT, type CatalogSession } from "../src/index";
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
const one = async <R>(sql: string) => (await db.query(sql)).rows[0] as R;
await migrate(session);

/* ---------- the shipped schema passes ---------- */
const clean = await checkTenancy(session);
assert.deepEqual(clean.violations, [], formatTenancyViolations(clean.violations));
assert.equal(
  clean.tables.length,
  28,
  `expected the 20 tenant tables of 0001_core.sql, operator_tokens (0003), form_drafts (0005), blobs (0006), task_runs (0007), budget_limits (0008), action_metrics and monitor_runs (0009), and weekly_reports (0010), got ${clean.tables.join(", ")}`,
);
ok(`all ${clean.tables.length} tables have forced row-level security and an org_id policy; nothing else reaches enid_app`);

/* ---------- T-01: a cross-tenant write is refused on every table ---------- */
const A = (await one<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const B = (await one<{ id: string }>(`insert into orgs (name) values ('Org B') returning id`)).id;
await db.exec(`set role enid_app; select set_config('enid.org_id', '${A}', false);`);
try {
  for (const table of clean.tables) {
    const column = table === "public.orgs" ? "id" : "org_id";
    await assert.rejects(
      db.exec(`insert into ${table} (${column}) values ('${B}')`),
      (e: Error) => /row-level security|permission denied/.test(e.message),
      `${table}: inserting a row for another tenant must be refused by row-level security or privileges`,
    );
  }
} finally {
  await db.exec(`reset role; select set_config('enid.org_id', '', false);`);
}
ok(`as tenant A, inserting a row for tenant B is refused on all ${clean.tables.length} tables`);

/* ---------- A0.2: each way to add a leaky object is caught ---------- */
const POLICY = `using (org_id = enid.current_org()) with check (org_id = enid.current_org())`;
const good = (t: string) => `create table ${t} (org_id uuid not null);
  alter table ${t} enable row level security; alter table ${t} force row level security;
  create policy org_isolation on ${t} ${POLICY}; grant select, insert on ${t} to enid_app;`;

await db.exec(`
  create table public.t_no_rls (org_id uuid not null); grant select on public.t_no_rls to enid_app;
  create table public.t_not_forced (org_id uuid not null); alter table public.t_not_forced enable row level security;
    create policy org_isolation on public.t_not_forced ${POLICY};
  create table public.t_no_policy (org_id uuid not null);
    alter table public.t_no_policy enable row level security; alter table public.t_no_policy force row level security;
  ${good("public.t_wrong_policy").replace(`create policy org_isolation on public.t_wrong_policy ${POLICY}`, "create policy p on public.t_wrong_policy using (true) with check (true)")}
  ${good("public.t_extra_policy")} create policy peek on public.t_extra_policy for select using (true);
  create table public.t_no_org (id int);
    alter table public.t_no_org enable row level security; alter table public.t_no_org force row level security;
  ${good("public.t_deletable")} grant delete on public.t_deletable to enid_app;
  create view public.v_leak as select * from projects; grant select on public.v_leak to enid_app;
  create function public.f_leak() returns bigint language sql security definer as 'select count(*) from projects';
  grant select on enid.schema_migrations to enid_app;
  ${good("public.t_good")}
  ${good("public.t_restrictive")} create policy live_only on public.t_restrictive as restrictive for select using (true);
`);

const report = await checkTenancy(session, { ...TENANCY_EXEMPT, "public.gone": "test: a stale exemption" });
const problems = (object: string) =>
  report.violations
    .filter((v) => v.object === object)
    .map((v) => v.problem)
    .join(" | ");
const expected: [string, RegExp][] = [
  ["public.t_no_rls", /row-level security is off/],
  ["public.t_not_forced", /not forced, so the table owner bypasses it/],
  ["public.t_no_policy", /no permissive policy/],
  ["public.t_wrong_policy", /policy p is "for all using true with check true"/],
  ["public.t_extra_policy", /2 permissive policies \(org_isolation, peek\)/],
  ["public.t_no_org", /no org_id column/],
  ["public.t_deletable", /can DELETE or TRUNCATE/],
  ["public.v_leak", /view is readable by enid_app/],
  ["public.f_leak()", /SECURITY DEFINER/],
  ["enid.schema_migrations", /exempt from the tenant rules but enid_app has privileges/],
  ["public.gone", /no such table/],
];
for (const [object, pattern] of expected) {
  assert.match(problems(object), pattern, `${object} must be reported:\n${formatTenancyViolations(report.violations)}`);
}
assert.equal(problems("public.t_good"), "", "a correct table must not be reported");
assert.equal(problems("public.t_restrictive"), "", "a restrictive policy narrows access and must be allowed");
assert.ok(report.violations.every((v) => v.fix.length > 0));
ok(`A0.2 all ${expected.length} kinds of leak are reported; a correct table and a restrictive policy are not`);

// The fixes are instructions that work: applying them to t_no_rls makes it pass.
for (let round = 0; round < 3; round++) {
  const fixes = (await checkTenancy(session)).violations.filter((v) => v.object === "public.t_no_rls").map((v) => v.fix);
  if (fixes.length === 0) break;
  await db.exec(fixes.join("\n"));
}
assert.equal((await checkTenancy(session)).violations.filter((v) => v.object === "public.t_no_rls").length, 0);
ok("applying the suggested fixes makes a leaky table pass");

await db.exec(`
  drop table public.t_no_rls, public.t_not_forced, public.t_no_policy, public.t_wrong_policy, public.t_extra_policy,
             public.t_no_org, public.t_deletable, public.t_good, public.t_restrictive;
  drop view public.v_leak; drop function public.f_leak();
  revoke all on enid.schema_migrations from enid_app;
`);
assert.deepEqual((await checkTenancy(session)).violations, []);
ok("with the probes removed, the schema is clean again");

console.log(`\n${passed} checks passed`);
await db.close();
