/**
 * Migration runner (BUILD_PLAN M0-4).
 *
 * - Files are migrations/NNNN_name.sql, numbered from 0001 with no gaps.
 * - Each pending file runs in its own transaction and is recorded in enid.schema_migrations
 *   with a SHA-256 checksum. A failed file is rolled back and not recorded.
 * - An applied file may never change (T-34): the runner refuses if its checksum differs.
 *   Add a new migration instead.
 * - The runner refuses a database that has migrations this build does not know about.
 * - Concurrent runners are serialized by an advisory lock.
 *
 * - Every transaction the runner opens sets lock_timeout and statement_timeout with SET LOCAL
 *   (default 5s and 15min; MigrateOptions, or ENID_MIGRATE_LOCK_TIMEOUT and
 *   ENID_MIGRATE_STATEMENT_TIMEOUT). A migration that queues for a lock behind a long transaction
 *   would otherwise make every later query on that table queue behind it. SET LOCAL ends with the
 *   transaction, so nothing leaks into the session or a pooled connection afterwards.
 *
 * Run it as the migration role, which owns the schema. Never run it as enid_app.
 * A migration file must not contain its own BEGIN/COMMIT, or statements that cannot run in a
 * transaction (such as CREATE INDEX CONCURRENTLY).
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { NAMES } from "@enidjs/core";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly file: string;
  readonly sql: string;
  readonly checksum: string;
}

/** The connection a migration run needs. Must be one session (one connection), not a pool. */
export interface MigrationSession {
  /** Run one or more statements with no parameters. */
  exec(sql: string): Promise<unknown>;
  query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
}

export interface MigrateResult {
  /** Files applied by this run, in order. */
  readonly applied: readonly string[];
  /** Highest version recorded after the run. */
  readonly version: number;
}

export class MigrationError extends Error {
  override name = "MigrationError";
}

export interface MigrateOptions {
  /**
   * How long one statement may wait for a lock before the migration is rolled back. Whole
   * milliseconds (5000) or a whole number with a unit: ms, s, min, h ("5s"). 0 waits forever.
   * Default: ENID_MIGRATE_LOCK_TIMEOUT, else "5s".
   */
  readonly lockTimeout?: string | number;
  /**
   * How long one statement may run before the migration is rolled back. Same forms as lockTimeout.
   * Default: ENID_MIGRATE_STATEMENT_TIMEOUT, else "15min".
   */
  readonly statementTimeout?: string | number;
  /** Where the ENID_MIGRATE_* variables are read from. Default: process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** A validated timeout: whole milliseconds (0 = none) and how the caller wrote it, for messages. */
export interface MigrationTimeout {
  readonly ms: number;
  readonly label: string;
}

export const DEFAULT_LOCK_TIMEOUT = "5s";
export const DEFAULT_STATEMENT_TIMEOUT = "15min";
export const LOCK_TIMEOUT_ENV = "ENID_MIGRATE_LOCK_TIMEOUT";
export const STATEMENT_TIMEOUT_ENV = "ENID_MIGRATE_STATEMENT_TIMEOUT";

const TIMEOUT = /^(0|[1-9]\d*)(ms|s|min|h)?$/;
const UNIT_MS = { ms: 1, s: 1000, min: 60_000, h: 3_600_000 } as const;
/** PostgreSQL's ceiling for both settings (INT_MAX milliseconds, about 24.8 days). */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Parses one timeout; `source` names where it came from (an option or a variable) for the error. */
export function parseMigrationTimeout(value: string | number, source: string): MigrationTimeout {
  const fix =
    `Write whole milliseconds (5000) or a whole number with one of the units ms, s, min, h and no space (5s, 15min); ` +
    `0 means no timeout. The largest is ${MAX_TIMEOUT_MS}ms (about 24 days).`;
  let ms: number | undefined;
  if (typeof value === "number") {
    if (Number.isSafeInteger(value) && value >= 0) ms = value;
  } else if (typeof value === "string") {
    const [, n, unit] = TIMEOUT.exec(value) ?? [];
    if (n !== undefined) ms = Number(n) * UNIT_MS[(unit ?? "ms") as keyof typeof UNIT_MS];
  }
  if (ms === undefined || ms > MAX_TIMEOUT_MS) {
    throw new MigrationError(`${source} is ${JSON.stringify(value)}, which is not a timeout the runner accepts. ${fix}`);
  }
  return { ms, label: typeof value === "number" ? `${value}ms` : value };
}

/**
 * The timeouts a run uses: the option if given, else the environment variable if set and not
 * blank, else the default. Throws a MigrationError for a value it cannot read; nothing has run then.
 */
export function migrationTimeouts(options: MigrateOptions = {}): { lock: MigrationTimeout; statement: MigrationTimeout } {
  const env = options.env ?? process.env;
  const pick = (option: string | number | undefined, optionName: string, envName: string, fallback: string) => {
    if (option !== undefined) return parseMigrationTimeout(option, `The ${optionName} option`);
    const fromEnv = env[envName]?.trim();
    if (fromEnv) return parseMigrationTimeout(fromEnv, envName);
    return parseMigrationTimeout(fallback, "The default");
  };
  return {
    lock: pick(options.lockTimeout, "lockTimeout", LOCK_TIMEOUT_ENV, DEFAULT_LOCK_TIMEOUT),
    statement: pick(options.statementTimeout, "statementTimeout", STATEMENT_TIMEOUT_ENV, DEFAULT_STATEMENT_TIMEOUT),
  };
}

/** Opens a transaction with the run's timeouts. SET LOCAL ends with the transaction. */
async function begin(session: MigrationSession, t: { lock: MigrationTimeout; statement: MigrationTimeout }): Promise<void> {
  // Both values are validated integers, never caller text.
  await session.exec(`begin; set local lock_timeout = ${t.lock.ms}; set local statement_timeout = ${t.statement.ms}`);
}

/** Why a statement was cancelled by one of the run's timeouts, or by a deadlock, with what to do, or undefined. */
function timeoutAdvice(cause: unknown, t: { lock: MigrationTimeout; statement: MigrationTimeout }): string | undefined {
  const code = (cause as { code?: unknown } | null)?.code;
  const message = cause instanceof Error ? cause.message : String(cause);
  if (code === "55P03" && /lock timeout/i.test(message)) {
    return (
      `It waited longer than lock_timeout (${t.lock.label}) for a lock that another session holds, ` +
      `usually a long transaction or query on a table this migration changes; it gave up rather than make every query on that table queue behind it. ` +
      `Run it again when the database is quieter (long transactions: select pid, now() - xact_start as age, state, query from pg_stat_activity where xact_start is not null order by xact_start), ` +
      `or allow a longer wait with ${LOCK_TIMEOUT_ENV} or the lockTimeout option, e.g. 30s.`
    );
  }
  if (code === "57014" && /statement timeout/i.test(message)) {
    return (
      `One statement ran longer than statement_timeout (${t.statement.label}), usually because a table it rewrites, scans, or indexes is large. ` +
      `Run it in a quiet window with a larger limit: ${STATEMENT_TIMEOUT_ENV} or the statementTimeout option, e.g. 2h (0 means no limit). ` +
      `packages/postgres/README.md lists the migrations that are heavy on a large database.`
    );
  }
  if (code === "40P01") {
    return (
      `It and another session each held a lock the other needed, so PostgreSQL ended one of them. ` +
      `Nothing in the file needs fixing: run it again, when the database is quieter if it happens twice.`
    );
  }
  return undefined;
}

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const LEDGER = `${NAMES.dbSchema}.schema_migrations`;
/** Advisory lock key: ('enid' as int4, 1). */
const LOCK: readonly [number, number] = [0x656e6964, 1];

// Joined at run time, so a bundler does not take the folder for an asset of the page: an app bundles
// this module (through connectAsApp) but never runs migrations from it; enid-postgres setup does.
export const DEFAULT_MIGRATIONS_DIR = new URL(["..", "migrations", ""].join("/"), import.meta.url);

/**
 * The ledger is migration-runner state, not tenant data, so it has no org_id.
 * Only the migration role can reach it: no grants, and row-level security with no policy.
 */
const LEDGER_DDL = `
create schema if not exists ${NAMES.dbSchema};
create table if not exists ${LEDGER} (
  version    integer primary key check (version > 0),
  name       text not null,
  checksum   text not null check (checksum ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz not null default now()
);
alter table ${LEDGER} enable row level security;
revoke all on table ${LEDGER} from public;
`;

export function checksum(sql: string): string {
  // Normalize line endings so a CRLF checkout does not look like an edited migration.
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

export function parseMigration(file: string, sql: string): Migration {
  const [, version, name] = FILE_NAME.exec(file) ?? [];
  if (!version || !name) {
    throw new MigrationError(
      `migrations/${file} does not match NNNN_name.sql. Rename it with the next free number and a lowercase name, e.g. 0002_add_forms.sql.`,
    );
  }
  return { version: Number(version), name, file, sql, checksum: checksum(sql) };
}

export function loadMigrations(dir: URL | string = DEFAULT_MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const base = typeof dir === "string" ? dir.replace(/\/?$/, "/") : dir;
  return files.map((f) => parseMigration(f, readFileSync(typeof base === "string" ? base + f : new URL(f, base), "utf8")));
}

function checkSequence(migrations: readonly Migration[]): void {
  if (migrations.length === 0) {
    throw new MigrationError("No migrations found. The migrations folder must contain at least 0001_core.sql.");
  }
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      const expected = String(i + 1).padStart(4, "0");
      throw new MigrationError(
        `Expected migration ${expected} but found ${m.file}. Versions must run 0001, 0002, ... with no gaps or duplicates: renumber ${m.file}.`,
      );
    }
  });
}

export async function migrate(
  session: MigrationSession,
  migrations: readonly Migration[] = loadMigrations(),
  options: MigrateOptions = {},
): Promise<MigrateResult> {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  checkSequence(sorted);
  const timeouts = migrationTimeouts(options);

  // Waiting here for another runner is intended, so no timeout applies to the advisory lock.
  await session.query("select pg_advisory_lock($1, $2)", LOCK);
  try {
    await begin(session, timeouts);
    try {
      await session.exec(LEDGER_DDL);
      await session.exec("commit");
    } catch (cause) {
      await session.exec("rollback").catch(() => undefined);
      const advice = timeoutAdvice(cause, timeouts);
      if (!advice) throw cause;
      throw new MigrationError(`Creating or checking the migration ledger ${LEDGER} was cancelled and rolled back. ${advice}`, { cause });
    }
    const rows = await session.query<{ version: number; name: string; checksum: string }>(
      `select version, name, checksum from ${LEDGER} order by version`,
    );

    for (const row of rows) {
      const m = sorted[row.version - 1];
      if (!m) {
        throw new MigrationError(
          `The database has migration ${String(row.version).padStart(4, "0")}_${row.name}, which this build does not include. ` +
            `Deploy a build that contains it; never roll a database back by deleting ledger rows.`,
        );
      }
      if (m.checksum !== row.checksum) {
        throw new MigrationError(
          `migrations/${m.file} was changed after it was applied (database checksum ${row.checksum.slice(0, 12)}, file ${m.checksum.slice(0, 12)}). ` +
            `Applied migrations are immutable: revert the edit and put the change in a new migration.`,
        );
      }
    }

    const applied: string[] = [];
    for (const m of sorted.slice(rows.length)) {
      await begin(session, timeouts);
      try {
        await session.exec(m.sql);
        await session.query(`insert into ${LEDGER} (version, name, checksum) values ($1, $2, $3)`, [m.version, m.name, m.checksum]);
        await session.exec("commit");
      } catch (cause) {
        await session.exec("rollback").catch(() => undefined);
        const detail = cause instanceof Error ? cause.message : String(cause);
        const advice = timeoutAdvice(cause, timeouts);
        throw new MigrationError(
          advice
            ? `migrations/${m.file} was cancelled and rolled back: ${detail}. It was not recorded and changed nothing. ${advice}`
            : `migrations/${m.file} failed and was rolled back: ${detail}. It was not recorded, so fix the SQL in that file and run again.`,
          { cause },
        );
      }
      applied.push(m.file);
    }
    return { applied, version: sorted.length };
  } finally {
    await session.query("select pg_advisory_unlock($1, $2)", LOCK).catch(() => undefined);
  }
}
