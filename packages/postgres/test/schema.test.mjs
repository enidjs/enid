/**
 * Applies migrations/0001_core.sql to an embedded Postgres and checks the security invariants I1–I7.
 * Run: node test/schema.test.mjs                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres node test/schema.test.mjs  real PostgreSQL (see harness.mjs)
 */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
console.log(`# engine: ${db.label}`);
await db.exec(readFileSync(new URL("../migrations/0001_core.sql", import.meta.url), "utf8"));

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const fails = async (sql, pattern) => {
  let err;
  try {
    await db.exec(sql);
  } catch (e) {
    err = e;
  }
  assert.ok(err, `expected failure: ${sql}`);
  if (pattern) assert.match(String(err.message), pattern);
};
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const asApp = (org) => db.exec(`set role enid_app; select set_config('enid.org_id', '${org ?? ""}', false);`);
const asAdmin = () => db.exec(`reset role; select set_config('enid.org_id', '', false);`);

/* ---------- seed two tenants as the migration owner ---------- */
const A = (await one(`insert into orgs (name) values ('Org A') returning id`)).id;
const B = (await one(`insert into orgs (name) values ('Org B') returning id`)).id;
const pA = (await one(`insert into projects (org_id, slug, name) values ($1,'site-a','Site A') returning id`, [A])).id;
const pB = (await one(`insert into projects (org_id, slug, name) values ($1,'site-b','Site B') returning id`, [B])).id;
const v1 = (await one(`insert into versions (org_id, project_id, manifest) values ($1,$2,'{}') returning id`, [A, pA])).id;
const v2 = (await one(`insert into versions (org_id, project_id, parent_id, manifest) values ($1,$2,$3,'{}') returning id`, [A, pA, v1]))
  .id;
const vB = (await one(`insert into versions (org_id, project_id, manifest) values ($1,$2,'{}') returning id`, [B, pB])).id;
const envA = (await one(`insert into environments (org_id, project_id, name) values ($1,$2,'production') returning id`, [A, pA])).id;
const budget = (
  await one(
    `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd) values ($1,$2,'project','month','2026-11-01',5) returning id`,
    [A, pA],
  )
).id;

/* ---------- I1 tenant isolation ---------- */
await asApp(A);
assert.equal((await one(`select count(*)::int n from projects`)).n, 1);
assert.equal((await one(`select count(*)::int n from orgs`)).n, 1);
assert.equal((await one(`select count(*)::int n from versions where id = $1`, [vB])).n, 0);
ok("I1 tenant A sees only its own rows");

await fails(`insert into projects (org_id, slug, name) values ('${B}','evil','x')`, /row-level security/);
ok("I1 tenant A cannot insert a row for tenant B");

assert.equal((await db.query(`update projects set name = 'pwned' where id = $1`, [pB])).affectedRows, 0);
ok("I1 tenant A cannot update tenant B's project");

await asApp(null);
assert.equal((await one(`select count(*)::int n from projects`)).n, 0);
ok("I1 no tenant set means no rows");

await asApp(A);
await fails(`delete from records`, /permission denied/);
ok("I1 application role has no delete privilege");

/* ---------- I3 publish compare-and-swap ---------- */
assert.equal((await one(`select enid.publish($1,$2,null) as r`, [envA, v1])).r, true);
ok("I3 first publish succeeds");
assert.equal((await one(`select enid.publish($1,$2,null) as r`, [envA, v2])).r, false);
ok("I3 publish with a stale expected version is refused");
assert.equal((await one(`select enid.publish($1,$2,$3) as r`, [envA, v2, v1])).r, true);
ok("I3 publish with the correct expected version succeeds");
assert.equal((await one(`select enid.publish($1,$2,$3) as r`, [envA, v1, v2])).r, true);
ok("I3 rollback is the same pointer flip");
assert.equal((await one(`select enid.publish($1,$2,$3) as r`, [envA, vB, v1])).r, false);
ok("I3 a version from another project cannot be published");
await db.query(`update projects set frozen = true where id = $1`, [pA]);
assert.equal((await one(`select enid.publish($1,$2,$3) as r`, [envA, v2, v1])).r, false);
ok("I3 frozen project refuses publishes");
await db.query(`update projects set frozen = false where id = $1`, [pA]);

/* ---------- I2 immutability ---------- */
await fails(`update versions set manifest = '{"x":1}' where id = '${v1}'`, /permission denied/);
ok("I2 application role has no update privilege on versions");
await asAdmin();
await fails(`update versions set manifest = '{"x":1}' where id = '${v1}'`, /append-only/);
await fails(`delete from versions where id = '${v2}'`, /append-only/);
ok("I2 versions cannot be updated or deleted, even by the owner role");
await asApp(A);

/* ---------- I4 audit hash chain ---------- */
for (const action of ["propose", "validate", "publish"]) {
  await db.query(
    `insert into audit_log (org_id, project_id, actor_type, actor_id, action, decision) values ($1,$2,'agent','core.seo',$3,'allow')`,
    [A, pA, action],
  );
}
const chain = (await db.query(`select seq, prev_hash, hash from audit_log order by seq`)).rows;
assert.equal(chain.length, 3);
assert.equal(chain[0].prev_hash, null);
assert.equal(chain[1].prev_hash, chain[0].hash);
assert.equal(chain[2].prev_hash, chain[1].hash);
assert.match(chain[2].hash, /^[0-9a-f]{64}$/);
ok("I4 audit entries are hash-chained");
await fails(`update audit_log set reason = 'edited'`, /append-only|permission denied/);
await fails(`delete from audit_log`, /append-only|permission denied/);
ok("I4 audit log cannot be edited or deleted");

/* ---------- I5 budgets ---------- */
assert.equal((await one(`select enid.try_spend($1, 3) as r`, [budget])).r, true);
assert.equal((await one(`select enid.try_spend($1, 3) as r`, [budget])).r, false);
assert.equal(Number((await one(`select spent_usd from budgets where id = $1`, [budget])).spent_usd), 3);
ok("I5 a spend past the cap is refused and spends nothing");
assert.equal((await one(`select enid.try_spend($1, 2) as r`, [budget])).r, true);
ok("I5 a spend up to the cap is accepted");
await fails(`select enid.try_spend('${budget}', -1)`, /non-negative/);
ok("I5 negative spend is rejected");
await fails(`update budgets set spent_usd = 999 where id = '${budget}'`, /check constraint/);
ok("I5 spent cannot be set above the limit directly");
await fails(`update budgets set limit_usd = 1000 where id = '${budget}'`, /permission denied/);
ok("I5 the application role cannot raise its own budget limit");

/* ---------- I6 lead and delivery job commit together ---------- */
await db.exec(`begin;
  with r as (insert into records (org_id, project_id, collection, data, idempotency_key)
             values ('${A}','${pA}','leads','{"service":"appraisal"}','form-1:abc') returning id)
  insert into outbox (org_id, project_id, record_id, kind, payload)
  select '${A}','${pA}', id, 'notify.owner', '{}' from r;
  commit;`);
assert.equal((await one(`select count(*)::int n from outbox o join records r on r.id = o.record_id`)).n, 1);
ok("I6 lead and its delivery job are written in one transaction");
await fails(
  `insert into records (org_id, project_id, collection, data, idempotency_key) values ('${A}','${pA}','leads','{}','form-1:abc')`,
  /duplicate key/,
);
ok("I6 a resubmitted lead with the same idempotency key is not duplicated");

/* ---------- I7 replay protection ---------- */
const ex = `insert into exchanges (org_id, project_id, direction, peer, action, nonce, request_hash, status)
            values ('${A}','${pA}','inbound','shop.example','leads.refer','nonce-0123456789abcdef','h','accepted')`;
await db.exec(ex);
await fails(ex, /duplicate key/);
ok("I7 a replayed signed request is rejected");
await fails(ex.replace("nonce-0123456789abcdef", "short"), /check constraint/);
ok("I7 a short nonce is rejected");

/* ---------- constraints that back the contracts ---------- */
await fails(
  `insert into change_sets (org_id, project_id, base_version_id, actor_type, actor_id, intent, ops, rung, risk_class)
   values ('${A}','${pA}','${v1}','agent','x','i','[]', 7, 'content')`,
  /check constraint/,
);
ok("rung 7 can never be a change set");
await fails(
  `insert into node_revs (org_id, project_id, node_id, type, data) values ('${A}','${pA}','../x','page','{}')`,
  /check constraint/,
);
ok("node ids are constrained in the database too");
await fails(
  `insert into links (org_id, project_id, peer, data_classes, expires_at) values ('${A}','${pA}','p.example','{secret}', now())`,
  /check constraint/,
);
ok("unknown data classes are rejected");

console.log(`\n${passed} checks passed`);
await db.close();
