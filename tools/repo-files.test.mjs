/**
 * Checks the repository files from BUILD_PLAN M0-6 stay present and consistent.
 * Run: node tools/repo-files.test.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const root = new URL("..", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};

/** SHA-256 of https://www.apache.org/licenses/LICENSE-2.0.txt */
const APACHE_2_0 = "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30";
assert.equal(
  createHash("sha256")
    .update(readFileSync(new URL("LICENSE", root)))
    .digest("hex"),
  APACHE_2_0,
  "LICENSE must be the unmodified Apache-2.0 text from apache.org (SPEC D14). Restore it; do not edit the license file.",
);
ok("LICENSE is the unmodified Apache-2.0 text");

const manifests = ["package.json", ...readdirSync(new URL("packages/", root)).map((d) => `packages/${d}/package.json`)];
for (const path of manifests) {
  assert.equal(JSON.parse(read(path)).license, "Apache-2.0", `${path}: set "license": "Apache-2.0"`);
}
ok(`every package declares Apache-2.0 (${manifests.length} manifests)`);

for (const path of ["SECURITY.md", "CONTRIBUTING.md", "AGENTS.md", "SECURITY-MODEL.md"]) {
  assert.ok(existsSync(new URL(path, root)), `${path} is missing. Restore it (BUILD_PLAN M0-6).`);
}
assert.match(read("SECURITY.md"), /Do not open a public issue/);
ok("SECURITY.md, CONTRIBUTING.md, and AGENTS.md exist, and SECURITY.md asks for private reports");

const owners = read(".github/CODEOWNERS")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith("#"))
  .map((l) => l.split(/\s+/));
for (const [path, ...who] of owners) {
  assert.ok(who.length > 0 && who.every((o) => /^@[\w.-]+(\/[\w.-]+)?$/.test(o)), `CODEOWNERS: give ${path} at least one @owner`);
  assert.ok(
    existsSync(new URL(path.replace(/^\//, ""), root)),
    `CODEOWNERS lists ${path}, which does not exist. Fix the path or remove the line.`,
  );
}
for (const required of ["/packages/core/", "/packages/postgres/migrations/"]) {
  assert.ok(
    owners.some(([path]) => path === required),
    `CODEOWNERS must cover ${required} (BUILD_PLAN M0-6)`,
  );
}
ok(`CODEOWNERS covers core and migrations, and all ${owners.length} paths exist and have an owner`);

console.log(`\n${passed} checks passed`);
