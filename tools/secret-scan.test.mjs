/**
 * A0.4: a committed fake secret makes CI fail.
 *
 * Runs gitleaks (the scanner CI uses) on throwaway git repositories: a clean commit must pass,
 * and a commit with a planted secret must fail. The fake secrets are generated at run time, so
 * none is ever committed to this repository.
 *
 * Needs gitleaks 8 on PATH (CI installs a checksum-verified release; locally: brew install gitleaks).
 * Run: node tools/secret-scan.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const version = spawnSync("gitleaks", ["version"], { encoding: "utf8" });
if (version.error || version.status !== 0) {
  throw new Error("gitleaks is not on PATH. Install gitleaks 8 (brew install gitleaks) and run again; CI installs it for you.");
}
console.log(`# gitleaks ${version.stdout.trim()}`);

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const random62 = (n) => [...randomBytes(n)].map((b) => BASE62[b % 62]).join("");

const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
};

/** Commits `files` to a fresh repository and returns gitleaks' exit code and findings. */
function scanCommit(files) {
  const work = mkdtempSync(join(tmpdir(), "enid-secret-scan-"));
  const repo = join(work, "repo");
  const report = join(work, "report.json");
  try {
    git(work, "init", "-q", "-b", "main", repo);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
    git(repo, "add", ".");
    git(repo, "-c", "user.name=scan-test", "-c", "user.email=scan-test@invalid", "commit", "-q", "-m", "probe");
    const r = spawnSync(
      "gitleaks",
      ["git", "--redact", "--no-banner", "--exit-code", "1", "--report-format", "json", "--report-path", report, repo],
      { encoding: "utf8" },
    );
    const findings = existsSync(report) ? JSON.parse(readFileSync(report, "utf8") || "[]") : [];
    return { status: r.status, findings, stderr: r.stderr };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const clean = scanCommit({ "index.ts": `export const greeting = "hello";\n` });
assert.equal(clean.status, 0, `a clean commit must pass the scan: ${clean.stderr}`);
ok("a clean commit passes");

const token = scanCommit({ "config.ts": `export const GITHUB_TOKEN = "${"ghp_" + random62(36)}";\n` });
assert.equal(token.status, 1, "a committed GitHub token must fail the scan");
assert.ok(
  token.findings.some((f) => /github/i.test(f.RuleID)),
  `expected a GitHub token finding, got ${JSON.stringify(token.findings.map((f) => f.RuleID))}`,
);
assert.ok(!/ghp_[0-9A-Za-z]{36}/.test(JSON.stringify(token.findings)), "the report must be redacted (--redact)");
ok("a committed GitHub token fails the scan, and the report is redacted");

const pem = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
const key = `${pem}\n${randomBytes(1200)
  .toString("base64")
  .replace(/(.{64})/g, "$1\n")}\n${pem.replace("BEGIN", "END")}\n`;
assert.equal(scanCommit({ "deploy.key": key }).status, 1, "a committed private key must fail the scan");
ok("a committed private key fails the scan");

console.log(`\n${passed} checks passed`);
