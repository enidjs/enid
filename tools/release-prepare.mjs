/**
 * Makes the packages publishable in one step (BUILD_PLAN M2-9), after open item O1 is closed:
 *
 *   node tools/release-prepare.mjs --version 0.1.0 --repo <owner>/<repo> [--homepage https://…]
 *
 * For every packages/* manifest: sets the version, removes "private", names the repository
 * (exactly, as npm provenance requires), its directory, homepage (--homepage, or the package's
 * README on GitHub), and issue tracker, and publishes scoped packages as public. It changes
 * nothing else; review the diff, then run `node tools/release-check.mjs --publish`.
 * RELEASING.md has the whole procedure.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { version: { type: "string" }, repo: { type: "string" }, homepage: { type: "string" } },
});
const version = values.version ?? "";
const repo = values.repo ?? "";
const homepage = values.homepage;
if (
  !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version) ||
  !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
  (homepage !== undefined && !/^https:\/\/[^\s/]+(\/\S*)?$/.test(homepage))
) {
  console.error("Usage: node tools/release-prepare.mjs --version <x.y.z> --repo <owner>/<repo> [--homepage https://<site>]");
  process.exit(2);
}
const root = new URL("../", import.meta.url);
for (const dir of readdirSync(new URL("packages/", root))) {
  const url = new URL(`packages/${dir}/package.json`, root);
  let m;
  try {
    m = JSON.parse(readFileSync(url, "utf8"));
  } catch {
    continue;
  }
  delete m.private;
  m.version = version;
  m.repository = { type: "git", url: `git+https://github.com/${repo}.git`, directory: `packages/${dir}` };
  m.homepage = homepage ?? `https://github.com/${repo}/tree/main/packages/${dir}#readme`;
  m.bugs = { url: `https://github.com/${repo}/issues` };
  if (m.name.startsWith("@")) m.publishConfig = { ...m.publishConfig, access: "public" };
  writeFileSync(url, `${JSON.stringify(m, null, 2)}\n`);
  console.log(`packages/${dir}: ${m.name}@${version}`);
}
