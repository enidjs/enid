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

export async function migrate(session: MigrationSession, migrations: readonly Migration[] = loadMigrations()): Promise<MigrateResult> {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  checkSequence(sorted);

  await session.query("select pg_advisory_lock($1, $2)", LOCK);
  try {
    await session.exec(LEDGER_DDL);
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
      await session.exec("begin");
      try {
        await session.exec(m.sql);
        await session.query(`insert into ${LEDGER} (version, name, checksum) values ($1, $2, $3)`, [m.version, m.name, m.checksum]);
        await session.exec("commit");
      } catch (cause) {
        await session.exec("rollback").catch(() => undefined);
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new MigrationError(
          `migrations/${m.file} failed and was rolled back: ${detail}. It was not recorded, so fix the SQL in that file and run again.`,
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
