/**
 * tools/history-scan.mjs finds what the working-tree scan cannot: a secret committed and later
 * deleted, a secret on a branch other than the current one, a never-publish file committed and
 * later removed, and a committed .env file.
 *
 * Runs on throwaway git repositories. The fake secrets are generated at run time, as in
 * tools/secret-scan.test.mjs, so none is ever committed to this repository.
 *
 * Needs gitleaks 8 on PATH (CI installs a checksum-verified release; locally: brew install gitleaks).
 * Run: node tools/history-scan.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { formatReport, readNeverPublish, scanHistory } from "./history-scan.mjs";

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const random62 = (n) => [...randomBytes(n)].map((b) => BASE62[b % 62]).join("");
const fakeToken = () => "ghp_" + random62(36);

const git = (cwd, ...args) => {
  const r = spawnSync("git", ["-c", "user.name=scan-test", "-c", "user.email=scan-test@invalid", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
};

/** A fresh repository; `steps` run in order, each { write?, remove?, branch?, checkout?, commit? }. */
function withRepo(steps, fn) {
  const work = mkdtempSync(join(tmpdir(), "enid-history-test-"));
  const repo = join(work, "repo");
  try {
    git(work, "init", "-q", "-b", "main", repo);
    for (const s of steps) {
      if (s.checkout) git(repo, "checkout", "-q", ...(s.create ? ["-b"] : []), s.checkout);
      for (const [name, content] of Object.entries(s.write ?? {})) {
        mkdirSync(dirname(join(repo, name)), { recursive: true });
        writeFileSync(join(repo, name), content);
      }
      for (const name of s.remove ?? []) git(repo, "rm", "-q", name);
      if (s.stage) git(repo, "add", "--", ...s.stage);
      if (s.commit) {
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "--allow-empty", "-m", s.commit);
      }
    }
    return fn(repo);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const NEVER = ["docs/proposals/secret-plan.md"];

withRepo([{ write: { "index.ts": `export const greeting = "hello";\n`, ".env.example": "KEY=\n" }, commit: "clean" }], (repo) => {
  const r = scanHistory(repo, { neverPublish: NEVER });
  assert.deepEqual([r.secrets, r.neverPublish, r.envFiles], [[], [], []], formatReport(r));
  assert.equal(r.commits, 1);
  assert.match(formatReport(r), /Clean/);
});
ok("a clean history passes, and .env.example is allowed");

const deleted = fakeToken();
withRepo(
  [
    { write: { "config.ts": `export const GITHUB_TOKEN = "${deleted}";\n` }, commit: "add a token" },
    { write: { "config.ts": "export const GITHUB_TOKEN = process.env.GITHUB_TOKEN;\n" }, commit: "remove it" },
  ],
  (repo) => {
    const tree = spawnSync("gitleaks", ["dir", "--redact", "--no-banner", "--exit-code", "1", repo], { encoding: "utf8" });
    assert.equal(tree.status, 0, "the working tree must be clean, so only the history scan can find the token");
    const r = scanHistory(repo);
    assert.ok(
      r.secrets.some((s) => /github/i.test(s.rule) && s.file === "config.ts"),
      formatReport(r),
    );
    assert.ok(!formatReport(r).includes(deleted) && !JSON.stringify(r).includes(deleted), "the report must never contain the secret");
  },
);
ok("a token committed and later deleted is found, and the report is redacted");

withRepo(
  [
    { write: { "index.ts": "export {};\n" }, commit: "base" },
    { checkout: "side", create: true },
    { write: { "deploy.ts": `export const t = "${fakeToken()}";\n` }, commit: "on a side branch" },
    { checkout: "main" },
  ],
  (repo) => {
    const r = scanHistory(repo);
    assert.ok(
      r.secrets.some((s) => s.file === "deploy.ts"),
      `a secret on another branch must be found:\n${formatReport(r)}`,
    );
    assert.equal(r.commits, 2);
  },
);
ok("a secret on a branch other than the current one is found (--all)");

withRepo(
  [
    { write: { [NEVER[0]]: "# private\n" }, commit: "add the plan" },
    { remove: [NEVER[0]], commit: "remove the plan" },
  ],
  (repo) => {
    const r = scanHistory(repo, { neverPublish: NEVER });
    assert.equal(r.neverPublish.filter((n) => n.where === "history").length, 2, formatReport(r));
    assert.match(formatReport(r), /never-publish/);
  },
);
ok("a never-publish file committed and later removed is found in every commit that touched it");

withRepo(
  [
    { write: { "a.ts": "export {};\n" }, commit: "base" },
    { write: { [NEVER[0]]: "# private\n" }, stage: [NEVER[0]] },
  ],
  (repo) => {
    const r = scanHistory(repo, { neverPublish: NEVER });
    assert.deepEqual(
      r.neverPublish.map((n) => n.where),
      ["staged"],
      formatReport(r),
    );
  },
);
ok("a staged never-publish file is found before it is committed");

withRepo([{ write: { "apps/site/.env.production": "DATABASE_URL=postgres://x\n" }, commit: "oops" }], (repo) => {
  const r = scanHistory(repo);
  assert.deepEqual(
    r.envFiles.map((e) => e.path),
    ["apps/site/.env.production"],
    formatReport(r),
  );
});
ok("a committed .env file is found");

const list = readNeverPublish(new URL("never-publish.txt", import.meta.url));
assert.ok(list.includes("docs/proposals/2026-11-25-machine-readable-site.md") && list.includes("docs/proposals/2026-11-26-openui.md"));
assert.ok(
  list.every((p) => !p.startsWith("/") && !p.includes("..")),
  "never-publish paths are relative to the repository root",
);
ok(`tools/never-publish.txt lists ${list.length} files`);

console.log(`\n${passed} checks passed`);
