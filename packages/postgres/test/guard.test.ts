/**
 * Unit tests for the withTenant statement guard. No database.
 * Run: tsx test/guard.test.ts
 */
import assert from "node:assert/strict";
import { assertTenantStatement, TenantStatementError } from "../src/guard";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};

const refused = [
  "begin",
  "COMMIT",
  "  rollback",
  "end",
  "start transaction",
  "savepoint s1",
  "release savepoint s1",
  "prepare transaction 'x'",
  "set role postgres",
  "SET LOCAL ROLE postgres",
  "set session authorization postgres",
  "reset role",
  "reset all",
  "discard all",
  "-- harmless?\ncommit",
  "/* hidden */ set role postgres",
  "/* a */ -- b\n /* c */ reset role",
  "select set_config('enid.org_id', '00000000-0000-0000-0000-000000000000', true)",
  "select SET_CONFIG ('role', 'postgres', false)",
  "with x as (select set_config('role','postgres',true)) select * from x",
];
for (const sql of refused) assert.throws(() => assertTenantStatement(sql), TenantStatementError, sql);
ok("transaction control, role and setting changes are refused, even behind comments");

const allowed = [
  "select * from projects",
  "insert into projects (org_id, slug, name) values ($1, $2, $3) returning id",
  "update projects set name = $1 where id = $2",
  "with r as (select 1) select * from r",
  "select current_setting('enid.org_id')",
  "select enid.current_org()",
  "select 'commit' as word",
  "select * from settings_view", // a name that merely starts with "set"
  "selectbegin", // not a keyword
];
for (const sql of allowed) assert.doesNotThrow(() => assertTenantStatement(sql), sql);
ok("ordinary reads and writes pass");

const err = (() => {
  try {
    assertTenantStatement("commit");
  } catch (e) {
    return e as Error;
  }
})();
assert.ok(err);
assert.match(err.message, /Return from the callback to commit/);
ok("the error says what to do instead");

console.log(`\n${passed} checks passed`);
