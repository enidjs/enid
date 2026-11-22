import type pg from "pg";

interface TestDbBase {
  readonly label: string;
  exec(sql: string): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; affectedRows: number }>;
  close(): Promise<void>;
}

export interface PgliteTestDb extends TestDbBase {
  readonly engine: "pglite";
}

export interface PostgresTestDb extends TestDbBase {
  readonly engine: "postgres";
  /** Connection config for the admin (superuser) of the test database. */
  readonly adminConfig: pg.ClientConfig;
  /** Creates a throwaway login role (dropped on close) and returns its connection config. `attrs` is SQL role options. */
  createLogin(attrs?: string): Promise<pg.ClientConfig>;
}

export type TestDb = PgliteTestDb | PostgresTestDb;

export function openTestDb(): Promise<TestDb>;
