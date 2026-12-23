/**
 * SQL cannot import the constants file, so this checks that migrations use the same names.
 * Run: node test/constants-match.test.mjs
 */
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";

const constants = readFileSync(new URL("../../core/src/constants.ts", import.meta.url), "utf8");
const name = (key) => {
  const m = constants.match(new RegExp(`${key}:\\s*"([^"]+)"`));
  assert.ok(m, `constants.ts must define NAMES.${key}`);
  return m[1];
};
const dir = new URL("../migrations/", import.meta.url);
const sql = readdirSync(dir)
  .filter((f) => f.endsWith(".sql"))
  .map((f) => readFileSync(new URL(f, dir), "utf8"))
  .join("\n");

let passed = 0;
const ok = (n) => (passed++, console.log(`ok  ${n}`));

assert.ok(sql.includes(`create schema if not exists ${name("dbSchema")};`));
ok("migrations create the schema named in constants.ts");
assert.ok(sql.includes(`rolname = '${name("dbAppRole")}'`) && sql.includes(`to ${name("dbAppRole")}`));
ok("migrations grant to the application role named in constants.ts");
assert.ok(sql.includes(`current_setting('${name("dbTenantSetting")}'`));
ok("row-level security reads the tenant setting named in constants.ts");

const contracts = readFileSync(new URL("../../core/src/contracts.ts", import.meta.url), "utf8");
const capabilities = [...(/export const CAPABILITIES = \[([^\]]*)\]/.exec(contracts)?.[1] ?? "").matchAll(/"([a-z.]+)"/g)].map((m) => m[1]);
assert.ok(capabilities.length > 0, "contracts.ts must define CAPABILITIES");
// The latest definition wins: a later migration may replace the check (0004 added records.create).
const scopeChecks = [...sql.matchAll(/scopes <@ array\[([^\]]*)\]/g)];
const tokenScopes = [...(scopeChecks.at(-1)?.[1] ?? "").matchAll(/'([a-z.]+)'/g)].map((m) => m[1]);
assert.deepEqual(tokenScopes, capabilities, "operator_tokens.scopes must allow exactly contracts.ts CAPABILITIES, in order");
ok("operator token scopes in SQL match CAPABILITIES in contracts.ts");

const connectable = [...(/export const CONNECTION_CAPABILITIES = \[([^\]]*)\]/.exec(contracts)?.[1] ?? "").matchAll(/"([a-z.]+)"/g)].map(
  (m) => m[1],
);
const sqlConnectable = [
  ...([...sql.matchAll(/function enid\.connection_capabilities\(\)[^$]*\$\$\s*select array\[([^\]]*)\]/g)].at(-1)?.[1] ?? "").matchAll(
    /'([a-z.]+)'/g,
  ),
].map((m) => m[1]);
assert.ok(connectable.length > 0, "contracts.ts must define CONNECTION_CAPABILITIES");
assert.deepEqual(
  sqlConnectable,
  connectable,
  "enid.connection_capabilities() must be exactly contracts.ts CONNECTION_CAPABILITIES, in order",
);
ok("what a connected agent may hold in SQL matches CONNECTION_CAPABILITIES in contracts.ts");

const nodeTypes = [...(/export const NodeType = z\.enum\(\[([^\]]*)\]/.exec(contracts)?.[1] ?? "").matchAll(/"([a-z]+)"/g)].map(
  (m) => m[1],
);
assert.ok(nodeTypes.length > 0, "contracts.ts must define NodeType");
// The latest definition wins, as for scopes: a later migration may replace the check (0012 added testimonial).
const typeChecks = [...sql.matchAll(/check \(type in \(([^)]*)\)\)/g)];
const sqlTypes = [...(typeChecks.at(-1)?.[1] ?? "").matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
assert.deepEqual(sqlTypes, nodeTypes, "node_revs.type must allow exactly contracts.ts NodeType, in order");
ok("node types in SQL match NodeType in contracts.ts");

const packagesDir = new URL("../../", import.meta.url);
for (const dirent of readdirSync(packagesDir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
  const manifest = JSON.parse(readFileSync(new URL(`${dirent.name}/package.json`, packagesDir), "utf8"));
  const expected = dirent.name.startsWith("create-") ? name("createApp") : `${name("packageScope")}/${dirent.name}`;
  assert.equal(manifest.name, expected, `packages/${dirent.name}/package.json: rename the package to "${expected}" to match constants.ts`);
}
ok("every package name matches the scope in constants.ts");

console.log(`\n${passed} checks passed`);
