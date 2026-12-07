/**
 * Writes the Docker build context of the Enid site image (ops/site-image/README.md):
 *   1. packs this checkout's packages as npm ships them (the release's packages, at a v* tag);
 *   2. installs create-enid-app from its tarball and creates the marketing starter's app with it;
 *   3. pins the app to the tarballs, and locks every other dependency at a version published at
 *      least 14 days ago (npm --before), so the image installs exactly what the lock file says;
 *   4. swaps in the hosted entrypoint (entrypoint.sh, tick.mjs) and this Dockerfile, and drops the
 *      starter's docker compose files, which a hosted site does not use;
 *   5. lets ENID_STARTER pick the first content: marketing (the default) or blank (the welcome page).
 * Then: docker build <dir>. Prints the release's version.
 *
 * Run: node ops/site-image/build-context.mjs <empty or new directory>
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = fileURLToPath(new URL("../../", import.meta.url));
/**
 * Every package in packages/, all of them published (RELEASING.md). The marketing app installs some
 * directly and the rest through one another; all are packed and pinned so npm never looks for one on
 * the registry. Read from the folder, not listed: a hand-kept list missed auth and identity once.
 */
export const PACKAGES = readdirSync(join(repo, "packages"), { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(repo, "packages", d.name, "package.json")))
  .map((d) => d.name)
  .sort();
/** Dependencies from npm must have been published this long before the build. */
const MIN_AGE_DAYS = 14;

const fail = (message) => {
  console.error(message);
  process.exit(2);
};
const out = process.argv[2];
if (!out) fail("Usage: node ops/site-image/build-context.mjs <empty or new directory>");
const app = resolve(out);
if (existsSync(app) && readdirSync(app).length) fail(`${app} is not empty. Give a new directory.`);

const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ENID_"))),
  NEXT_TELEMETRY_DISABLED: "1",
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_update_notifier: "false",
};
delete env.NODE_ENV;
const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 900_000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `${cmd} ${args.join(" ")} failed in ${cwd}:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
};

const work = mkdtempSync(join(tmpdir(), "enid-site-image-"));
try {
  /* 1. The packages, packed. */
  const packs = join(work, "tarballs");
  mkdirSync(packs);
  const tarball = {};
  for (const p of PACKAGES) {
    const packed = JSON.parse(run("pnpm", ["pack", "--json", "--pack-destination", packs], join(repo, "packages", p)));
    tarball[packed.name] = packed.filename;
  }
  const version = JSON.parse(readFileSync(join(repo, "packages/next/package.json"), "utf8")).version;
  const pinnedTo = (dir) => Object.fromEntries(Object.entries(tarball).map(([name, file]) => [name, `file:${dir}/${basename(file)}`]));

  /* 2. create-enid-app from its tarball; the marketing starter's app. */
  const gen = join(work, "gen");
  mkdirSync(gen);
  writeFileSync(
    join(gen, "package.json"),
    JSON.stringify({
      name: "gen",
      private: true,
      dependencies: { "create-enid-app": pinnedTo(packs)["create-enid-app"] },
      overrides: pinnedTo(packs),
    }),
  );
  // Only the generator, from its tarball; its few dependencies held to the same 14 days, and no
  // install scripts run on the release runner.
  const before = new Date(Date.now() - MIN_AGE_DAYS * 86_400_000).toISOString();
  run("npm", ["install", "--no-package-lock", "--ignore-scripts", "--loglevel=error", `--before=${before}`], gen);
  // create-enid-app names the package after the directory: create it as "site", then move it.
  const made = join(work, "site");
  run(process.execPath, [join(gen, "node_modules/create-enid-app/bin/create-enid-app.mjs"), made, "--template", "marketing"], gen);
  mkdirSync(app, { recursive: true });
  for (const entry of readdirSync(made)) run("mv", [join(made, entry), app], work);

  /* 3. Pinned to the tarballs, every other dependency locked at least 14 days old. */
  mkdirSync(join(app, "tarballs"));
  for (const file of Object.values(tarball)) copyFileSync(file, join(app, "tarballs", basename(file)));
  const pkgPath = join(app, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const pinned = pinnedTo("./tarballs");
  for (const field of ["dependencies", "devDependencies"])
    for (const name of Object.keys(pkg[field] ?? {})) if (pinned[name]) pkg[field][name] = pinned[name];
  pkg.overrides = pinned;
  pkg.scripts = { build: pkg.scripts.build, start: pkg.scripts.start };
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  run("npm", ["install", "--package-lock-only", "--ignore-scripts", "--loglevel=error", `--before=${before}`], app);

  /* 4. The hosted entrypoint and Dockerfile; no compose files. */
  for (const f of ["compose.yaml", ".env.example", "docker/entrypoint.sh"]) rmSync(join(app, f), { force: true });
  mkdirSync(join(app, "docker"), { recursive: true });
  copyFileSync(join(here, "entrypoint.sh"), join(app, "docker/entrypoint.sh"));
  copyFileSync(join(here, "tick.mjs"), join(app, "docker/tick.mjs"));
  copyFileSync(join(here, "Dockerfile"), join(app, "Dockerfile"));

  /* 5. ENID_STARTER picks the first content. */
  const sitePath = join(app, "enid/site.ts");
  const site = readFileSync(sitePath, "utf8");
  const seedLine = "  initialGraph,\n";
  assert.ok(
    site.split(seedLine).length === 2,
    `The marketing template's enid/site.ts no longer has one "${seedLine.trim()}" line. Update step 5 of ops/site-image/build-context.mjs to match it.`,
  );
  writeFileSync(
    sitePath,
    site.replace(
      seedLine,
      '  // The hosted image (ops/site-image): ENID_STARTER=blank starts from the welcome page instead.\n  ...(process.env.ENID_STARTER === "blank" ? {} : { initialGraph }),\n',
    ),
  );

  console.log(version);
} finally {
  rmSync(work, { recursive: true, force: true });
}
