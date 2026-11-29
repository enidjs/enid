/**
 * The live smoke test: both drivers against the real server. It runs only when the server's
 * credentials are set, and skips (passing) otherwise, so `pnpm test` runs it harmlessly.
 *
 *   ENID_HOSTING_SMOKE_HOST          the server's address
 *   ENID_HOSTING_SMOKE_HOST_KEY      its host key, "ssh-ed25519 AAAA..." (cat /etc/ssh/ssh_host_ed25519_key.pub)
 *   ENID_HOSTING_SMOKE_KEY_FILE      the operator's private key file
 *   ENID_HOSTING_SMOKE_PG_PASSWORD   the server's PostgreSQL superuser (postgres) password
 *   ENID_HOSTING_SMOKE_DOMAIN        the platform domain, e.g. sites.example.com
 *   ENID_HOSTING_SMOKE_IMAGE         the Enid image, pinned: <name>@sha256:<digest>
 *   ENID_HOSTING_SMOKE_PORT          optional, default 22
 *
 * It creates a throwaway site and its database, checks status and that the site's login is
 * refused by every other database, then deletes both, even when a check fails.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { postgresDriver, serverDriver, sshRemote, sshTunnel } from "../src/index";
import { done, memoryBroker, ok } from "./helpers";

const env = (n: string) => process.env[`ENID_HOSTING_SMOKE_${n}`];
const needed = ["HOST", "HOST_KEY", "KEY_FILE", "PG_PASSWORD", "DOMAIN", "IMAGE"];
const missing = needed.filter((n) => !env(n));
if (missing.length) {
  console.log(
    `skip  the live smoke test: set ${missing.map((n) => `ENID_HOSTING_SMOKE_${n}`).join(", ")} to run it against the real server`,
  );
  process.exit(0);
}

const need = (n: string) => env(n) ?? "";
const secrets = memoryBroker({ "ops/ssh-key": readFileSync(need("KEY_FILE"), "utf8") });
const ssh = { host: need("HOST"), port: Number(env("PORT") ?? 22), hostKey: need("HOST_KEY"), keyRef: "ops/ssh-key", secrets };
const id = `smoke${randomBytes(3).toString("hex")}`;
const tunnel = await sshTunnel(ssh, 5432);
const admin = `postgres://postgres:${encodeURIComponent(need("PG_PASSWORD"))}@127.0.0.1:${tunnel.port}/postgres`;
const db = postgresDriver({ admin, secrets });
const server = serverDriver({ remote: sshRemote(ssh), secrets, platformDomain: need("DOMAIN") });
try {
  const password = randomBytes(24).toString("base64url");
  secrets.set(`site/${id}/db`, password);
  const made = await db.createDatabase({ id, orgId: randomUUID(), projectId: randomUUID(), passwordRef: `site/${id}/db` });
  for (const other of ["postgres", "template1"]) {
    const c = new pg.Client({ connectionString: `postgres://${made.login}:${password}@127.0.0.1:${tunnel.port}/${other}` });
    await assert.rejects(c.connect(), (e: { code?: string }) => e.code === "42501", `the site's login is refused by ${other}`);
    await c.end().catch(() => undefined);
  }
  ok(`the database driver provisions ${made.database}, and its login is refused by postgres and template1`);

  secrets.set(`site/${id}/url`, `postgres://${made.login}:${password}@db:5432/${made.database}`);
  const handle = await server.createSite({ id, image: need("IMAGE"), secrets: { ENID_DATABASE_URL: `site/${id}/url` } });
  const status = await server.status(id);
  assert.deepEqual(status.hostnames, [handle.hostname]);
  assert.notEqual(status.web.state, "missing");
  ok(`the server driver creates ${handle.hostname} (web container ${status.web.state}, answered ${status.answered ?? "nothing"})`);
} finally {
  await server.deleteSite(id).catch((e: unknown) => console.error(`could not delete the smoke site ${id}: ${String(e)}`));
  await db.deleteDatabase(id).catch((e: unknown) => console.error(`could not delete the smoke database of ${id}: ${String(e)}`));
  await tunnel.close();
}
done("smoke.test.ts");
