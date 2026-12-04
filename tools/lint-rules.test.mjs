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

/* ---------- Enid Identity: @enidjs/identity imports nothing ---------- */
await refuses("packages/identity/src/probe.ts", `import { z } from "zod";\nexport const x = z;`, /imports nothing/);
await refuses("packages/identity/src/probe.ts", `import { decide } from "@enidjs/core";\nexport const x = decide;`, /imports nothing/);
await refuses(
  "packages/identity/src/probe.ts",
  `import { createHash } from "node:crypto";\nexport const x = createHash;`,
  /imports nothing/,
);
await refuses("packages/identity/src/probe.ts", `import pg from "pg";\nexport const x = pg;`, /imports nothing/);
await allows("packages/identity/src/probe.ts", `import { UNIFORM } from "./rules";\nexport const x = UNIFORM;`);
ok("@enidjs/identity imports only its own files");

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

/* ---------- M4-1 / AGENTS.md rule 11: no model call outside the ModelGateway ---------- */
const sdk = async (filePath, code) => {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter((m) => m.ruleId === "@typescript-eslint/no-restricted-imports").map((m) => m.message);
};
const SDK = `import Anthropic from "@anthropic-ai/sdk";\nexport const x = Anthropic;`;
for (const filePath of [
  "packages/agents/src/probe.ts",
  "packages/server/src/probe.ts",
  "packages/next/src/probe.ts",
  "packages/core/src/probe.ts",
  "packages/agents/test/probe.test.ts",
  "apps/example-marketing/app/probe.ts",
  "apps/docs/app/probe.ts",
])
  assert.match((await sdk(filePath, SDK)).join(" "), /ModelGateway/, filePath);
assert.match(
  (await sdk("packages/server/src/probe.ts", `import OpenAI from "openai";\nexport const x = OpenAI;`)).join(" "),
  /ModelGateway/,
);
assert.match((await sdk("packages/server/src/probe.ts", `export { anthropic } from "@ai-sdk/anthropic";`)).join(" "), /ModelGateway/);
for (const mod of ["@aws-sdk/client-bedrock-runtime", "@langchain/anthropic", "groq-sdk", "replicate", "@google-cloud/vertexai"])
  assert.match((await sdk("packages/server/src/probe.ts", `import x from "${mod}";\nexport const y = x;`)).join(" "), /ModelGateway/, mod);
assert.match(
  (await sdk("packages/server/src/probe.ts", `import { generateText } from "ai";\nexport const x = generateText;`)).join(" "),
  /ModelGateway/,
);
assert.deepEqual(
  await sdk("packages/server/src/probe.ts", `import { x } from "./ai";\nimport { y } from "../openai/z";\nexport const z = [x, y];`),
  [],
);
assert.deepEqual(await sdk("packages/server/src/probe.ts", `import { x } from "@enidjs/agents";\nexport const z = x;`), []);
assert.deepEqual(await sdk("packages/agents/src/anthropic.ts", SDK), []);
assert.deepEqual(await sdk("apps/docs/eval/probe.ts", SDK), []);
// The model rule adds to the others: a core file still may not import a driver or node:*.
await refuses("packages/core/src/probe.ts", `import pg from "pg";\nexport const x = pg;`, /no storage driver/);
await refuses("packages/server/src/probe.ts", `import pg from "pg";\nexport const x = pg;`, DRIVER);
ok("M4-1 a provider SDK is imported only by the Anthropic adapter and the docs eval; the other rules still fire");

/* ---------- M4 / AGENTS.md rule 14: internal subpaths stay out of app code ---------- */
for (const mod of ["@enidjs/next/internal", "@enidjs/server/internal"]) {
  const code = `import * as x from "${mod}";\nexport const y = x;`;
  for (const filePath of [
    "apps/example-marketing/app/probe.ts",
    "packages/server/src/probe.ts",
    "packages/agents/src/anthropic.ts",
    "packages/cli/test/probe.test.ts",
  ])
    assert.match((await sdk(filePath, code)).join(" "), /internal subpaths are for its own wiring/, `${filePath}: ${mod}`);
  for (const filePath of ["packages/next/src/models.ts", "packages/testing/src/live.ts"])
    assert.deepEqual(await sdk(filePath, code), [], filePath);
}
// import(), require(), and a relative path into the internal module are refused too.
const internalSyntax = async (filePath, code) => {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages
    .filter((m) => m.ruleId === "no-restricted-syntax" || m.ruleId === "@typescript-eslint/no-restricted-imports")
    .map((m) => m.message);
};
for (const code of [
  `export const x = await import("@enidjs/next/internal");`,
  `export const x = require("@enidjs/server/internal");`,
  `export * from "../../../packages/next/src/internal";`,
  `export const x = await import("../../packages/server/src/internal.ts");`,
  "export const x = await import(`@enidjs/next/internal`);",
  `import { createRequire } from "node:module";\nexport const x = createRequire(import.meta.url)("@enidjs/server/internal");`,
  `const r = require;\nexport const x = r("@enidjs/server/internal");`,
  `export const x = module.require("@enidjs/next/internal");`,
  `export const x = require.call(null, "@enidjs/next/internal");`,
  `export * from "/srv/app/node_modules/@enidjs/server/src/internal";`,
])
  assert.match(
    (await internalSyntax("apps/example-marketing/app/probe.ts", code)).join(" "),
    /internal subpaths are for its own wiring/,
    code,
  );
assert.deepEqual(await internalSyntax("packages/testing/src/live.ts", `export const x = await import("@enidjs/next/internal");`), []);
assert.deepEqual(
  await internalSyntax("apps/example-marketing/app/probe.ts", `export const x = await import("./internal");`),
  [],
  "an app's own ./internal is its own",
);
// Inside the two packages, their own internal module is refused by a relative path too.
for (const filePath of ["packages/server/src/probe.ts", "packages/next/src/probe.ts"])
  assert.match(
    (await internalSyntax(filePath, `export * from "./internal";`)).join(" "),
    /internal subpaths are for its own wiring/,
    filePath,
  );
// The exempt files still may not import a model SDK, and everyone else still may not either.
assert.match((await sdk("packages/testing/src/live.ts", SDK)).join(" "), /ModelGateway/);
assert.match((await sdk("apps/example-marketing/app/probe.ts", SDK)).join(" "), /ModelGateway/);
assert.deepEqual(await sdk("packages/server/src/probe.ts", `import { x } from "@enidjs/server";\nexport const y = x;`), []);
ok("rule 14: only Enid's own wiring imports an internal subpath; the model-SDK rule still holds everywhere");

console.log(`\n${passed} checks passed`);
