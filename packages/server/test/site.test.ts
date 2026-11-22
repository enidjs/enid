/**
 * Resolving a path to a page in one version (BUILD_PLAN M1-6, A1.7).
 * Run: tsx test/site.test.ts
 */
import assert from "node:assert/strict";
import { normalizePath, resolveInVersion, resolvePublished, routeId } from "../src/index";
import { MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const store = new MemoryStore();
const v0 = store.bootstrap(P);
store.sets.set("cs", { id: "cs" } as never);
const v1 = await store.commit(P, v0, "cs", [
  { op: "createNode", nodeId: "home", type: "page", data: { title: "Home" } },
  { op: "createNode", nodeId: "route:/", type: "route", data: { page: "home" } },
  { op: "createNode", nodeId: "pricing", type: "page", data: { title: "Pricing" } },
  { op: "createNode", nodeId: "route:/pricing", type: "route", data: { page: "pricing" } },
  { op: "createNode", nodeId: "route:/broken", type: "route", data: { page: "missing" } },
  { op: "createNode", nodeId: "route:/theme", type: "route", data: { page: "theme" } },
  { op: "createNode", nodeId: "theme", type: "theme", data: {} },
  { op: "createNode", nodeId: "route:/odd", type: "route", data: { page: "home", extra: 1 } },
]);
store.envs.set(`${P}:production`, v1);

await test("paths normalize to route ids; anything that is not a valid node id is no route", () => {
  assert.equal(normalizePath("/"), "/");
  assert.equal(normalizePath("/pricing/"), "/pricing");
  assert.equal(normalizePath("/a/b"), "/a/b");
  for (const bad of ["pricing", "//evil", "/a//b", "/../x", "/a/./b", "/a b", "/a?b", "/" + "x".repeat(200)])
    assert.equal(normalizePath(bad), null, bad);
  assert.equal(routeId("/pricing"), "route:/pricing");
});

await test("a path resolves through its route node to its page, in the published version", async () => {
  const home = await resolvePublished(store, P, "production", "/");
  assert.deepEqual(home && { v: home.version, page: home.pageId, title: home.page.title }, { v: v1, page: "home", title: "Home" });
  assert.equal((await resolvePublished(store, P, "production", "/pricing/"))?.pageId, "pricing");
});

await test("missing routes, missing pages, non-page targets, and malformed routes resolve to nothing", async () => {
  for (const path of ["/nope", "/broken", "/theme", "/odd", "pricing"])
    assert.equal(await resolvePublished(store, P, "production", path), null, path);
});

await test("an earlier version is resolved as it was, and staging can differ from production", async () => {
  assert.equal(await resolveInVersion(store, P, v0, "/"), null);
  assert.equal(await resolvePublished(store, P, "staging", "/"), null);
});

console.log(`\n${passed} tests passed`);
