/**
 * Checks the repository files from BUILD_PLAN M0-6 stay present and consistent.
 * Run: node tools/repo-files.test.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { parseYaml } from "./yaml.mjs";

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

for (const path of ["SECURITY.md", "CONTRIBUTING.md", "AGENTS.md", "SECURITY-MODEL.md", "CODE_OF_CONDUCT.md"]) {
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

/* ---------- contributor files (launch automation §3) ---------- */

assert.match(
  read("CODE_OF_CONDUCT.md"),
  /Contributor Covenant[\s\S]*version 2\.1/,
  "CODE_OF_CONDUCT.md must be the Contributor Covenant 2.1. Restore it from https://www.contributor-covenant.org/version/2/1/code_of_conduct/.",
);
ok("CODE_OF_CONDUCT.md is the Contributor Covenant 2.1");

const forms = ["bug.yml", "feature.yml", "docs.yml"].map((f) => {
  const path = `.github/ISSUE_TEMPLATE/${f}`;
  assert.ok(existsSync(new URL(path, root)), `${path} is missing. Restore the issue form.`);
  const form = parseYaml(read(path));
  for (const key of ["name", "description", "body"]) assert.ok(form[key], `${path}: an issue form needs "${key}"`);
  return { path, form };
});
const issueConfig = parseYaml(read(".github/ISSUE_TEMPLATE/config.yml"));
assert.equal(issueConfig.blank_issues_enabled, "false", ".github/ISSUE_TEMPLATE/config.yml: set blank_issues_enabled: false");
assert.ok(
  (issueConfig.contact_links ?? []).some((l) => /SECURITY\.md$/.test(l.url)),
  ".github/ISSUE_TEMPLATE/config.yml: add a contact link to SECURITY.md, so security reports go there and not to an issue",
);
ok("the bug, feature, and docs issue forms exist, blank issues are off, and security reports point to SECURITY.md");

// The pull-request template carries BUILD_PLAN §1's definition of done, item for item.
const plan = read("BUILD_PLAN.md");
const done = plan.slice(plan.indexOf("### Definition of done"));
const items = [...done.slice(0, done.indexOf("\n---")).matchAll(/^\d+\.\s+(.+?)\.?$/gm)].map((m) => m[1]);
assert.ok(items.length >= 8, "could not read the definition of done in BUILD_PLAN.md §1");
const template = read(".github/pull_request_template.md");
for (const item of items) {
  assert.ok(template.includes(item), `.github/pull_request_template.md: add the definition-of-done item "${item}" (BUILD_PLAN.md §1)`);
}
for (const phrase of ["decide()", "change set", "Deny by default", "egress guard", "ModelGateway", "security-critical"]) {
  assert.ok(template.includes(phrase), `.github/pull_request_template.md: the AGENTS.md checklist must mention "${phrase}"`);
}
ok(`the pull-request template carries all ${items.length} definition-of-done items and the AGENTS.md rules`);

const labels = parseYaml(read(".github/labels.yml"));
const labelNames = labels.map((l) => l.name);
assert.equal(new Set(labelNames).size, labelNames.length, ".github/labels.yml: a label is listed twice");
for (const l of labels) {
  assert.match(
    l.color ?? "",
    /^[0-9a-f]{6}$/i,
    `.github/labels.yml: "${l.name}" needs a six-digit hex color (quote it if it is all digits)`,
  );
  assert.ok(l.description, `.github/labels.yml: give "${l.name}" a description`);
}
const renovate = JSON.parse(read("renovate.json"));
const used = [
  ...forms.flatMap(({ form }) => form.labels ?? []),
  ...(renovate.labels ?? []),
  ...(renovate.vulnerabilityAlerts?.labels ?? []),
  ...(renovate.packageRules ?? []).flatMap((r) => [...(r.labels ?? []), ...(r.addLabels ?? [])]),
  "good first issue",
  "help wanted",
  "security-critical",
];
for (const name of used)
  assert.ok(labelNames.includes(name), `.github/labels.yml: add the label "${name}", which an issue form or renovate.json uses`);
for (const [dir, prefix] of [
  ["packages", "pkg"],
  ["apps", "app"],
]) {
  for (const d of readdirSync(new URL(`${dir}/`, root), { withFileTypes: true }).filter((e) => e.isDirectory())) {
    assert.ok(labelNames.includes(`${prefix}: ${d.name}`), `.github/labels.yml: add the label "${prefix}: ${d.name}" for ${dir}/${d.name}`);
  }
}
ok(`labels.yml has ${labels.length} labels, covering every label in use and every package`);

assert.ok(
  renovate.ignorePaths?.includes("packages/core/**"),
  "renovate.json: ignore packages/core/** (AGENTS.md: core gains no dependency)",
);
assert.equal(renovate.automerge, false, "renovate.json: set automerge to false; every update is reviewed");
assert.ok(renovate.schedule?.length, "renovate.json: keep the weekly schedule");
assert.ok(
  renovate.packageRules?.some((r) => r.matchManagers?.includes("github-actions") && r.pinDigests === true),
  "renovate.json: keep GitHub Actions pinned to commit digests (T-26)",
);
ok("renovate.json is weekly, never merges by itself, keeps digests pinned, and skips packages/core");

// The starter issues stay away from the security-critical code (AGENTS.md).
const starter = read("docs/contributing/starter-issues.md");
const sections = starter.split(/^## \d+\. /m).slice(1);
assert.ok(
  sections.length >= 15 && sections.length <= 20,
  `docs/contributing/starter-issues.md has ${sections.length} issues; keep 15 to 20`,
);
const CRITICAL = [/contracts\.ts/, /migrations\//, /changesets\.ts/, /egress\.ts/, /expr\.ts/, /richtext\.ts/, /keys\.ts/];
for (const s of sections) {
  const title = s.split("\n")[0];
  const files = s.match(/^- \*\*Files:\*\*(.*)$/m)?.[1];
  assert.ok(files, `starter issue "${title}": name its files ("- **Files:**")`);
  assert.match(s, /^- \*\*Acceptance test:\*\*/m, `starter issue "${title}": give its acceptance test ("- **Acceptance test:**")`);
  for (const re of CRITICAL) {
    assert.ok(!re.test(files), `starter issue "${title}" touches security-critical code (${re.source}); starter issues must not`);
  }
}
ok(`the ${sections.length} starter issues each name their files and acceptance test, and none touches security-critical code`);

console.log(`\n${passed} checks passed`);
