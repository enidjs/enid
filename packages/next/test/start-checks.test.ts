/**
 * What createEnidApp refuses at start (production audit, December 2026):
 * - development mode is explicit (ENID_DEV=1, set by enid dev): without it, and outside production,
 *   a site with no storage or no auth never falls back to the dev store and devAuth, under which
 *   anyone may sign in as the owner with a cookie;
 * - in production, the site's public address (ENID_RESOURCE) must be given, never guessed.
 * Security-critical. Run: tsx test/start-checks.test.ts
 */
import assert from "node:assert/strict";
import { devModeOn, devStore } from "@enidjs/server";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const withEnv = async <T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> => {
  const saved = { ...process.env };
  for (const [k, v] of Object.entries(vars))
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  try {
    return await fn();
  } finally {
    process.env = saved;
  }
};
const someAuth = { authenticate: async () => null, policyContext: async () => null };

await test("development mode is ENID_DEV=1 and nothing else, and never in production", () => {
  assert.equal(devModeOn({ ENID_DEV: "1" }), true);
  assert.equal(devModeOn({ ENID_DEV: "1", NODE_ENV: "development" }), true);
  for (const env of [
    {},
    { NODE_ENV: "development" },
    { NODE_ENV: "test" },
    { NODE_ENV: "staging" },
    { ENID_DEV: "true" },
    { ENID_DEV: "yes" },
  ])
    assert.equal(devModeOn(env), false, JSON.stringify(env));
  assert.equal(devModeOn({ ENID_DEV: "1", NODE_ENV: "production" }), false);
});

await test("outside production and outside development mode, no quiet dev store or devAuth: a refusal that says what to do", async () => {
  for (const nodeEnv of [undefined, "development", "staging", "test"]) {
    await withEnv({ NODE_ENV: nodeEnv, ENID_DEV: undefined }, () => {
      assert.throws(() => createEnidApp({ projectId: "a" }), /has no storage and auth, and this is not development mode/);
      assert.throws(
        () => createEnidApp({ projectId: "a", storage: () => devStore() }),
        /has no auth, .*run the site with enid dev \(it sets ENID_DEV=1\)/,
      );
      assert.throws(() => createEnidApp({ projectId: "a", auth: someAuth }), /has no storage, and this is not development mode/);
      assert.ok(
        createEnidApp({ projectId: "a", storage: () => devStore(), auth: someAuth, inline: false }),
        "storage and auth given: no default to refuse",
      );
    });
  }
  // With ENID_DEV=1 the dev defaults are there: the owner cookie signs in, as before.
  await withEnv({ NODE_ENV: undefined, ENID_DEV: "1" }, async () => {
    const app = createEnidApp({ projectId: "dev", storage: await devStore(), inline: false });
    await app.ready;
    const r = await app.GET(new Request("http://localhost:3000/_enid/api/graph/nodes", { headers: { cookie: "enid_dev_user=owner" } }), {
      params: Promise.resolve({ path: ["api", "graph", "nodes"] }),
    });
    assert.equal(r.status, 200);
  });
});

await test("production: no public address is refused at start, with how to set it; next build is not refused", async () => {
  const base = { NODE_ENV: "production", ENID_TRUSTED_PROXIES: "1", ENID_RESOURCE: undefined, NEXT_PHASE: undefined, ENID_DEV: "1" };
  const opts = { projectId: "p", storage: () => devStore({ nodeEnv: "test" }), auth: someAuth, inline: false };
  await withEnv(base, () => assert.throws(() => createEnidApp(opts), /set ENID_RESOURCE \(or pass resource\) to its https origin/));
  await withEnv({ ...base, ENID_RESOURCE: "  " }, () => assert.throws(() => createEnidApp(opts), /ENID_RESOURCE/));
  await withEnv({ ...base, ENID_RESOURCE: "https://www.example.com" }, () => assert.ok(createEnidApp(opts)));
  await withEnv(base, () => assert.ok(createEnidApp({ ...opts, resource: "https://www.example.com" })));
  await withEnv({ ...base, NEXT_PHASE: "phase-production-build" }, () => assert.ok(createEnidApp(opts)));
});

console.log(`\n${passed} tests passed`);
