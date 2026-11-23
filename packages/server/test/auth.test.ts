/**
 * The dev AuthAdapter and step-up (BUILD_PLAN M1-8).
 * Run: tsx test/auth.test.ts
 */
import assert from "node:assert/strict";
import { decide, isSteppedUp, STEP_UP_WINDOW_MS, type Classification } from "@enidjs/core";
import { DEV_USER_COOKIE, devAuth, readCookie } from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const req = (cookie?: string) => new Request("https://site.example/", cookie ? { headers: { cookie } } : {});
const auth = devAuth({
  users: [
    { id: "olive", role: "owner", stepUp: true },
    { id: "ada", role: "admin" },
    { id: "eddie", role: "editor" },
    { id: "vic", role: "viewer" },
  ],
});

await test("devAuth refuses to run in production, and checks its users", () => {
  assert.throws(() => devAuth({ users: [], nodeEnv: "production" }), /refuses to run in production/);
  assert.throws(() => devAuth({ users: [{ id: "a b", role: "owner" }] }), /not a valid id/);
  assert.throws(
    () =>
      devAuth({
        users: [
          { id: "a", role: "owner" },
          { id: "a", role: "viewer" },
        ],
      }),
    /listed twice/,
  );
  assert.deepEqual(auth.userIds(), ["ada", "eddie", "olive", "vic"]);
});

await test("the signed-in user comes from the dev cookie; anything else is nobody", async () => {
  assert.deepEqual((await auth.authenticate(req(`theme=dark; ${DEV_USER_COOKIE}=eddie`)))?.actor, {
    type: "user",
    id: "eddie",
    role: "editor",
  });
  for (const c of [undefined, `${DEV_USER_COOKIE}=mallory`, `x${DEV_USER_COOKIE}=olive`, `${DEV_USER_COOKIE}=%E0%A4%A`, "enid_dev_user"]) {
    assert.equal(await auth.authenticate(req(c)), null, String(c));
  }
  assert.equal(readCookie(req("a=1; b = two%20words"), "b"), "two words");
});

await test("roles map to capabilities, and decide() still applies role rules and step-up", async () => {
  const content: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
  const security: Classification = { rung: 4, riskClass: "security", destructive: false, routing: false, touched: [] };
  const ctx = async (id: string) => {
    const c = await auth.policyContext("p", { type: "user", id }, content);
    assert.ok(c);
    return c;
  };
  assert.equal(decide({ ...(await ctx("vic")), capability: "pages.write" }).decision, "deny");
  assert.equal(decide({ ...(await ctx("eddie")), capability: "publish", classification: content }).decision, "allow");
  assert.equal(decide({ ...(await ctx("eddie")), capability: "policy.manage" }).reason, "capability_not_granted");
  assert.equal(decide({ ...(await ctx("ada")), capability: "publish", classification: security }).reason, "step_up_required");
  assert.equal(decide({ ...(await ctx("olive")), capability: "publish", classification: security }).decision, "allow");
  assert.equal(await auth.policyContext("p", { type: "agent", id: "olive" }, content), null, "only users come from devAuth");
  assert.equal(await auth.policyContext("p", { type: "user", id: "mallory" }, content), null);
});

await test("step-up means a sign-in within the last ten minutes", async () => {
  const now = new Date("2026-11-22T12:00:00Z");
  const at = (ms: number) => ({ actor: { type: "user" as const, id: "x" }, authenticatedAt: new Date(now.getTime() - ms).toISOString() });
  assert.equal(isSteppedUp(at(60_000), now), true);
  assert.equal(isSteppedUp(at(STEP_UP_WINDOW_MS + 1), now), false);
  assert.equal(isSteppedUp(at(-60_000), now), false, "a sign-in in the future does not count");
  assert.equal(isSteppedUp({ actor: { type: "user", id: "x" } }, now), false);
  assert.ok(isSteppedUp((await auth.authenticate(req(`${DEV_USER_COOKIE}=olive`))) ?? at(1e9)));
});

console.log(`\n${passed} tests passed`);
