/**
 * The PostgreSQL driver (hosting design, amendment of November 29): one database and one login per
 * site on the server's PostgreSQL. Security-critical: provisioning and the database grants.
 *
 * Why the grants are the boundary: enid_app is one role for the whole cluster, and every site's
 * login is a member of it, so every login inherits enid_app's table grants in every database.
 * What keeps sites apart is CONNECT: each site's database admits only its own login, and every
 * other database that accepts connections (other sites', postgres, template1) is closed to
 * PUBLIC, to enid_app, and to that login. Row-level security still applies inside a database; it
 * stops the app's own bugs, and CONNECT stops a compromised site.
 *
 * Names: site <id> has the database and login enid_s_<id> (hyphens become _), and the roles
 * enid_s_<id>__owner, __admin, and __restore; a restore's copies are enid_s_<id>__r<stamp> and
 * __k<stamp>. A site id never holds two _ in a row, so no site's name is another site's role or copy.
 *
 * Provisioning, for site <id>, one database operation on the server at a time (an advisory lock):
 * 1. As the platform's admin (a superuser, held by the control plane only): the owner role
 *    (NOLOGIN, no members); the database, created closed to connections, owned by it, its ACL
 *    closed, then opened; and a temporary admin: LOGIN, CREATEROLE (on PostgreSQL 16 and later
 *    that reaches only roles it has ADMIN on), a random password valid for 30 minutes by the
 *    server's clock, ADMIN on enid_app without inheriting it, and the owner role's rights.
 * 2. As the temporary admin: provisionDatabase (migrations, the site's login, the organization and
 *    project), with the login's password from the secret broker.
 * 3. As the platform, always, even when step 2 failed: enid_app granted to the login by the
 *    platform (grants the temporary admin made disappear with it), CONNECT to the login, a
 *    connection limit and timeouts, everything the temporary admin owns reassigned to the owner
 *    role, and the temporary admin dropped. Then every other database closed to the login, any
 *    session it or another login holds where it should not ended, and the result checked.
 * The caller gets names back, never a credential.
 */
import { randomBytes } from "node:crypto";
import type { SecretBroker } from "@enidjs/core";
import { NAMES } from "@enidjs/core";
import { provisionDatabase, scramVerifier, withAdminSession, type AdminTx, type ConnectionConfig } from "@enidjs/postgres";
import type { BackupSource, DatabaseDriver } from "./drivers";
import { Backup, DatabaseLock, DatabaseSpec, HostingError, parse, RestoreResult, SiteDatabase, SiteId } from "./schemas";

export interface PostgresDriverOptions {
  /**
   * The platform's admin login on the server's PostgreSQL, to its maintenance database (postgres):
   * a superuser, reached through an SSH tunnel. Held by the control plane only; never given to a site.
   */
  admin: ConnectionConfig;
  secrets: SecretBroker;
  /** Where restore reads backups from. Without it, restore is refused. */
  backups?: BackupSource;
  /** The most connections one site's login may hold, so one site cannot use up the server's. Default 20. */
  connectionLimit?: number;
  /**
   * Databases on this server the driver does not manage that may stay open to every login. Only
   * for a shared test server: in production the server holds site databases, postgres, and
   * template1, and the driver refuses to finish while any other database admits a site's login.
   */
  unmanagedDatabases?: (name: string) => boolean;
}

const APP_ROLE = NAMES.dbAppRole;
const PREFIX = `${NAMES.dbSchema}_s_`;
const MIN_VERSION = 160000;
/** Databases every PostgreSQL server has, which the driver closes to every site's login. */
const SYSTEM_DATABASES = new Set(["postgres", "template1"]);
const managed = (db: string): boolean => SYSTEM_DATABASES.has(db) || db.startsWith(PREFIX);
/** The lock that makes the driver's database operations take turns on one server. */
const LOCK = `${NAMES.dbSchema}.hosting.databases`;

export const databaseNames = (id: string) => {
  const base = `${PREFIX}${id.replace(/-/g, "_")}`;
  return {
    database: base,
    login: base,
    owner: `${base}__owner`,
    admin: `${base}__admin`,
    restorer: `${base}__restore`,
    /** A kept copy (k) or a restore in progress (r), exactly: <base>__k<stamp> or <base>__r<stamp>. */
    copies: `^${base}__[kr][0-9a-z]{1,16}$`,
    kept: (stamp: string) => `${base}__k${stamp}`,
    restoring: (stamp: string) => `${base}__r${stamp}`,
  };
};
type Names = ReturnType<typeof databaseNames>;

/** The admin connection, pointed at another database and, optionally, another login. */
function pointAt(config: ConnectionConfig, database: string, login?: { user: string; password: string }): ConnectionConfig {
  if (typeof config === "string") {
    const url = new URL(config);
    url.pathname = `/${encodeURIComponent(database)}`;
    if (login) {
      url.username = encodeURIComponent(login.user);
      url.password = encodeURIComponent(login.password);
    }
    return url.toString();
  }
  return { ...config, database, ...(login ? { user: login.user, password: login.password } : {}) };
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function postgresDriver(options: PostgresDriverOptions): DatabaseDriver {
  const admin = options.admin;
  const limit = options.connectionLimit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new HostingError("invalid_input", `The connection limit ${limit} is not between 1 and 1000. Use e.g. 20.`);
  const session = <T>(fn: (s: AdminTx) => Promise<T>, database?: string) =>
    withAdminSession(database ? pointAt(admin, database) : admin, fn).catch((e: unknown) => {
      if (e instanceof HostingError) throw e;
      throw new HostingError(
        "server",
        `PostgreSQL refused a step: ${messageOf(e)}. Check the server's PostgreSQL and the platform's admin login, then run the step again.`,
      );
    });

  /** Runs fn holding the driver's lock on its own connection, so database operations take turns. */
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> =>
    session(async (lock) => {
      await checkServer(lock);
      await lock.query("select pg_advisory_lock(hashtext($1))", [LOCK]);
      try {
        return await fn();
      } finally {
        await lock.query("select pg_advisory_unlock(hashtext($1))", [LOCK]).catch(() => undefined);
      }
    });

  async function checkServer(s: AdminTx): Promise<void> {
    const r = (
      await s.query<{ version: number; superuser: boolean }>(
        "select current_setting('server_version_num')::int as version, rolsuper as superuser from pg_roles where rolname = current_user",
      )
    ).rows[0];
    if (!r || r.version < MIN_VERSION)
      throw new HostingError(
        "unsupported",
        `This PostgreSQL is version ${r ? Math.floor(r.version / 10000) : "unknown"}. The database driver needs 16 or later: before 16, a CREATEROLE login could change any other site's login. Upgrade the server's PostgreSQL.`,
      );
    if (!r.superuser)
      throw new HostingError(
        "unsupported",
        "The platform's admin login is not a superuser. Connect the database driver as the server's PostgreSQL superuser (through the SSH tunnel).",
      );
  }

  const exists = async (s: AdminTx, sql: string, value: string) => (await s.query(sql, [value])).rowCount > 0;
  const roleExists = (s: AdminTx, name: string) => exists(s, "select 1 from pg_roles where rolname = $1", name);
  const databaseExists = (s: AdminTx, name: string) => exists(s, "select 1 from pg_database where datname = $1", name);

  /** Ends every session of these logins, or on these databases. */
  async function terminate(s: AdminTx, by: { logins?: string[]; databases?: string[] }): Promise<void> {
    await s.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and (usename = any($1::text[]) or datname = any($2::text[]))",
      [by.logins ?? [], by.databases ?? []],
    );
  }

  /** A password valid for 30 minutes by the server's clock: the verifier and the expiry to give CREATE ROLE. */
  async function shortLived(s: AdminTx): Promise<{ password: string; clause: string }> {
    const password = randomBytes(32).toString("base64url");
    const until = (await s.query<{ until: string }>("select (now() + interval '30 minutes')::text as until")).rows[0]?.until ?? "";
    return { password, clause: `password ${s.literal(scramVerifier(password))} valid until ${s.literal(until)}` };
  }

  /** Creates a database closed to every connection, closes its ACL, then opens it to connections. */
  async function createClosed(s: AdminTx, database: string, owner: string): Promise<void> {
    const d = s.identifier(database);
    await s.query(`create database ${d} owner ${s.identifier(owner)} template template0 allow_connections false`);
    await s.query(`revoke all on database ${d} from public`);
    await s.query(`alter database ${d} allow_connections true`);
  }

  /** Reassigns what a temporary login owns in the database to the owner role, then drops it. */
  async function dropTemporary(role: string, owner: string, database: string): Promise<void> {
    const present = await session(async (s) => {
      if (!(await roleExists(s, role))) return false;
      await s.query(`alter role ${s.identifier(role)} nologin password null`);
      await terminate(s, { logins: [role] });
      return true;
    });
    if (!present) return;
    if (await session((s) => databaseExists(s, database)))
      await session(async (s) => {
        await s.query(`reassign owned by ${s.identifier(role)} to ${s.identifier(owner)}`);
        await s.query(`drop owned by ${s.identifier(role)}`);
      }, database);
    await session((s) => s.query(`drop role if exists ${s.identifier(role)}`));
  }

  /**
   * Closes every database but the site's own to its login (site databases, postgres, and template1
   * to PUBLIC and enid_app as well), takes CONNECT on its own database from anyone but its login
   * and owner, and ends every session that is now where it should not be. Then checks, from the
   * catalog, that the login can connect to its own database and nothing else.
   */
  async function closeOthers(s: AdminTx, n: Names): Promise<void> {
    const dbs = (await s.query<{ name: string }>("select datname as name from pg_database where datallowconn")).rows.map((r) => r.name);
    const app = s.identifier(APP_ROLE);
    const login = s.identifier(n.login);
    for (const db of dbs) {
      const d = s.identifier(db);
      if (managed(db)) await s.query(`revoke connect, temporary on database ${d} from public, ${app}`);
      if (db !== n.database) await s.query(`revoke connect, temporary on database ${d} from ${login}`);
    }
    const strangers = (
      await s.query<{ name: string }>(
        `select distinct pg_get_userbyid(a.grantee) as name from pg_database d, aclexplode(d.datacl) a
          where d.datname = $1 and a.grantee <> 0 and pg_get_userbyid(a.grantee) <> all($2::text[])`,
        [n.database, [n.login, n.owner]],
      )
    ).rows.map((r) => r.name);
    for (const role of strangers) await s.query(`revoke all on database ${s.identifier(n.database)} from ${s.identifier(role)}`);
    // Sessions opened before the revokes do not end by themselves.
    await s.query(
      `select pg_terminate_backend(pid) from pg_stat_activity
        where pid <> pg_backend_pid() and datname is not null and usename <> session_user
          and ((usename = $1 and datname <> $2) or (datname = $2 and usename <> all($3::text[])))`,
      [n.login, n.database, [n.login, n.admin, n.restorer]],
    );
    const open = (
      await s.query<{ name: string }>(
        "select datname as name from pg_database where datallowconn and datname <> $2 and has_database_privilege($1, oid, 'CONNECT') order by 1",
        [n.login, n.database],
      )
    ).rows
      .map((r) => r.name)
      .filter((db) => managed(db) || !options.unmanagedDatabases?.(db));
    if (open.length)
      throw new HostingError(
        "conflict",
        `The login ${n.login} can still connect to ${open.join(", ")}, which every login can reach. Revoke CONNECT from PUBLIC on ${open.length > 1 ? "them" : "it"} (or remove ${open.length > 1 ? "them" : "it"}), then run createDatabase again.`,
      );
    const own = (await s.query("select 1 where has_database_privilege($1, $2, 'CONNECT')", [n.login, n.database])).rowCount;
    if (!own)
      throw new HostingError("server", `The login ${n.login} cannot connect to its own database ${n.database}. Run createDatabase again.`);
  }

  /*
   * The platform's freeze. enid_app is one role for the whole cluster, but its rights in a site's
   * database are that database's own ACLs: a freeze revokes enid_app's write rights in that one
   * database (tables, columns, sequences, CREATE on schemas), after recording them in the
   * platform's own tables in the maintenance database, where no site can connect. The login keeps
   * its usual membership, so the app (withTenant's SET LOCAL ROLE enid_app) connects and reads,
   * and PostgreSQL refuses every write. Unfreezing grants back exactly what was recorded. Grants
   * only: no code of the site's runs.
   */
  const ensurePlatformTables = async (s: AdminTx) => {
    await s.query(
      "create table if not exists enid_platform_locks (database text primary key, frozen_at timestamptz not null default now())",
    );
    await s.query(
      "create table if not exists enid_platform_frozen_grants (database text not null, kind text not null, object text not null, column_name text not null default '', privilege text not null, primary key (database, kind, object, column_name, privilege))",
    );
    await s.query("revoke all on enid_platform_locks, enid_platform_frozen_grants from public");
  };

  const isFrozen = async (s: AdminTx, database: string) =>
    (await s.query("select 1 from enid_platform_locks where database = $1", [database])).rowCount > 0;

  /** Built-in functions that write outside the tables' privileges (large objects, WAL messages): off for PUBLIC in every site database. */
  const WRITE_FUNCTIONS =
    "'lo_create', 'lo_creat', 'lo_from_bytea', 'lo_put', 'lowrite', 'lo_import', 'lo_unlink', 'lo_truncate', 'lo_truncate64', 'lo_open', 'pg_logical_emit_message'";
  async function closeWriteFunctions(database: string): Promise<void> {
    await session(async (s) => {
      const fns = (
        await s.query<{ sig: string }>(
          `select p.oid::regprocedure::text as sig from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'pg_catalog' and p.proname in (${WRITE_FUNCTIONS})`,
        )
      ).rows.map((r) => r.sig);
      for (const f of fns) await s.query(`revoke execute on function ${f} from public`);
    }, database);
  }

  type Grant = { kind: "table" | "column" | "sequence" | "schema"; object: string; column_name: string; privilege: string };
  const USER_SCHEMA = "ns.nspname not like 'pg\\_%' and ns.nspname <> 'information_schema'";

  /** Records, then takes away, enid_app's write rights in the database; rolls back the login's prepared transactions. */
  async function freezeIn(n: Names, database: string): Promise<void> {
    await session(ensurePlatformTables);
    await session((s) => s.query("insert into enid_platform_locks (database) values ($1) on conflict do nothing", [database]));
    const grants = await session(async (s) => {
      const app = `(select oid from pg_roles where rolname = ${s.literal(APP_ROLE)})`;
      return (
        await s.query<Grant>(
          `select 'table' as kind, c.oid::regclass::text as object, '' as column_name, a.privilege_type as privilege
             from pg_class c join pg_namespace ns on ns.oid = c.relnamespace, aclexplode(c.relacl) a
            where ${USER_SCHEMA} and c.relkind in ('r', 'p', 'v', 'm', 'f') and a.grantee = ${app} and a.privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
           union all
           select 'sequence', c.oid::regclass::text, '', a.privilege_type
             from pg_class c join pg_namespace ns on ns.oid = c.relnamespace, aclexplode(c.relacl) a
            where ${USER_SCHEMA} and c.relkind = 'S' and a.grantee = ${app} and a.privilege_type in ('USAGE', 'UPDATE')
           union all
           select 'column', t.attrelid::regclass::text, t.attname::text, a.privilege_type
             from pg_attribute t join pg_class c on c.oid = t.attrelid join pg_namespace ns on ns.oid = c.relnamespace, aclexplode(t.attacl) a
            where ${USER_SCHEMA} and a.grantee = ${app} and a.privilege_type in ('INSERT', 'UPDATE', 'REFERENCES')
           union all
           select 'schema', ns.nspname::text, '', a.privilege_type
             from pg_namespace ns, aclexplode(ns.nspacl) a
            where ${USER_SCHEMA} and a.grantee = ${app} and a.privilege_type = 'CREATE'`,
        )
      ).rows;
    }, database);
    // Recorded before anything is taken away, so a failure half way loses nothing.
    await session(async (s) => {
      for (const g of grants)
        await s.query(
          "insert into enid_platform_frozen_grants (database, kind, object, column_name, privilege) values ($1, $2, $3, $4, $5) on conflict do nothing",
          [database, g.kind, g.object, g.column_name, g.privilege],
        );
    });
    await session(async (s) => {
      const app = s.identifier(APP_ROLE);
      for (const g of grants) {
        if (g.kind === "table") await s.query(`revoke ${g.privilege} on table ${g.object} from ${app}`);
        else if (g.kind === "sequence") await s.query(`revoke ${g.privilege} on sequence ${g.object} from ${app}`);
        else if (g.kind === "column")
          await s.query(`revoke ${g.privilege} (${s.identifier(g.column_name)}) on table ${g.object} from ${app}`);
        else await s.query(`revoke create on schema ${s.identifier(g.object)} from ${app}`);
      }
      // A prepared transaction outlives a session and could be committed after the freeze.
      const prepared = (
        await s.query<{ gid: string }>("select gid from pg_prepared_xacts where database = current_database() and owner = $1", [n.login])
      ).rows;
      for (const p of prepared) await s.query(`rollback prepared ${s.literal(p.gid)}`);
    }, database);
    await closeWriteFunctions(database);
  }

  /** Grants back what freezeIn recorded for the database, and forgets the record. */
  async function unfreezeIn(database: string): Promise<void> {
    await session(ensurePlatformTables);
    const grants = (
      await session((s) =>
        s.query<Grant>("select kind, object, column_name, privilege from enid_platform_frozen_grants where database = $1", [database]),
      )
    ).rows;
    await session(async (s) => {
      const app = s.identifier(APP_ROLE);
      for (const g of grants) {
        // An object a later migration dropped is skipped.
        if (g.kind !== "schema" && !(await s.query<{ r: string | null }>("select to_regclass($1)::text as r", [g.object])).rows[0]?.r)
          continue;
        if (g.kind === "table") await s.query(`grant ${g.privilege} on table ${g.object} to ${app}`);
        else if (g.kind === "sequence") await s.query(`grant ${g.privilege} on sequence ${g.object} to ${app}`);
        else if (g.kind === "column") await s.query(`grant ${g.privilege} (${s.identifier(g.column_name)}) on table ${g.object} to ${app}`);
        else await s.query(`grant create on schema ${s.identifier(g.object)} to ${app}`);
      }
    }, database);
    await session(async (s) => {
      await s.query("delete from enid_platform_frozen_grants where database = $1", [database]);
      await s.query("delete from enid_platform_locks where database = $1", [database]);
    });
  }

  /** What the catalog says, from outside the site: frozen, and whether the login could write anything at all. */
  async function lockOf(n: Names, id: string) {
    const frozen = await session(async (s) => {
      await ensurePlatformTables(s);
      return isFrozen(s, n.database);
    });
    const writable = await session(async (s) => {
      const r = await s.query(
        `select 1 where
              exists (select 1 from pg_class c join pg_namespace ns on ns.oid = c.relnamespace where ${USER_SCHEMA}
                       and case when c.relkind in ('r', 'p', 'v', 'm', 'f')
                                then has_table_privilege($1, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') or has_any_column_privilege($1, c.oid, 'INSERT, UPDATE')
                                when c.relkind = 'S' then has_sequence_privilege($1, c.oid, 'USAGE, UPDATE')
                                else false end)
           or exists (select 1 from pg_namespace ns where ${USER_SCHEMA} and has_schema_privilege($1, ns.oid, 'CREATE'))
           or has_database_privilege($1, current_database(), 'CREATE, TEMPORARY')
           or exists (select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
                       where ((ns.nspname = 'pg_catalog' and p.proname in (${WRITE_FUNCTIONS})) or (${USER_SCHEMA} and p.prosecdef))
                         and has_function_privilege($1, p.oid, 'EXECUTE'))`,
        [n.login],
      );
      return r.rowCount > 0;
    }, n.database);
    return parse(DatabaseLock, { id, frozen, writable }, "database lock");
  }

  async function present(n: Names, id: string) {
    const ok = await session(async (s) => (await databaseExists(s, n.database)) && (await roleExists(s, n.login)));
    if (!ok) throw new HostingError("not_found", `Site ${id} has no database on this server. Create it with createDatabase first.`);
  }

  async function createDatabase(spec: ReturnType<typeof DatabaseSpec.parse>) {
    const n = databaseNames(spec.id);
    await session(async (s) => {
      const app = s.identifier(APP_ROLE);
      if (!(await roleExists(s, APP_ROLE))) await s.query(`create role ${app} nologin`);
      if (!(await roleExists(s, n.owner))) await s.query(`create role ${s.identifier(n.owner)} nologin noinherit`);
      const owner = (await s.query<Record<string, boolean>>("select rolcanlogin, rolsuper from pg_roles where rolname = $1", [n.owner]))
        .rows[0];
      const members = (
        await s.query(
          "select 1 from pg_auth_members m join pg_roles g on g.oid = m.roleid join pg_roles u on u.oid = m.member where g.rolname = $1 and u.rolname <> all($2::text[])",
          [n.owner, [n.admin, n.restorer]],
        )
      ).rowCount;
      if (owner?.rolcanlogin || owner?.rolsuper || members > 0)
        throw new HostingError(
          "conflict",
          `The role ${n.owner} exists with LOGIN, SUPERUSER, or members. It was left as it is. Inspect it on the server: it must be NOLOGIN with no members.`,
        );
      if (!(await databaseExists(s, n.database))) await createClosed(s, n.database, n.owner);
      const owned = (
        await s.query<{ owner: string }>("select pg_get_userbyid(datdba) as owner from pg_database where datname = $1", [n.database])
      ).rows[0];
      if (owned?.owner !== n.owner)
        throw new HostingError(
          "conflict",
          `The database ${n.database} exists and belongs to ${owned?.owner}, not ${n.owner}. It was left as it is. Inspect it on the server.`,
        );
      await s.query(`revoke all on database ${s.identifier(n.database)} from public`);
    });
    // A temporary admin left by a run that stopped half way is replaced.
    await dropTemporary(n.admin, n.owner, n.database);

    let temporary = "";
    const loginExisted = await session(async (s) => {
      const a = s.identifier(n.admin);
      const short = await shortLived(s);
      temporary = short.password;
      await s.query(`create role ${a} login createrole nosuperuser nocreatedb noreplication nobypassrls noinherit ${short.clause}`);
      await s.query(`grant ${s.identifier(APP_ROLE)} to ${a} with admin option, inherit false, set false`);
      await s.query(`grant ${s.identifier(n.owner)} to ${a} with inherit true, set true`);
      const existed = await roleExists(s, n.login);
      // To set a password again, the temporary admin needs ADMIN on the login (PostgreSQL 16).
      if (existed) await s.query(`grant ${s.identifier(n.login)} to ${a} with admin option, inherit false, set false`);
      return existed;
    });

    // A frozen site provisioned again: its login is shut out (CONNECT off, sessions ended) for the
    // whole of it, and gets CONNECT back only once the new migrations' grants are frozen too.
    const wasFrozen = await session(async (s) => {
      await ensurePlatformTables(s);
      if (!(await isFrozen(s, n.database))) return false;
      if (await roleExists(s, n.login)) {
        await s.query(`revoke connect on database ${s.identifier(n.database)} from ${s.identifier(n.login)}`);
        await terminate(s, { logins: [n.login] });
      }
      return true;
    });
    let migrated: string[] = [];
    let failure: unknown;
    try {
      const result = await options.secrets.use(spec.passwordRef, (password) =>
        provisionDatabase(pointAt(admin, n.database, { user: n.admin, password: temporary }), {
          appUser: n.login,
          appPassword: password,
          orgId: spec.orgId,
          projectId: spec.projectId,
          ...(spec.orgName ? { orgName: spec.orgName } : {}),
          ...(spec.projectName ? { projectName: spec.projectName } : {}),
          ...(spec.projectSlug ? { projectSlug: spec.projectSlug } : {}),
        }),
      );
      migrated = [...result.migrated];
    } catch (e) {
      failure = e;
    }
    temporary = "";

    // Always: the platform's own grants, then the temporary admin gone, then every other database
    // closed. A failure in any of these is reported, but never hides provisioning's own failure.
    const after: unknown[] = [];
    await session(async (s) => {
      if (!(await roleExists(s, n.login))) return;
      const login = s.identifier(n.login);
      await s.query(`grant ${s.identifier(APP_ROLE)} to ${login}`);
      if (!wasFrozen) await s.query(`grant connect on database ${s.identifier(n.database)} to ${login}`);
      await s.query(`alter role ${login} connection limit ${limit}`);
      await s.query(`alter role ${login} set statement_timeout = '60s'`);
      await s.query(`alter role ${login} set idle_in_transaction_session_timeout = '60s'`);
    }).catch((e: unknown) => after.push(e));
    await dropTemporary(n.admin, n.owner, n.database).catch((e: unknown) => after.push(e));
    await closeWriteFunctions(n.database).catch((e: unknown) => after.push(e));
    await (async () => {
      if (!wasFrozen || !(await session((s) => roleExists(s, n.login)))) return;
      // The new migrations' grants are frozen too, and only then may the login connect again.
      await freezeIn(n, n.database);
      await session((s) => s.query(`grant connect on database ${s.identifier(n.database)} to ${s.identifier(n.login)}`));
    })().catch((e: unknown) => after.push(e));
    await (async () => {
      if (await session((s) => roleExists(s, n.login))) await session((s) => closeOthers(s, n));
    })().catch((e: unknown) => after.push(e));

    if (failure) {
      if (failure instanceof HostingError) throw failure;
      throw new HostingError(
        "server",
        `Provisioning ${spec.id}'s database failed: ${messageOf(failure)}. The temporary admin was dropped; fix the cause and run createDatabase again.`,
      );
    }
    if (after[0]) throw after[0];
    if (!loginExisted && !(await session((s) => roleExists(s, n.login))))
      throw new HostingError("server", `Provisioning ${spec.id}'s database did not create its login. Run createDatabase again.`);
    return parse(SiteDatabase, { id: spec.id, database: n.database, login: n.login, migrated }, "database");
  }

  /** The site's kept copies and restores in progress, matched exactly and owned by its owner role. */
  async function copiesOf(s: AdminTx, n: Names): Promise<string[]> {
    return (
      await s.query<{ name: string }>(
        "select datname as name from pg_database where datname ~ $1 and pg_get_userbyid(datdba) = $2 order by 1",
        [n.copies, n.owner],
      )
    ).rows.map((r) => r.name);
  }

  async function restore(id: string, at: Date, backups: BackupSource) {
    const n = databaseNames(id);
    const present = await session(async (s) => (await databaseExists(s, n.database)) && (await roleExists(s, n.login)));
    if (!present) throw new HostingError("not_found", `Site ${id} has no database on this server. Create it with createDatabase first.`);
    const found = await backups.latest(id, at);
    if (!found)
      throw new HostingError("not_found", `There is no backup of ${id} taken at or before ${at.toISOString()}. Pick a later time.`);
    const backup = parse(Backup, found, "backup");
    if (backup.takenAt.getTime() > at.getTime())
      throw new HostingError("conflict", `The backup source gave a backup taken after ${at.toISOString()}. Fix the backup source.`);

    const stamp = Date.now().toString(36);
    const target = n.restoring(stamp);
    const keptAs = n.kept(stamp);
    // The loader gets a short-lived login with the owner role's rights only, never the platform's:
    // a backup holds what a site wrote, and is loaded as that site.
    let password = "";
    await session(async (s) => {
      await createClosed(s, target, n.owner);
      const short = await shortLived(s);
      password = short.password;
      const r = s.identifier(n.restorer);
      if (await roleExists(s, n.restorer)) await s.query(`drop role ${r}`);
      await s.query(`create role ${r} login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit ${short.clause}`);
      await s.query(`grant ${s.identifier(n.owner)} to ${r} with inherit true, set true`);
      await s.query(`grant connect on database ${s.identifier(target)} to ${r}`);
    });
    try {
      await backups.load(backup, { database: target, connection: pointAt(admin, target, { user: n.restorer, password }), owner: n.owner });
    } catch (e) {
      await dropTemporary(n.restorer, n.owner, target).catch(() => undefined);
      await session((s) => s.query(`drop database if exists ${s.identifier(target)} with (force)`)).catch(() => undefined);
      throw new HostingError("server", `Loading backup ${backup.id} failed: ${messageOf(e)}. The site's database was not changed.`);
    }
    await dropTemporary(n.restorer, n.owner, target);
    // The loader may have recreated the database: its owner and its closed ACL are set again, and
    // every session on it ended, before it takes the site's name.
    await session(async (s) => {
      if (!(await databaseExists(s, target)))
        throw new HostingError("server", `The backup source removed the database it was loading into (${target}). Fix the backup source.`);
      const t = s.identifier(target);
      await s.query(`alter database ${t} owner to ${s.identifier(n.owner)}`);
      await s.query(`revoke all on database ${t} from public`);
      const grantees = (
        await s.query<{ name: string }>(
          "select distinct pg_get_userbyid(a.grantee) as name from pg_database d, aclexplode(d.datacl) a where d.datname = $1 and a.grantee <> 0 and a.grantee <> d.datdba",
          [target],
        )
      ).rows.map((r) => r.name);
      for (const g of grantees) await s.query(`revoke all on database ${t} from ${s.identifier(g)}`);
      await terminate(s, { databases: [target] });
    });
    // A frozen site's restored database is frozen before it takes the site's name.
    await closeWriteFunctions(target);
    if (await session(async (s) => (await ensurePlatformTables(s), await isFrozen(s, n.database)))) await freezeIn(n, target);
    // The swap, undone if it cannot finish.
    await session(async (s) => {
      const login = s.identifier(n.login);
      const current = s.identifier(n.database);
      await s.query(`revoke connect on database ${current} from ${login}`);
      await terminate(s, { logins: [n.login], databases: [n.database] });
      await s.query(`alter database ${current} rename to ${s.identifier(keptAs)}`);
      try {
        await s.query(`alter database ${s.identifier(target)} rename to ${current}`);
      } catch (e) {
        await s.query(`alter database ${s.identifier(keptAs)} rename to ${current}`);
        await s.query(`grant connect on database ${current} to ${login}`);
        throw new HostingError(
          "server",
          `The restored database could not take the site's name: ${messageOf(e)}. The site was put back on its own database; run restore again.`,
        );
      }
      // The freeze's record now belongs to the restored database, under the site's name.
      await s.query("delete from enid_platform_frozen_grants where database = $1", [n.database]);
      await s.query("delete from enid_platform_locks where database = $1", [n.database]);
      await s.query("update enid_platform_frozen_grants set database = $2 where database = $1", [target, n.database]);
      await s.query("update enid_platform_locks set database = $2 where database = $1", [target, n.database]);
      await s.query(`grant connect on database ${current} to ${login}`);
      await closeOthers(s, n);
    });
    return parse(RestoreResult, { id, backup, keptAs }, "restore result");
  }

  return {
    createDatabase: async (input) => {
      const spec = parse(DatabaseSpec, input, "database");
      return exclusive(() => createDatabase(spec));
    },

    deleteDatabase: async (id) => {
      parse(SiteId, id, "site id");
      const n = databaseNames(id);
      return exclusive(() =>
        session(async (s) => {
          const all = [...((await databaseExists(s, n.database)) ? [n.database] : []), ...(await copiesOf(s, n))];
          for (const db of all) {
            const owner = (
              await s.query<{ owner: string }>("select pg_get_userbyid(datdba) as owner from pg_database where datname = $1", [db])
            ).rows[0]?.owner;
            if (owner !== n.owner)
              throw new HostingError(
                "conflict",
                `The database ${db} belongs to ${owner}, not ${n.owner}, so it was not removed. Inspect it on the server.`,
              );
          }
          for (const role of [n.login, n.admin, n.restorer])
            if (await roleExists(s, role)) await s.query(`alter role ${s.identifier(role)} nologin`);
          await terminate(s, { logins: [n.login, n.admin, n.restorer], databases: all });
          for (const db of all) await s.query(`drop database if exists ${s.identifier(db)} with (force)`);
          for (const role of [n.login, n.admin, n.restorer, n.owner]) await s.query(`drop role if exists ${s.identifier(role)}`);
          await ensurePlatformTables(s);
          await s.query("delete from enid_platform_frozen_grants where database = any($1::text[])", [all]);
          await s.query("delete from enid_platform_locks where database = any($1::text[])", [all]);
        }),
      );
    },

    freezeDatabase: async (id) => {
      parse(SiteId, id, "site id");
      const n = databaseNames(id);
      return exclusive(async () => {
        await present(n, id);
        await freezeIn(n, n.database);
        // A session opened before the freeze ends: privileges are checked per statement, but an open transaction is not.
        await session((s) => terminate(s, { logins: [n.login] }));
        return lockOf(n, id);
      });
    },

    unfreezeDatabase: async (id) => {
      parse(SiteId, id, "site id");
      const n = databaseNames(id);
      return exclusive(async () => {
        await present(n, id);
        await unfreezeIn(n.database);
        return lockOf(n, id);
      });
    },

    databaseLock: async (id) => {
      parse(SiteId, id, "site id");
      const n = databaseNames(id);
      return exclusive(async () => {
        await present(n, id);
        return lockOf(n, id);
      });
    },

    restore: async (id, at) => {
      parse(SiteId, id, "site id");
      if (!(at instanceof Date) || Number.isNaN(at.getTime()))
        throw new HostingError("invalid_input", "The time to restore to is not a date. Give a Date.");
      const backups = options.backups;
      if (!backups)
        throw new HostingError("unsupported", "This database driver has no backup source, so it cannot restore. Give it backups.");
      return exclusive(() => restore(id, at, backups));
    },
  };
}
