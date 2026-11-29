/**
 * Scans the whole git history before the repository goes public (launch automation §3, AU2):
 * every commit on every branch, tag, and stash, not only the working tree or the current branch.
 *
 *  1. Secrets: gitleaks over `git log --all`, with the same flags as CI and
 *     tools/secret-scan.test.mjs (--redact, a JSON report), and the reviewed false positives in
 *     .gitleaksignore. The report never contains a secret's value.
 *  2. Files that must never be published (tools/never-publish.txt): no commit may contain one,
 *     and none may be staged.
 *  3. Environment files: no commit may add a .env or .env.* file (other than .env.example).
 *
 * Needs gitleaks 8 on PATH (brew install gitleaks; CI installs a checksum-verified release).
 * Run: node tools/history-scan.mjs [repository]   (default: this repository)
 * Exit code 0 when clean, 1 with a list of findings, 2 when the scan itself could not run.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Reads a never-publish list: one path per line, # comments and blank lines ignored. */
export function readNeverPublish(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

const git = (repo, ...args) => {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout;
};

const ENV_FILE = /(^|\/)\.env(\.[^/]+)?$/;
const ENV_EXAMPLE = /(^|\/)\.env\.example$/;

/**
 * Scans `repo`'s whole history. Returns { commits, secrets, neverPublish, envFiles }, each
 * finding list empty when clean. Throws when git or gitleaks cannot run.
 */
export function scanHistory(repo, { neverPublish = [] } = {}) {
  const version = spawnSync("gitleaks", ["version"], { encoding: "utf8" });
  if (version.error || version.status !== 0) {
    throw new Error("gitleaks is not on PATH. Install gitleaks 8 (brew install gitleaks) and run again; CI installs it for you.");
  }
  const commits = Number(git(repo, "rev-list", "--all", "--count").trim());

  // 1. Secrets, in every commit reachable from any ref.
  const work = mkdtempSync(join(tmpdir(), "enid-history-scan-"));
  const report = join(work, "report.json");
  let secrets;
  try {
    const r = spawnSync(
      "gitleaks",
      ["git", "--log-opts=--all", "--redact", "--no-banner", "--exit-code", "1", "--report-format", "json", "--report-path", report, repo],
      { encoding: "utf8" },
    );
    if (r.status !== 0 && r.status !== 1) throw new Error(`gitleaks failed (exit ${r.status}): ${r.stderr.trim()}`);
    const found = existsSync(report) ? JSON.parse(readFileSync(report, "utf8") || "[]") : [];
    if (r.status === 1 && found.length === 0) throw new Error(`gitleaks reported a failure with no findings: ${r.stderr.trim()}`);
    secrets = found.map((f) => ({ commit: f.Commit, file: f.File, line: f.StartLine, rule: f.RuleID, fingerprint: f.Fingerprint }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // 2. Never-publish files, in any commit or in the index.
  const neverFound = [];
  for (const path of neverPublish) {
    const touched = git(repo, "log", "--all", "--format=%H", "--", path).split("\n").filter(Boolean);
    for (const commit of touched) neverFound.push({ path, commit, where: "history" });
    if (git(repo, "ls-files", "--cached", "--", path).trim()) neverFound.push({ path, commit: null, where: "staged" });
  }

  // 3. Environment files added by any commit.
  const envFiles = [];
  let commit = null;
  for (const line of git(repo, "log", "--all", "--diff-filter=A", "--name-only", "--format=commit %H").split("\n")) {
    if (line.startsWith("commit ")) commit = line.slice(7);
    else if (line && ENV_FILE.test(line) && !ENV_EXAMPLE.test(line)) envFiles.push({ path: line, commit });
  }

  return { commits, secrets, neverPublish: neverFound, envFiles };
}

/** A report a person can act on; never includes a secret's value (gitleaks redacts it). */
export function formatReport(result) {
  const out = [`Scanned ${result.commits} commits on every branch, tag, and stash.`];
  const { secrets, neverPublish, envFiles } = result;
  if (secrets.length) {
    out.push(`\n${secrets.length} possible secret(s):`);
    for (const s of secrets) out.push(`  ${s.commit.slice(0, 12)} ${s.file}:${s.line}  ${s.rule}`);
    out.push(
      "  For each: if it is real, revoke it at its provider first (docs/runbooks/secret-rotation.md), then rewrite the history",
      "  before the repository goes public. If it is a reviewed false positive, add its fingerprint line",
      "  (commit:file:rule:line) to .gitleaksignore with a comment saying why.",
    );
  }
  if (neverPublish.length) {
    out.push(`\n${neverPublish.length} never-publish file occurrence(s) (tools/never-publish.txt):`);
    for (const n of neverPublish) {
      out.push(
        n.where === "staged" ? `  staged      ${n.path}  (run: git restore --staged ${n.path})` : `  ${n.commit.slice(0, 12)} ${n.path}`,
      );
    }
    out.push("  A committed one must be removed from the history before the repository goes public.");
  }
  if (envFiles.length) {
    out.push(`\n${envFiles.length} environment file(s) committed:`);
    for (const e of envFiles) out.push(`  ${e.commit.slice(0, 12)} ${e.path}`);
    out.push("  Treat every value in them as leaked: rotate it, then remove the file from the history.");
  }
  const total = secrets.length + neverPublish.length + envFiles.length;
  out.push(total ? `\nFAIL: ${total} finding(s).` : "\nClean: no secrets, no never-publish files, no environment files in any commit.");
  return out.join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = fileURLToPath(new URL("..", import.meta.url));
  const repo = resolve(process.argv[2] ?? here);
  try {
    const result = scanHistory(repo, { neverPublish: readNeverPublish(join(here, "tools/never-publish.txt")) });
    console.log(formatReport(result));
    process.exit(result.secrets.length + result.neverPublish.length + result.envFiles.length ? 1 : 0);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
