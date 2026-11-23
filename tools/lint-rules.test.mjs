/**
 * Proves the repository's lint rules fire (BUILD_PLAN A0.3 and M0-5) by linting probe code
 * through ESLint's API with the repository config.
 * Run: node tools/lint-rules.test.mjs [path/to/eslint.config.js]
 */
import assert from "node:assert/strict";
import { ESLint } from "eslint";

const root = new URL("..", import.meta.url).pathname;
const eslint = new ESLint({ cwd: root, ...(process.argv[2] ? { overrideConfigFile: process.argv[2] } : {}) });

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const restricted = async (filePath, code) => {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter((m) => m.ruleId === "no-restricted-imports").map((m) => m.message);
};
const refuses = async (filePath, code, pattern) => {
  const messages = await restricted(filePath, code);
  assert.ok(
    messages.some((m) => pattern.test(m)),
    `${filePath}: expected no-restricted-imports matching ${pattern} for: ${code}\ngot: ${JSON.stringify(messages)}`,
  );
};
const allows = async (filePath, code) => assert.deepEqual(await restricted(filePath, code), [], `${filePath}: ${code}`);

/* ---------- A0.3: core is host-agnostic ---------- */
await refuses("packages/core/src/probe.ts", `import { NextResponse } from "next/server";\nexport const x = NextResponse;`, /host-agnostic/);
await refuses("packages/core/src/probe.ts", `import { readFileSync } from "node:fs";\nexport const x = readFileSync;`, /any host/);
await refuses("packages/core/src/probe.ts", `import pg from "pg";\nexport const x = pg;`, /no storage driver/);
ok("A0.3 core may not import next, node:*, or a database driver");

/* ---------- M0-5: no queries outside withTenant ---------- */
const DRIVER = /withTenant/;
await refuses("packages/server/src/probe.ts", `import pg from "pg";\nexport const x = pg;`, DRIVER);
await refuses("packages/server/src/probe.ts", `import { pgTable } from "drizzle-orm/pg-core";\nexport const x = pgTable;`, DRIVER);
await refuses("packages/postgres/src/probe.ts", `import pg from "pg";\nexport const x = pg;`, DRIVER);
await refuses("apps/example-marketing/app/probe.ts", `import { PGlite } from "@electric-sql/pglite";\nexport const x = PGlite;`, DRIVER);
await refuses("packages/runner/src/probe.mjs", `import postgres from "postgres";\nexport const x = postgres;`, DRIVER);
ok("M0-5 outside the storage module, every database driver import is refused");

await allows("packages/postgres/src/connect.ts", `import pg from "pg";\nexport const x = pg;`);
await allows("packages/postgres/test/probe.test.ts", `import pg from "pg";\nexport const x = pg;`);
await allows("packages/server/src/probe.ts", `import { connectAsApp } from "@enidjs/postgres";\nexport const x = connectAsApp;`);
ok("M0-5 the storage module, tests, and @enidjs/postgres users are allowed");

console.log(`\n${passed} checks passed`);
