/**
 * The packages as npm will ship them (BUILD_PLAN M2-9). Every other end-to-end test links the
 * workspace into an app; this one packs each package with `pnpm pack` (which rewrites workspace:
 * ranges), installs the tarballs with npm into a fresh app outside the repository (so nothing
 * resolves from the workspace's own node_modules), and then:
 *   - the create-enid-app tarball generates the app (--template minimal: the welcome page on the dev
 *     store; the default website template builds for production as the blank one does);
 *   - `next build` type-checks and builds it;
 *   - `next dev` serves it with no page load over 2 seconds, and the installed `enid` CLI mints a token and reads the history;
 *   - create-enid-app --template blank builds for production and serves the blank starter's page;
 *   - each tarball holds only what it should (no tests, no build logs).
 * It installs next, react, and the rest from the npm registry, so it needs the network.
 * Run: node tools/pack-install.test.mjs [--keep]
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { fetch, performance, setTimeout } = globalThis;
const repo = fileURLToPath(new URL("../", import.meta.url));
const keep = process.argv.includes("--keep");
const PACKAGES = [
  "core",
  "identity",
  "react",
  "server",
  "auth",
  "identity-react",
  "agents",
  "next",
  "testing",
  "cli",
  "postgres",
  "hosting",
  "starter-marketing",
  "starter-blank",
  "create-enid-app",
];
const port = 40000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const root = mkdtempSync(join(tmpdir(), "enid-pack-"));
// Its own npm cache: the run depends on nothing in the machine's ~/.npm.
const env = {
  ...process.env,
  NEXT_TELEMETRY_DISABLED: "1",
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_cache: join(root, "npm-cache"),
};
delete env.NODE_ENV;
const run = (cmd, args, cwd, extra = {}) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...env, ...extra }, timeout: 600_000 });
  assert.equal(r.status, 0, `${cmd} ${args.join(" ")} failed in ${cwd}:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
};

let server;
let log = "";
try {
  /* ---------- pack ---------- */
  const packs = join(root, "tarballs");
  mkdirSync(packs);
  const tarball = {};
  for (const p of PACKAGES) {
    const out = JSON.parse(run("pnpm", ["pack", "--json", "--pack-destination", packs], join(repo, "packages", p)));
    const files = out.files.map((f) => f.path);
    const stray = files.filter(
      (f) => /(^|\/)(test|tmp-[^/]*|\.turbo|node_modules|\.eval-runs)\//.test(f) || /\.test\.[cm]?[jt]sx?$/.test(f),
    );
    assert.deepEqual(stray, [], `${out.name} would ship ${stray.join(", ")}. Narrow "files" in packages/${p}/package.json.`);
    assert.ok(files.includes("package.json") && files.includes("LICENSE"), `${out.name}: the tarball needs package.json and LICENSE`);
    const manifest = JSON.parse(spawnSync("tar", ["-xzOf", out.filename, "package/package.json"], { encoding: "utf8" }).stdout);
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"])
      for (const [dep, spec] of Object.entries(manifest[field] ?? {}))
        assert.ok(!String(spec).startsWith("workspace:"), `${out.name} ${field}.${dep} is still "${spec}" after pnpm pack`);
    tarball[out.name] = out.filename;
  }
  ok(`pnpm pack: ${PACKAGES.length} tarballs, no tests or build logs, no workspace: ranges left`);

  // Every @enidjs package (and create-enid-app) comes from its tarball, wherever it is required.
  const local = Object.fromEntries(Object.entries(tarball).map(([name, file]) => [name, `file:${file}`]));
  const pin = (pkgPath, direct) => {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    for (const field of ["dependencies", "devDependencies"])
      for (const name of Object.keys(pkg[field] ?? {})) if (local[name]) pkg[field][name] = local[name];
    for (const name of direct) (pkg.dependencies ??= {})[name] = local[name];
    pkg.overrides = { ...local };
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  };

  /* ---------- create-enid-app, installed from its tarball ---------- */
  const gen = join(root, "gen");
  mkdirSync(gen);
  writeFileSync(join(gen, "package.json"), JSON.stringify({ name: "gen", private: true }));
  pin(join(gen, "package.json"), ["create-enid-app"]);
  run("npm", ["install", "--no-package-lock", "--loglevel=error"], gen);
  const app = join(root, "app");
  run(process.execPath, [join(gen, "node_modules/create-enid-app/bin/create-enid-app.mjs"), app, "--template", "minimal"], gen);
  assert.ok(existsSync(join(app, "app/[[...slug]]/page.tsx")), "create-enid-app wrote the app");
  ok("create-enid-app runs from its installed tarball");

  /* ---------- the app, installed from the tarballs ---------- */
  pin(join(app, "package.json"), []);
  run("npm", ["install", "--loglevel=error"], app);
  for (const name of Object.keys(tarball).filter((n) => n.startsWith("@"))) {
    const dir = join(app, "node_modules", name);
    if (!existsSync(dir)) continue; // e.g. @enidjs/postgres, which a dev-store app does not use
    assert.ok(!lstatSync(dir).isSymbolicLink(), `${name} is a real install, not a link`);
  }
  assert.ok(existsSync(join(app, "node_modules/@enidjs/next/docs/llms.txt")), "the docs ship in @enidjs/next");
  ok("npm installs the app from the tarballs: real files in node_modules, docs included");

  /* ---------- next build: type-checks against the installed packages, then fails closed ---------- */
  // A new app runs on the dev store and development sign-in, which refuse production; a
  // production build stops with the fix instruction until storage and auth are configured.
  const build = spawnSync(join(app, "node_modules/.bin/next"), ["build"], { cwd: app, encoding: "utf8", env, timeout: 600_000 });
  const buildLog = `${build.stdout}\n${build.stderr}`;
  assert.match(buildLog, /Finished TypeScript/, `next build did not get through type-checking:\n${buildLog.slice(-3000)}`);
  assert.doesNotMatch(buildLog, /Type error|Failed to compile/, buildLog.slice(-3000));
  assert.notEqual(build.status, 0, "a production build of an unconfigured app must not succeed");
  assert.match(buildLog, /createEnidApp needs storage and auth in production/, buildLog.slice(-3000));
  ok("next build type-checks against the installed packages, then refuses production without storage and auth");

  /* ---------- next dev, then the installed CLI against it ---------- */
  server = spawn(join(app, "node_modules/.bin/next"), ["dev", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: app,
    // ENID_DEV=1 as enid dev (npm run dev) sets it: development mode is explicit.
    env: { ...env, ENID_RESOURCE: base, ENID_DEV: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/_enid/health`)).ok) break;
    } catch {
      /* compiling */
    }
    if (i > 400) throw new Error(`next dev did not come up:\n${log.slice(-3000)}`);
    await sleep(300);
  }
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200, log.slice(-2000));
  assert.match(await home.text(), /Welcome to your Enid site/);
  ok("next dev serves the welcome page from the installed packages");

  // On the Next.js npm installs today (the newest in the app's range), no page load after the first
  // waits for anything: next dev's own workers load the app too, and must not hold up the others.
  const nextVersion = JSON.parse(readFileSync(join(app, "node_modules/next/package.json"), "utf8")).version;
  const loads = [];
  for (let i = 0; i < 20; i++) {
    const from = performance.now();
    assert.equal((await fetch(`${base}/`)).status, 200);
    loads.push(Math.round(performance.now() - from));
  }
  assert.ok(Math.max(...loads) < 2000, `a page load took over 2 s on Next.js ${nextVersion}: ${loads.join(", ")} ms`);
  ok(`20 page loads on Next.js ${nextVersion}, the slowest ${Math.max(...loads)} ms`);

  const enid = join(app, "node_modules/.bin/enid");
  const token = run(enid, ["token", "--dev-user", "owner"], app, { ENID_URL: base }).trim();
  const history = JSON.parse(run(enid, ["history", "--json"], app, { ENID_URL: base, ENID_TOKEN: token }));
  assert.ok(Array.isArray(history) && history.length >= 1, "the installed CLI reads the version history");
  const docs = run(enid, ["docs"], app).trim();
  const docsDir = docs.split("\n")[0];
  assert.ok(docsDir.includes(join("node_modules", "@enidjs", "next", "docs")), `enid docs should point into node_modules: ${docs}`);
  assert.ok(existsSync(join(docsDir, "llms.txt")), `enid docs points at the installed docs: ${docs}`);
  ok("the installed enid CLI mints a token, reads the history, and finds the docs");
  // The blank app's next dev takes the same port: wait until this one has gone.
  const first = server;
  const gone = first.exitCode !== null || first.signalCode !== null ? Promise.resolve() : new Promise((r) => first.once("exit", r));
  first.kill("SIGTERM");
  await gone;

  /* ---------- create-enid-app --template blank: a production build, then its page ---------- */
  const blank = join(root, "blank-app");
  run(process.execPath, [join(gen, "node_modules/create-enid-app/bin/create-enid-app.mjs"), blank, "--template", "blank"], gen);
  pin(join(blank, "package.json"), []);
  run("npm", ["install", "--loglevel=error"], blank);
  assert.ok(!lstatSync(join(blank, "node_modules/@enidjs/starter-blank")).isSymbolicLink(), "@enidjs/starter-blank is a real install");
  // The Dockerfile's build: production, with stand-ins for the values the containers get later.
  const blankBuild = spawnSync(join(blank, "node_modules/.bin/next"), ["build"], {
    cwd: blank,
    encoding: "utf8",
    timeout: 600_000,
    env: {
      ...env,
      NODE_ENV: "production",
      ENID_DATABASE_URL: "postgres://build:build@127.0.0.1:1/build",
      ENID_ORG_ID: "00000000-0000-4000-8000-000000000000",
      ENID_PROJECT_ID: "00000000-0000-4000-8000-000000000000",
      ENID_OWNER_SECRET: "build-time-stand-in-replaced-when-the-app-starts",
    },
  });
  const blankLog = `${blankBuild.stdout}\n${blankBuild.stderr}`;
  assert.equal(blankBuild.status, 0, `the blank template's production build failed:\n${blankLog.slice(-3000)}`);
  ok("create-enid-app --template blank: next build succeeds in production, as its Dockerfile runs it");

  log = "";
  server = spawn(join(blank, "node_modules/.bin/next"), ["dev", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: blank,
    // ENID_DEV=1 as enid dev (npm run dev) sets it: development mode is explicit.
    env: { ...env, ENID_RESOURCE: base, ENID_DEV: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/_enid/health`)).ok) break;
    } catch {
      /* compiling */
    }
    if (i > 400) throw new Error(`next dev (blank) did not come up:\n${log.slice(-3000)}`);
    await sleep(300);
  }
  const blankHome = await fetch(`${base}/`);
  assert.equal(blankHome.status, 200, log.slice(-2000));
  const blankHtml = await blankHome.text();
  assert.match(blankHtml, /<h1[^>]*>A fresh start<\/h1>/);
  assert.match(blankHtml, /<title>Home \| blank-app<\/title>/, "the page's title, in the site's name");
  assert.doesNotMatch(blankHtml, /Welcome to your Enid site/);
  ok("next dev serves the blank starter's page in place of the welcome page");
} finally {
  server?.kill("SIGTERM");
  await sleep(300);
  if (keep) console.log(`kept: ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
console.log(`\n${passed} checks passed`);
// Leave no tarball behind in the repository either.
for (const p of PACKAGES)
  for (const f of readdirSync(join(repo, "packages", p))) if (f.endsWith(".tgz")) rmSync(join(repo, "packages", p, f));
