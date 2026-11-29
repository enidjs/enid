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
 * Provisioning, for site <id> (database enid_s_<id>):
 * 1. As the platform's admin (a superuser, held by the control plane only): the owner role
 *    enid_s_<id>_owner (NOLOGIN, no members), the database owned by it with PUBLIC's CONNECT and
 *    TEMPORARY revoked at once, and a temporary admin enid_s_<id>_admin: LOGIN, CREATEROLE (on
 *    PostgreSQL 16 and later that reaches only roles it has ADMIN on), a random password valid for
 *    30 minutes, ADMIN on enid_app without inheriting it, and the owner role's rights.
 * 2. As the temporary admin: provisionDatabase (migrations, the site's login, the organization and
 *    project), with the login's password from the secret broker.
 * 3. As the platform, always, even when step 2 failed: enid_app granted to the login by the
 *    platform (grants the temporary admin made disappear with it), CONNECT to the login, a
 *    connection limit, everything the temporary admin owns reassigned to the owner role, and the
 *    temporary admin dropped. Then every other database closed to the login, as above.
 * The caller gets names back, never a credential.
 */
import { randomBytes } from "node:crypto";
import type { SecretBroker } from "@enidjs/core";
import { NAMES } from "@enidjs/core";
import { provisionDatabase, scramVerifier, withAdminSession, type AdminTx, type ConnectionConfig } from "@enidjs/postgres";
import type { BackupSource, DatabaseDriver } from "./drivers";
import { Backup, DatabaseSpec, HostingError, parse, RestoreResult, SiteDatabase, SiteId } from "./schemas";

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

export const databaseNames = (id: string) => {
  const base = `${PREFIX}${id.replace(/-/g, "_")}`;
  return { database: base, login: base, owner: `${base}_owner`, admin: `${base}_admin`, keptPrefix: `${base}_k` };
};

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

export function postgresDriver(options: PostgresDriverOptions): DatabaseDriver {
  const admin = options.admin;
  const limit = options.connectionLimit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new HostingError("invalid_input", `The connection limit ${limit} is not between 1 and 1000. Use e.g. 20.`);
  const session = <T>(fn: (s: AdminTx) => Promise<T>, database?: string) =>
    withAdminSession(database ? pointAt(admin, database) : admin, fn).catch((e: unknown) => {
      if (e instanceof HostingError) throw e;
      const message = e instanceof Error ? e.message : String(e);
      throw new HostingError(
        "server",
        `PostgreSQL refused a step: ${message}. Check the server's PostgreSQL and the platform's admin login, then run the step again.`,
      );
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

  /** Reassigns what the temporary admin owns in the database to the owner role, then drops it. */
  async function dropTemporaryAdmin(n: ReturnType<typeof databaseNames>): Promise<void> {
    const present = await session(async (s) => {
      if (!(await roleExists(s, n.admin))) return false;
      await s.query(`alter role ${s.identifier(n.admin)} nologin password null`);
      await terminate(s, { logins: [n.admin] });
      return true;
    });
    if (!present) return;
    if (await session((s) => databaseExists(s, n.database)))
      await session(async (s) => {
        await s.query(`reassign owned by ${s.identifier(n.admin)} to ${s.identifier(n.owner)}`);
        await s.query(`drop owned by ${s.identifier(n.admin)}`);
      }, n.database);
    await session((s) => s.query(`drop role if exists ${s.identifier(n.admin)}`));
  }

  /** Closes every database but the site's own to its login, and every database to PUBLIC and enid_app. */
  /**
   * Closes every database but the site's own to its login: site databases, postgres, and template1
   * to PUBLIC and enid_app as well. Then checks, from the catalog, that the login can connect to its
   * own database and nothing else, and refuses to finish otherwise.
   */
  async function closeOthers(s: AdminTx, n: ReturnType<typeof databaseNames>): Promise<void> {
    const dbs = (await s.query<{ name: string }>("select datname as name from pg_database where datallowconn")).rows.map((r) => r.name);
    const app = s.identifier(APP_ROLE);
    const login = s.identifier(n.login);
    for (const db of dbs) {
      const d = s.identifier(db);
      if (managed(db)) await s.query(`revoke connect, temporary on database ${d} from public, ${app}`);
      if (db !== n.database) await s.query(`revoke connect, temporary on database ${d} from ${login}`);
    }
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

  return {
    async createDatabase(input) {
      const spec = parse(DatabaseSpec, input, "database");
      const n = databaseNames(spec.id);
      const temporary = randomBytes(32).toString("base64url");

      await session(async (s) => {
        await checkServer(s);
        const app = s.identifier(APP_ROLE);
        if (!(await roleExists(s, APP_ROLE))) await s.query(`create role ${app} nologin`);
        if (!(await roleExists(s, n.owner))) await s.query(`create role ${s.identifier(n.owner)} nologin noinherit`);
        const owner = (await s.query<Record<string, boolean>>("select rolcanlogin, rolsuper from pg_roles where rolname = $1", [n.owner]))
          .rows[0];
        const members = (
          await s.query("select 1 from pg_auth_members m join pg_roles g on g.oid = m.roleid where g.rolname = $1", [n.owner])
        ).rowCount;
        if (owner?.rolcanlogin || owner?.rolsuper || members > 0)
          throw new HostingError(
            "conflict",
            `The role ${n.owner} exists with LOGIN, SUPERUSER, or members. It was left as it is. Inspect it on the server: it must be NOLOGIN with no members.`,
          );
        if (!(await databaseExists(s, n.database))) {
          await s.query(`create database ${s.identifier(n.database)} owner ${s.identifier(n.owner)} template template0`);
        }
        const owned = (
          await s.query<{ owner: string }>("select pg_get_userbyid(datdba) as owner from pg_database where datname = $1", [n.database])
        ).rows[0];
        if (owned?.owner !== n.owner)
          throw new HostingError(
            "conflict",
            `The database ${n.database} exists and belongs to ${owned?.owner}, not ${n.owner}. It was left as it is. Inspect it on the server.`,
          );
        await s.query(`revoke all on database ${s.identifier(n.database)} from public`);
        // A temporary admin left by a failed run is replaced.
        if (await roleExists(s, n.admin)) await terminate(s, { logins: [n.admin] });
      });
      await dropTemporaryAdmin(n);

      const loginExisted = await session(async (s) => {
        const a = s.identifier(n.admin);
        const until = new Date(Date.now() + 30 * 60_000).toISOString();
        await s.query(
          `create role ${a} login createrole nosuperuser nocreatedb noreplication nobypassrls noinherit password ${s.literal(scramVerifier(temporary))} valid until ${s.literal(until)}`,
        );
        await s.query(`grant ${s.identifier(APP_ROLE)} to ${a} with admin option, inherit false, set false`);
        await s.query(`grant ${s.identifier(n.owner)} to ${a} with inherit true, set true`);
        const existed = await roleExists(s, n.login);
        // To set a password again, the temporary admin needs ADMIN on the login (PostgreSQL 16).
        if (existed) await s.query(`grant ${s.identifier(n.login)} to ${a} with admin option, inherit false, set false`);
        return existed;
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

      // Always: the platform's own grants, then the temporary admin gone.
      try {
        await session(async (s) => {
          if (!(await roleExists(s, n.login))) return;
          const login = s.identifier(n.login);
          await s.query(`grant ${s.identifier(APP_ROLE)} to ${login}`);
          await s.query(`grant connect on database ${s.identifier(n.database)} to ${login}`);
          await s.query(`alter role ${login} connection limit ${limit}`);
        });
      } finally {
        await dropTemporaryAdmin(n);
      }
      // Every other database closed to the login. When provisioning failed, its error is the one reported.
      const closing = (async () => {
        if (await session((s) => roleExists(s, n.login))) await session((s) => closeOthers(s, n));
      })();
      if (!failure) await closing;
      else await closing.catch(() => undefined);

      if (failure) {
        if (failure instanceof HostingError) throw failure;
        const message = failure instanceof Error ? failure.message : String(failure);
        throw new HostingError(
          "server",
          `Provisioning ${spec.id}'s database failed: ${message}. The temporary admin was dropped; fix the cause and run createDatabase again.`,
        );
      }
      if (!loginExisted && !(await session((s) => roleExists(s, n.login))))
        throw new HostingError("server", `Provisioning ${spec.id}'s database did not create its login. Run createDatabase again.`);
      return parse(SiteDatabase, { id: spec.id, database: n.database, login: n.login, migrated }, "database");
    },

    async deleteDatabase(id) {
      parse(SiteId, id, "site id");
      const n = databaseNames(id);
      await session(async (s) => {
        await checkServer(s);
        const kept = (
          await s.query<{ name: string }>("select datname as name from pg_database where datname like $1", [`${n.keptPrefix}%`])
        ).rows.map((r) => r.name);
        const restoring = (
          await s.query<{ name: string }>("select datname as name from pg_database where datname like $1", [`${n.database}_r%`])
        ).rows.map((r) => r.name);
        const all = [n.database, ...kept, ...restoring];
        for (const role of [n.login, n.admin]) if (await roleExists(s, role)) await s.query(`alter role ${s.identifier(role)} nologin`);
        await terminate(s, { logins: [n.login, n.admin], databases: all });
        for (const db of all) await s.query(`drop database if exists ${s.identifier(db)} with (force)`);
        for (const role of [n.login, n.admin, n.owner]) await s.query(`drop role if exists ${s.identifier(role)}`);
      });
    },

    async restore(id, at) {
      parse(SiteId, id, "site id");
      if (!(at instanceof Date) || Number.isNaN(at.getTime()))
        throw new HostingError("invalid_input", "The time to restore to is not a date. Give a Date.");
      if (!options.backups)
        throw new HostingError("unsupported", "This database driver has no backup source, so it cannot restore. Give it backups.");
      const n = databaseNames(id);
      const present = await session(async (s) => {
        await checkServer(s);
        return (await databaseExists(s, n.database)) && (await roleExists(s, n.login));
      });
      if (!present) throw new HostingError("not_found", `Site ${id} has no database on this server. Create it with createDatabase first.`);
      const found = await options.backups.latest(id, at);
      if (!found)
        throw new HostingError("not_found", `There is no backup of ${id} taken at or before ${at.toISOString()}. Pick a later time.`);
      const backup = parse(Backup, found, "backup");
      if (backup.takenAt.getTime() > at.getTime())
        throw new HostingError("conflict", `The backup source gave a backup taken after ${at.toISOString()}. Fix the backup source.`);

      const stamp = Date.now().toString(36);
      const target = `${n.database}_r${stamp}`;
      const keptAs = `${n.keptPrefix}${stamp}`;
      await session(async (s) => {
        await s.query(`create database ${s.identifier(target)} owner ${s.identifier(n.owner)} template template0`);
        await s.query(`revoke all on database ${s.identifier(target)} from public`);
      });
      try {
        await options.backups.load(backup, { database: target, connection: pointAt(admin, target), owner: n.owner });
      } catch (e) {
        await session((s) => s.query(`drop database if exists ${s.identifier(target)} with (force)`));
        const message = e instanceof Error ? e.message : String(e);
        throw new HostingError("server", `Loading backup ${backup.id} failed: ${message}. The site's database was not changed.`);
      }
      // The loader may have recreated the database: its owner and its closed ACL are set again first.
      await session(async (s) => {
        const t = s.identifier(target);
        await s.query(`alter database ${t} owner to ${s.identifier(n.owner)}`);
        await s.query(`revoke all on database ${t} from public`);
        await s.query(`revoke connect, temporary on database ${t} from ${s.identifier(APP_ROLE)}`);
      });
      // The swap: the login is shut out, its sessions ended, and the restored copy takes the name.
      await session(async (s) => {
        const login = s.identifier(n.login);
        await s.query(`revoke connect on database ${s.identifier(n.database)} from ${login}`);
        await terminate(s, { logins: [n.login], databases: [n.database] });
        await s.query(`alter database ${s.identifier(n.database)} rename to ${s.identifier(keptAs)}`);
        await s.query(`alter database ${s.identifier(target)} rename to ${s.identifier(n.database)}`);
        await s.query(`grant connect on database ${s.identifier(n.database)} to ${login}`);
        await closeOthers(s, n);
      });
      return parse(RestoreResult, { id, backup, keptAs }, "restore result");
    },
  };
}
