/**
 * Setting up a production database (BUILD_PLAN M3-14): the migrations, the application's login (a
 * member of enid_app with nothing more), the organization, and the project, in one idempotent
 * step run with the admin connection, so the running app only ever holds its least-privileged login.
 * Real PostgreSQL only. Run: ENID_TEST_DB=postgres tsx test/provision.test.ts
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { connectAsApp, postgresAdapter, provisionDatabase, ProvisionError } from "../src/index";
import { adminUrl, loginUrl, openTestDb } from "./harness.mjs";

if (process.env.ENID_TEST_DB !== "postgres") {
  throw new Error("provision.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
}

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};

const db = await openTestDb();
const adminConfig = (db as unknown as { adminConfig: pg.ClientConfig }).adminConfig;
const admin = adminUrl(adminConfig);
const appUser = `enid_test_app_${randomBytes(4).toString("hex")}`;
const appPassword = randomBytes(24).toString("base64url");
const orgId = randomUUID();
const projectId = randomUUID();
const asApp = (password: string) => loginUrl(adminConfig, appUser, password);
const setup = { appUser, appPassword, orgId, projectId, orgName: "Riverside Plumbing", projectName: "Website" };

try {
  const first = await provisionDatabase(admin, setup);
  assert.ok(first.migrated.length > 0, "the first run applies the migrations");
  const again = await provisionDatabase(admin, setup);
  assert.deepEqual(again.migrated, [], "a second run applies nothing new");
  const count = async (sql: string, params: unknown[]) => ((await db.query(sql, params)).rows[0] as { n: number }).n;
  assert.equal(await count(`select count(*)::int as n from orgs where id = $1`, [orgId]), 1, "the organization exists once");
  assert.equal(await count(`select count(*)::int as n from projects where id = $1 and org_id = $2`, [projectId, orgId]), 1);
  ok("setup is idempotent: migrations once, and one organization and one project with the ids given");

  const storage = await connectAsApp(asApp(appPassword));
  try {
    const store = postgresAdapter(storage, orgId);
    const v = await store.bootstrap(projectId);
    assert.equal(await store.getPublishedVersion(projectId, "production"), v);
  } finally {
    await storage.close();
  }
  const role = (
    await db.query(
      `select rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin, pg_has_role($1, 'enid_app', 'MEMBER') as member from pg_roles where rolname = $1`,
      [appUser],
    )
  ).rows[0];
  assert.deepEqual(role, {
    rolsuper: false,
    rolcreaterole: false,
    rolcreatedb: false,
    rolbypassrls: false,
    rolcanlogin: true,
    member: true,
  });
  ok("the app logs in as a member of enid_app, with no superuser, role, database, or row-security bypass rights, and works in its project");

  // Checked on the stored hash: a local test cluster may trust its socket and check no password at all.
  const stored = async () =>
    ((await db.query(`select rolpassword from pg_authid where rolname = $1`, [appUser])).rows[0] as { rolpassword: string }).rolpassword;
  const before = await stored();
  const rotated = randomBytes(24).toString("base64url");
  await provisionDatabase(admin, { ...setup, appPassword: rotated });
  assert.notEqual(await stored(), before, "the stored password changed");
  assert.match(await stored(), /^SCRAM-SHA-256\$4096:/, "sent and stored as a SCRAM verifier, never in plain text");
  assert.ok(!(await stored()).includes(rotated));
  await (await connectAsApp(asApp(rotated))).close();
  // Only where the server checks passwords (CI's DATABASE_URL); a private test cluster may trust its socket.
  if (adminConfig.connectionString) await assert.rejects(connectAsApp(asApp(appPassword)), /password authentication failed/);
  ok("a new password replaces the old one");

  // A login that already exists with more than enid_app needs is refused, and left as it was.
  const existing = async (name: string, attrs: string, extra?: string) => {
    await db.query(`create role ${name} login password 'x' ${attrs}`);
    if (extra) await db.query(extra);
    const before = (await db.query(`select rolsuper, rolreplication, rolcreaterole from pg_roles where rolname = $1`, [name])).rows[0];
    await assert.rejects(
      provisionDatabase(admin, { ...setup, appPassword: rotated, appUser: name, projectId: randomUUID() }),
      (e: Error) => e instanceof ProvisionError && /already exists with more than the app may have/.test(e.message),
      name,
    );
    assert.deepEqual(
      (await db.query(`select rolsuper, rolreplication, rolcreaterole from pg_roles where rolname = $1`, [name])).rows[0],
      before,
      `${name} untouched`,
    );
  };
  const tag = randomBytes(3).toString("hex");
  const extras = [`enid_t_su_${tag}`, `enid_t_repl_${tag}`, `enid_t_member_${tag}`, `enid_t_owner_${tag}`];
  try {
    await existing(extras[0] as string, "superuser");
    await existing(extras[1] as string, "replication");
    await existing(extras[2] as string, "in role pg_read_all_data");
    await existing(extras[3] as string, "", `create table owned_${tag} (x int); alter table owned_${tag} owner to ${extras[3]}`);
  } finally {
    for (const r of extras) {
      await db.query(`drop owned by ${r}`).catch(() => undefined);
      await db.query(`drop role if exists ${r}`).catch(() => undefined);
    }
  }
  ok("an existing superuser, replication, otherwise-privileged, or object-owning login is refused and left untouched");

  const other = randomUUID();
  await assert.rejects(
    provisionDatabase(admin, { ...setup, appPassword: rotated, orgId: other }),
    (e: Error) => e instanceof ProvisionError && /belongs to another organization/.test(e.message),
    "a project id never moves between organizations",
  );
  for (const [change, pattern] of [
    [{ appUser: "postgres" }, /not a name Enid creates/],
    [{ appUser: "enid_app" }, /not a name Enid creates/],
    [{ appUser: "bad name; drop table orgs" }, /lowercase letters, digits, and _/],
    [{ appPassword: "short" }, /24 to 128 printable ASCII characters/],
    [{ appPassword: "é".repeat(30) }, /24 to 128 printable ASCII characters/],
    [{ orgId: "not-a-uuid" }, /UUID/],
    [{ projectId: "site" }, /UUID/],
  ] as const)
    await assert.rejects(
      provisionDatabase(admin, { ...setup, appPassword: rotated, ...change }),
      (e: Error) => e instanceof ProvisionError && pattern.test(e.message),
      JSON.stringify(change),
    );
  ok("a reserved or malformed login name, a short password, a malformed id, or a project of another organization is refused");
} finally {
  await db.query(`drop owned by ${appUser}`).catch(() => undefined);
  await db.query(`drop role if exists ${appUser}`).catch(() => undefined);
  await db.close();
}

console.log(`\n${passed} checks passed`);
