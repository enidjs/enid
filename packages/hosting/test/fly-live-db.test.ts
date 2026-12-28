/**
 * The live test of a site's own database on the real Fly.io (fly-live.test.ts is the other). It runs
 * only when the same ENID_FLY_LIVE_* settings are set, needs flyctl on the PATH, and costs a few cents.
 *
 * It starts a throwaway PostgreSQL as a Fly app with no public address, gives two sites a database
 * each with postgresDriver, and runs:
 *   a real app, with its own component, whose visitor signs up by email link and is signed in;
 *   two hostile apps (attack-app.ts), one with a private address for the databases and one without.
 * Then it deletes everything, even when a check fails.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { z } from "zod";
import { flyApi, FlyAddresses, FlyMachine } from "../src/fly-api";
import { ensureAddresses, ensureApp, removeApp, type FlyPlace } from "../src/fly-app";
import { flyBuilder, flyDriver, memorySiteStore, postgresDriver } from "../src/index";
import { attackApp, type Try } from "./attack-app";
import { done, memoryBroker, must, ok } from "./helpers";

const env = (n: string) => process.env[`ENID_FLY_LIVE_${n}`];
const missing = ["TOKEN_FILE", "ORG", "PREFIX", "SOURCE"].filter((n) => !env(n));
if (missing.length) {
  console.log(`skip  the live Fly database test: set ${missing.map((n) => `ENID_FLY_LIVE_${n}`).join(", ")} to run it on Fly.io`);
  process.exit(0);
}
const need = (n: string) => must(env(n));
const token = readFileSync(need("TOKEN_FILE"), "utf8").trim();
const secrets = memoryBroker({ "fly/token": token });
const [org, appPrefix] = [need("ORG"), need("PREFIX")];
const at = { secrets, tokenRef: "fly/token", org, appPrefix };
const api = flyApi(at);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (what: string, test: () => Promise<boolean>) => {
  let last: unknown;
  for (let i = 0; i < 60; i++) {
    if (
      await test().catch((e: unknown) => {
        last = e;
        return false;
      })
    )
      return;
    await sleep(2000);
  }
  throw new Error(`timed out waiting for ${what}: ${String(last)}`);
};

const run = randomBytes(3).toString("hex");
const [real, near, far] = [`c${run}`, `d${run}`, `e${run}`];
const host = (id: string) => `https://${appPrefix}-${id}.fly.dev`;
// On the organization's own network, where no site is: a site's is always its own.
const databaseApp = `${appPrefix}db-${run}`;
const db: FlyPlace = { api, org, app: databaseApp, of: "the database server" };
const mail: FlyPlace = { api, org, app: `${appPrefix}mail-${run}`, of: "the mail stand-in" };

const runtimeFile = (name: string) => readFileSync(new URL(`../../../ops/site-image/${name}`, import.meta.url), "utf8");
const NODE = "library/node@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f";
const POSTGRES = "library/postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73";
const builder = flyBuilder({
  ...at,
  baseImage: NODE,
  runtime: { entrypoint: runtimeFile("entrypoint.sh"), tick: runtimeFile("tick.mjs") },
  cache: join(tmpdir(), "enid-fly-build-base"),
  enidVersions: ["0.3.0"],
});
const sites = { ...at, platformDomain: "live-test.example.com", egressPorts: [5432] };
const driver = flyDriver({ ...sites, store: memorySiteStore(), databaseApp });
const without = flyDriver({ ...sites, store: memorySiteStore() });

const machine = async (app: string, config: object) =>
  api.request({
    method: "POST",
    path: `/apps/${app}/machines`,
    body: { region: "iad", config },
    what: `Starting ${app}`,
    schema: FlyMachine.extend({ private_ip: z.string() }),
  });
const addresses = async (app: string) =>
  (await api.request({ path: `/apps/${app}/ip_assignments`, what: "Reading addresses", schema: FlyAddresses })).ips ?? [];
const ask = async (id: string, tries?: Try[]) => {
  const secret = await secrets.use(`${id}/owner`, async (s) => s);
  const r = await fetch(host(id) + (tries ? "/try" : "/"), {
    headers: { authorization: `Bearer ${secret}` },
    ...(tries ? { method: "POST", body: JSON.stringify(tries) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  return (await r.json()) as unknown;
};

let tunnel: ChildProcess | undefined;
const flyHome = mkdtempSync(join(tmpdir(), "enid-fly-live-"));
try {
  /* ---------- the database server, and the builds, at the same time ---------- */
  const adminPassword = randomBytes(24).toString("hex");
  const mailKey = randomBytes(24).toString("hex");
  const startDatabase = async () => {
    await api.request({
      method: "POST",
      path: "/apps",
      body: { name: databaseApp, org_slug: org },
      what: "Making the app",
      schema: z.unknown(),
    });
    return machine(databaseApp, {
      image: `docker.io/${POSTGRES}`,
      guest: { cpu_kind: "shared", cpus: 1, memory_mb: 512 },
      env: { POSTGRES_PASSWORD: adminPassword },
      services: [{ protocol: "tcp", internal_port: 5432, autostart: false, autostop: "off", ports: [{ port: 5432 }] }],
    });
  };
  // What a mail provider does, as far as the app can tell: takes each message, and here gives it back.
  const startMail = async () => {
    await ensureApp(mail);
    await ensureAddresses(mail);
    const script = `const got=[];require("node:http").createServer(async(q,s)=>{if(q.headers.authorization!=="Bearer "+process.env.KEY)return s.writeHead(401).end();let b="";for await(const c of q)b+=c;if(q.method==="POST")got.push(JSON.parse(b));s.end(JSON.stringify(got))}).listen(8080,"::")`;
    await machine(mail.app, {
      image: `docker.io/${NODE}`,
      guest: { cpu_kind: "shared", cpus: 1, memory_mb: 256 },
      init: { exec: ["/usr/local/bin/node", "-e", script] },
      env: { KEY: mailKey },
      services: [
        { protocol: "tcp", internal_port: 8080, autostart: false, autostop: "off", ports: [{ port: 443, handlers: ["tls", "http"] }] },
      ],
    });
  };
  const [server, , built, hostile] = await Promise.all([
    startDatabase(),
    startMail(),
    builder.build({ site: real, source: need("SOURCE") }),
    builder.build({ site: near, source: attackApp(need("SOURCE")) }),
  ]);
  assert.ok(built.ok, JSON.stringify({ ...built, log: built.log.slice(-3000) }));
  assert.ok(hostile.ok, JSON.stringify({ ...hostile, log: hostile.log.slice(-3000) }));
  ok(`the real app was built on Fly in ${built.seconds} seconds`);

  /* ---------- a database for each site, over a private tunnel ---------- */
  const port = await new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });
  tunnel = spawn("flyctl", ["proxy", `${port}:5432`, "-a", databaseApp, "-q"], {
    env: { PATH: process.env.PATH, HOME: flyHome, FLY_CONFIG_DIR: flyHome, FLY_ACCESS_TOKEN: token, FLY_NO_UPDATE_CHECK: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let said = "";
  tunnel.stderr?.on("data", (d: Buffer) => (said = (said + d.toString()).slice(-2000).replaceAll(token, "[hidden]")));
  const local = (user: string, password: string, database: string) => `postgres://${user}:${password}@127.0.0.1:${port}/${database}`;
  const tryConnect = async (url: string): Promise<string> => {
    const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 8000 });
    c.on("error", () => undefined);
    try {
      await c.connect();
      return "connected";
    } catch (e) {
      return (e as { code?: string }).code ?? String(e);
    } finally {
      await c.end().catch(() => undefined);
    }
  };
  await until("PostgreSQL over the tunnel", async () => {
    const came = await tryConnect(local("postgres", adminPassword, "postgres"));
    if (came !== "connected") throw new Error(`${came} ${said}`);
    return true;
  });
  const databases = postgresDriver({ admin: local("postgres", adminPassword, "postgres"), secrets });
  const ids: Record<string, { orgId: string; projectId: string }> = {};
  const logins: Record<string, { login: string; password: string; database: string }> = {};
  for (const id of [real, near]) {
    const password = randomBytes(24).toString("base64url");
    secrets.set(`${id}/db-password`, password);
    const own = { orgId: randomUUID(), projectId: randomUUID() };
    ids[id] = own;
    const made = await databases.createDatabase({ id, ...own, passwordRef: `${id}/db-password` });
    logins[id] = { login: made.login, password, database: made.database };
    secrets.set(`${id}/db`, `postgres://${made.login}:${password}@${databaseApp}.flycast:5432/${made.database}`);
  }
  const [mine, theirs] = [must(logins[near]), must(logins[real])];
  assert.equal(await tryConnect(local(mine.login, mine.password, mine.database)), "connected");
  assert.equal(
    await tryConnect(local(mine.login, mine.password, theirs.database)),
    "42501",
    "a site's login opens another site's database",
  );
  ok("each site has a database of its own, and its login opens no other");

  /* ---------- the sites ---------- */
  secrets.set("mail/key", mailKey);
  secrets.set(`${far}/db`, "postgres://nobody:nothing@127.0.0.1:1/none");
  const spec = (id: string, image: string) => {
    for (const s of ["owner", "tick", "records"]) secrets.set(`${id}/${s}`, randomBytes(32).toString("base64"));
    return {
      id,
      image,
      settings: {
        ENID_ORG_ID: ids[id]?.orgId ?? randomUUID(),
        ENID_PROJECT_ID: ids[id]?.projectId ?? randomUUID(),
        ENID_RESOURCE: host(id),
        MAIL_FROM: "Todos <todos@example.com>",
        MAIL_API_URL: `https://${mail.app}.fly.dev/`,
      },
      secrets: {
        ENID_DATABASE_URL: `${id}/db`,
        ENID_OWNER_SECRET: `${id}/owner`,
        ENID_RECORDS_KEY: `${id}/records`,
        ENID_TICK_SECRET: `${id}/tick`,
        MAIL_API_KEY: "mail/key",
      },
    };
  };
  await Promise.all([
    driver.createSite(spec(real, built.image)),
    driver.createSite(spec(near, hostile.image)),
    without.createSite(spec(far, hostile.image)),
  ]);
  const up = async (id: string) => {
    const r = await fetch(host(id), { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`answered ${r.status}`);
    return true;
  };
  await Promise.all([real, near, far].map((id) => until(`${id} to answer`, () => up(id)))).catch(async (e: unknown) => {
    throw new Error(`${String(e)}\n${(await driver.logs(real)).slice(-30).join("\n")}`);
  });
  const home = await (await fetch(host(real))).text();
  assert.match(home, /Your todos, kept for you/);
  assert.match(home, /class="focus-timer"/);
  ok("the real app runs on its own address, and shows its own component");

  /* ---------- a visitor signs up ---------- */
  const origin = host(real);
  const jar = new Map<string, string>();
  const visit = async (path: string, body?: object) => {
    const r = await fetch(`${origin}${path}`, {
      headers: {
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(body
          ? { "content-type": "application/json", origin, "x-enid-csrf": must(jar.get("__Host-enid-csrf"), "the page's token") }
          : {}),
      },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    for (const c of r.headers.getSetCookie()) jar.set(...(must(c.split(";")[0]).split(/=(.*)/s).slice(0, 2) as [string, string]));
    return r;
  };
  assert.doesNotMatch(await (await visit("/todos")).text(), /<textarea/, "signed out, there is no form to add a todo");
  await visit("/_enid/auth/me");
  assert.equal((await visit("/_enid/auth/email/start", { email: "visitor@example.com", intent: "sign_in", next: "/todos" })).status, 202);
  const sent = async () =>
    (await (await fetch(`https://${mail.app}.fly.dev/`, { headers: { authorization: `Bearer ${mailKey}` } })).json()) as { text: string }[];
  await until("the sign-up mail", async () => (await sent()).length > 0);
  const link = must(/#t=([A-Za-z0-9_-]+)/.exec(must((await sent())[0]).text)?.[1], "a link in the mail");
  const finished = await visit("/_enid/auth/email/verify", { token: link });
  assert.equal(finished.status, 200, await finished.text());
  assert.match(await (await visit("/todos")).text(), /<textarea/);
  ok("a visitor signs up with the link in their mail, and is kept in the app's own database");

  /* ---------- who can reach the database server ---------- */
  const given = await addresses(databaseApp);
  assert.deepEqual(given.map((a) => a.network).sort(), [`${appPrefix}-${real}`, `${appPrefix}-${near}`].sort());
  assert.ok(
    given.every((a) => a.ip.startsWith("fdaa:")),
    "the database server has a public address",
  );
  const address = (id: string) => must(given.find((a) => a.network === `${appPrefix}-${id}`)).ip;
  const machineAddress = server.private_ip;
  const every: Try[] = [
    { tcp: address(near), port: 5432 },
    { tcp: `${databaseApp}.flycast`, port: 5432 },
    { tcp: address(real), port: 5432 },
    { tcp: machineAddress, port: 5432 },
    { tcp: `${databaseApp}.internal`, port: 5432 },
    { tcp: `${databaseApp}.fly.dev`, port: 5432 },
  ];
  const [a, b] = (await Promise.all([ask(near, every), ask(far, every)])) as [string[], string[]];
  console.log(`    with an address: ${a.join(", ")}\n    without one:     ${b.join(", ")}`);
  assert.deepEqual(a.slice(0, 2), ["open", "open"], "a site reaches the database server by its own private address and name");
  assert.ok(!a.slice(2).includes("open"), "a site reaches the database server some other way");
  assert.ok(!b.includes("open"), "a site with no address for it reaches the database server");
  ok("the database server is reached only by the private address each site is given, and never from the internet");

  await driver.deleteSite(near);
  await until("its address to go", async () => (await addresses(databaseApp)).length === 1);
  ok("a deleted site's private address is removed");
} finally {
  tunnel?.kill();
  const quiet = (what: string, p: Promise<void>) => p.catch((e: unknown) => console.error(`could not delete ${what}: ${String(e)}`));
  await Promise.all([quiet(real, driver.deleteSite(real)), quiet(near, driver.deleteSite(near)), quiet(far, without.deleteSite(far))]);
  await Promise.all([quiet(databaseApp, removeApp(db, sleep)), quiet(mail.app, removeApp(mail, sleep))]);
  rmSync(flyHome, { recursive: true, force: true });
}
done("fly-live-db.test.ts");
process.exit(0);
