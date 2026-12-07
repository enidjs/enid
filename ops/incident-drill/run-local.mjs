/**
 * The incident drill (BUILD_PLAN M5-3, acceptance A5.2), run locally against the Docker starter:
 * a site whose owner token was stolen is defaced, then the operator follows
 * docs/runbooks/compromised-site.md: roll back, freeze, stop agents, keep the evidence, rotate the
 * owner secret, revoke every token, rotate the database login, check the audit chain, and notify
 * the owner. Each step is timed, and each is checked from outside, the way a visitor or the
 * attacker would see it.
 *
 * The site is set up as tools/starter-e2e.mjs does (the packages packed, create-enid-app
 * --template marketing, docker compose up --wait); that setup is not part of the timings.
 * Commands are the installed `enid` CLI and plain HTTP to the operator API, as in the runbook.
 *
 *   node ops/incident-drill/run-local.mjs [--report <file.md>] [--keep]
 *
 * Every secret is generated for the run and never printed. Needs Docker with Compose and the
 * network (npm and Docker Hub).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const { fetch, setTimeout, performance } = globalThis;
const repo = fileURLToPath(new URL("../../", import.meta.url));
const keep = process.argv.includes("--keep");
const reportAt = process.argv.indexOf("--report");
const reportFile = reportAt > 0 ? process.argv[reportAt + 1] : undefined;
// Every package in packages/, as the site image packs them (ops/site-image/build-context.mjs).
const PACKAGES = readdirSync(join(repo, "packages"), { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(repo, "packages", d.name, "package.json")))
  .map((d) => d.name)
  .sort();
const port = 40000 + Math.floor(Math.random() * 10000);
const base = `http://localhost:${port}`;
const project = `enid-incident-drill-${randomBytes(3).toString("hex")}`;
const root = mkdtempSync(join(tmpdir(), "enid-incident-"));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ENID_|POSTGRES_|COMPOSE_|PG)/.test(k))),
  NEXT_TELEMETRY_DISABLED: "1",
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_cache: join(root, "npm-cache"),
};
delete env.NODE_ENV;
const sh = (cmd, args, cwd, extra = {}) =>
  spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...env, ...extra }, timeout: 1_200_000, maxBuffer: 64 * 1024 * 1024 });
const run = (cmd, args, cwd, extra = {}) => {
  const r = sh(cmd, args, cwd, extra);
  assert.equal(r.status, 0, `${cmd} ${args.join(" ")} failed in ${cwd}:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
};
const siteName = `site-${randomBytes(3).toString("hex")}`;
const app = join(root, siteName);
const compose = (...args) => sh("docker", ["compose", "-p", project, ...args], app);
const logs = () => {
  const r = compose("logs", "--no-color", "--tail", "60");
  return `${r.stdout}${r.stderr}`;
};
const container = (service) => compose("ps", "-q", service).stdout.trim();

/** The timed steps, for the record. */
const steps = [];
let clock = 0;
const step = async (name, runbook, fn) => {
  const started = performance.now();
  const at = new Date().toISOString();
  const note = await fn();
  const ms = performance.now() - started;
  clock += ms;
  steps.push({ name, runbook, at, ms, note });
  console.log(`ok  ${name} (${(ms / 1000).toFixed(1)} s)${note ? `: ${note}` : ""}`);
};

let enid;
let values;
const cli = (args, extra = {}) => sh(enid, [...args, "--url", base], app, extra);
const ownerToken = (secret, scopes, ttl) => {
  const r = cli(["owner", "token", ...scopes.flatMap((s) => ["--scope", s]), ...(ttl ? ["--ttl", String(ttl)] : [])], {
    ENID_OWNER_SECRET: secret,
  });
  return { status: r.status, token: r.stdout.trim(), err: r.stderr };
};
const api = (method, path, token, body) =>
  fetch(`${base}/_enid/api/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const page = async () => (await fetch(`${base}/`)).text();
const original = async () => (await page()).includes("Plumbing fixed right, the first time");
const defaced = async () => (await page()).includes("This site has been taken over");
const waitHealthy = async () => {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/_enid/health`)).ok) return;
    } catch {
      /* a socket from before the restart */
    }
    if (i > 240) throw new Error(`the site did not answer:\n${logs()}`);
    await new Promise((r) => setTimeout(r, 500));
  }
};
/** Writes new values into .env, as the operator does on the server, without printing them. */
const setEnv = (changes) => {
  values = { ...values, ...changes };
  writeFileSync(
    join(app, ".env"),
    `${Object.entries({ ...values, ENID_PORT: String(port) })
      .map(([k, v]) => `${k}=${v}`)
      .join("\n")}\n`,
  );
};
/**
 * Logs in to the site's database with a password, as the app does: from the app container, over
 * the compose network (inside the db container, the image trusts 127.0.0.1 whatever the password).
 */
const dbLogin = (password) =>
  spawnSync(
    "docker",
    [
      "exec",
      "-e",
      "PGPASSWORD",
      container("app"),
      "node",
      "-e",
      'const { Client } = require("pg"); const c = new Client({ host: "db", user: "enid_web", database: "enid", password: process.env.PGPASSWORD }); c.connect().then(() => c.end(), (e) => { console.error(e.message); process.exit(1); });',
    ],
    { encoding: "utf8", env: { ...env, PGPASSWORD: password } },
  );

let outcome = "FAILED";
const tarball = {};
try {
  /* ---------- the site, as tools/starter-e2e.mjs sets it up (not timed) ---------- */
  const packs = join(root, "tarballs");
  mkdirSync(packs);
  for (const p of PACKAGES) {
    const out = JSON.parse(run("pnpm", ["pack", "--json", "--pack-destination", packs], join(repo, "packages", p)));
    tarball[out.name] = out.filename;
  }
  const local = (dir) => Object.fromEntries(Object.entries(tarball).map(([name, file]) => [name, `file:${dir}/${basename(file)}`]));
  const gen = join(root, "gen");
  mkdirSync(gen);
  writeFileSync(
    join(gen, "package.json"),
    JSON.stringify({
      name: "gen",
      private: true,
      dependencies: { "create-enid-app": local(packs)["create-enid-app"] },
      overrides: local(packs),
    }),
  );
  run("npm", ["install", "--no-package-lock", "--loglevel=error"], gen);
  run(process.execPath, [join(gen, "node_modules/create-enid-app/bin/create-enid-app.mjs"), app, "--template", "marketing"], gen);
  mkdirSync(join(app, "tarballs"));
  for (const file of Object.values(tarball)) copyFileSync(file, join(app, "tarballs", basename(file)));
  const pkgPath = join(app, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const pinned = local("./tarballs");
  for (const field of ["dependencies", "devDependencies"])
    for (const name of Object.keys(pkg[field] ?? {})) if (pinned[name]) pkg[field][name] = pinned[name];
  pkg.overrides = pinned;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  enid = join(gen, "node_modules/.bin/enid");
  values = {
    POSTGRES_PASSWORD: randomBytes(32).toString("hex"),
    ENID_DB_PASSWORD: randomBytes(32).toString("hex"),
    ENID_ORG_ID: randomUUID(),
    ENID_PROJECT_ID: randomUUID(),
    ENID_RECORDS_KEY: randomBytes(32).toString("base64"),
    ENID_TICK_SECRET: randomBytes(32).toString("base64"),
    ENID_OWNER_SECRET: randomBytes(32).toString("base64"),
    ENID_RESOURCE: base,
    ENID_TRUSTED_PROXIES: "1",
  };
  setEnv({});
  const up = compose("up", "--build", "--wait", "--wait-timeout", "900");
  assert.equal(up.status, 0, `docker compose up --wait failed:\n${up.stderr}\n${logs()}`);
  await waitHealthy();
  assert.ok(await original(), "the seeded home page is served");
  console.log("ok  setup: the starter runs (docker compose up --wait)");

  // The attacker holds a stolen owner token, minted while the old secret was good.
  const stolen = ownerToken(values.ENID_OWNER_SECRET, ["graph.read", "pages.write", "publish"]);
  assert.equal(stolen.status, 0, stolen.err);
  const deface = [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "headline", value: "This site has been taken over" }];
  const proposed = await (await api("POST", "change-sets", stolen.token, { intent: "Update the headline", ops: deface })).json();
  assert.equal(proposed.status, "approved", JSON.stringify(proposed));
  const published = await api("POST", `change-sets/${proposed.id}/publish`, stolen.token, {});
  assert.equal(published.status, 200, await published.text());
  assert.ok(await defaced(), "the defacement is live");
  console.log("ok  the incident: a stolen owner token published a defaced home page");

  /* ---------- the response, timed ---------- */
  const old = { owner: values.ENID_OWNER_SECRET, db: values.ENID_DB_PASSWORD };
  const scopes = ["graph.read", "pages.write", "publish", "rollback", "policy.manage", "agents.manage"];
  let op; // the operator's token
  await step("Sign in as the operator", "compromised-site.md, step 1", async () => {
    // Before the freeze: a frozen project refuses to mint any token, so this one lasts the incident.
    op = ownerToken(old.owner, scopes, 14400);
    assert.equal(op.status, 0, op.err);
    return "enid owner token --ttl 14400, with rollback, policy.manage, and agents.manage, minted before the freeze";
  });

  await step("Roll back the bad publish", "bad-publish.md", async () => {
    const h = cli(["history", "--json"], { ENID_TOKEN: op.token });
    assert.equal(h.status, 0, h.stderr);
    const versions = JSON.parse(h.stdout);
    const live = versions.findIndex((v) => v.liveIn.includes("production"));
    const before = versions[live + 1];
    assert.ok(live >= 0 && before, `a version before the live one: ${h.stdout}`);
    const r = cli(["rollback", before.id], { ENID_TOKEN: op.token });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(await original(), "the original home page is back");
    assert.ok(!(await defaced()));
    return "enid history, then enid rollback <the version before>; the original headline is served";
  });

  await step("Freeze the project", "compromised-site.md, step 3", async () => {
    const r = cli(["freeze"], { ENID_TOKEN: op.token });
    assert.equal(r.status, 0, r.stderr);
    const again = await api("POST", "change-sets", stolen.token, { intent: "Again", ops: deface });
    const body = await again.text();
    assert.match(body, /project_frozen/, `the attacker's next proposal is refused: ${again.status} ${body}`);
    return `enid freeze; the stolen token's next proposal is refused (${again.status} project_frozen)`;
  });

  await step("Stop agents", "runaway-agent.md", async () => {
    const r = cli(["stop-agents"], { ENID_TOKEN: op.token });
    assert.equal(r.status, 0, r.stderr);
    return "enid stop-agents";
  });

  await step("Keep the evidence", "compromised-site.md, step 4", async () => {
    const r = spawnSync("docker", ["exec", container("db"), "pg_dump", "-U", "postgres", "-Fc", "enid"], { maxBuffer: 256 * 1024 * 1024 });
    assert.equal(r.status, 0, String(r.stderr));
    writeFileSync(join(root, "evidence.dump"), r.stdout);
    writeFileSync(join(root, "app.log"), compose("logs", "--no-color", "--timestamps", "app").stdout);
    return `pg_dump of the site's database (${Math.round(r.stdout.length / 1024)} KiB: the audit log, change sets, and run records) and the app's log`;
  });

  await step("Rotate the owner secret", "secret-rotation.md, the owner secret", async () => {
    setEnv({ ENID_OWNER_SECRET: randomBytes(32).toString("base64") });
    const r = compose("up", "-d", "--wait", "--wait-timeout", "300", "app");
    assert.equal(r.status, 0, r.stderr);
    await waitHealthy();
    const refused = ownerToken(old.owner, ["graph.read"]);
    assert.notEqual(refused.status, 0, "the old secret no longer mints tokens");
    assert.match(refused.err, /Send the owner secret/, `the old secret is refused as a wrong secret: ${refused.err}`);
    // While the project is frozen, decide() refuses every write capability, minting included: a
    // read-only token can be minted with the new secret, the operator's working token cannot.
    const read = ownerToken(values.ENID_OWNER_SECRET, ["graph.read"]);
    assert.equal(read.status, 0, `the new secret mints a read-only token: ${read.err}`);
    const write = ownerToken(values.ENID_OWNER_SECRET, ["graph.read", "rollback"]);
    assert.notEqual(write.status, 0, "a token with a write scope is refused while frozen");
    assert.match(write.err, /project_frozen/, write.err);
    return "a new ENID_OWNER_SECRET in .env, docker compose up -d app; the old secret is refused as wrong (401); the new one mints a read-only token, and a token with a write scope is refused while frozen (project_frozen), so the operator keeps the token from step 1";
  });

  await step("Revoke every other token", "secret-rotation.md, tokens", async () => {
    // A token minted before the rotation stays good until it expires (up to 24 hours): revoke it.
    assert.equal((await api("GET", "versions", stolen.token)).status, 200, "the stolen token outlived the secret's rotation");
    const list = await (await api("GET", "tokens", op.token)).json();
    assert.ok(Array.isArray(list.tokens), JSON.stringify(list));
    // The operator's own token: the one from step 1, the only one with a four-hour lifetime.
    const own = list.tokens.find((t) => Date.parse(t.expiresAt) - Date.parse(t.createdAt) === 14400 * 1000);
    assert.ok(own, `the operator's token is in the list: ${JSON.stringify(list.tokens.map((t) => [t.createdAt, t.expiresAt]))}`);
    let revoked = 0;
    for (const t of list.tokens) {
      if (t.revokedAt || t.id === own.id) continue;
      const r = await (await api("POST", "tokens/revoke", op.token, { id: t.id })).json();
      assert.equal(r.revoked, true, JSON.stringify(r));
      revoked++;
    }
    assert.equal((await api("GET", "versions", stolen.token)).status, 401, "the stolen token is refused");
    assert.equal((await api("GET", "versions", op.token)).status, 200, "the operator's token still works");
    return `GET /_enid/api/tokens, then POST /_enid/api/tokens/revoke for each of the ${revoked} other tokens (allowed while frozen); the stolen token now gets 401`;
  });

  await step("Rotate the database login", "secret-rotation.md, the database login", async () => {
    setEnv({ ENID_DB_PASSWORD: randomBytes(32).toString("hex") });
    const r = compose("up", "-d", "--force-recreate", "--wait", "--wait-timeout", "300", "setup", "app");
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    await waitHealthy();
    assert.notEqual(dbLogin(old.db).status, 0, "the old password is refused");
    assert.equal(dbLogin(values.ENID_DB_PASSWORD).status, 0, "the new password logs in");
    assert.ok(await original(), "the site serves on the new login");
    return "a new ENID_DB_PASSWORD in .env, docker compose up -d --force-recreate setup app; the old password is refused, the site serves";
  });

  await step("Check the audit chain", "compromised-site.md, step 6", async () => {
    const r = spawnSync(
      "docker",
      [
        "exec",
        container("app"),
        "sh",
        "-c",
        'DATABASE_URL="postgres://enid_web:${ENID_DB_PASSWORD}@db:5432/enid" node_modules/.bin/tsx node_modules/@enidjs/postgres/src/audit-cli.ts verify "$ENID_ORG_ID"',
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    return `audit verify: ${r.stdout.trim().replace(/\s+/g, " ").replace(values.ENID_ORG_ID, "<org>")}`;
  });

  await step("Notify the owner", "compromised-site.md, step 8", async () => {
    const notice = readFileSync(join(repo, "docs/runbooks/compromised-site.md"), "utf8").match(/```text\n([\s\S]*?)```/)?.[1];
    assert.ok(notice, "the runbook holds the notice template");
    writeFileSync(join(root, "owner-notice.txt"), notice);
    return "the runbook's notice template, copied out to the owner's notice file (on the server, the operator fills it in and emails it; the time to write it is not measured here)";
  });

  /* ---------- what stays true after the response ---------- */
  const status = await (await api("GET", "freeze", op.token)).json();
  assert.equal(status.frozen, true, JSON.stringify(status));
  const unfreeze = cli(["unfreeze"], { ENID_TOKEN: op.token });
  assert.notEqual(unfreeze.status, 0, "a token cannot unfreeze");
  const versions = JSON.parse(cli(["history", "--json"], { ENID_TOKEN: op.token }).stdout);
  const frozenRollback = cli(["rollback", versions[0].id], { ENID_TOKEN: op.token });
  assert.notEqual(frozenRollback.status, 0, "a frozen project refuses an operator's rollback");
  console.log("ok  after: still frozen; enid unfreeze and a rollback are both refused for a token");
  steps.push({
    name: "After: still frozen",
    runbook: "compromised-site.md, step 9",
    at: new Date().toISOString(),
    ms: 0,
    note: `enid unfreeze: "${(unfreeze.stderr || unfreeze.stdout).trim().split("\n")[0]}"; a rollback while frozen: "${(frozenRollback.stderr || frozenRollback.stdout).trim().split("\n")[0]}"`,
  });
  outcome = "PASSED";
} finally {
  const lines = [
    `### Incident drill: ${outcome}`,
    "",
    `Run ${new Date().toISOString()} against the Docker starter (create-enid-app --template marketing, PostgreSQL 17), project \`${project}\`.`,
    "",
    "| # | Step | Runbook | Started (UTC) | Took | Result |",
    "|---|---|---|---|---|---|",
    ...steps.map(
      (s, n) => `| ${n + 1} | ${s.name} | ${s.runbook} | ${s.at.slice(11, 19)} | ${(s.ms / 1000).toFixed(1)} s | ${s.note ?? ""} |`,
    ),
    "",
    `From the operator's first command to the owner's notice: ${(clock / 1000).toFixed(1)} s.`,
    "",
  ];
  console.log(`\n${lines.join("\n")}`);
  if (reportFile) writeFileSync(reportFile, lines.join("\n"));
  if (!keep) {
    const down = compose("down", "-v", "--rmi", "local", "--remove-orphans");
    if (down.status !== 0) console.error(`docker compose down failed:\n${down.stderr}`);
    rmSync(root, { recursive: true, force: true });
  } else console.log(`kept: ${root}`);
  // Only the tarballs this run packed (pnpm pack writes them into each package too).
  for (const p of PACKAGES)
    for (const f of readdirSync(join(repo, "packages", p)))
      if (Object.values(tarball).some((file) => basename(file) === f)) rmSync(join(repo, "packages", p, f));
}
