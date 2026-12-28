/**
 * The runbooks name only commands that exist (BUILD_PLAN M5-3). Checks docs/runbooks/ and the
 * guides under ops/:
 *   - every `enid <command>` is a command the CLI has (packages/cli/src/main.ts);
 *   - every `enid-backup <command>` is one ops/backup/enid-backup has;
 *   - every option given to restore-drill, swap-in, or run-local is one the script reads;
 *   - every path under ops/ that they name exists, and every relative link and #anchor resolves;
 *   - every shell script under ops/ parses (bash -n);
 *   - a restore of one site fails when its replay skipped a page that is not another site's.
 * Run: node ops/runbooks.test.mjs (pnpm test:ops)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => readFileSync(join(root, p), "utf8");
let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const walk = (dir) =>
  readdirSync(join(root, dir)).flatMap((f) => {
    const p = join(dir, f);
    return statSync(join(root, p)).isDirectory() ? walk(p) : [p];
  });

const docs = [...walk("docs/runbooks"), ...walk("ops")].filter((p) => p.endsWith(".md"));
assert.ok(docs.length >= 9, `expected the runbooks and the backup guide, found ${docs.join(", ")}`);

/** Code in a Markdown file: fenced blocks and inline spans, the places a command is written. */
const code = (text) => [...text.matchAll(/```[a-z]*\n([\s\S]*?)```/g), ...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);

/* ---------- enid commands ---------- */
const main = read("packages/cli/src/main.ts");
const commands = new Set([...main.matchAll(/command === "([a-z-]+)"|case "([a-z-]+)":/g)].map((m) => m[1] ?? m[2]));
for (const c of ["freeze", "unfreeze", "stop-agents", "resume-agents", "rollback", "history", "owner", "budget", "runs"])
  assert.ok(commands.has(c), `the CLI's command list was not read: no "${c}" in packages/cli/src/main.ts`);
let named = 0;
for (const doc of docs)
  for (const snippet of code(read(doc)))
    for (const m of snippet.matchAll(/(?:^|[\s($])enid ([a-z][a-z-]*)/g)) {
      named++;
      assert.ok(
        commands.has(m[1]),
        `${doc}: "enid ${m[1]}" is not a command of the enid CLI (packages/cli/src/main.ts). Use one that exists.`,
      );
    }
ok(`every enid command named in ${docs.length} guides is one the CLI has (${named} uses)`);

/* ---------- enid-backup commands ---------- */
const backup = read("ops/backup/enid-backup");
const sub = new Set([...backup.matchAll(/^ {2}([a-z|-]+)\)/gm)].flatMap((m) => m[1].split("|")));
for (const c of ["init", "nightly", "physical", "dumps", "check", "info", "list-dumps", "get-dump"])
  assert.ok(sub.has(c), `enid-backup has no "${c}"`);
named = 0;
for (const doc of docs)
  for (const snippet of code(read(doc)))
    for (const m of snippet.matchAll(/enid-backup ([a-z][a-z-]*)/g)) {
      named++;
      assert.ok(sub.has(m[1]), `${doc}: "enid-backup ${m[1]}" is not a command of ops/backup/enid-backup.`);
    }
ok(`every enid-backup command named is one the script has (${named} uses)`);

/* ---------- the scripts' options ---------- */
const scripts = { "restore-drill": "ops/backup/restore-drill", "swap-in": "ops/backup/swap-in", "run-local": "ops/backup/drill/run-local" };
named = 0;
for (const doc of docs)
  for (const snippet of code(read(doc)))
    for (const line of snippet.replace(/\\\n/g, " ").split("\n"))
      for (const [name, file] of Object.entries(scripts)) {
        if (!line.includes(name)) continue;
        const source = read(file);
        for (const m of line.slice(line.indexOf(name)).matchAll(/ (--[a-z][a-z-]*)/g)) {
          named++;
          assert.ok(source.includes(`${m[1]})`), `${doc}: ${name} has no option ${m[1]} (${file}).`);
        }
      }
ok(`every option given to restore-drill, swap-in, and run-local is one they read (${named} uses)`);

/* ---------- paths and links ---------- */
const slug = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
named = 0;
for (const doc of docs) {
  const text = read(doc);
  for (const snippet of code(text))
    for (const m of snippet.matchAll(/(?:^|[\s(=])((?:\.\.\/)*ops\/[A-Za-z0-9_./-]*[A-Za-z0-9_-])/g)) {
      const p = m[1].replace(/^(\.\.\/)+/, "");
      named++;
      assert.ok(existsSync(join(root, p)), `${doc}: ${p} does not exist. Fix the path.`);
    }
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const [target, anchor] = m[1].split("#");
    if (/^[a-z]+:/.test(target)) continue;
    const file = target ? resolve(dirname(join(root, doc)), target) : join(root, doc);
    named++;
    assert.ok(existsSync(file), `${doc}: the link ${m[1]} goes to ${relative(root, file)}, which does not exist.`);
    if (anchor && file.endsWith(".md")) {
      const headings = [...readFileSync(file, "utf8").matchAll(/^#{1,6} (.+)$/gm)].map((h) => slug(h[1]));
      assert.ok(headings.includes(anchor), `${doc}: the link ${m[1]} names #${anchor}, which is not a heading of ${relative(root, file)}.`);
    }
  }
}
ok(`every ops/ path and relative link in the guides resolves (${named} checked)`);

/* ---------- the scripts parse ---------- */
const shells = walk("ops").filter((p) => !p.includes(".") && readFileSync(join(root, p), "utf8").startsWith("#!/usr/bin/env bash"));
assert.ok(shells.length >= 4, `expected the shell scripts under ops/, found ${shells.join(", ")}`);
for (const p of shells) {
  const r = spawnSync("bash", ["-n", join(root, p)], { encoding: "utf8" });
  assert.equal(r.status, 0, `${p} does not parse: ${r.stderr}`);
  assert.ok(statSync(join(root, p)).mode & 0o100, `${p} is not executable: chmod +x ${p}`);
}
ok(`the ${shells.length} shell scripts under ops/ parse and are executable`);

/* ---------- a restore of one site skips only other sites' pages ---------- */
// Seen live on 2026-12-27: the replay stopped at a blank page of a site that was not restored.
{
  const dir = mkdtempSync(join(tmpdir(), "enid-skipped-"));
  try {
    const at = "2026-12-27 00:00:19.097 UTC [34] ";
    const page = (n, path, how = "is uninitialized") => `${at}WARNING:  page ${n} of relation ${path} ${how}`;
    const skipped = (...lines) => {
      writeFileSync(
        join(dir, "log"),
        [`${at}LOG:  redo starts at 1F/20000028`, ...lines, `${at}WARNING:  WAL contains references to invalid pages`, ""].join("\n"),
      );
      const r = spawnSync("bash", [join(root, "ops/backup/skipped-pages"), "18132", join(dir, "log")], { encoding: "utf8" });
      return { code: r.status, out: r.stdout.trim(), err: r.stderr };
    };
    assert.deepEqual(skipped(), { code: 0, out: "0 0", err: "" }, "nothing skipped");
    const others = [
      page(179, "base/16390/16781"),
      page(179, "base/16390/16781"),
      page(3, "base/16390/16781_vm"),
      page(0, "base/17001/16900", "does not exist"),
    ];
    assert.deepEqual(skipped(...others), { code: 0, out: "3 2", err: "" }, "other sites' pages, each counted once");
    for (const [why, line] of [
      ["the restored site's own", page(0, "base/18132/19775")],
      ["the restored site's own, missing", page(7, "base/18132/19775", "does not exist")],
      ["PostgreSQL's own database", page(2, "base/5/1259")],
      ["a shared table", page(0, "global/1260")],
      ["a tablespace", page(0, "pg_tblspc/16999/PG_17_202406281/16390/16781")],
      ["a form it does not know", `${at}WARNING:  page verification failed, calculated checksum 1 but expected 2`],
    ]) {
      const r = skipped(...others, line);
      assert.equal(r.code, 1, `skipped-pages let ${why} page through: ${line}`);
      assert.ok(r.err.includes(line.split("WARNING:  ")[1]), `skipped-pages did not name the page: ${r.err}`);
    }
    const none = spawnSync("bash", [join(root, "ops/backup/skipped-pages"), "", join(dir, "log")], { encoding: "utf8" });
    assert.equal(none.status, 2, "a database it cannot name is not a pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const drill = read("ops/backup/restore-drill");
  assert.ok(
    /\[ "\$whole" = 1 \] \|\| settings\+=\(-c ignore_invalid_pages=on/.test(drill) && drill.includes('"$here/skipped-pages"'),
    "ops/backup/restore-drill must turn ignore_invalid_pages on only without --whole, and check what was skipped with ops/backup/skipped-pages.",
  );
}
ok("a restore of one site passes only when every page it skipped is another site's");

/* ---------- archiving cannot restart PostgreSQL ---------- */
// archive-async's background process is inherited by PostgreSQL (process 1 in the container), which
// restarts the server when it exits with an error. Seen live on 2026-12-21.
const pgbackrest = read("ops/backup/pgbackrest.conf");
assert.ok(
  !/^\s*archive-async\s*=\s*y/m.test(pgbackrest),
  "ops/backup/pgbackrest.conf sets archive-async=y. Remove it: in a container PostgreSQL inherits its background process and restarts the whole server when that process fails.",
);
ok("pgbackrest.conf archives synchronously");

/* ---------- no secret in the examples ---------- */
const example = read("ops/backup/backup.env.example");
for (const line of example.split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l)))
  assert.match(
    line,
    /^[A-Z0-9_]+=$/,
    `ops/backup/backup.env.example: "${line.split("=")[0]}" has a value. Leave every value blank in the example.`,
  );
ok("backup.env.example leaves every value blank");

console.log(`\n${passed} checks passed`);
