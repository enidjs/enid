/**
 * Test-database harness (BUILD_PLAN M0-4, acceptance A0.1).
 *
 * openTestDb() returns one connection with the same small API whichever engine runs it:
 *   exec(sql)            run one or more statements, no parameters
 *   query(sql, params)   -> { rows, affectedRows }
 *   close()              disconnect and throw the database away
 *
 * Real PostgreSQL only (storage tests):
 *   adminConfig          pg connection config for the admin (superuser) of the test database
 *   createLogin(attrs)   creates a throwaway login role, returns its pg connection config;
 *                        dropped on close. attrs is SQL role options, e.g. "in role enid_app".
 *
 * Engine is chosen by ENID_TEST_DB:
 *   pglite   (default) embedded Postgres in WebAssembly. Fast, no server.
 *   postgres a real PostgreSQL server:
 *              - DATABASE_URL set (CI): connects there, creates a throwaway database, drops it on close.
 *              - otherwise: starts a private cluster with initdb in a temp directory, reachable only
 *                through a Unix socket in that directory (no TCP), and deletes it on exit.
 *                PG_BIN may point at the directory holding initdb and pg_ctl.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export async function openTestDb() {
  const engine = process.env.ENID_TEST_DB ?? "pglite";
  if (engine === "pglite") return openPglite();
  if (engine === "postgres") return process.env.DATABASE_URL ? openFromUrl(process.env.DATABASE_URL) : openEphemeralCluster();
  throw new Error(`ENID_TEST_DB="${engine}" is not supported. Set it to "pglite" or "postgres".`);
}

async function openPglite() {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  const version = (await db.query("show server_version")).rows[0].server_version;
  return {
    label: `pglite (PostgreSQL ${version})`,
    engine: "pglite",
    exec: (sql) => db.exec(sql),
    query: async (sql, params = []) => {
      const r = await db.query(sql, params);
      return { rows: r.rows, affectedRows: r.affectedRows ?? 0 };
    },
    close: () => db.close(),
  };
}

async function wrapPg(client, label, { adminConfig, loginConfig, cleanup }) {
  const version = (await client.query("show server_version")).rows[0].server_version;
  const major = Number.parseInt(version, 10);
  if (!(major >= 14)) throw new Error(`PostgreSQL ${version} is too old. SPEC §14 requires 14 or newer.`);
  const logins = [];
  return {
    label: `${label} (PostgreSQL ${version})`,
    engine: "postgres",
    adminConfig,
    createLogin: async (attrs = "") => {
      const name = `enid_test_login_${randomBytes(4).toString("hex")}`;
      const password = randomBytes(12).toString("hex");
      await client.query(`create role ${name} login password '${password}' ${attrs}`);
      logins.push(name);
      return loginConfig(name, password);
    },
    exec: (sql) => client.query(sql),
    query: async (sql, params = []) => {
      const r = await client.query(sql, params);
      return { rows: r.rows, affectedRows: r.rowCount ?? 0 };
    },
    close: async () => {
      await client.end();
      await cleanup(logins);
    },
  };
}

async function openFromUrl(url) {
  const { default: pg } = await import("pg");
  const name = `enid_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`create database ${name}`);
  const target = new URL(url);
  target.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: target.toString() });
  await client.connect();
  return wrapPg(client, `postgres at ${target.host}/${name}`, {
    adminConfig: { connectionString: target.toString() },
    loginConfig: (user, password) => {
      const login = new URL(target);
      login.username = user;
      login.password = password;
      return { connectionString: login.toString() };
    },
    cleanup: async (logins) => {
      await admin.query(`drop database if exists ${name} with (force)`);
      // Roles are cluster-wide, so drop them even though the database is gone.
      for (const login of logins) await admin.query(`drop role if exists ${login}`);
      await admin.end();
    },
  });
}

function pgBin(tool) {
  if (process.env.PG_BIN) return join(process.env.PG_BIN, tool);
  const r = spawnSync("pg_config", ["--bindir"], { encoding: "utf8" });
  return r.status === 0 ? join(r.stdout.trim(), tool) : tool;
}

// Without a valid LC_ALL, postgres on macOS aborts with "postmaster became multithreaded during startup".
const PG_ENV = { ...process.env, LC_ALL: "C" };

function run(tool, args, logFile) {
  const r = spawnSync(pgBin(tool), args, { encoding: "utf8", env: PG_ENV });
  if (r.error || r.status !== 0) {
    let detail = r.error ? r.error.message : (r.stderr || r.stdout).trim();
    if (logFile && existsSync(logFile))
      detail += `\n--- ${logFile} (last lines) ---\n${readFileSync(logFile, "utf8").trim().split("\n").slice(-8).join("\n")}`;
    throw new Error(
      `${tool} failed: ${detail}\nInstall PostgreSQL 14+ or set PG_BIN to the folder holding ${tool}, or set DATABASE_URL to use an existing server.`,
    );
  }
}

async function openEphemeralCluster() {
  const { default: pg } = await import("pg");
  const dir = mkdtempSync(join(tmpdir(), "enid-pg-"));
  const data = join(dir, "data");
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    spawnSync(pgBin("pg_ctl"), ["stop", "-D", data, "-m", "immediate", "-s"], { env: PG_ENV });
    rmSync(dir, { recursive: true, force: true });
  };
  // A failing assertion exits the process; never leave a server behind.
  process.once("exit", stop);

  run("initdb", ["-D", data, "-U", "enid_test_admin", "-A", "trust", "-E", "UTF8", "--no-sync", "--no-instructions"]);
  // listen_addresses='' disables TCP entirely; the socket lives in our private directory.
  const log = join(dir, "server.log");
  run("pg_ctl", ["start", "-D", data, "-w", "-s", "-l", log, "-o", `-c listen_addresses='' -k ${dir} -p 5432 -c fsync=off`], log);

  const adminConfig = { host: dir, port: 5432, user: "enid_test_admin", database: "postgres" };
  const client = new pg.Client(adminConfig);
  await client.connect();
  return wrapPg(client, "ephemeral postgres", {
    adminConfig,
    // Trust authentication on a private socket: the password is unused, the cluster is deleted on close.
    loginConfig: (user) => ({ ...adminConfig, user }),
    cleanup: async () => stop(),
  });
}

/**
 * A connection URL for another login on the same database as adminConfig, from either kind of
 * config: { connectionString } (DATABASE_URL in CI) or discrete fields (the private cluster, whose
 * Unix socket directory goes in ?host=). user and password are encoded; password may be omitted.
 */
export function loginUrl(adminConfig, user, password) {
  if (adminConfig.connectionString) {
    const u = new URL(adminConfig.connectionString);
    u.username = encodeURIComponent(user);
    u.password = password ? encodeURIComponent(password) : "";
    return u.toString();
  }
  const socket = typeof adminConfig.host === "string" && adminConfig.host.startsWith("/");
  const auth = `${encodeURIComponent(user)}${password ? `:${encodeURIComponent(password)}` : ""}`;
  const u = new URL(
    `postgres://${auth}@${socket ? "localhost" : (adminConfig.host ?? "localhost")}:${adminConfig.port ?? 5432}/${adminConfig.database}`,
  );
  if (socket) u.searchParams.set("host", adminConfig.host);
  return u.toString();
}

/** The admin's own URL, from either kind of config. */
export function adminUrl(adminConfig) {
  if (adminConfig.connectionString) return adminConfig.connectionString;
  return loginUrl(adminConfig, adminConfig.user, adminConfig.password);
}
