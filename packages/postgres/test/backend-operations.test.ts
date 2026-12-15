/**
 * Migration 0027 (B1-5), as the application role: backend operations and their steps belong to one
 * organization (row-level security, forced); neither table can be changed or emptied; an operation
 * has one decision, one start and one end, in that order, so a write is sent at most once; an
 * input is in the clear or sealed, never both; and an allowance never covers a delete, a tainted
 * run, or anyone but an agent.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/backend-operations.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/backend-operations.test.ts  real PostgreSQL (see harness.mjs)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
const pA2 = (await one<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-a2', 'Site A2') returning id`, [A])).id;
const pB = (await one<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-b', 'Site B') returning id`, [B])).id;

type Op = {
  kind?: string;
  input?: string | null;
  says?: string | null;
  sealed?: string | null;
  actorType?: string;
  tainted?: boolean;
  viaAllowance?: boolean;
};
const OP_SQL = `insert into backend_operations
  (id, org_id, project_id, connector, operation, kind, input, says, sealed, actor_type, actor_id, tainted, via_allowance)
  values ($1, $2, $3, 'billing', 'sendReminder', $4, $5, $6, $7, $8, 'agent:site-manager', $9, $10)`;
const opParams = (id: string, org: string, project: string, o: Op = {}) => [
  id,
  org,
  project,
  o.kind ?? "write",
  o.input === undefined ? '{"id":"inv_42"}' : o.input,
  o.says === undefined ? "Send a reminder for invoice inv_42" : o.says,
  o.sealed === undefined ? null : o.sealed,
  o.actorType ?? "agent",
  o.tainted ?? false,
  o.viaAllowance ?? false,
];
const addOp = async (org: string, project: string, o: Op = {}) => {
  const id = randomUUID();
  await db.query(OP_SQL, opParams(id, org, project, o));
  return id;
};
const STEP_SQL = `insert into backend_operation_steps (org_id, project_id, operation_id, step, by_whom) values ($1, $2, $3, $4, $5)`;
const step = (org: string, project: string, op: string, s: string, by = "user:owner") => db.query(STEP_SQL, [org, project, op, s, by]);

/* ---------- 1. tenancy ---------- */
const report = await checkTenancy(session);
assert.deepEqual(report.violations, [], formatTenancyViolations(report.violations));
await asApp(A);
const mine = await addOp(A, pA);
await step(A, pA, mine, "approved");
await asApp(B);
const theirs = await addOp(B, pB);
assert.deepEqual(await rows(`select id::text as id from backend_operations`), [{ id: theirs }], "B reads only its own");
assert.equal((await rows(`select 1 from backend_operation_steps where operation_id = $1`, [mine])).length, 0, "nor A's steps");
await fails(OP_SQL, opParams(randomUUID(), A, pA), /row-level security/);
await fails(OP_SQL, opParams(randomUUID(), B, pA), /foreign key|violates/);
// (Its trigger runs first and cannot see A's operation, so either refusal may come first.)
await fails(STEP_SQL, [A, pA, mine, "rejected", "user:x"], /row-level security|belongs to its operation/);
// B cannot hang a step on A's operation, even under its own project: the operation is not its.
await fails(STEP_SQL, [B, pB, mine, "rejected", "user:x"], /foreign key|violates|belongs to its operation/);
ok("each organization reads and writes only its own operations and steps");

/* ---------- 2. append-only ---------- */
await asApp(A);
await fails(`update backend_operations set says = 'Send nothing' where id = $1`, [mine], /append-only|permission denied/);
await fails(`delete from backend_operations where id = $1`, [mine], /append-only|permission denied/);
await fails(`update backend_operation_steps set step = 'rejected' where operation_id = $1`, [mine], /append-only|permission denied/);
await fails(`delete from backend_operation_steps where operation_id = $1`, [mine], /append-only|permission denied/);
await fails(`truncate backend_operation_steps`, [], /permission denied|append-only/);
await asAdmin();
// Not even the tables' owner changes a row: the trigger refuses it.
await fails(`update backend_operations set says = 'Send nothing' where id = $1`, [mine], /append-only/);
await fails(`delete from backend_operation_steps where operation_id = $1`, [mine], /append-only/);
ok("operations and steps are never changed or removed, by anyone");

/* ---------- 3. one decision, one start, one end, in order ---------- */
await asApp(A);
const op = await addOp(A, pA);
await fails(STEP_SQL, [A, pA, op, "started", "system:connector"], /was not approved, so it does not start/);
await fails(STEP_SQL, [A, pA, op, "succeeded", "system:connector"], /did not start, so it does not end/);
await step(A, pA, op, "approved");
await fails(STEP_SQL, [A, pA, op, "rejected", "user:other"], /unique|duplicate/);
await fails(STEP_SQL, [A, pA, op, "approved", "user:other"], /unique|duplicate/);
await step(A, pA, op, "started", "system:connector");
// A second worker cannot start it again: the write is sent at most once.
await fails(STEP_SQL, [A, pA, op, "started", "system:connector"], /unique|duplicate/);
await step(A, pA, op, "uncertain", "system:connector");
await fails(STEP_SQL, [A, pA, op, "succeeded", "system:connector"], /unique|duplicate/);
assert.deepEqual(
  (await rows<{ step: string }>(`select step from backend_operation_steps where operation_id = $1 order by id`, [op])).map((r) => r.step),
  ["approved", "started", "uncertain"],
);
const rejected = await addOp(A, pA);
await step(A, pA, rejected, "rejected");
await fails(STEP_SQL, [A, pA, rejected, "started", "system:connector"], /was not approved/);
// A step names its operation's project.
const other = await addOp(A, pA);
await fails(STEP_SQL, [A, pA2, other, "approved", "user:owner"], /belongs to its operation's project/);
await fails(STEP_SQL, [A, pA, other, "paused", "user:owner"], /check constraint|violates/);
ok("one decision, one start and one end per operation, in that order");

/* ---------- 4. clear or sealed ---------- */
await addOp(A, pA, { input: null, says: null, sealed: '{"ciphertext":"AAAA","keyId":"k_0123456789abcdef"}' });
await fails(OP_SQL, opParams(randomUUID(), A, pA, { sealed: '{"ciphertext":"AAAA","keyId":"k_1"}' }), /check constraint|violates/);
await fails(OP_SQL, opParams(randomUUID(), A, pA, { input: null, says: null }), /check constraint|violates/);
await fails(OP_SQL, opParams(randomUUID(), A, pA, { input: null }), /check constraint|violates/);
await fails(OP_SQL, opParams(randomUUID(), A, pA, { input: "[1,2]" }), /check constraint|violates/);
await fails(OP_SQL, opParams(randomUUID(), A, pA, { says: "" }), /check constraint|violates/);
ok("an input and its sentence are in the clear or sealed, never both and never neither");

/* ---------- 5. allowances ---------- */
await addOp(A, pA, { viaAllowance: true });
await fails(OP_SQL, opParams(randomUUID(), A, pA, { viaAllowance: true, kind: "delete" }), /check constraint|violates/);
await fails(OP_SQL, opParams(randomUUID(), A, pA, { viaAllowance: true, tainted: true }), /check constraint|violates/);
for (const actorType of ["user", "external-agent", "app", "system", "visitor"])
  await fails(OP_SQL, opParams(randomUUID(), A, pA, { viaAllowance: true, actorType }), /check constraint|violates/);
await fails(OP_SQL, opParams(randomUUID(), A, pA, { kind: "read" }), /check constraint|violates/);
ok("an allowance covers only an agent's untainted write, never a delete");

await asAdmin();
await db.close();
console.log(`\n${passed} tests passed`);
