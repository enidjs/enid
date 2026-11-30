/**
 * The PostgreSQL driver on a real PostgreSQL (security-critical: provisioning and the grants).
 * Two sites on one server, attacked from each other: site A's login cannot connect to B's
 * database (or postgres, or template1), cannot read B's rows, and no admin credential outlives
 * provisioning. Then password rotation, a failed provisioning, sessions the server ends mid-way,
 * restore, and delete.
 *
 * Run: DATABASE_URL=postgres://<superuser>@localhost:5432/postgres tsx test/postgres.pg.test.ts
 * (pnpm test:pg). On PostgreSQL before 16 it checks the driver refuses, and stops there.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { connectAsApp, withAdmin, withAdminSession } from "@enidjs/postgres";
import { databaseNames, postgresDriver, type Backup, type BackupSource } from "../src/index";
import { done, memoryBroker, must, ok, refuses } from "./helpers";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("postgres.pg.test.ts needs DATABASE_URL: a superuser on a PostgreSQL server (pnpm test:pg sets it in CI).");

/** The superuser's own URL, to another database. */
const asAdmin = (database: string) => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};
const asLogin = (user: string, password: string, database: string) => {
  const u = new URL(url);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(password);
  u.pathname = `/${database}`;
  return u.toString();
};
const admin = new pg.Client({ connectionString: url });
await admin.connect();
const q = async <R extends pg.QueryResultRow = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await admin.query<R>(sql, params)).rows;

/** Tries to connect; returns the error's SQLSTATE, or "connected". */
async function tryConnect(connectionString: string): Promise<string> {
  const c = new pg.Client({ connectionString });
  c.on("error", () => undefined); // The driver may end any session; that must not end this process.
  try {
    await c.connect();
    await c.end();
    return "connected";
  } catch (e) {
    await c.end().catch(() => undefined);
    return (e as { code?: string }).code ?? String(e);
  }
}

const version = Number((await q<{ v: string }>("select current_setting('server_version_num') as v"))[0]?.v);
const tag = randomBytes(3).toString("hex");
const A = `ta${tag}`;
const B = `tb${tag}`;
const passwords: Record<string, string> = {
  [`site/${A}/db`]: randomBytes(24).toString("base64url"),
  [`site/${B}/db`]: randomBytes(24).toString("base64url"),
  [`site/${A}/db-2`]: randomBytes(24).toString("base64url"),
  [`site/${A}/short`]: "too-short",
};
const broker = memoryBroker(passwords);

/** Backups for the test: a snapshot is a template copy of the database; loading copies it into the target. */
const snapshots: { id: string; backup: Backup }[] = [];
const loaderSaw: unknown[] = [];
const backups: BackupSource = {
  async latest(id, at) {
    return snapshots
      .filter((s) => s.id === id && s.backup.takenAt.getTime() <= at.getTime())
      .sort((a, b) => b.backup.takenAt.getTime() - a.backup.takenAt.getTime())[0]?.backup;
  },
  async load(backup, target) {
    // The loader is given a short-lived login with the site owner's rights, never the platform's.
    const c = new pg.Client(typeof target.connection === "string" ? { connectionString: target.connection } : target.connection);
    await c.connect();
    const who = (
      await c.query<{ user: string; superuser: boolean }>(
        "select current_user as user, rolsuper as superuser from pg_roles where rolname = current_user",
      )
    ).rows[0];
    await c.end();
    loaderSaw.push(who);
    // Recreating the database is what a careless loader might do: the driver must close it again.
    await q(`drop database ${admin.escapeIdentifier(target.database)}`);
    await q(`create database ${admin.escapeIdentifier(target.database)} template ${admin.escapeIdentifier(backup.id)}`);
  },
};

const isTestDatabase = (name: string) => !name.startsWith("enid_s_") && name !== "postgres" && name !== "template1";
const driver = postgresDriver({ admin: url, secrets: broker, backups, unmanagedDatabases: isTestDatabase });
const spec = (id: string, ref = `site/${id}/db`) => ({ id, orgId: randomUUID(), projectId: randomUUID(), passwordRef: ref });

if (version < 160000) {
  await refuses(driver.createDatabase(spec(A)), "unsupported", /16 or later/);
  ok(`PostgreSQL ${Math.floor(version / 10000)} is refused: before 16, CREATEROLE reaches every login`);
  await admin.end();
  done("postgres.pg.test.ts");
  process.exit(0);
}

const a = databaseNames(A);
const b = databaseNames(B);
const specA = spec(A);
const specB = spec(B);
// What the shared test server allowed before, restored at the end.
const systemAcl = await q<{ name: string; acl: string | null }>(
  "select datname as name, datacl::text as acl from pg_database where datname in ('postgres', 'template1')",
);

try {
  /* ---------- two sites ---------- */
  const first = await driver.createDatabase(specA);
  assert.equal(first.database, a.database);
  assert.equal(first.login, a.login);
  assert.ok(first.migrated.length > 0, "the first provisioning applies the migrations");
  assert.deepEqual(Object.keys(first).sort(), ["database", "id", "login", "migrated"], "names come back, never a credential");
  await driver.createDatabase(specB);
  for (const [id, s, n] of [
    [A, specA, a],
    [B, specB, b],
  ] as const) {
    const storage = await connectAsApp(asLogin(n.login, must(passwords[`site/${id}/db`]), n.database));
    try {
      const rows = await storage.withTenant(s.orgId, (tx) => tx.query<{ id: string }>("select id::text from projects"));
      assert.deepEqual(
        rows.rows.map((r) => r.id),
        [s.projectId],
      );
    } finally {
      await storage.close();
    }
  }
  ok("each site's login connects to its own database as a plain member of enid_app, and reads its own project");

  /* ---------- the cross-site attack ---------- */
  const pwA = must(passwords[`site/${A}/db`]);
  for (const db of [b.database, "postgres", "template1"])
    assert.equal(await tryConnect(asLogin(a.login, pwA, db)), "42501", `A's login is refused by ${db} (permission denied for database)`);
  ok("site A's login is refused by B's database, postgres, and template1");

  const reach = await q<{ login: string; db: string }>(
    `select r.rolname as login, d.datname as db from pg_roles r cross join pg_database d
      where r.rolname = any($1) and d.datallowconn and has_database_privilege(r.oid, d.oid, 'CONNECT')
        and (d.datname like 'enid\\_s\\_%' or d.datname in ('postgres', 'template1')) order by 1, 2`,
    [[a.login, b.login, "enid_app"]],
  );
  assert.deepEqual(reach, [
    { login: a.login, db: a.database },
    { login: b.login, db: b.database },
  ]);
  ok("from the catalog: each login reaches its own database only, and enid_app reaches none");

  // A's own connection cannot see into B's database by any name: there is no cross-database query in PostgreSQL,
  // and A's login has no dblink or foreign-data wrapper. Checked: neither extension is installed for it.
  const own = await connectAsApp(asLogin(a.login, pwA, a.database));
  try {
    const ext = await own.withTenant(specA.orgId, (tx) =>
      tx.query<{ n: number }>("select count(*)::int as n from pg_extension where extname in ('dblink', 'postgres_fdw')"),
    );
    assert.equal(ext.rows[0]?.n, 0);
    const other = await own.withTenant(specB.orgId, (tx) => tx.query<{ n: number }>("select count(*)::int as n from projects"));
    assert.equal(other.rows[0]?.n, 0, "with B's organization id set, A's database holds none of B's rows");
  } finally {
    await own.close();
  }
  ok("with B's organization id, A's login reads no rows of B's: they are in a database it cannot open");

  /* ---------- the admin connection is gone ---------- */
  const leftovers = await q("select rolname from pg_roles where rolname = any($1)", [[a.admin, b.admin]]);
  assert.deepEqual(leftovers, [], "no temporary admin remains");
  const owners = await q<{ rolname: string; rolcanlogin: boolean; members: number }>(
    `select r.rolname, r.rolcanlogin, (select count(*)::int from pg_auth_members m where m.roleid = r.oid) as members from pg_roles r where r.rolname = any($1) order by 1`,
    [[a.owner, b.owner]],
  );
  assert.deepEqual(
    owners.map((o) => [o.rolcanlogin, o.members]),
    [
      [false, 0],
      [false, 0],
    ],
    "the owner roles cannot log in and have no members",
  );
  const memberships = await q<{ role: string; grantor: string }>(
    `select g.rolname as role, pg_get_userbyid(m.grantor) as grantor from pg_auth_members m join pg_roles g on g.oid = m.roleid join pg_roles u on u.oid = m.member where u.rolname = $1`,
    [a.login],
  );
  assert.deepEqual(
    memberships.map((m) => m.role),
    ["enid_app"],
    "A's login is a member of enid_app only",
  );
  const login = (
    await q<Record<string, unknown>>(
      "select rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolconnlimit from pg_roles where rolname = $1",
      [a.login],
    )
  )[0];
  assert.deepEqual(login, { rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false, rolconnlimit: 20 });
  const notOwned = await (async () => {
    const c = new pg.Client({ connectionString: asAdmin(a.database) });
    await c.connect();
    try {
      return (
        await c.query<{ name: string }>(
          `select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ('public', 'enid') and pg_get_userbyid(c.relowner) <> $1`,
          [a.owner],
        )
      ).rows;
    } finally {
      await c.end();
    }
  })();
  assert.deepEqual(notOwned, [], "everything in A's database belongs to its owner role");
  ok(
    "after provisioning: no temporary admin, owner roles with no login or members, the login is enid_app's alone, everything owned by the owner role",
  );

  /* ---------- provisioning again rotates the password ---------- */
  const again = await driver.createDatabase({ ...specA, passwordRef: `site/${A}/db-2` });
  assert.deepEqual(again.migrated, [], "nothing new to migrate");
  assert.equal(await tryConnect(asLogin(a.login, pwA, a.database)), "28P01", "the old password fails");
  assert.equal(await tryConnect(asLogin(a.login, must(passwords[`site/${A}/db-2`]), a.database)), "connected", "the new one works");
  assert.deepEqual(await q("select rolname from pg_roles where rolname = $1", [a.admin]), []);
  ok("provisioning again sets the new password, the old one fails, and the temporary admin is gone again");

  /* ---------- a failed provisioning ---------- */
  await refuses(driver.createDatabase({ ...specA, passwordRef: `site/${A}/short` }), "server", /password/);
  assert.deepEqual(
    await q("select rolname from pg_roles where rolname = $1", [a.admin]),
    [],
    "the temporary admin was dropped after the failure",
  );
  assert.equal(await tryConnect(asLogin(a.login, must(passwords[`site/${A}/db-2`]), a.database)), "connected", "the site still works");
  ok("a failed provisioning drops the temporary admin and leaves the site as it was");

  /* ---------- sessions the server ends mid-way ---------- */
  {
    // An admin session ended while it waits between statements (no query running): pg emits the
    // server's error on the client, which ended the whole process before. Now the next query says why.
    for (const [name, open] of [
      ["withAdmin", withAdmin],
      ["withAdminSession", withAdminSession],
    ] as const) {
      const outcome = await open(url, async (tx) => {
        const pid = (await tx.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
        await q("select pg_terminate_backend($1)", [pid]);
        await new Promise((r) => setTimeout(r, 300)); // Idle: the termination arrives with no query running.
        return tx.query("select 1").then(
          () => "answered",
          (e: unknown) => (e as { code?: string }).code ?? String(e),
        );
      }).catch((e: unknown) => `threw ${(e as { code?: string }).code ?? String(e)}`);
      assert.match(outcome, /57P01|terminat/, `${name}: the next query rejects with the server's reason (${outcome})`);
    }

    // The server ends the temporary admin's sessions again and again while provisioning runs.
    const pw2 = must(passwords[`site/${A}/db-2`]);
    let ended = 0;
    const outcomes = new Set<string>();
    for (let i = 0; i < 30 && ended === 0; i++) {
      let running = true;
      const killer = (async () => {
        while (running) {
          ended += (
            await q<{ t: boolean }>("select pg_terminate_backend(pid) as t from pg_stat_activity where usename = $1", [a.admin])
          ).filter((r) => r.t).length;
          await new Promise((r) => setImmediate(r));
        }
      })();
      try {
        await driver.createDatabase({ ...specA, passwordRef: `site/${A}/db-2` });
        outcomes.add("provisioned");
      } catch (e) {
        outcomes.add(`refused ${(e as { code?: string }).code ?? String(e)}`);
      } finally {
        running = false;
        await killer;
      }
    }
    assert.ok(ended > 0, "a session was ended mid-provisioning");
    for (const o of outcomes) assert.match(o, /^(provisioned|refused server)$/, "provisioned, or refused as a server error, never a crash");
    // Still here, and provisioning again puts everything right.
    await driver.createDatabase({ ...specA, passwordRef: `site/${A}/db-2` });
    assert.equal(await tryConnect(asLogin(a.login, pw2, a.database)), "connected");
    assert.deepEqual(await q("select rolname from pg_roles where rolname = $1", [a.admin]), [], "no temporary admin left");
  }
  ok("a session the server ends mid-way is a refusal with its reason, never a crash; provisioning again puts it right");

  /* ---------- restore ---------- */
  await q("select pg_terminate_backend(pid) from pg_stat_activity where datname = $1", [a.database]);
  const snap = `enid_snap_${tag}`;
  await q(`create database ${snap} template ${a.database}`);
  snapshots.push({ id: A, backup: { id: snap, takenAt: new Date(Date.now() - 60_000) } });
  {
    const c = new pg.Client({ connectionString: asAdmin(a.database) });
    await c.connect();
    await c.query("insert into projects (id, org_id, slug, name) values ($1, $2, 'later', 'Added after the backup')", [
      randomUUID(),
      specA.orgId,
    ]);
    await c.end();
  }
  await refuses(driver.restore(A, new Date(Date.now() - 3_600_000)), "not_found", /no backup/);
  const restored = await driver.restore(A, new Date());
  assert.equal(restored.backup.id, snap, "the newest backup at or before the time asked is used");
  assert.match(restored.keptAs, new RegExp(a.copies));
  const after = await connectAsApp(asLogin(a.login, must(passwords[`site/${A}/db-2`]), a.database));
  try {
    const rows = await after.withTenant(specA.orgId, (tx) => tx.query<{ slug: string }>("select slug from projects order by slug"));
    assert.deepEqual(
      rows.rows.map((r) => r.slug),
      ["site"],
      "the project added after the backup is gone",
    );
  } finally {
    await after.close();
  }
  for (const db of [restored.keptAs, b.database])
    assert.equal(await tryConnect(asLogin(a.login, must(passwords[`site/${A}/db-2`]), db)), "42501", `A cannot open ${db}`);
  assert.equal(
    await tryConnect(asLogin(b.login, must(passwords[`site/${B}/db`]), a.database)),
    "42501",
    "B cannot open A's restored database",
  );
  assert.equal(await tryConnect(asLogin(b.login, must(passwords[`site/${B}/db`]), b.database)), "connected", "B is untouched");
  const acl = (await q<{ acl: string }>("select datacl::text as acl from pg_database where datname = $1", [a.database]))[0]?.acl ?? "";
  assert.doesNotMatch(acl, /(^|[{,])=[A-Za-z]*c/, "PUBLIC has no CONNECT on the restored database, though the loader recreated it");
  await q(`drop database ${snap}`);
  assert.deepEqual(
    loaderSaw,
    [{ user: `${a.database}__restore`, superuser: false }],
    "the loader ran as the site's short-lived restore login",
  );
  assert.deepEqual(await q("select rolname from pg_roles where rolname = $1", [`${a.database}__restore`]), [], "which is gone after");
  ok("restore loads the newest backup before the time, keeps the old database closed, and leaves B untouched");

  /* ---------- the platform's freeze: the site reads, PostgreSQL refuses its writes ---------- */
  {
    const pw = must(passwords[`site/${A}/db-2`]);
    const asA = async () => {
      const c = new pg.Client({ connectionString: asLogin(a.login, pw, a.database) });
      // Provisioning ends the login's sessions while these run; an ended idle session emits 'error'.
      c.on("error", () => undefined);
      await c.connect();
      await c.query("select set_config('enid.org_id', $1, false)", [specA.orgId]);
      return c;
    };
    const write = async () => {
      const c = await asA();
      try {
        await c.query("insert into orgs (id, name) values ($1, 'x') on conflict do nothing", [specA.orgId]);
        return "written";
      } catch (e) {
        return (e as { code?: string }).code ?? String(e);
      } finally {
        await c.end();
      }
    };
    assert.equal(await write(), "written", "before the freeze, the site writes");
    const held = new pg.Client({ connectionString: asLogin(a.login, pw, a.database) });
    await held.connect();
    held.on("error", () => undefined);
    await held.query("begin");
    const lock = await driver.freezeDatabase(A);
    assert.deepEqual(lock, { id: A, frozen: true, writable: false });
    await assert.rejects(held.query("select 1"), "a session open across the freeze is ended");
    await held.end().catch(() => undefined);
    assert.equal(await write(), "42501", "every write is refused by PostgreSQL");
    const c = await asA();
    try {
      // As the app itself does it: SET LOCAL ROLE enid_app in each transaction (withTenant).
      await c.query("begin");
      await c.query("set local role enid_app");
      assert.equal((await c.query<{ n: number }>("select count(*)::int as n from projects")).rows[0]?.n, 1, "reads work, as enid_app");
      await assert.rejects(
        c.query("insert into orgs (id, name) values (gen_random_uuid(), 'y')"),
        /permission denied/,
        "and as enid_app it cannot write either",
      );
      await c.query("rollback");
      for (const sql of [
        "select lo_create(0)",
        "select lo_from_bytea(0, 'x')",
        "select pg_logical_emit_message(false, 'p', 'x')",
        "create temp table t (x int)",
        "create table public.t (x int)",
      ])
        await assert.rejects(c.query(sql), /permission denied/, `${sql} is refused`);
    } finally {
      await c.end();
    }
    // The app's own connection and transaction, as the site runs them.
    const app = await connectAsApp(asLogin(a.login, pw, a.database));
    try {
      const rows = await app.withTenant(specA.orgId, (tx) => tx.query<{ n: number }>("select count(*)::int as n from projects"));
      assert.equal(rows.rows[0]?.n, 1, "the app's withTenant reads while frozen");
      await assert.rejects(
        app.withTenant(specA.orgId, (tx) => tx.query("insert into orgs (id, name) values ($1, 'z') on conflict do nothing", [specA.orgId])),
        /permission denied/,
      );
    } finally {
      await app.close();
    }
    // Provisioning again, with the site trying to write all the while: nothing gets in.
    let attempts = 0;
    let written = 0;
    let stop = false;
    const hammer = (async () => {
      while (!stop) {
        attempts++;
        if ((await write().catch(() => "error")) === "written") written++;
      }
    })();
    await driver.createDatabase({ ...specA, passwordRef: `site/${A}/db-2` });
    stop = true;
    await hammer;
    assert.ok(attempts > 0);
    assert.equal(written, 0, `no write got in during provisioning (${attempts} tries)`);
    assert.deepEqual(await driver.databaseLock(A), { id: A, frozen: true, writable: false }, "provisioning again keeps it frozen");
    assert.equal(await write(), "42501");
    assert.deepEqual(await driver.databaseLock(B), { id: B, frozen: false, writable: true }, "B is not touched");
    // A frozen site restored from a backup taken before the freeze is still frozen.
    await q("select pg_terminate_backend(pid) from pg_stat_activity where datname = $1", [a.database]);
    await driver.unfreezeDatabase(A);
    const before = `enid_snap2_${tag}`;
    await q(`create database ${before} template ${a.database}`);
    await driver.freezeDatabase(A);
    snapshots.push({ id: A, backup: { id: before, takenAt: new Date() } });
    await driver.restore(A, new Date(Date.now() + 1000));
    await q(`drop database ${before}`);
    assert.deepEqual(await driver.databaseLock(A), { id: A, frozen: true, writable: false }, "a restore keeps the freeze");
    assert.equal(await write(), "42501");
    assert.deepEqual(await driver.unfreezeDatabase(A), { id: A, frozen: false, writable: true });
    assert.equal(await write(), "written", "unfrozen, it writes again");
    await refuses(driver.freezeDatabase("nosuch-site"), "not_found");
    ok(
      "freeze: the app connects and reads (as enid_app too), PostgreSQL refuses every write, large objects included; open sessions end; provisioning and restore keep it; unfreeze restores it",
    );
  }

  /* ---------- ids that are prefixes of each other (fixes from the review) ---------- */
  const P = `tp${tag}`;
  const relatives = [`${P}-admin`, `${P}-owner`, `${P}-kitchen`, `${P}-r1`];
  for (const id of [P, ...relatives]) passwords[`site/${id}/db`] = randomBytes(24).toString("base64url");
  // Provisioned at once: the driver's lock makes them take turns.
  await Promise.all([P, ...relatives].map((id) => driver.createDatabase(spec(id))));
  await driver.createDatabase(spec(P)).catch(() => undefined);
  await driver.deleteDatabase(P);
  for (const id of relatives) {
    const n = databaseNames(id);
    assert.equal(
      await tryConnect(asLogin(n.login, must(passwords[`site/${id}/db`]), n.database)),
      "connected",
      `${id} survives deleting ${P}`,
    );
    await driver.deleteDatabase(id);
  }
  assert.deepEqual(await q("select datname from pg_database where datname like $1", [`enid_s_tp${tag}%`]), []);
  ok("sites whose ids extend another's (-admin, -owner, -kitchen, -r1) are provisioned together and survive the other's delete");

  /* ---------- delete ---------- */
  await driver.deleteDatabase(A);
  assert.deepEqual(
    await q("select datname from pg_database where datname like $1", [`${a.database}%`]),
    [],
    "the database and its kept copy are gone",
  );
  assert.deepEqual(
    await q("select rolname from pg_roles where rolname = any($1)", [[a.login, a.admin, a.owner]]),
    [],
    "its login, admin, and owner are gone",
  );
  await driver.deleteDatabase(A);
  assert.equal(await tryConnect(asLogin(b.login, must(passwords[`site/${B}/db`]), b.database)), "connected");
  ok("delete removes the database, its copies, and its roles; deleting again does nothing; B still works");

  await refuses(driver.createDatabase({ ...spec(A), id: "Bad Id" }), "invalid_input", /id/);
  await refuses(driver.createDatabase({ ...spec(A), extra: 1 } as never), "invalid_input");
  ok("the spec is parsed strictly: bad ids and unknown keys are refused");
} finally {
  for (const id of [`tp${tag}`, `tp${tag}-admin`, `tp${tag}-owner`, `tp${tag}-kitchen`, `tp${tag}-r1`])
    await driver.deleteDatabase(id).catch(() => undefined);
  await driver.deleteDatabase(A).catch(() => undefined);
  await driver.deleteDatabase(B).catch(() => undefined);
  await q(`drop database if exists enid_snap_${tag}`).catch(() => undefined);
  // The shared test server's own databases get back what they allowed before.
  for (const { name, acl } of systemAcl) await q(`update pg_database set datacl = $1::aclitem[] where datname = $2`, [acl, name]);
  await admin.end();
}
done("postgres.pg.test.ts");
