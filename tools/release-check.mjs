/**
 * Release readiness (BUILD_PLAN M2-9).
 *
 *   node tools/release-check.mjs             what must hold on every commit (runs in pnpm test)
 *   node tools/release-check.mjs --publish   also what must hold to publish (the release workflow)
 *
 * Every commit: the packages move in lockstep (one version, internal ranges are workspace:*),
 * each ships only declared files with a license, engines, and a README carrying the pre-1.0
 * notice, the root README carries it too, and the docs never tell anyone to run `npx enid`
 * before the CLI is installed (that would fetch whatever package is called `enid`).
 *
 * To publish, also: open item O1 is closed (the name is confirmed), the version is a real one and
 * matches the tag, no package is private, each names the GitHub repository it is published from
 * (npm provenance requires an exact match), scoped packages publish as public, SECURITY.md
 * names a disclosure address and the supported version, and, on a tag push in GitHub Actions,
 * the repository is public (npm refuses provenance from a private one).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const json = (path) => JSON.parse(read(path));
const publish = process.argv.includes("--publish");
let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};

/** The notice every README carries, word for word, so it can be found and updated in one pass. */
export const PRE_1_0 = "**Pre-1.0.**";

const dirs = readdirSync(new URL("packages/", root), { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(new URL(`packages/${d.name}/package.json`, root)))
  .map((d) => d.name)
  .sort();
const pkgs = dirs.map((dir) => ({ dir, path: `packages/${dir}/package.json`, m: json(`packages/${dir}/package.json`) }));
const names = new Set(pkgs.map((p) => p.m.name));

/* ---------- lockstep versions ---------- */
const versions = new Set(pkgs.map((p) => p.m.version));
assert.equal(
  versions.size,
  1,
  `every package must have the same version; found ${[...versions].join(", ")}. Set them all with tools/release-prepare.mjs.`,
);
const version = pkgs[0].m.version;
for (const { path, m } of pkgs)
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"])
    for (const [dep, spec] of Object.entries(m[field] ?? {}))
      if (names.has(dep))
        assert.equal(
          spec,
          "workspace:*",
          `${path} ${field}.${dep} is "${spec}". Use "workspace:*": pnpm pack turns it into the exact release version.`,
        );
ok(`${pkgs.length} packages share version ${version}; internal ranges are workspace:*`);

/* ---------- what each package ships ---------- */
for (const { dir, path, m } of pkgs) {
  assert.ok(Array.isArray(m.files) && m.files.length > 0, `${path}: list what the package ships in "files"`);
  assert.equal(m.license, "Apache-2.0", `${path}: set "license": "Apache-2.0"`);
  assert.ok(m.engines?.node, `${path}: set "engines": { "node": ">=24" }`);
  const readme = `packages/${dir}/README.md`;
  assert.ok(existsSync(new URL(readme, root)), `${readme} is missing. Every published package needs a README with the pre-1.0 notice.`);
  assert.ok(read(readme).includes(PRE_1_0), `${readme}: add the pre-1.0 notice (a paragraph starting ${PRE_1_0}, as in README.md).`);
}
assert.ok(
  existsSync(new URL("README.md", root)) && read("README.md").includes(PRE_1_0),
  "README.md: the root README needs the pre-1.0 notice.",
);
ok(`every package lists its files, license, and engines; every README carries the pre-1.0 notice`);

/* ---------- no npx of an uninstalled, unscoped name ---------- */
const docs = [
  "SPEC.md",
  "README.md",
  ...readdirSync(new URL("packages/next/docs/", root))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `packages/next/docs/${f}`),
];
for (const file of docs) {
  const bad = read(file)
    .split("\n")
    .map((line, i) => [i + 1, line])
    .filter(([, line]) => /\bnpx enid init\b/.test(line));
  assert.deepEqual(
    bad.map(([n]) => `${file}:${n}`),
    [],
    "Before the CLI is installed, write `npx @enidjs/cli init`: `npx enid` would fetch whatever package is called enid.",
  );
}
ok("the docs run init through the scoped package");

/* ---------- to publish ---------- */
if (publish) {
  assert.doesNotMatch(
    read("packages/core/src/constants.ts"),
    /O1: pending/,
    "Open item O1 is still open (packages/core/src/constants.ts says the name is pending). Confirm the domain, trademark, GitHub organization, and npm scope, then update that note and the Open table in SPEC.md §18.",
  );
  assert.ok(
    /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version) && version !== "0.0.0",
    `version ${version} is not a release. Run tools/release-prepare.mjs --version <x.y.z>.`,
  );
  // enid init and create-enid-app each write this range into apps; it must take this release.
  const [major, minor] = version.split(".");
  const expected = major === "0" ? `^0.${minor}.0` : `^${major}.0.0`;
  for (const source of ["packages/cli/src/init.ts", "packages/create-enid-app/src/main.ts"]) {
    const range = /options\.enidVersion \?\? "([^"]+)"/.exec(read(source))?.[1];
    assert.equal(range, expected, `${source} writes "${range}" for the @enidjs packages; for ${version} it must be "${expected}".`);
  }
  const tag = process.env.RELEASE_TAG ?? (process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined);
  if (tag)
    assert.equal(tag, `v${version}`, `the tag ${tag} does not match the package version ${version}. Tag v${version}, or fix the version.`);
  const repo = process.env.GITHUB_REPOSITORY;
  // npm refuses provenance from a private repository (E422), so a tag pushed while the repository
  // is private would fail at the publish step. Stop here instead. A run by hand only rehearses.
  if (process.env.GITHUB_EVENT_NAME === "push" && process.env.GITHUB_EVENT_PATH) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    assert.notEqual(
      event.repository?.private,
      true,
      `${repo ?? "the repository"} is private, and npm publishes with provenance only from a public repository. Make it public (RELEASING.md §4), then re-run this workflow.`,
    );
  }
  for (const { dir, path, m } of pkgs) {
    assert.notEqual(m.private, true, `${path} is private. Run tools/release-prepare.mjs to make the packages publishable.`);
    assert.match(
      m.repository?.url ?? "",
      /^git\+https:\/\/github\.com\/[^/]+\/[^/]+\.git$/,
      `${path}: set repository.url to git+https://github.com/<owner>/<repo>.git`,
    );
    if (repo)
      assert.equal(
        m.repository.url,
        `git+https://github.com/${repo}.git`,
        `${path}: repository.url must be exactly this repository for npm provenance`,
      );
    assert.equal(m.repository?.directory, `packages/${dir}`, `${path}: set repository.directory to "packages/${dir}"`);
    assert.match(
      m.homepage ?? "",
      /^https:\/\/\S+$/,
      `${path}: set "homepage" to an https address (tools/release-prepare.mjs --homepage https://<site>).`,
    );
    if (m.name.startsWith("@")) assert.equal(m.publishConfig?.access, "public", `${path}: set publishConfig.access to "public"`);
  }
  const security = read("SECURITY.md");
  assert.doesNotMatch(security, /\*\*Stub\.\*\*|<disclosure address>/, "SECURITY.md is still a stub. Fill in the disclosure address.");
  assert.match(security, /mailto:[^\s)]+@[^\s)]+/, "SECURITY.md: give a disclosure address as a mailto: link.");
  assert.doesNotMatch(
    read("CODE_OF_CONDUCT.md"),
    /<conduct address>/,
    "CODE_OF_CONDUCT.md: replace <conduct address> with the address that receives conduct reports (a mailto: link).",
  );
  const line = `${major}.${minor}.x`;
  assert.ok(security.includes(line), `SECURITY.md: list ${line} under supported versions.`);
  ok(`ready to publish ${version}: O1 closed, tag, repository, access, and SECURITY.md all agree, and CODE_OF_CONDUCT.md has its address`);
}
console.log(`\n${passed} checks passed${publish ? " (publish)" : ""}`);
