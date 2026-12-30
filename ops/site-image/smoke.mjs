/**
 * The site image's smoke test (ops/site-image/README.md). Runs a built image the way the hosting
 * driver runs a site (packages/hosting/src/server-driver.ts, containerArgs): its own user id, a
 * read-only root filesystem with only /tmp and Next's cache writable (noexec tmpfs), every
 * capability dropped, no new privileges, and memory, CPU, and process limits. Then checks:
 *   - start with nothing set refuses, naming every missing value; an unknown ENID_STARTER refuses;
 *   - against a PostgreSQL set up by enid-postgres setup, start serves the marketing starter, and
 *     says AI is off when it has no model key, with the Site Manager installed;
 *   - ENID_STARTER=blank serves the welcome page instead, on another project;
 *   - ENID_STARTER=restaurant, salon, and trades each serve their own pages, picture, form, and agents,
 *     under the name in ENID_SITE_NAME; a name that is too long is refused;
 *   - tick posts to the site and is accepted; with a wrong secret, it logs the refusal and keeps going;
 *   - the image holds no tarballs, .env, or compose files, and its code belongs to root.
 * Needs Docker. Run: node ops/site-image/smoke.mjs <image>
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";

const { fetch, setTimeout } = globalThis;

const image = process.argv[2];
if (!image) {
  console.error("Usage: node ops/site-image/smoke.mjs <image>");
  process.exit(2);
}
/** The PostgreSQL the hosting tests use (packages/hosting/test/docker/site/Dockerfile). */
const POSTGRES = "postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73";
const UID = 10_123;
const tag = randomBytes(3).toString("hex");
const net = `enid-smoke-${tag}`;
const db = `enid-smoke-db-${tag}`;
const started = [];
let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8", timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
const must = (...args) => {
  const r = docker(...args);
  assert.equal(r.status, 0, `docker ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout.trim();
};
const logs = (name) => {
  const r = docker("logs", name);
  return `${r.stdout}${r.stderr}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const envArgs = (env) => Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]);

/** As the driver's containerArgs: the same isolation and limits, on the smoke test's network. */
const hosted = (name, role, env, port) => [
  "run",
  "--detach",
  "--name",
  name,
  "--hostname",
  name,
  "--user",
  `${UID}:${UID}`,
  "--read-only",
  ...["/tmp", "/app/.next/cache"].flatMap((p) => ["--tmpfs", `${p}:rw,noexec,nosuid,nodev,size=128m,mode=0700,uid=${UID},gid=${UID}`]),
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges=true",
  "--memory",
  role === "web" ? "512m" : "256m",
  "--cpus",
  role === "web" ? "1" : "0.5",
  "--pids-limit",
  role === "web" ? "256" : "64",
  "--network",
  net,
  ...(port ? ["--publish", `127.0.0.1:${port}:3000`] : []),
  ...envArgs(env),
  "--",
  image,
  role === "web" ? "start" : "tick",
];
const run = (name, role, env, port) => {
  started.push(name);
  return must(...hosted(name, role, env, port));
};

const password = randomBytes(24).toString("hex");
const admin = `postgres://postgres:${password}@${db}:5432/postgres`;
const appPassword = randomBytes(24).toString("hex");
const appUrl = `postgres://enid_web:${appPassword}@${db}:5432/postgres`;

/** A project in the database, set up as the hosting driver's provisioning does: enid-postgres setup. */
const setUp = () => {
  const ids = { ENID_ORG_ID: randomUUID(), ENID_PROJECT_ID: randomUUID() };
  must(
    "run",
    "--rm",
    "--network",
    net,
    "--entrypoint",
    "node_modules/.bin/enid-postgres",
    ...envArgs({ ENID_DATABASE_ADMIN_URL: admin, ENID_DATABASE_URL: appUrl, ...ids }),
    image,
    "setup",
  );
  return ids;
};
/** The agents a project's first content installed, each with its autonomy level. */
const agentsOf = (ids) =>
  must(
    "exec",
    db,
    "psql",
    "-U",
    "postgres",
    "-At",
    "-c",
    `select node_id || ' ' || (data->>'autonomy') from node_revs where project_id = '${ids.ENID_PROJECT_ID}' and type = 'agent' order by node_id`,
  );
const siteEnv = (ids, port, extra = {}) => ({
  ...ids,
  ENID_DATABASE_URL: appUrl,
  ENID_RESOURCE: `http://localhost:${port}`,
  ENID_OWNER_SECRET: randomBytes(32).toString("base64"),
  ENID_RECORDS_KEY: randomBytes(32).toString("base64"),
  ENID_TICK_SECRET: TICK_SECRET,
  ...extra,
});
const TICK_SECRET = randomBytes(32).toString("base64");

const waitForHome = async (name, port) => {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" });
      if (r.status === 200) return await r.text();
    } catch {
      /* not listening yet */
    }
    if (i > 120) throw new Error(`${name} did not serve / within a minute:\n${logs(name).slice(-4000)}`);
    await sleep(500);
  }
};
/** A port the system says is free now (Docker publishes it a moment later). */
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer().once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
/** Until the container's log matches, or a minute has passed. */
const waitForLog = async (name, pattern) => {
  for (let i = 0; i < 120 && !pattern.test(logs(name)); i++) await sleep(500);
  return logs(name);
};

// A cancelled run (Ctrl-C, a cancelled CI job) removes what it made, as a finished one does.
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    for (const name of started.reverse()) docker("rm", "-f", "-v", name);
    docker("network", "rm", net);
    process.exit(130);
  });

try {
  must("network", "create", net);
  started.push(db);
  must("run", "--detach", "--name", db, "--network", net, "--env", `POSTGRES_PASSWORD=${password}`, POSTGRES);
  for (let i = 0; docker("exec", db, "pg_isready", "-U", "postgres", "-h", "127.0.0.1").status !== 0; i++) {
    assert.ok(i < 60, `PostgreSQL did not start:\n${logs(db)}`);
    await sleep(500);
  }

  /* ---------- refusals ---------- */
  const bare = docker("run", "--rm", "--read-only", "--user", `${UID}:${UID}`, image, "start");
  assert.equal(bare.status, 1, bare.stdout + bare.stderr);
  for (const name of ["ENID_DATABASE_URL", "ENID_ORG_ID", "ENID_PROJECT_ID", "ENID_RESOURCE", "ENID_OWNER_SECRET", "ENID_RECORDS_KEY"])
    assert.match(bare.stderr, new RegExp(` ${name}\\b`), `the refusal names ${name}:\n${bare.stderr}`);
  const starter = docker(
    "run",
    "--rm",
    ...envArgs({ ...siteEnv({ ENID_ORG_ID: randomUUID(), ENID_PROJECT_ID: randomUUID() }, 1), ENID_STARTER: "shop" }),
    image,
    "start",
  );
  assert.equal(starter.status, 1, starter.stdout + starter.stderr);
  assert.match(starter.stderr, /ENID_STARTER is "shop"\. Use marketing, restaurant, salon, trades, or blank/);
  const longName = docker(
    "run",
    "--rm",
    ...envArgs({ ...siteEnv({ ENID_ORG_ID: randomUUID(), ENID_PROJECT_ID: randomUUID() }, 1), ENID_SITE_NAME: "é".repeat(61) }),
    image,
    "start",
  );
  assert.equal(longName.status, 1, longName.stdout + longName.stderr);
  assert.match(longName.stderr, /ENID_SITE_NAME is over 60 characters/);
  const halfHost = docker(
    "run",
    "--rm",
    ...envArgs({ ...siteEnv({ ENID_ORG_ID: randomUUID(), ENID_PROJECT_ID: randomUUID() }, 1), ENID_HOST_SIGN_IN_NAME: "Example" }),
    image,
    "start",
  );
  assert.equal(halfHost.status, 1, halfHost.stdout + halfHost.stderr);
  assert.match(halfHost.stderr, /Set both ENID_HOST_SIGN_IN_NAME and ENID_HOST_SIGN_IN_URL, or neither/);
  const noTick = docker("run", "--rm", image, "tick");
  assert.notEqual(noTick.status, 0);
  assert.match(noTick.stderr, /ENID_TICK_SECRET/);
  ok(
    "start refuses with every missing value named, an unknown ENID_STARTER, a name that is too long, and half of a host sign-in; tick refuses without its secret",
  );

  /* ---------- the marketing starter, as the driver runs it ---------- */
  const port = await freePort();
  const web = `enid-smoke-web-${tag}`;
  const marketing = setUp();
  const hosted = { ENID_HOST_SIGN_IN_NAME: "Example Hosting", ENID_HOST_SIGN_IN_URL: "https://hosting.example/open/site" };
  const webEnv = siteEnv(marketing, port, hosted);
  run(web, "web", webEnv, port);
  const home = await waitForHome(web, port);
  assert.match(home, /Plumbing fixed right, the first time/, home.slice(0, 1000));
  assert.match(logs(web), /AI is off: this site has no model key/);
  const health = await fetch(`http://127.0.0.1:${port}/_enid/health`);
  assert.equal(health.status, 200, await health.text());
  assert.equal(agentsOf(marketing), "agent:site-manager L1", "a new site has the agent its owner talks to, which only proposes");
  ok("start, read-only and unprivileged, serves the marketing starter with the Site Manager, and says AI is off without a model key");

  // The owner's way in from the hosting service, as its control plane asks for it (T-65).
  const signInPage = await (await fetch(`http://localhost:${port}/_enid/sign-in`)).text();
  assert.match(signInPage, /Continue with Example Hosting/);
  const csrf = randomBytes(32).toString("base64url");
  const ask = (path, body, headers = {}) =>
    fetch(`http://localhost:${port}/_enid/auth/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: `http://localhost:${port}`,
        "x-enid-csrf": csrf,
        cookie: `__Host-enid-csrf=${csrf}`,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const made = await ask("owner/sign-in", { passkey: false, next: "/_enid/edit" }, { "x-enid-owner-secret": webEnv.ENID_OWNER_SECRET });
  assert.equal(made.status, 201, await made.clone().text());
  const token = (await made.json()).url.split("#t=")[1];
  const entered = await ask("host/verify", { token, next: "/_enid/edit" });
  assert.equal(entered.status, 200, await entered.clone().text());
  const session = entered.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-enid-session="))
    ?.split(";")[0];
  assert.ok(session, "a session cookie");
  const editor = await fetch(`http://localhost:${port}/_enid/edit`, { headers: { cookie: session }, redirect: "manual" });
  assert.equal(editor.status, 200, "the editor opens for the owner who came from the hosting service");
  assert.equal((await ask("host/verify", { token })).status, 400, "once");
  ok("a site told where its owner signs in lets them in from there, once, straight to the editor");

  /* ---------- blank ---------- */
  const blankPort = await freePort();
  const blank = `enid-smoke-blank-${tag}`;
  const empty = setUp();
  run(blank, "web", siteEnv(empty, blankPort, { ENID_STARTER: "blank" }), blankPort);
  const welcome = await waitForHome(blank, blankPort);
  assert.match(welcome, /Welcome to your Enid site/, welcome.slice(0, 1000));
  assert.doesNotMatch(welcome, /Plumbing fixed right/);
  assert.doesNotMatch(welcome, /Riverside Plumbing/, "nor another starter's name in its title");
  assert.equal(agentsOf(empty), "", "the welcome page comes with no agent");
  ok("ENID_STARTER=blank serves the welcome page, with no agent");

  /* ---------- the starters for a kind of business ---------- */
  // 60 characters, the longest name allowed, some of them more than one byte and one that HTML escapes.
  const siteName = "Café Søren & Daughters of the Old Harbour Street by the Quay";
  assert.equal([...siteName].length, 60);
  const shown = siteName.replace("&", "&amp;");
  for (const [id, picture, page, field] of [
    ["restaurant", "/table.svg", "/book", "party"],
    ["salon", "/hair.svg", "/book", "time"],
    ["trades", "/pipes.svg", "/quote", "phone"],
  ]) {
    const starterPort = await freePort();
    const name = `enid-smoke-${id}-${tag}`;
    const ids = setUp();
    run(name, "web", siteEnv(ids, starterPort, { ENID_STARTER: id, ENID_SITE_NAME: siteName }), starterPort);
    const first = await waitForHome(name, starterPort);
    assert.ok(first.includes(`| ${shown}</title>`), `${id}: the title ends with the site's name:\n${first.slice(0, 1500)}`);
    assert.ok(first.split(shown).length > 3, `${id}: the pages use the site's name`);
    assert.doesNotMatch(first, /Riverside Plumbing|Welcome to your Enid site/, `${id}: no other starter's content`);
    assert.ok(first.includes(picture), `${id}: the home page shows its picture`);
    const svg = await fetch(`http://127.0.0.1:${starterPort}${picture}`);
    assert.equal(svg.status, 200, `${id}: ${picture} is served`);
    assert.match(svg.headers.get("content-type") ?? "", /svg/);
    const form = await fetch(`http://127.0.0.1:${starterPort}${page}`);
    assert.equal(form.status, 200, `${id}: ${page}`);
    assert.match(await form.text(), new RegExp(`name="${field}"`), `${id}: the form on ${page} asks for ${field}`);
    const installed = agentsOf(ids).split("\n");
    assert.ok(installed.includes("agent:site-manager L1"), `${id}: ${installed}`);
    assert.ok(
      installed.every((a) => a.endsWith(" L1")),
      `${id}: every agent only proposes: ${installed}`,
    );
    must("rm", "-f", "-v", name);
    ok(`ENID_STARTER=${id} serves its own pages, picture, form, and agents, under the site's name`);
  }

  /* ---------- the tick ---------- */
  const tick = `enid-smoke-tick-${tag}`;
  run(tick, "tick", { ENID_TICK_SECRET: TICK_SECRET, ENID_TICK_URL: `http://${web}:3000/_enid/tick` });
  const wrong = `enid-smoke-wrong-${tag}`;
  run(wrong, "tick", { ENID_TICK_SECRET: randomBytes(32).toString("base64"), ENID_TICK_URL: `http://${web}:3000/_enid/tick` });
  assert.match(await waitForLog(tick, /tick: accepted/), /tick: accepted/, `the tick is accepted:\n${logs(tick)}`);
  assert.doesNotMatch(logs(tick), /tick: the site answered|tick: (?!accepted)/, `no tick failed:\n${logs(tick)}`);
  assert.equal(must("inspect", "--format", "{{.State.Running}}", tick), "true", logs(tick));
  assert.match(await waitForLog(wrong, /tick: the site answered 4\d\d/), /tick: the site answered 4\d\d/, logs(wrong));
  assert.equal(must("inspect", "--format", "{{.State.Running}}", wrong), "true", "a refused tick does not stop the loop");
  assert.ok(!logs(wrong).includes(TICK_SECRET), "the tick never logs a secret");
  ok("tick posts to the site and is accepted; a refused tick is logged and the loop goes on");

  /* ---------- what is in the image ---------- */
  const look = docker(
    "run",
    "--rm",
    "--entrypoint",
    "sh",
    image,
    "-c",
    'ls -a /app; echo "owner $(stat -c %U /app/package.json /app/.next/BUILD_ID | sort -u)"; echo "user $(id -un)"',
  );
  assert.equal(look.status, 0, look.stderr);
  for (const absent of ["tarballs", ".env", "compose.yaml", ".env.example"])
    assert.doesNotMatch(look.stdout, new RegExp(`^${absent.replace(".", "\\.")}$`, "m"), `${absent} is not in the image`);
  assert.match(look.stdout, /^owner root$/m, look.stdout);
  assert.match(look.stdout, /^user node$/m, look.stdout);
  ok("the image holds no tarballs, .env, or compose files; its code belongs to root and it runs as node by default");

  console.log(`\n${passed} checks passed for ${image}`);
} finally {
  for (const name of started.reverse()) docker("rm", "-f", "-v", name);
  docker("network", "rm", net);
}
