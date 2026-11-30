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
 *
 * Every directory in packages/ is published, dependencies before dependents (publishOrder), so a
 * new package cannot be left out and nothing is published that points at a missing version.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEPENDENCY_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"];

/**
 * Every packages/<dir> with a package.json, ordered so each comes after the packages it depends
 * on (dependencies, peer, and optional). Ties keep alphabetical order, so the order is stable.
 * Throws on a dependency cycle, which no order could publish safely.
 */
export function publishOrder(repoRoot) {
  const dirs = readdirSync(join(repoRoot, "packages"), { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(repoRoot, "packages", d.name, "package.json")))
    .map((d) => d.name)
    .sort();
  const manifests = new Map(dirs.map((dir) => [dir, JSON.parse(readFileSync(join(repoRoot, "packages", dir, "package.json"), "utf8"))]));
  const dirOf = new Map([...manifests].map(([dir, m]) => [m.name, dir]));
  const needs = new Map(
    [...manifests].map(([dir, m]) => [
      dir,
      new Set(
        DEPENDENCY_FIELDS.flatMap((f) => Object.keys(m[f] ?? {}))
          .filter((n) => dirOf.has(n) && dirOf.get(n) !== dir)
          .map((n) => dirOf.get(n)),
      ),
    ]),
  );
  const order = [];
  const placed = new Set();
  while (order.length < dirs.length) {
    const next = dirs.find((d) => !placed.has(d) && [...needs.get(d)].every((n) => placed.has(n)));
    if (!next) {
      const left = dirs.filter((d) => !placed.has(d));
      throw new Error(`packages ${left.join(", ")} depend on each other in a cycle. Break the cycle: no publish order can satisfy it.`);
    }
    order.push(next);
    placed.add(next);
  }
  return order;
}

function main() {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const dryRun = ["1", "true"].includes(process.env.DRY_RUN ?? "");
  const out = mkdtempSync(join(tmpdir(), "enid-publish-"));
  const sh = (cmd, args, cwd = repo) => {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: r.status === 0, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
  };

  for (const dir of publishOrder(repo)) {
    const { name, version } = JSON.parse(readFileSync(join(repo, "packages", dir, "package.json"), "utf8"));
    const seen = sh("npm", ["view", `${name}@${version}`, "version"]);
    if (seen.ok && seen.stdout === version) {
      console.log(`skip ${name}@${version}: already on the registry`);
      continue;
    }
    const packed = sh("pnpm", ["pack", "--json", "--pack-destination", out], join(repo, "packages", dir));
    if (!packed.ok) {
      console.error(`pnpm pack failed for ${name}:\n${packed.stderr}`);
      return 1;
    }
    const tarball = JSON.parse(packed.stdout).filename;
    const args = ["publish", tarball, "--access", "public"];
    // Provenance needs the CI's OIDC identity; trusted publishing adds it, and this makes it explicit.
    // A dry run uploads nothing, so it asks for none (the rehearsal job has no id-token).
    if (process.env.GITHUB_ACTIONS === "true" && !dryRun) args.push("--provenance");
    if (version.includes("-")) args.push("--tag", "next");
    if (dryRun) args.push("--dry-run");
    const r = spawnSync("npm", args, { stdio: "inherit" });
    if (r.status !== 0) {
      console.error(`npm publish failed for ${name}@${version}. Fix it and re-run the workflow; published packages are skipped.`);
      return 1;
    }
    console.log(`${dryRun ? "would publish" : "published"} ${name}@${version}`);
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main();
