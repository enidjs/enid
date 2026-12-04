/**
 * Supply-chain checks for threat T-26 (a dependency is compromised).
 * Run: node tools/supply-chain.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("..", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const json = (path) => JSON.parse(read(path));

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};

/* ---------- core stays minimal (AGENTS.md: do not add a dependency to core) ---------- */
const CORE_DEPENDENCIES = ["zod"];
const core = json("packages/core/package.json");
assert.deepEqual(
  Object.keys(core.dependencies ?? {}).sort(),
  CORE_DEPENDENCIES,
  `packages/core may depend only on ${CORE_DEPENDENCIES.join(", ")}. Remove the new dependency, or move the code out of core.`,
);
ok(`core has exactly ${CORE_DEPENDENCIES.length} runtime dependency: ${CORE_DEPENDENCIES.join(", ")}`);

/* ---------- @enidjs/identity has no dependencies at all (Enid Identity plan, Part 1) ---------- */
const identity = json("packages/identity/package.json");
for (const field of ["dependencies", "peerDependencies", "optionalDependencies"])
  assert.equal(
    identity[field],
    undefined,
    `packages/identity has no ${field}: it is pure types and rules. Move code that needs a package to @enidjs/auth.`,
  );
ok("@enidjs/identity has no dependencies");

/* ---------- versions come from the registry or the workspace ---------- */
// Every workspace manifest: packages/* and apps/* (pnpm-workspace.yaml).
const manifests = [
  "package.json",
  ...["packages", "apps"].flatMap((dir) =>
    readdirSync(new URL(`${dir}/`, root), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => `${dir}/${d.name}/package.json`),
  ),
];
for (const path of manifests) {
  const m = json(path);
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, spec] of Object.entries(m[field] ?? {})) {
      assert.ok(
        spec.startsWith("workspace:") || /^[~^]?\d+(\.\d+){0,2}([-+][\w.-]+)?$/.test(spec),
        `${path} ${field}.${name} is "${spec}". Use a semver range from the registry (e.g. ^1.2.3) or workspace:*; never *, latest, a URL, or a git ref.`,
      );
    }
  }
}
assert.match(
  json("package.json").packageManager ?? "",
  /^pnpm@\d+\.\d+\.\d+$/,
  'package.json: pin "packageManager" to an exact pnpm version',
);
ok(`every dependency in ${manifests.length} manifests is a registry range or a workspace link, and pnpm is pinned`);

/* ---------- install scripts are reviewed ---------- */
const REVIEWED_BUILDS = ["esbuild"];
const allowBuilds = read("pnpm-workspace.yaml").match(/^allowBuilds:\n((?:[ \t]+.*\n?)*)/m)?.[1] ?? "";
const allowed = [...allowBuilds.matchAll(/^\s+([@\w./-]+):\s*true\b/gm)].map((m) => m[1]).sort();
assert.deepEqual(
  allowed,
  REVIEWED_BUILDS,
  `pnpm-workspace.yaml allows install scripts for ${JSON.stringify(allowed)}. Each one must be reviewed: add it to REVIEWED_BUILDS in tools/supply-chain.test.mjs with the reason in pnpm-workspace.yaml.`,
);
ok(`install scripts run only for reviewed packages: ${REVIEWED_BUILDS.join(", ")}`);

/* ---------- CI actions are pinned to a commit ---------- */
const workflows = readdirSync(new URL(".github/workflows/", root)).filter((f) => /\.ya?ml$/.test(f));
let uses = 0;
for (const file of workflows) {
  for (const [, ref, comment] of read(`.github/workflows/${file}`).matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)) {
    uses++;
    if (ref.startsWith("./") || ref.startsWith("docker://")) continue;
    assert.match(
      ref,
      /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/,
      `.github/workflows/${file}: pin ${ref} to a full commit SHA, with the release tag in a comment (e.g. actions/checkout@<sha> # v7.0.1)`,
    );
    assert.match(comment, /#\s*v\d/, `.github/workflows/${file}: add the release tag as a comment after ${ref}`);
  }
}
assert.ok(uses > 0, "no workflow steps found; check the workflow folder");
ok(`all ${uses} action references in ${workflows.length} workflow(s) are pinned to a commit SHA`);

console.log(`\n${passed} checks passed`);
