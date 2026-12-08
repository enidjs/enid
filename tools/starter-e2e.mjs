/**
 * A3.1, the marketing starter deploys with one command (BUILD_PLAN M3-14):
 *   - packs the packages as npm will ship them and installs create-enid-app from its tarball;
 *   - creates a site with --template marketing, its dependencies pinned to the tarballs;
 *   - docker compose up with no .env: refused, with every value to set and how (review focus 4);
 *   - writes a .env of generated values, then docker compose up --wait;
 *   - checks home, a state page (noindex: the template's facts are drafts), llms.txt, the sitemap,
 *     and robots.txt (the served address, not the build's);
 *   - posts a quote through the form, mints an owner token with the installed enid owner token,
 *     and reads the lead back through the operator API;
 *   - makes the owner's passkey from enid owner invite's link (tools/passkey.mjs, a software
 *     passkey), signs out and in again, and opens the approvals page with that session;
 *   - indexes a state page as the docs say (approve its facts, place them, noindex false, one
 *     change set) and sees it reach the sitemap and llms.txt (review focus 5);
 *   - checks the tick service runs and the tick is accepted;
 *   - docker compose down, then up again: the lead and the indexed page are still there, and the
 *     seed is not published again;
 *   - docker compose down -v, and removes the image.
 * Needs Docker with Compose, and the network (npm and Docker Hub).
 * Run: node tools/starter-e2e.mjs [--keep]
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { browser, enroll, signIn } from "./passkey.mjs";

const { fetch, setTimeout, URLSearchParams } = globalThis;
const repo = fileURLToPath(new URL("../", import.meta.url));
const keep = process.argv.includes("--keep");
const PACKAGES = [
  "core",
  "identity",
  "react",
  "server",
  "auth",
  "agents",
  "next",
  "testing",
  "cli",
  "postgres",
  "starter-marketing",
  "create-enid-app",
];
const port = 40000 + Math.floor(Math.random() * 10000);
const base = `http://localhost:${port}`;
const project = `enid-starter-e2e-${randomBytes(3).toString("hex")}`;
let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const root = mkdtempSync(join(tmpdir(), "enid-starter-"));
// The site's values come from its .env only: a shell value would override it in compose.yaml.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ENID_|POSTGRES_|COMPOSE_)/.test(k))),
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
const image = `${siteName}-site`;
const app = join(root, siteName);
const compose = (...args) => sh("docker", ["compose", "-p", project, ...args], app);
const logs = (service) => {
  const r = compose("logs", "--no-color", ...(service ? [service] : []));
  return `${r.stdout}${r.stderr}`;
};
try {
  /* ---------- the packages, packed; create-enid-app from its tarball ---------- */
  const packs = join(root, "tarballs");
  mkdirSync(packs);
  const tarball = {};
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

  // The site installs the same tarballs, copied into it so the image build can reach them.
  mkdirSync(join(app, "tarballs"));
  for (const file of Object.values(tarball)) copyFileSync(file, join(app, "tarballs", basename(file)));
  const pkgPath = join(app, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const pinned = local("./tarballs");
  for (const field of ["dependencies", "devDependencies"])
    for (const name of Object.keys(pkg[field] ?? {})) if (pinned[name]) pkg[field][name] = pinned[name];
  pkg.overrides = pinned;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  ok("create-enid-app --template marketing, from its tarball; the site pinned to the packed packages");

  /* ---------- no .env: refused, with what to set ---------- */
  const refused = compose("up", "--build", "--wait", "--wait-timeout", "900");
  assert.notEqual(refused.status, 0, "docker compose up must not start without .env");
  const said = logs("check");
  for (const name of [
    "POSTGRES_PASSWORD",
    "ENID_RECORDS_KEY",
    "ENID_OWNER_SECRET",
    "ENID_TICK_SECRET",
    "ENID_RESOURCE",
    "ENID_ORG_ID",
    "ENID_TRUSTED_PROXIES",
  ])
    assert.match(said, new RegExp(`${name} +\\S`), `the refusal names ${name} and how to make it:\n${said}\n${refused.stderr}`);
  assert.match(said, /cp \.env\.example \.env/);
  // Compose creates every container up front and starts them in order: none past the check ever ran.
  const states = compose("ps", "--all", "--format", "{{.Service}} {{.State}}").stdout;
  assert.doesNotMatch(states, /^(db|setup|app|tick) (?!created$)/m, `nothing past the check starts:\n${states}`);
  ok("docker compose up with no .env stops before the database and lists every value with how to make it");

  /* ---------- .env, then docker compose up --wait ---------- */
  const OWNER_SECRET = randomBytes(32).toString("base64");
  const values = {
    POSTGRES_PASSWORD: randomBytes(32).toString("hex"),
    ENID_DB_PASSWORD: randomBytes(32).toString("hex"),
    ENID_ORG_ID: randomUUID(),
    ENID_PROJECT_ID: randomUUID(),
    ENID_RECORDS_KEY: randomBytes(32).toString("base64"),
    ENID_TICK_SECRET: randomBytes(32).toString("base64"),
    ENID_OWNER_SECRET: OWNER_SECRET,
    ENID_PREVIEW_SECRET: randomBytes(32).toString("base64"),
    ENID_RESOURCE: base,
    // Requests reach the app straight from the test: one hop, the socket address Next.js writes.
    ENID_TRUSTED_PROXIES: "1",
  };
  // As a person fills in .env.example: every name it lists, plus the optional port.
  const listed = [...readFileSync(join(app, ".env.example"), "utf8").matchAll(/^([A-Z_]+)=$/gm)].map((m) => m[1]);
  assert.deepEqual(listed.sort(), Object.keys(values).sort(), ".env.example lists the values to set");
  writeFileSync(
    join(app, ".env"),
    `${Object.entries({ ...values, ENID_PORT: String(port) })
      .map(([k, v]) => `${k}=${v}`)
      .join("\n")}\n`,
  );
  const up = compose("up", "--build", "--wait", "--wait-timeout", "900");
  assert.equal(up.status, 0, `docker compose up --wait failed:\n${up.stdout}\n${up.stderr}\n${logs().slice(-6000)}`);
  ok("docker compose up --wait: PostgreSQL 17, the setup, the app, and the tick, from one command");
  // N3: published on this machine only, so nothing outside reaches the app around the proxy.
  assert.equal(compose("port", "app", "3000").stdout.trim(), `127.0.0.1:${port}`, "the app's port is bound to 127.0.0.1");
  ok("the app's port is published on 127.0.0.1 only");

  /* ---------- the site ---------- */
  const get = (path, headers = {}) => fetch(base + path, { headers, redirect: "manual" });
  const home = await get("/");
  const homeHtml = await home.text();
  assert.equal(home.status, 200, homeHtml.slice(0, 500));
  assert.match(homeHtml, /<title>Licensed plumbers \| Riverside Plumbing<\/title>/);
  assert.match(homeHtml, /Plumbing fixed right, the first time/);
  assert.equal((await get("/hero.svg")).status, 200, "the hero image ships with the template");
  const texas = await get("/plumbing/texas");
  assert.equal(texas.status, 200);
  assert.match(await texas.text(), /<meta name="robots" content="noindex/, "the template's state pages wait for approved facts");
  const llms = await (await get("/llms.txt")).text();
  assert.ok(llms.includes(`${base}/services/water-heaters.md`), llms);
  assert.doesNotMatch(llms, /\/plumbing\//, "no draft-fact state page in llms.txt");
  const sitemap = await (await get("/sitemap.xml")).text();
  assert.match(sitemap, new RegExp(`<loc>${base}/services/water-heaters</loc>`));
  assert.doesNotMatch(sitemap, /\/plumbing\//, "no draft-fact state page in the sitemap");
  assert.match(await (await get("/robots.txt")).text(), new RegExp(`Sitemap: ${base}/sitemap.xml`), "robots.txt names the served address");
  ok("the seeded site: home, a noindex state page, llms.txt and the sitemap without the draft-fact pages, robots.txt");

  /* ---------- a lead, then the owner reads it ---------- */
  const formPost = (fields, cookie) =>
    fetch(`${base}/_enid/forms/form%3Aquote`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: base,
        "sec-fetch-site": "same-origin",
        ...(cookie ? { cookie } : {}),
      },
      body: new URLSearchParams(fields),
    });
  const hidden = (html, name) => new RegExp(`<input [^>]*name="${name}"[^>]*value="([^"]+)"`).exec(html)?.[1];
  const contact = await (await get("/contact")).text();
  const first = await formPost({
    _v: hidden(contact, "_v"),
    _key: hidden(contact, "_key"),
    _step: "service",
    _return: "/contact",
    _action: "next",
    service: "water-heater",
  });
  assert.equal(first.status, 303, await first.clone().text());
  const visitor = first.headers
    .getSetCookie()
    .find((c) => c.startsWith("enid_form_"))
    ?.split(";")[0];
  assert.equal((await formPost({ _step: "when", _return: "/contact", _action: "next", when: "week" }, visitor)).status, 303);
  const contactStep = {
    _step: "contact",
    _return: "/contact",
    _action: "next",
    _final: "1",
    _consent: "on",
    name: "Ada",
    email: "ada@example.com",
  };
  assert.equal((await formPost(contactStep, visitor)).status, 303);

  const token = run(join(gen, "node_modules/.bin/enid"), ["owner", "token", "--url", base], gen, {
    ENID_OWNER_SECRET: OWNER_SECRET,
  }).trim();
  assert.match(token, /^\S+$/, "enid owner token prints the token alone");
  const leads = await (await get("/_enid/api/records?collection=leads", { authorization: `Bearer ${token}` })).json();
  assert.equal(leads.records?.length, 1, JSON.stringify(leads));
  assert.deepEqual(leads.records[0].fields, { service: "water-heater", when: "week", name: "Ada", email: "ada@example.com" });
  ok("a quote through the form; enid owner token signs the owner in; the lead read back through the operator API");

  /* ---------- the owner's passkey (Enid Auth, on PostgreSQL) ---------- */
  const link = run(join(gen, "node_modules/.bin/enid"), ["owner", "invite", "--url", base], gen, {
    ENID_OWNER_SECRET: OWNER_SECRET,
  }).trim();
  assert.match(link, /\/_enid\/sign-in\/enroll#t=enid_e_[A-Za-z0-9_-]{43}$/, "enid owner invite prints the link alone");
  const ownerBrowser = browser(base);
  assert.equal((await ownerBrowser.get("/_enid/sign-in")).status, 200);
  const { passkey, recoveryCodes } = await enroll(ownerBrowser, link);
  assert.equal(recoveryCodes.length, 10);
  const approvalsPage = await ownerBrowser.get("/_enid/approvals");
  assert.equal(approvalsPage.status, 200, "the approvals page knows the owner by the passkey session");
  assert.equal((await ownerBrowser.post("/_enid/auth/sign-out")).status, 200);
  assert.notEqual((await ownerBrowser.get("/_enid/approvals")).status, 200, "signed out");
  assert.equal((await signIn(ownerBrowser, passkey)).status, 200);
  assert.equal((await ownerBrowser.get("/_enid/approvals")).status, 200);
  assert.equal(
    (await browser(base).post("/_enid/auth/enroll/options", { token: link.split("#t=")[1] })).status,
    400,
    "the link worked once",
  );
  ok("enid owner invite: the owner makes a passkey, signs out, and signs in again; the approvals page knows them");

  /* ---------- a state page indexed, as the docs say ---------- */
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const keys = ["texas.towns", "texas.licensed", "texas.response"];
  const ops = [
    ...keys.flatMap((key) => [
      { op: "setField", nodeId: `fact:${key}`, path: ["status"], value: "approved" },
      {
        op: "setField",
        nodeId: `fact:${key}`,
        path: ["source"],
        value: { url: "https://example.com/our-licenses", title: "Our licenses", retrievedAt: "2026-11-20" },
      },
      { op: "setField", nodeId: `fact:${key}`, path: ["reviewer"], value: "The owner" },
      { op: "setField", nodeId: `fact:${key}`, path: ["reviewBy"], value: "2099-01-01" },
    ]),
    ...keys.map((key, n) => ({
      op: "addInstance",
      nodeId: "state-texas",
      parentId: "state-stack",
      slot: "children",
      index: 2 + n,
      instance: { id: `fact-${n}`, component: "fact@1", props: { fact: key } },
    })),
    { op: "setField", nodeId: "state-texas", path: ["noindex"], value: false },
  ];
  const proposed = await (
    await fetch(`${base}/_enid/api/change-sets`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ intent: "Index the Texas page", ops }),
    })
  ).json();
  assert.equal(proposed.status, "approved", JSON.stringify(proposed));
  const published = await (
    await fetch(`${base}/_enid/api/change-sets/${proposed.id}/publish`, { method: "POST", headers: auth, body: "{}" })
  ).json();
  assert.equal(published.status, "published", JSON.stringify(published));
  const indexed = async () => {
    const page = await (await get("/plumbing/texas")).text();
    assert.doesNotMatch(page, /<meta name="robots" content="noindex/);
    assert.match(page, /Every Riverside Plumbing crew in Texas holds the state's plumbing license\./);
    assert.match(await (await get("/sitemap.xml")).text(), new RegExp(`<loc>${base}/plumbing/texas</loc>`));
    assert.ok((await (await get("/llms.txt")).text()).includes(`${base}/plumbing/texas.md`));
  };
  await indexed();
  ok("approving 3 facts, placing them, and setting noindex to false, in one change set, indexes a state page");

  /* ---------- down, then up again: the data stays, the seed is not published again ---------- */
  const down = compose("down");
  assert.equal(down.status, 0, down.stderr);
  const again = compose("up", "--wait", "--wait-timeout", "300");
  assert.equal(again.status, 0, `the second docker compose up failed:\n${again.stderr}\n${logs().slice(-6000)}`);
  // fetch keeps sockets open: the ones from before the restart are closed now, so wait for a fresh answer.
  for (let i = 0; ; i++) {
    try {
      if ((await get("/_enid/health")).ok) break;
    } catch {
      /* a socket from before the restart */
    }
    if (i > 30) throw new Error(`the site did not answer after the restart:\n${logs().slice(-4000)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const token2 = run(join(gen, "node_modules/.bin/enid"), ["owner", "token", "--url", base], gen, {
    ENID_OWNER_SECRET: OWNER_SECRET,
  }).trim();
  const kept = await (await get("/_enid/api/records?collection=leads", { authorization: `Bearer ${token2}` })).json();
  assert.equal(kept.records?.length, 1, `the lead survives a restart: ${JSON.stringify(kept)}`);
  await indexed();
  ok("docker compose down, then up: the lead and the published change are kept, and the seed is not published again");

  /* ---------- the tick ---------- */
  const running = compose("ps", "--format", "{{.Service}} {{.State}}").stdout;
  assert.match(running, /^tick running$/m, running);
  // The tick service logs only failures; its first call went out when it started.
  await new Promise((r) => setTimeout(r, 3000));
  assert.doesNotMatch(logs("tick"), /tick: /, `the tick is accepted:\n${logs("tick")}`);
  const direct = await fetch(`${base}/_enid/tick`, { method: "POST", headers: { "x-enid-tick-secret": values.ENID_TICK_SECRET } });
  assert.equal(direct.status, 200, await direct.text());
  ok("the tick service runs, and its calls are accepted");

  /* ---------- a host's checks: the forms' dry run, and the switches' scopes ---------- */
  // What a hosting control plane asks of a site, each with the narrowest owner token that works.
  const scoped = async (scopes) => {
    const r = await fetch(`${base}/_enid/api/owner/token`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", "x-enid-owner-secret": OWNER_SECRET },
      body: JSON.stringify({ scopes, ttlSeconds: 300, label: "host check" }),
    });
    const body = await r.json();
    assert.equal(r.status, 201, JSON.stringify(body));
    return body.token;
  };
  const reader = await scoped(["analytics.read"]);
  const dry = await get("/_enid/api/checks/forms", { authorization: `Bearer ${reader}` });
  const dryBody = await dry.json();
  assert.equal(dry.status, 200, JSON.stringify(dryBody));
  assert.ok(dryBody.forms.length >= 1, JSON.stringify(dryBody));
  assert.deepEqual(
    dryBody.forms.filter((f) => f.problems.length),
    [],
    "every published form works",
  );
  const leadsAfter = await (await get("/_enid/api/records?collection=leads", { authorization: `Bearer ${token}` })).json();
  assert.equal(leadsAfter.records?.length, 1, "the dry run stored no lead");
  ok(`GET /_enid/api/checks/forms with an analytics.read token: ${dryBody.forms.length} form(s), each working; no lead stored`);

  const switcher = await scoped(["policy.manage"]);
  const post = (path, t, body) =>
    fetch(`${base}/_enid/api/${path}`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${t}`, "content-type": "application/json", origin: base },
      body: JSON.stringify(body),
    });
  assert.equal((await post("freeze", reader, { frozen: true })).status, 403, "a reader cannot freeze");
  for (const [path, body] of [
    ["agents/stop", { stopped: true }],
    ["freeze", { frozen: true }],
  ]) {
    const r = await post(path, switcher, body);
    assert.equal(r.status, 200, `${path}: ${await r.text()}`);
  }
  const frozen = await (await get("/_enid/api/freeze", { authorization: `Bearer ${token}` })).json();
  assert.equal(frozen.frozen, true, JSON.stringify(frozen));
  // Lifting either is a security change: a token is never a fresh sign-in, so it cannot (step-up).
  for (const [path, body] of [
    ["freeze", { frozen: false }],
    ["agents/stop", { stopped: false }],
  ]) {
    const r = await post(path, switcher, body);
    const text = await r.text();
    assert.equal(r.status, 403, `${path} lifted by a token: ${text}`);
    assert.match(text, /step_up/, text);
  }
  ok(
    "the switches need policy.manage only: a policy.manage token stops agents and freezes; a reader cannot; lifting needs step-up, which no token has",
  );
} finally {
  const down = compose("down", "-v", "--rmi", "local", "--remove-orphans");
  if (down.status !== 0) console.error(`docker compose down failed:\n${down.stderr}`);
  sh("docker", ["image", "rm", "-f", image], root);
  if (keep) console.log(`kept: ${root}`);
  else rmSync(root, { recursive: true, force: true });
  for (const p of PACKAGES)
    for (const f of readdirSync(join(repo, "packages", p))) if (f.endsWith(".tgz")) rmSync(join(repo, "packages", p, f));
}
console.log(`\n${passed} checks passed`);
