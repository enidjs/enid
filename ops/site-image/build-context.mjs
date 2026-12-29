/**
 * Writes the Docker build context of the Enid site image (ops/site-image/README.md):
 *   1. packs this checkout's packages as npm ships them (the release's packages, at a v* tag);
 *   2. installs create-enid-app from its tarball and creates the marketing starter's app with it;
 *   3. pins the app to the tarballs, and locks every other dependency at a version published at
 *      least 14 days ago (npm --before), so the image installs exactly what the lock file says;
 *   4. swaps in the hosted entrypoint (entrypoint.sh, tick.mjs) and this Dockerfile, and drops the
 *      starter's docker compose files, which a hosted site does not use;
 *   5. adds create-enid-app's starters for a kind of business, and lets ENID_STARTER pick the first
 *      content and ENID_SITE_NAME name the site (first-content.ts).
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
/** The starters a hosted site can begin with, besides marketing and blank. entrypoint.sh lists them too. */
const STARTERS = ["restaurant", "salon", "trades"];
/** What create-enid-app calls a site made in sample-site-name/. */
const SAMPLE_NAME = "Sample Site Name";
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

  /* 5. The starters, and ENID_STARTER and ENID_SITE_NAME (first-content.ts). */
  const startersDir = join(app, "enid/starters");
  mkdirSync(startersDir);
  const entries = STARTERS.map((id) => {
    // Named so that the name is found in the starter's texts and nothing else is (first-content.ts).
    const from = join(work, id, "sample-site-name");
    mkdirSync(join(work, id));
    run(process.execPath, [join(gen, "node_modules/create-enid-app/bin/create-enid-app.mjs"), from, "--template", id], gen);
    const code = readFileSync(join(from, "enid/site.ts"), "utf8");
    const one = (pattern, what) => {
      const found = [...code.matchAll(pattern)];
      assert.equal(
        found.length,
        1,
        `The ${id} starter's enid/site.ts no longer has one ${what}. Update step 5 of ops/site-image/build-context.mjs.`,
      );
      return found[0][1];
    };
    const links = one(/^ {2}links: (\{.+\}),$/gm, "links line");
    assert.equal(one(/siteName: "([^"]+)"/g, "siteName"), SAMPLE_NAME);
    copyFileSync(join(from, "enid/starter.json"), join(startersDir, `${id}.json`));
    // Every site's image holds every starter's pictures, so no two may share a file name.
    for (const file of readdirSync(join(from, "public"))) {
      assert.ok(!existsSync(join(app, "public", file)), `Two starters have public/${file}. Rename the ${id} starter's picture.`);
      copyFileSync(join(from, "public", file), join(app, "public", file));
    }
    copyFileSync(join(from, "enid/agents.ts"), join(startersDir, "agents.ts"));
    return `  ${id}: { graph: ${id}, name: "${id[0].toUpperCase()}${id.slice(1)}", links: ${links} },`;
  });
  writeFileSync(
    join(startersDir, "index.ts"),
    [
      "/** create-enid-app's starters for a kind of business, written by ops/site-image/build-context.mjs. */",
      ...STARTERS.map((id) => `import ${id} from "./${id}.json";`),
      "",
      "/** The name in the starters' texts, replaced by the site's own, or by the starter's name below. */",
      `export const SAMPLE_NAME = "${SAMPLE_NAME}";`,
      "",
      "export const STARTERS = {",
      ...entries,
      "};",
      "",
    ].join("\n"),
  );
  copyFileSync(join(here, "first-content.ts"), join(app, "enid/first-content.ts"));

  const sitePath = join(app, "enid/site.ts");
  let site = readFileSync(sitePath, "utf8");
  const replaceLine = (pattern, line) => {
    assert.equal(
      [...site.matchAll(pattern)].length,
      1,
      `The marketing template's enid/site.ts no longer has one line like ${pattern}. Update step 5 of ops/site-image/build-context.mjs to match it.`,
    );
    site = site.replace(pattern, () => line);
  };
  replaceLine(/^import \{ initialGraph \} from "\.\/seed";\n/gm, 'import { firstContent } from "./first-content";\n');
  replaceLine(
    /^ {2}initialGraph,\n/gm,
    "  // The hosted image (ops/site-image): the first content, the site's name, and links.\n  ...firstContent,\n",
  );
  replaceLine(/^ {2}\/\/ Your business's name\.\n {2}seo: \{.+\},\n/gm, "");
  writeFileSync(sitePath, site);

  console.log(version);
} finally {
  rmSync(work, { recursive: true, force: true });
}
