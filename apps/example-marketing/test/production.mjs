/**
 * The reference site in production on real PostgreSQL, for its tests (e2e.test.mjs, cwv.test.mjs):
 * a throwaway login, enid-postgres setup, next build, and next start on a free port. stop() kills
 * the server and drops the login and what it owns.
 * Needs ENID_TEST_DB=postgres (and DATABASE_URL in CI).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { adminUrl, loginUrl, openTestDb } from "../../../packages/postgres/test/harness.mjs";

const { fetch, setTimeout } = globalThis;
const cwd = fileURLToPath(new URL("..", import.meta.url));

/**
 * Starts the site. `buildResource` is the address next build sees (default: the served one), so a
 * test can check that nothing keeps the build machine's address.
 */
export async function startProduction({ buildResource } = {}) {
  if (process.env.ENID_TEST_DB !== "postgres")
    throw new Error("The reference site runs on real PostgreSQL in its tests: set ENID_TEST_DB=postgres (and DATABASE_URL in CI).");
  const port = 40000 + Math.floor(Math.random() * 10000);
  const base = `http://127.0.0.1:${port}`;
  const db = await openTestDb();
  const appUser = `enid_web_${randomBytes(3).toString("hex")}`;
  const ownerSecret = randomBytes(32).toString("base64url");
  const env = {
    ...process.env,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    ENID_DATABASE_ADMIN_URL: adminUrl(db.adminConfig),
    ENID_DATABASE_URL: loginUrl(db.adminConfig, appUser, randomBytes(24).toString("base64url")),
    ENID_ORG_ID: randomUUID(),
    ENID_PROJECT_ID: randomUUID(),
    ENID_OWNER_SECRET: ownerSecret,
    ENID_RECORDS_KEY: randomBytes(32).toString("base64"),
    // A key a site still reads older records with: a secret too, so the T-10 scan has it set.
    ENID_RECORDS_OLD_KEYS: randomBytes(32).toString("base64"),
    ENID_TICK_SECRET: randomBytes(32).toString("base64url"),
    // The model provider key (M4-1): set, so the gateway is built and the T-10 scan looks for it.
    ENID_ANTHROPIC_API_KEY: `sk-ant-e2e-${randomBytes(24).toString("base64url")}`,
    ENID_RESOURCE: base,
    // One hop, as behind the site image's Caddy: here the socket address Next.js writes into X-Forwarded-For.
    ENID_TRUSTED_PROXIES: "1",
  };
  let server;
  let log = "";
  const stop = async () => {
    server?.kill("SIGTERM");
    await db.query(`drop owned by ${appUser}`).catch(() => undefined);
    await db.query(`drop role if exists ${appUser}`).catch(() => undefined);
    await db.close();
  };
  try {
    const setup = spawnSync(process.execPath, ["../../packages/postgres/bin/enid-postgres.mjs", "setup"], { cwd, env, encoding: "utf8" });
    assert.equal(setup.status, 0, setup.stderr);
    // next build directly: enid.gen.ts is committed (enid generate writes it; CI checks it is current).
    const build = spawnSync("node_modules/.bin/next", ["build"], {
      cwd,
      env: { ...env, ENID_RESOURCE: buildResource ?? base },
      encoding: "utf8",
    });
    assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
    server = spawn("node_modules/.bin/next", ["start", "-p", String(port), "-H", "127.0.0.1"], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout.on("data", (d) => (log += d));
    server.stderr.on("data", (d) => (log += d));
    for (let i = 0; ; i++) {
      try {
        if ((await fetch(`${base}/_enid/health`)).ok) break;
      } catch {
        /* not up yet */
      }
      if (i > 150) throw new Error(`next start did not come up:\n${log}`);
      await new Promise((r) => setTimeout(r, 200));
    }
    return { base, env, ownerSecret, setupOutput: setup.stdout, log: () => log, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
