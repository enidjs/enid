/**
 * The constants file is the only place a name is defined. These checks catch drift.
 * Run: npx tsx src/constants.test.ts
 */
import assert from "node:assert/strict";
import { NAMES, pkg, route } from "./constants";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

test("package helper uses the scope", () => assert.equal(pkg("core"), `${NAMES.packageScope}/core`));
test("route helper uses the prefix and strips leading slashes", () => {
  assert.equal(route("tick"), `${NAMES.routePrefix}/tick`);
  assert.equal(route("/mcp/public"), `${NAMES.routePrefix}/mcp/public`);
});
test("route prefix is a single path segment that starts with an underscore", () => {
  assert.match(NAMES.routePrefix, /^\/_[a-z0-9-]+$/);
});
test("tenant setting lives in the framework's namespace", () => {
  assert.ok(NAMES.dbTenantSetting.startsWith(`${NAMES.dbSchema}.`));
});

console.log(`\n${passed} tests passed`);
