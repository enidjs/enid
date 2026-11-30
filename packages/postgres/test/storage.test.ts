/**
 * Storage skeleton tests (BUILD_PLAN M0-5): connecting as enid_app, and withTenant.
 * Needs real PostgreSQL, because it checks which role the application logs in as:
 *   ENID_TEST_DB=postgres tsx test/storage.test.ts   (see harness.mjs)
 */
import assert from "node:assert/strict";
import { connectAsApp, ConnectionRefusedError, migrate, TenantStatementError, type ConnectionConfig, type Tx } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
if (db.engine !== "postgres") {
  throw new Error("storage.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
}
console.log(`# engine: ${db.label}`);

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const one = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as R;

await migrate({
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, params: readonly unknown[] = []) => (await db.query(sql, [...params])).rows as R[],
});

/* ---------- seed two tenants as the migration owner ---------- */
const A = (await one<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const B = (await one<{ id: string }>(`insert into orgs (name) values ('Org B') returning id`)).id;
await db.query(`insert into projects (org_id, slug, name) values ($1, 'site-a', 'Site A'), ($2, 'site-b', 'Site B')`, [A, B]);

/* ---------- who may connect ---------- */
const refused = async (config: ConnectionConfig, pattern: RegExp) =>
  assert.rejects(connectAsApp(config), (e: Error) => e instanceof ConnectionRefusedError && pattern.test(e.message));

await refused(db.adminConfig, /it is a superuser/);
ok("the superuser is refused");

await refused(await db.createLogin("bypassrls in role enid_app"), /BYPASSRLS/);
await refused(await db.createLogin("createrole in role enid_app"), /CREATEROLE/);
ok("BYPASSRLS and CREATEROLE roles are refused");

await refused(await db.createLogin(""), /not a member of enid_app/);
ok("a role outside enid_app is refused");

const owner = await db.createLogin("in role enid_app");
const ownerName = owner.user ?? new URL(owner.connectionString ?? "").username;
await db.exec(`create table public.enid_probe_owned (org_id uuid); alter table public.enid_probe_owned owner to ${ownerName};`);
await refused(owner, /it owns public\.enid_probe_owned/);
await db.exec(`drop table public.enid_probe_owned; create schema enid_probe_schema authorization ${ownerName};`);
await refused(owner, /it owns schema enid_probe_schema/);
await db.exec(`drop schema enid_probe_schema`);
ok("the owner of a table or a schema is refused");

const fix = await connectAsApp(db.adminConfig).catch((e: Error) => e.message);
assert.match(String(fix), /create role my_app login password '\.\.\.' in role enid_app/);
ok("the refusal says how to create the right role");

/* ---------- withTenant ---------- */
const app = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 1 });

const seen = await app.withTenant(A, async (tx) => {
  const who = (await tx.query<{ role: string; org: string }>(`select current_user as role, enid.current_org()::text as org`)).rows[0];
  const slugs = (await tx.query<{ slug: string }>(`select slug from projects order by slug`)).rows.map((r) => r.slug);
  return { ...who, slugs };
});
assert.deepEqual(seen, { role: "enid_app", org: A, slugs: ["site-a"] });
ok("withTenant runs as enid_app with the tenant set, and sees only that tenant's rows");

assert.deepEqual(
  await app.withTenant(B, async (tx) => (await tx.query<{ slug: string }>(`select slug from projects`)).rows.map((r) => r.slug)),
  ["site-b"],
);
ok("the next transaction on the same connection sees only its own tenant");

await assert.rejects(
  app.withTenant(A, (tx) => tx.query(`insert into projects (org_id, slug, name) values ($1, 'evil', 'x')`, [B])),
  /row-level security/,
);
await assert.rejects(
  app.withTenant(A, (tx) => tx.query(`delete from projects`)),
  /permission denied/,
);
ok("inside withTenant, a write for another tenant and any delete are refused by the database");

await assert.rejects(
  app.withTenant(A, async (tx) => {
    await tx.query(`insert into projects (org_id, slug, name) values ($1, 'rolled-back', 'x')`, [A]);
    throw new Error("callback failed");
  }),
  /callback failed/,
);
assert.equal((await one<{ n: number }>(`select count(*)::int as n from projects where slug = 'rolled-back'`)).n, 0);
assert.deepEqual(
  await app.withTenant(B, async (tx) => (await tx.query<{ org: string }>(`select enid.current_org()::text as org`)).rows[0]),
  { org: B },
);
ok("a callback that throws rolls back, and the connection is clean for the next tenant");

for (const sql of ["commit", "set role enid_test_admin", "reset role", `select set_config('enid.org_id', '${B}', true)`]) {
  await assert.rejects(
    app.withTenant(A, (tx) => tx.query(sql)),
    TenantStatementError,
    sql,
  );
}
await assert.rejects(
  app.withTenant(A, (tx) => tx.query(`select 1; commit`)),
  /cannot insert multiple commands/,
);
ok("a callback cannot end the transaction, switch role, change the tenant, or send two statements");

const kept: { tx?: Tx } = {};
await app.withTenant(A, async (tx) => {
  kept.tx = tx;
});
assert.ok(kept.tx);
await assert.rejects(kept.tx.query(`select 1`), /used after its withTenant callback finished/);
ok("a tx kept after its callback cannot be used");

for (const bad of ["not-a-uuid", `${A}' or true --`, "", A.toUpperCase() + "x"]) {
  await assert.rejects(
    app.withTenant(bad, async () => undefined),
    (e: Error) => e instanceof TypeError && /needs the organization's id as a UUID/.test(e.message),
    bad,
  );
}
assert.deepEqual(await app.withTenant(A.toUpperCase(), async (tx) => tx.orgId), A);
ok("the org id must be a UUID; uppercase is accepted and normalized");

/* ---------- a session the server ends ---------- */
// The platform's freeze and provisioning end a site's sessions (pg_terminate_backend). One ended
// while its transaction waits on the app, with no query running, made pg emit the server's error
// on the pooled client, and that ended the whole process. Now the transaction fails with
// PostgreSQL's reason, and the next one gets a new connection.
const endedMidway = await app
  .withTenant(A, async (tx) => {
    const pid = (await tx.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
    await db.query("select pg_terminate_backend($1)", [pid]);
    // The app's own work, with no query running, until the session is gone.
    for (let i = 0; i < 200 && (await db.query("select 1 from pg_stat_activity where pid = $1", [pid])).rows.length; i++)
      await new Promise((r) => setTimeout(r, 25));
    await new Promise((r) => setTimeout(r, 50));
    return "committed";
  })
  .catch((e: unknown) => (e as { code?: string }).code ?? String(e));
assert.equal(endedMidway, "57P01", "the transaction fails with PostgreSQL's reason: terminated by an administrator");
const afterwards = await app.withTenant(A, (tx) => tx.query<{ n: number }>("select count(*)::int as n from projects"));
assert.equal(afterwards.rows[0]?.n, 1, "the next transaction runs on a new connection (the pool holds one)");
ok("a session PostgreSQL ends mid-transaction fails that transaction with its reason; the process and the pool carry on");

// The listener lives only while a client is out of the pool: many transactions add none for good.
const warnings: string[] = [];
const onWarning = (w: Error) => void warnings.push(w.name);
process.on("warning", onWarning);
for (let i = 0; i < 25; i++) await app.withTenant(A, (tx) => tx.query("select 1"));
await new Promise((r) => setImmediate(r));
process.off("warning", onWarning);
assert.deepEqual(
  warnings.filter((n) => n === "MaxListenersExceededWarning"),
  [],
  "no listener is left on a pooled client",
);
// The callback's own error is kept as it is, also when its connection ended too.
await assert.rejects(
  app.withTenant(A, async () => {
    throw new RangeError("the caller's own error");
  }),
  (e: Error) => e instanceof RangeError && e.message === "the caller's own error",
);
ok("the listener is removed after each transaction, and a callback's own error is kept as it is");

await app.close();
await assert.rejects(
  app.withTenant(A, async () => undefined),
  /after close\(\)/,
);
ok("withTenant after close() is refused");

console.log(`\n${passed} checks passed`);
await db.close();
