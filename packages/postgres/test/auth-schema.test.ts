/**
 * Migration 0022 (Enid Auth; plan Part 2; threats T-01, T-37 to T-41), as the application role:
 * the six auth_ tables keep org_id with forced row-level security, refuse rows of the wrong shape
 * or lifetime, change only by their one-way columns, never lose a row the application asks to
 * remove, and prune only what ended long ago.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/auth-schema.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/auth-schema.test.ts  real PostgreSQL (see harness.mjs)
 */
import assert from "node:assert/strict";
import { CHALLENGE_PURPOSES, COSE_ALGORITHMS, EMAIL_PURPOSES, SESSION_METHODS, STAFF_ROLES, ACCOUNT_KINDS } from "@enidjs/identity";
import { Role } from "@enidjs/core";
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

type Row = Record<string, string>;
const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as Row;
const fails = async (sql: string, params: unknown[], pattern: RegExp) =>
  assert.rejects(db.query(sql, params), (e: Error) => {
    assert.match(e.message, pattern, sql);
    return true;
  });
const asApp = (org: string) => db.exec(`set role enid_app; select set_config('enid.org_id', '${org}', false);`);
const asAdmin = () => db.exec(`reset role; select set_config('enid.org_id', '', false);`);
const REMOVE = "delete from";

const A = (await one(`insert into orgs (name) values ('Org A') returning id`)).id as string;
const B = (await one(`insert into orgs (name) values ('Org B') returning id`)).id as string;
const pA = (await one(`insert into projects (org_id, slug, name) values ($1, 'site-a', 'Site A') returning id`, [A])).id as string;
const pA2 = (await one(`insert into projects (org_id, slug, name) values ($1, 'site-a2', 'Site A2') returning id`, [A])).id as string;
const pB = (await one(`insert into projects (org_id, slug, name) values ($1, 'site-b', 'Site B') returning id`, [B])).id as string;
const hex = (n: number) => n.toString(16).padStart(64, "0");
const b43 = (n: number) => `${"A".repeat(40)}${n.toString().padStart(3, "0")}`;

const account = async (org: string, project: string, kind: string, role: string | null, email: string | null) =>
  (
    await one(`insert into auth_accounts (org_id, project_id, kind, role, email) values ($1, $2, $3, $4, $5) returning id`, [
      org,
      project,
      kind,
      role,
      email,
    ])
  ).id as string;

/* ---------- the schema passes the tenancy check ---------- */
const tenancy = await checkTenancy(session);
assert.deepEqual(tenancy.violations, [], formatTenancyViolations(tenancy.violations));
for (const t of ["auth_accounts", "auth_passkeys", "auth_sessions", "auth_email_tokens", "auth_recovery_codes", "auth_challenges"])
  assert.ok(tenancy.tables.includes(`public.${t}`), t);
ok("the six auth_ tables have org_id, forced row-level security, and project keys with their org");

/* ---------- the lists match @enidjs/identity and @enidjs/core ---------- */
const checks = (
  await db.query(
    `select conrelid::regclass::text as tbl, pg_get_constraintdef(oid) as def from pg_constraint where contype = 'c' and conrelid::regclass::text like 'auth_%'`,
  )
).rows as { tbl: string; def: string }[];
const defsOf = (tbl: string) =>
  checks
    .filter((c) => c.tbl === tbl)
    .map((c) => c.def)
    .join("\n");
assert.deepEqual([...STAFF_ROLES], [...Role.options], "@enidjs/identity's roles are core's");
for (const role of STAFF_ROLES)
  for (const t of ["auth_accounts", "auth_email_tokens"]) assert.ok(defsOf(t).includes(`'${role}'`), `${t}: ${role}`);
for (const kind of ACCOUNT_KINDS)
  for (const t of ["auth_accounts", "auth_sessions"]) assert.ok(defsOf(t).includes(`'${kind}'`), `${t}: ${kind}`);
for (const method of SESSION_METHODS) assert.ok(defsOf("auth_sessions").includes(`'${method}'`), method);
for (const purpose of EMAIL_PURPOSES) assert.ok(defsOf("auth_email_tokens").includes(`'${purpose}'`), purpose);
for (const purpose of CHALLENGE_PURPOSES) assert.ok(defsOf("auth_challenges").includes(`'${purpose}'`), purpose);
for (const alg of COSE_ALGORITHMS) assert.match(defsOf("auth_passkeys"), new RegExp(`\\(${alg}\\)|${alg}\\b`), String(alg));
ok("the database's lists of roles, kinds, methods, purposes, and algorithms are @enidjs/identity's");

/* ---------- accounts ---------- */
await asApp(A);
const owner = await account(A, pA, "staff", "owner", "olive@example.com");
const member = await account(A, pA, "visitor", null, "Vic@example.com");
await fails(`insert into auth_accounts (org_id, project_id, kind, role) values ($1, $2, 'visitor', 'owner')`, [A, pA], /role_by_kind/);
await fails(`insert into auth_accounts (org_id, project_id, kind) values ($1, $2, 'staff')`, [A, pA], /role_by_kind/);
await fails(`insert into auth_accounts (org_id, project_id, kind, role) values ($1, $2, 'staff', 'root')`, [A, pA], /check/);
await fails(`insert into auth_accounts (org_id, project_id, kind) values ($1, $2, 'robot')`, [A, pA], /check/);
await fails(
  `insert into auth_accounts (org_id, project_id, kind, email) values ($1, $2, 'visitor', 'OLIVE@example.com')`,
  [A, pA],
  /auth_accounts_email|duplicate/,
);
for (const bad of [
  "no-at.example.com",
  "a b@example.com",
  "a@Example.com",
  "a@@example.com",
  "a\n@example.com",
  `${"a".repeat(65)}@x.com`,
  "a..b@example.com",
  ".a@example.com",
  "a.@example.com",
  "a@localhost",
  "a@-example.com",
  "a@example-.com",
  "a@example..com",
  "a@.example.com",
  "a@example.com.",
])
  await fails(`insert into auth_accounts (org_id, project_id, kind, email) values ($1, $2, 'visitor', $3)`, [A, pA, bad], /check/);
await fails(
  `insert into auth_accounts (org_id, project_id, kind, display_name) values ($1, $2, 'visitor', $3)`,
  [A, pA, "a\u0007b"],
  /check/,
);
// The same address may sign up to another project.
await account(A, pA2, "visitor", null, "vic@example.com");
ok("accounts: a role for staff only, a stored address form, one account per address in a project");

await fails(`update auth_accounts set kind = 'staff', role = 'owner' where id = $1`, [member], /permission denied/);
await fails(`update auth_accounts set role = 'viewer' where id = $1`, [owner], /permission denied/);
await db.query(`update auth_accounts set display_name = 'Olive' where id = $1`, [owner]);
await db.query(`update auth_accounts set disabled_at = now() where id = $1`, [member]);
await fails(`update auth_accounts set disabled_at = null where id = $1`, [member], /has ended/);
await fails(`update auth_accounts set display_name = 'x' where id = $1`, [member], /has ended/);
await fails(`${REMOVE} auth_accounts where id = $1`, [owner], /permission denied/);
await asAdmin();
await fails(`${REMOVE} auth_accounts where id = '${owner}'`, [], /not allowed/);
await asApp(A);
ok("accounts: kind and role never change; disabling is once and final; no row is removed");

/* ---------- passkeys ---------- */
const insertPasskey = `insert into auth_passkeys (org_id, project_id, account_id, credential_id, public_key, algorithm, backup_eligible, backed_up)`;
const pk = (
  await one(`${insertPasskey} values ($1, $2, $3, 'Y3JlZC0x', 'pQECAyYgASFYIAAAAA', -7, true, false) returning id`, [A, pA, owner])
).id as string;
await fails(
  `${insertPasskey} values ($1, $2, $3, 'Y3JlZC0x', 'pQECAyYgASFYIAAAAA', -7, false, false)`,
  [A, pA, member],
  /auth_passkeys_credential|duplicate/,
);
await fails(`${insertPasskey} values ($1, $2, $3, 'Y3JlZC0y', 'pQECAyYgASFYIAAAAA', -35, false, false)`, [A, pA, owner], /check/);
await fails(
  `${insertPasskey} values ($1, $2, $3, 'Y3JlZC0y', 'pQECAyYgASFYIAAAAA', -7, false, true)`,
  [A, pA, owner],
  /auth_passkeys_backup/,
);
await fails(`${insertPasskey} values ($1, $2, $3, 'not base64!', 'pQECAyYgASFYIAAAAA', -7, false, false)`, [A, pA, owner], /check/);
// A passkey cannot name another project's account.
await fails(`${insertPasskey} values ($1, $2, $3, 'Y3JlZC0z', 'pQECAyYgASFYIAAAAA', -7, false, false)`, [A, pA2, owner], /foreign key/);
await db.query(`update auth_passkeys set sign_count = 5, last_used_at = now() where id = $1`, [pk]);
await fails(`update auth_passkeys set sign_count = 4 where id = $1`, [pk], /never goes back/);
await fails(`update auth_passkeys set public_key = 'pQECAyYgASFYIBBBBB' where id = $1`, [pk], /permission denied/);
await fails(`update auth_passkeys set account_id = $2 where id = $1`, [pk, member], /permission denied/);
await fails(`update auth_passkeys set last_used_at = null where id = $1`, [pk], /last use moves forward/);
await fails(`update auth_passkeys set last_used_at = created_at - interval '1 day' where id = $1`, [pk], /last use moves forward/);
await fails(`update auth_passkeys set last_used_at = now() + interval '1 day' where id = $1`, [pk], /last use moves forward/);
await fails(`update auth_passkeys set revoked_at = now() + interval '2 days' where id = $1`, [pk], /the time it happens/);
await fails(`update auth_passkeys set revoked_at = now() - interval '2 days' where id = $1`, [pk], /the time it happens/);
await db.query(`update auth_passkeys set revoked_at = now() where id = $1`, [pk]);
await fails(`update auth_passkeys set sign_count = 6 where id = $1`, [pk], /has ended/);
await fails(`update auth_passkeys set revoked_at = null where id = $1`, [pk], /has ended/);
await fails(`${REMOVE} auth_passkeys where id = $1`, [pk], /permission denied/);
ok("passkeys: unique credential, known algorithms, own project's account, counter never back, revocation final");

/* ---------- sessions ---------- */
const sessionRow = (hash: string, kind = "staff", accountId = owner, expires = "now() + interval '7 days'") =>
  db.query(
    `insert into auth_sessions (org_id, project_id, account_id, kind, method, token_hash, expires_at)
     values ($1, $2, $3, $4, 'passkey', $5, ${expires}) returning id`,
    [A, pA, accountId, kind, hash],
  );
const s1 = ((await sessionRow(hex(1))).rows[0] as Row).id as string;
await assert.rejects(sessionRow(hex(2), "visitor"), /foreign key/, "a staff account's session cannot claim to be a visitor's");
await assert.rejects(sessionRow(hex(3), "staff", owner, "now() + interval '31 days'"), /auth_sessions_lifetime/);
await assert.rejects(sessionRow(hex(1)), /duplicate|unique/);
await assert.rejects(sessionRow("ABC"), /check/);
await fails(
  `insert into auth_sessions (org_id, project_id, account_id, kind, method, token_hash, expires_at)
   values ($1, $2, $3, 'staff', 'magic', $4, now() + interval '1 day')`,
  [A, pA, owner, hex(4)],
  /check/,
);
const hostSession = (method: string, n: number, kind: string, accountId: string, life: string) =>
  db.query(
    `insert into auth_sessions (org_id, project_id, account_id, kind, method, token_hash, expires_at)
     values ($1, $2, $3, $4, $5, $6, now() + interval '${life}') returning id`,
    [A, pA, accountId, kind, method, hex(n)],
  );
for (const [i, method] of ["host", "host_passkey"].entries()) {
  await hostSession(method, 10 + i, "staff", owner, "12 hours");
  await assert.rejects(hostSession(method, 20 + i, "staff", owner, "13 hours"), /auth_sessions_host/, `${method}: too long`);
  await assert.rejects(hostSession(method, 30 + i, "visitor", member, "1 hour"), /auth_sessions_host/, `${method}: a visitor`);
}
await db.query(`update auth_sessions set last_seen_at = now() + interval '1 minute' where id = $1`, [s1]);
await fails(`update auth_sessions set last_seen_at = now() where id = $1`, [s1], /moves forward/);
await fails(`update auth_sessions set last_seen_at = now() + interval '1 day' where id = $1`, [s1], /moves forward/);
await fails(`update auth_sessions set expires_at = now() + interval '20 days' where id = $1`, [s1], /permission denied/);
await fails(`update auth_sessions set method = 'passkey' where id = $1`, [s1], /permission denied/);
await db.query(`update auth_sessions set revoked_at = now() where id = $1`, [s1]);
await fails(`update auth_sessions set revoked_at = null where id = $1`, [s1], /has ended/);
await fails(`update auth_sessions set last_seen_at = now() + interval '2 minutes' where id = $1`, [s1], /has ended/);
await fails(`${REMOVE} auth_sessions where id = $1`, [s1], /permission denied/);
ok("sessions: the account's own kind, at most 30 days, a hashed token, last seen never back, revocation final");

/* ---------- email tokens ---------- */
const token = (
  purpose: string,
  n: number,
  accountId: string | null,
  email: string | null,
  role: string | null,
  life = "15 minutes",
  delay = "0",
) =>
  db.query(
    `insert into auth_email_tokens (org_id, project_id, purpose, email, account_id, role, token_hash, not_before, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, now() + interval '${delay} seconds', now() + interval '${life}') returning id`,
    [A, pA, purpose, email, accountId, role, hex(100 + n)],
  );
const t1 = ((await token("sign_in", 1, member, "Vic@example.com", null)).rows[0] as Row).id as string;
await token("sign_up", 2, null, "new@example.com", null);
const enroll = ((await token("enroll", 3, null, null, "owner", "1 hour")).rows[0] as Row).id as string;
await token("recovery", 4, owner, "olive@example.com", null, "72 hours", "86400");
for (const [purpose, accountId, email, role] of [
  ["sign_in", null, "vic@example.com", null],
  ["sign_up", member, "vic@example.com", null],
  ["sign_up", null, null, null],
  ["enroll", null, null, null],
  ["enroll", owner, null, "owner"],
  ["recovery", owner, "olive@example.com", "admin"],
] as const)
  await assert.rejects(token(purpose, 50, accountId, email, role), /auth_email_tokens_shape/, `${purpose} of the wrong shape`);
for (const [i, purpose] of ["host", "host_passkey"].entries()) {
  await token(purpose, 5000 + i, owner, null, null, "1 minute");
  await assert.rejects(token(purpose, 5010 + i, owner, null, null, "6 minutes"), /auth_email_tokens_shape/, `${purpose}: too long`);
  await assert.rejects(token(purpose, 5020 + i, null, null, null, "1 minute"), /auth_email_tokens_shape/, `${purpose}: no account`);
  await assert.rejects(token(purpose, 5030 + i, null, null, "owner", "1 minute"), /auth_email_tokens_shape/, `${purpose}: a role`);
  await assert.rejects(
    token(purpose, 5040 + i, owner, "olive@example.com", null, "1 minute"),
    /auth_email_tokens_shape/,
    `${purpose}: an address`,
  );
}
await assert.rejects(token("enroll", 51, null, null, "owner", "73 hours"), /auth_email_tokens_lifetime/);
await assert.rejects(
  token("sign_in", 52, member, "vic@example.com", null, "1 minute", "120"),
  /auth_email_tokens_lifetime/,
  "expires before it may be used",
);
await db.query(`update auth_email_tokens set consumed_at = now() where id = $1`, [t1]);
await fails(`update auth_email_tokens set consumed_at = null where id = $1`, [t1], /has ended/);
await fails(`update auth_email_tokens set revoked_at = now() where id = $1`, [t1], /has ended/);
await fails(`update auth_email_tokens set expires_at = now() + interval '1 hour' where id = $1`, [t1], /permission denied/);
await fails(`update auth_email_tokens set not_before = now() where id = $1`, [t1], /permission denied/);
ok("email tokens: one shape per purpose, at most 72 hours, used or revoked once and final");

/* ---------- recovery codes ---------- */
const batch = "44444444-4444-4444-8444-444444444444";
const insertCode = `insert into auth_recovery_codes (org_id, project_id, account_id, batch, code_hash) values ($1, $2, $3, $4, $5)`;
const code = (await one(`${insertCode} returning id`, [A, pA, owner, batch, hex(200)])).id as string;
await fails(insertCode, [A, pA, member, batch, hex(200)], /duplicate|unique/);
await db.query(`update auth_recovery_codes set used_at = now() where id = $1`, [code]);
await fails(`update auth_recovery_codes set used_at = null where id = $1`, [code], /has ended/);
await fails(`update auth_recovery_codes set revoked_at = now() where id = $1`, [code], /has ended/);
await fails(`update auth_recovery_codes set code_hash = $2 where id = $1`, [code, hex(201)], /permission denied/);
await fails(`${REMOVE} auth_recovery_codes where id = $1`, [code], /permission denied/);
ok("recovery codes: hashed and unique, used once and final");

/* ---------- challenges ---------- */
const challenge = (purpose: string, n: number, accountId: string | null, tokenId: string | null, life = "5 minutes") =>
  db.query(
    `insert into auth_challenges (org_id, project_id, purpose, account_id, email_token_id, challenge, expires_at)
     values ($1, $2, $3, $4, $5, $6, now() + interval '${life}') returning id`,
    [A, pA, purpose, accountId, tokenId, b43(n)],
  );
const c1 = ((await challenge("sign_in", 1, null, null)).rows[0] as Row).id as string;
await challenge("register", 2, owner, null);
await challenge("enroll", 3, null, enroll);
await assert.rejects(challenge("sign_in", 4, owner, null), /auth_challenges_shape/);
await assert.rejects(challenge("register", 5, null, null), /auth_challenges_shape/);
await assert.rejects(challenge("enroll", 6, null, null), /auth_challenges_shape/);
await assert.rejects(challenge("sign_in", 7, null, null, "6 minutes"), /auth_challenges_lifetime/);
await assert.rejects(challenge("sign_in", 1, null, null), /duplicate|unique/, "a challenge value is never reused");
await db.query(`update auth_challenges set consumed_at = now() where id = $1`, [c1]);
await fails(`update auth_challenges set consumed_at = null where id = $1`, [c1], /has ended/);
await fails(`update auth_challenges set challenge = $2 where id = $1`, [c1, b43(9)], /permission denied/);
ok("challenges: one shape per purpose, at most 5 minutes, used once and final");

/* ---------- a visitor is never an author (T-41) ---------- */
const v0 = (await one(`insert into versions (org_id, project_id, manifest) values ($1, $2, '{}') returning id`, [A, pA])).id as string;
await fails(
  `insert into change_sets (org_id, project_id, base_version_id, actor_type, actor_id, intent, ops, rung, risk_class)
   values ($1, $2, $3, 'visitor', $4, 'x', '[]', 0, 'content')`,
  [A, pA, v0, member],
  /check/,
);
const authorCheck = (
  await db.query(
    `select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'watches'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%author_type = ANY%'`,
  )
).rows as { def: string }[];
assert.ok(
  authorCheck.length === 1 && !authorCheck[0]?.def.includes("visitor") && authorCheck[0]?.def.includes("'user'"),
  "watches refuse a visitor author",
);
ok("the database refuses a visitor as the author of a change set or a watch");

/* ---------- tenancy ---------- */
await asApp(B);
for (const t of ["auth_accounts", "auth_passkeys", "auth_sessions", "auth_email_tokens", "auth_recovery_codes", "auth_challenges"])
  assert.equal(Number((await one(`select count(*) as n from ${t}`)).n), 0, `org B sees none of org A's ${t}`);
await fails(`insert into auth_accounts (org_id, project_id, kind) values ($1, $2, 'visitor')`, [A, pA], /row-level security/);
await fails(`insert into auth_accounts (org_id, project_id, kind) values ($1, $2, 'visitor')`, [B, pA], /foreign key|row-level/);
await account(B, pB, "visitor", null, "olive@example.com");
ok("another organization sees and writes none of these rows");

/* ---------- retention ---------- */
await asApp(A);
await fails(`select enid.auth_prune()`, [], /permission denied|trigger functions can only be called as triggers/);
await asAdmin();
// Rows that ended long ago, written by the owner with old times and the retention triggers off (each
// would prune itself); then one new insert by the application prunes them.
await db.exec(
  `alter table auth_challenges disable trigger auth_challenges_retention; alter table auth_sessions disable trigger auth_sessions_retention;`,
);
const oldChallenge = `insert into auth_challenges (org_id, project_id, purpose, challenge, created_at, expires_at)
   values ($1, $2, 'sign_in', $3, now() - interval '2 days', now() - interval '2 days' + interval '5 minutes')`;
await db.query(oldChallenge, [A, pA, b43(20)]);
await db.query(oldChallenge, [A, pA2, b43(21)]);
await db.query(
  `insert into auth_sessions (org_id, project_id, account_id, kind, method, token_hash, created_at, authenticated_at, last_seen_at, expires_at)
   values ($1, $2, $3, 'staff', 'passkey', $4, now() - interval '100 days', now() - interval '100 days', now() - interval '100 days', now() - interval '93 days')`,
  [A, pA, owner, hex(300)],
);
await db.exec(
  `alter table auth_challenges enable trigger auth_challenges_retention; alter table auth_sessions enable trigger auth_sessions_retention;`,
);
await asApp(A);
await challenge("sign_in", 22, null, null);
await sessionRow(hex(301));
await asAdmin();
const count = async (sql: string, params: unknown[]) => Number((await one(sql, params)).n);
assert.equal(await count(`select count(*) as n from auth_challenges where challenge = $1`, [b43(20)]), 0, "an old challenge is pruned");
assert.equal(await count(`select count(*) as n from auth_challenges where challenge = $1`, [b43(21)]), 1, "only the inserting project's");
assert.equal(await count(`select count(*) as n from auth_challenges where id = $1`, [c1]), 1, "a recent one stays");
assert.equal(await count(`select count(*) as n from auth_sessions where token_hash = $1`, [hex(300)]), 0, "an old session is pruned");
assert.equal(await count(`select count(*) as n from auth_sessions where id = $1`, [s1]), 1, "a recent one stays");
ok("retention: an insert prunes only its own project's rows that ended long ago; nobody may call the pruner");

/* ---------- retention of email tokens, with challenges that name them ---------- */
await asAdmin();
await db.exec(
  `alter table auth_email_tokens disable trigger auth_email_tokens_retention; alter table auth_challenges disable trigger auth_challenges_retention;`,
);
const oldToken = (k: number) =>
  db.query(
    `insert into auth_email_tokens (org_id, project_id, purpose, role, token_hash, created_at, not_before, expires_at)
     values ($1, $2, 'enroll', 'owner', $3, now() - interval '40 days', now() - interval '40 days', now() - interval '39 days') returning id`,
    [A, pA, hex(400 + k)],
  );
// Many old tokens with the same expiry (ties), one named by an old challenge, one by a live one.
const olds: string[] = [];
for (let k = 0; k < 5; k++) olds.push(((await oldToken(k)).rows[0] as Row).id as string);
await db.query(
  `insert into auth_challenges (org_id, project_id, purpose, email_token_id, challenge, created_at, expires_at)
   values ($1, $2, 'enroll', $3, $4, now() - interval '39 days', now() - interval '39 days' + interval '5 minutes')`,
  [A, pA, olds[0], b43(30)],
);
await db.query(
  `insert into auth_challenges (org_id, project_id, purpose, email_token_id, challenge, expires_at) values ($1, $2, 'enroll', $3, $4, now() + interval '5 minutes')`,
  [A, pA, olds[1], b43(31)],
);
await db.exec(
  `alter table auth_email_tokens enable trigger auth_email_tokens_retention; alter table auth_challenges enable trigger auth_challenges_retention;`,
);
await asApp(A);
await token("sign_up", 60, null, "later@example.com", null);
await asAdmin();
const left = (await db.query(`select id from auth_email_tokens where id = any($1::uuid[])`, [olds])).rows.map((r) => (r as Row).id);
assert.deepEqual(left, [olds[1]], "every old token goes, with its old challenge, but the one a live challenge names stays");
assert.equal(
  await count(`select count(*) as n from auth_challenges where challenge = $1`, [b43(31)]),
  1,
  "a live challenge is never pruned",
);
assert.equal(await count(`select count(*) as n from auth_challenges where challenge = $1`, [b43(30)]), 0);
ok("retention of email tokens: old ones go with their old challenges; a live challenge keeps its token; the inserting request never fails");

await db.close();
console.log(`\n${passed} checks passed`);
