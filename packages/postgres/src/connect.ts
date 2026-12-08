/**
 * Storage skeleton (BUILD_PLAN M0-5): the only module that opens database connections.
 * The lint rule in eslint.config.js forbids importing a database driver anywhere else.
 *
 * - connectAsApp() refuses a role that could get around row-level security: a superuser,
 *   a BYPASSRLS or CREATEROLE role, the owner of a table or schema, or a role outside enid_app.
 * - withTenant(orgId, fn) runs fn in one transaction as enid_app with the tenant set for that
 *   transaction only (set_config(..., true)). Nothing is cached between transactions (AGENTS.md rule 3).
 *   The tx passed to fn is the only way to query; it stops working when fn returns.
 */
import pg from "pg";
import { NAMES } from "@enidjs/core";
import { assertTenantStatement } from "./guard";
import {
  loadMigrations,
  migrate,
  migrationTimeouts,
  type MigrateOptions,
  type MigrateResult,
  type Migration,
  type MigrationSession,
} from "./migrate";

export type Row = Record<string, unknown>;

export interface Tx {
  /** The tenant this transaction is scoped to (lowercase UUID). */
  readonly orgId: string;
  /** Runs one statement with bound parameters. Multiple statements in one string are rejected. */
  query<R extends Row = Row>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[]; rowCount: number }>;
}

export interface Storage {
  withTenant<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type ConnectionConfig = string | pg.PoolConfig;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APP_ROLE = NAMES.dbAppRole;
const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const poolConfig = (config: ConnectionConfig): pg.PoolConfig => (typeof config === "string" ? { connectionString: config } : config);

/** pg ≥ 8.12 supports queryMode at runtime; @types/pg does not declare it yet. */
type ExtendedQueryConfig = pg.QueryConfig & { queryMode: "extended" };

export class ConnectionRefusedError extends Error {
  override name = "ConnectionRefusedError";
}

interface IdentityRow {
  session_role: string;
  superuser: boolean;
  bypassrls: boolean;
  createrole: boolean;
  app_role_exists: boolean;
}

/** Throws unless the session is a plain login role that is a member of enid_app and owns nothing. */
async function checkIdentity(client: pg.PoolClient): Promise<void> {
  const id = (
    await client.query<IdentityRow>(
      `select su.rolname as session_role,
              su.rolsuper or cu.rolsuper as superuser,
              su.rolbypassrls or cu.rolbypassrls as bypassrls,
              su.rolcreaterole or cu.rolcreaterole as createrole,
              exists (select 1 from pg_roles where rolname = $1) as app_role_exists
         from pg_roles su, pg_roles cu
        where su.rolname = session_user and cu.rolname = current_user`,
      [APP_ROLE],
    )
  ).rows[0];
  if (!id) throw new ConnectionRefusedError("connectAsApp could not read the session's role from pg_roles.");
  if (!id.app_role_exists) {
    throw new ConnectionRefusedError(`Role ${APP_ROLE} does not exist. Run the migrations first (migrateDatabase) as the migration role.`);
  }

  const reasons: string[] = [];
  if (id.superuser) reasons.push("it is a superuser");
  if (id.bypassrls) reasons.push("it has BYPASSRLS");
  if (id.createrole) reasons.push("it has CREATEROLE");

  const member = (await client.query<{ member: boolean }>(`select pg_has_role(session_user, $1, 'MEMBER') as member`, [APP_ROLE])).rows[0];
  if (!member?.member) reasons.push(`it is not a member of ${APP_ROLE}`);

  const owned = (
    await client.query<{ name: string }>(
      `select n.nspname || '.' || c.relname as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
          and n.nspname <> 'information_schema' and n.nspname not like 'pg\\_%'
          and pg_has_role(session_user, c.relowner, 'MEMBER')
        order by 1 limit 6`,
    )
  ).rows.map((r) => r.name);
  if (owned.length) reasons.push(`it owns ${owned.slice(0, 5).join(", ")}${owned.length > 5 ? ", ..." : ""}`);

  const schemas = (
    await client.query<{ name: string }>(
      `select nspname as name from pg_namespace
        where nspname <> 'information_schema' and nspname not like 'pg\\_%'
          and pg_has_role(session_user, nspowner, 'MEMBER')
        order by 1`,
    )
  ).rows.map((r) => r.name);
  if (schemas.length) reasons.push(`it owns schema ${schemas.join(", ")}`);

  if (reasons.length) {
    throw new ConnectionRefusedError(
      `Refusing to connect as "${id.session_role}": ${reasons.join("; ")}. ` +
        `The application must connect as a login role that is a member of ${APP_ROLE} and nothing more (SPEC §14). ` +
        `Create one as the migration role: create role my_app login password '...' in role ${APP_ROLE}; then use it in the connection string.`,
    );
  }
}

class TenantTx implements Tx {
  #client: pg.PoolClient;
  #open = true;

  constructor(
    client: pg.PoolClient,
    readonly orgId: string,
  ) {
    this.#client = client;
  }

  end(): void {
    this.#open = false;
  }

  async query<R extends Row = Row>(sql: string, params: readonly unknown[] = []): Promise<{ rows: R[]; rowCount: number }> {
    if (!this.#open) {
      throw new Error(
        "This tx was used after its withTenant callback finished. Await every query inside the callback; do not keep tx for later.",
      );
    }
    assertTenantStatement(sql);
    // Extended protocol: the server rejects a string with more than one statement ("select 1; commit").
    const config: ExtendedQueryConfig = { text: sql, values: [...params], queryMode: "extended" };
    const r = await this.#client.query<R>(config);
    return { rows: r.rows, rowCount: r.rowCount ?? 0 };
  }
}

/**
 * Listens on a client taken from the pool, for as long as it is out. The pool listens only while a
 * client is idle in it; one in use that PostgreSQL ends (pg_terminate_backend, as the platform's
 * freeze and provisioning do, DROP DATABASE ... WITH (FORCE), a shutdown) while no query runs
 * emits the server's error on the client, and an unheard 'error' event ends the whole process.
 * Kept instead: the next query fails, and the client is not returned to the pool.
 */
function watch(client: pg.PoolClient): { ended(): Error | undefined; stop(): void } {
  let ended: Error | undefined;
  const onError = (e: Error) => {
    ended ??= e;
  };
  client.on("error", onError);
  return { ended: () => ended, stop: () => void client.removeListener("error", onError) };
}

/** Whether an error is pg's report of a connection that ended, rather than the caller's own. */
function fromLostConnection(e: unknown, ended: Error): boolean {
  if (e === ended) return true;
  if (!(e instanceof Error)) return false;
  if (/not queryable|Connection terminated/i.test(e.message)) return true;
  const code = (x: object): unknown => (x as { code?: unknown }).code;
  return typeof code(e) === "string" && code(e) === code(ended);
}

export async function connectAsApp(config: ConnectionConfig): Promise<Storage> {
  const pool = new pg.Pool(poolConfig(config));
  // An idle connection that fails is removed by the pool; the next withTenant opens a new one.
  pool.on("error", () => undefined);

  try {
    const client = await pool.connect();
    const watching = watch(client);
    try {
      await checkIdentity(client);
    } finally {
      watching.stop();
      client.release(watching.ended());
    }
  } catch (e) {
    await pool.end().catch(() => undefined);
    throw e;
  }

  let closed = false;

  return {
    async withTenant<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
      if (closed) throw new Error("withTenant was called after close(). Create a new storage with connectAsApp.");
      if (typeof orgId !== "string" || !UUID.test(orgId)) {
        throw new TypeError(
          `withTenant needs the organization's id as a UUID, got ${JSON.stringify(orgId)}. Pass orgs.id, not a name or slug.`,
        );
      }
      const client = await pool.connect();
      const watching = watch(client);
      const tx = new TenantTx(client, orgId.toLowerCase());
      let broken: Error | undefined;
      try {
        await client.query("begin");
        await client.query(`set local role ${quoteIdent(APP_ROLE)}`);
        await client.query("select set_config($1, $2, true)", [NAMES.dbTenantSetting, tx.orgId]);
        const result = await fn(tx);
        tx.end();
        await client.query("commit");
        return result;
      } catch (e) {
        tx.end();
        await client.query("rollback").catch((err: unknown) => {
          // A connection that cannot roll back is not returned to the pool.
          broken = err instanceof Error ? err : new Error(String(err));
        });
        // A connection PostgreSQL ended: its reason, in place of what pg says about the dead
        // connection ("not queryable", "terminated"). The callback's own error is kept as it is.
        const ended = watching.ended();
        throw ended && fromLostConnection(e, ended) ? ended : e;
      } finally {
        watching.stop();
        // A connection that failed is not returned to the pool.
        client.release(watching.ended() ?? broken);
      }
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
}

/** One admin transaction, for setting a database up (provision.ts): never the app's connection. */
export interface AdminTx {
  query<R extends Row = Row>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[]; rowCount: number }>;
  /** Quotes a role name for DDL, which takes no parameters. */
  identifier(name: string): string;
  /** Quotes a value for DDL, such as a password, which takes no parameters. */
  literal(value: string): string;
}

/**
 * A short-lived admin client that a server-side end cannot crash the process with. PostgreSQL ends
 * a session it terminates (pg_terminate_backend, DROP DATABASE ... WITH (FORCE), a shutdown) with
 * an error, which pg emits on the client when no query is running, and an unheard 'error' event
 * ends the process. It is kept instead, and the next query rejects with it.
 */
function adminClient(config: ConnectionConfig) {
  const client = new pg.Client(poolConfig(config));
  let ended: Error | undefined;
  client.on("error", (e: Error) => {
    ended ??= e;
  });
  const run = async <T>(query: () => Promise<T>): Promise<T> => {
    try {
      return await query();
    } catch (e) {
      throw ended ?? e;
    }
  };
  return { client, run };
}

/** Runs fn in one transaction on the admin (migration) login, committing only if it returns. */
export async function withAdmin<T>(config: ConnectionConfig, fn: (tx: AdminTx) => Promise<T>): Promise<T> {
  const { client, run } = adminClient(config);
  await client.connect();
  try {
    await run(() => client.query("begin"));
    const result = await fn({
      query: async <R extends Row = Row>(sql: string, params?: readonly unknown[]) => {
        const r = await run(() => client.query<R>(sql, params ? [...params] : undefined));
        return { rows: r.rows, rowCount: r.rowCount ?? 0 };
      },
      identifier: (name) => client.escapeIdentifier(name),
      literal: (value) => client.escapeLiteral(value),
    });
    await run(() => client.query("commit"));
    return result;
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
}

/**
 * Runs fn on one admin session outside a transaction, for statements that cannot run in one
 * (CREATE DATABASE, DROP DATABASE): the hosting database driver's cluster administration. Each
 * statement commits on its own. Never the app's connection.
 */
export async function withAdminSession<T>(config: ConnectionConfig, fn: (session: AdminTx) => Promise<T>): Promise<T> {
  // A dropped connection (a tunnel that closes) fails the next query instead of crashing the process.
  const { client, run } = adminClient(config);
  await client.connect();
  try {
    return await fn({
      query: async <R extends Row = Row>(sql: string, params?: readonly unknown[]) => {
        const r = await run(() => client.query<R>(sql, params ? [...params] : undefined));
        return { rows: r.rows, rowCount: r.rowCount ?? 0 };
      },
      identifier: (name) => client.escapeIdentifier(name),
      literal: (value) => client.escapeLiteral(value),
    });
  } finally {
    await client.end();
  }
}

/**
 * Applies pending migrations. Connect as the migration role (the schema owner), never as enid_app.
 * `options` are the runner's: lockTimeout and statementTimeout (else ENID_MIGRATE_LOCK_TIMEOUT and
 * ENID_MIGRATE_STATEMENT_TIMEOUT, else 5s and 15min), and where those variables are read from.
 */
export async function migrateDatabase(
  config: ConnectionConfig,
  migrations: readonly Migration[] = loadMigrations(),
  options: MigrateOptions = {},
): Promise<MigrateResult> {
  // Checked before connecting, so a bad timeout says so without a database.
  migrationTimeouts(options);
  const { client, run } = adminClient(config);
  await client.connect();
  const session: MigrationSession = {
    exec: (sql) => run(() => client.query(sql)),
    query: async <R>(sql: string, params?: readonly unknown[]) =>
      (await run(() => client.query(sql, params ? [...params] : undefined))).rows as R[],
  };
  try {
    return await migrate(session, migrations, options);
  } finally {
    await client.end();
  }
}
