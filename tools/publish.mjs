/**
 * Packs and publishes every package (BUILD_PLAN M2-9). Run by .github/workflows/release.yml,
 * after `node tools/release-check.mjs --publish` has passed; RELEASING.md has the procedure.
 *
 *   node tools/publish.mjs            pack, then npm publish each tarball
 *   DRY_RUN=1 node tools/publish.mjs  pack, then npm publish --dry-run
 *
 * `pnpm pack` turns workspace:* into the exact release version; `npm publish` uploads the
 * tarball. In GitHub Actions npm authenticates through trusted publishing (OIDC) and attaches
 * provenance; no npm token is used. A version already on the registry is skipped, so a failed
 * run can be re-run. A prerelease (x.y.z-rc.1) publishes under the "next" tag, not "latest".
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const dryRun = ["1", "true"].includes(process.env.DRY_RUN ?? "");
// Dependencies before dependents, so nothing is ever published that points at a missing version.
const ORDER = ["core", "react", "server", "agents", "postgres", "hosting", "next", "testing", "cli", "create-enid-app"];
const out = mkdtempSync(join(tmpdir(), "enid-publish-"));

const sh = (cmd, args, cwd = repo) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { ok: r.status === 0, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
};

let failed = false;
for (const dir of ORDER) {
  const { name, version } = JSON.parse(readFileSync(join(repo, "packages", dir, "package.json"), "utf8"));
  const seen = sh("npm", ["view", `${name}@${version}`, "version"]);
  if (seen.ok && seen.stdout === version) {
    console.log(`skip ${name}@${version}: already on the registry`);
    continue;
  }
  const packed = sh("pnpm", ["pack", "--json", "--pack-destination", out], join(repo, "packages", dir));
  if (!packed.ok) {
    console.error(`pnpm pack failed for ${name}:\n${packed.stderr}`);
    failed = true;
    break;
  }
  const tarball = JSON.parse(packed.stdout).filename;
  const args = ["publish", tarball, "--access", "public"];
  // Provenance needs the CI's OIDC identity; trusted publishing adds it, and this makes it explicit.
  if (process.env.GITHUB_ACTIONS === "true") args.push("--provenance");
  if (version.includes("-")) args.push("--tag", "next");
  if (dryRun) args.push("--dry-run");
  const r = spawnSync("npm", args, { stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`npm publish failed for ${name}@${version}. Fix it and re-run the workflow; published packages are skipped.`);
    failed = true;
    break;
  }
  console.log(`${dryRun ? "would publish" : "published"} ${name}@${version}`);
}
process.exitCode = failed ? 1 : 0;
