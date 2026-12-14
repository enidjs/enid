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

/**
 * Asks npm whether this job may publish `name` through trusted publishing, as `npm publish` does
 * before it uploads. When npm refuses, `npm publish` says only "ENEEDAUTH need auth"; this returns
 * npm's own reason and what to change, or null when npm accepts. The token npm hands back is
 * dropped unread and never printed. `env`, `fetch` and `registry` are parameters for the tests.
 */
export async function trustedPublishingProblem(
  name,
  { env = process.env, fetch = globalThis.fetch, registry = "https://registry.npmjs.org" } = {},
) {
  const settings =
    `on npmjs.com, open ${name}, Settings, Trusted publishing, and set: GitHub Actions, ` +
    `repository ${env.GITHUB_REPOSITORY ?? "<owner>/<repository>"}, workflow release.yml, environment npm (RELEASING.md)`;
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    return `${name}: this job has no OIDC identity. Give the publish job "permissions: id-token: write" in .github/workflows/release.yml.`;
  }
  const idUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  idUrl.searchParams.set("audience", "npm:registry.npmjs.org");
  const id = await fetch(idUrl, { headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
  if (!id.ok) {
    return `${name}: GitHub refused this job an OIDC token (HTTP ${id.status}). Check the publish job's "id-token: write" permission.`;
  }
  const { value } = await id.json();
  // npm escapes a scoped name as @scope%2fname (npm-package-arg's escapedName).
  const exchange = `${registry}/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2f")}`;
  const res = await fetch(exchange, { method: "POST", headers: { authorization: `Bearer ${value}` } });
  if (res.ok) return null;
  let reason = "";
  try {
    reason = String((await res.json())?.message ?? "").slice(0, 300);
  } catch {
    // No JSON body: the status alone is the reason.
  }
  return `${name}: npm refused trusted publishing (HTTP ${res.status}${reason ? `: ${reason}` : ""}). To fix it, ${settings}; then re-run the failed job.`;
}

async function main() {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const dryRun = ["1", "true"].includes(process.env.DRY_RUN ?? "");
  const out = mkdtempSync(join(tmpdir(), "enid-publish-"));
  const sh = (cmd, args, cwd = repo) => {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: r.status === 0, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
  };

  const pending = [];
  for (const dir of publishOrder(repo)) {
    const { name, version } = JSON.parse(readFileSync(join(repo, "packages", dir, "package.json"), "utf8"));
    const seen = sh("npm", ["view", `${name}@${version}`, "version"]);
    if (seen.ok && seen.stdout === version) {
      console.log(`skip ${name}@${version}: already on the registry`);
      continue;
    }
    pending.push({ dir, name, version });
  }

  // Ask npm about every package before uploading any, so one run lists every package whose
  // trusted publisher is missing or wrong, and nothing is left half published.
  if (process.env.GITHUB_ACTIONS === "true" && !dryRun) {
    const problems = (await Promise.all(pending.map(({ name }) => trustedPublishingProblem(name)))).filter(Boolean);
    if (problems.length > 0) {
      console.error(
        `npm will not let this workflow publish ${problems.length} of ${pending.length} packages; nothing was published:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
      );
      return 1;
    }
    console.log(`trusted publishing: npm accepts this workflow for all ${pending.length} packages`);
  }

  for (const { dir, name, version } of pending) {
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

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then((code) => {
    process.exitCode = code;
  });
}
