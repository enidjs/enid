/**
 * The dev AuthAdapter and step-up (BUILD_PLAN M1-8).
 * Run: tsx test/auth.test.ts
 */
import assert from "node:assert/strict";
import { decide, isSteppedUp, STEP_UP_WINDOW_MS, type Classification } from "@enidjs/core";
import { DEV_HOSTS_ENV, DEV_USER_COOKIE, devAuth, devHostAllowed, readCookie } from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const req = (cookie?: string) => new Request("http://localhost:3000/", cookie ? { headers: { cookie } } : {});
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

await test("the dev cookie signs in only on a request addressed to this machine", async () => {
  const as = async (headers: Record<string, string>, url = "http://localhost:3000/") =>
    (await auth.authenticate(new Request(url, { headers: { cookie: `${DEV_USER_COOKIE}=olive`, ...headers } })))?.actor.id ?? null;
  for (const host of [
    "localhost",
    "localhost:3000",
    "LOCALHOST:3000",
    "app.localhost:3000",
    "a.b.localhost",
    "127.0.0.1",
    "127.0.0.1:3000",
    "[::1]",
    "[::1]:3000",
  ])
    assert.equal(await as({ host }), "olive", host);
  for (const host of [
    "evil.example",
    "evil.example:3000",
    "192.168.1.20:3000",
    "0.0.0.0:3000",
    "127.0.0.2",
    "localhost.evil.example",
    "127.0.0.1.evil.example",
    "evillocalhost",
    ".localhost",
    "evil.example@localhost",
    "localhost@evil.example",
    "localhost, evil.example",
    "localhost:3000:80",
    "[::2]",
    "[::1].evil.example",
    "::1",
    "",
  ])
    assert.equal(await as({ host }), null, JSON.stringify(host));
  // A proxy's X-Forwarded-Host is one more address the request must pass, never a way round Host.
  assert.equal(await as({ host: "evil.example", "x-forwarded-host": "localhost:3000" }), null);
  assert.equal(await as({ host: "localhost:3000", "x-forwarded-host": "evil.example" }), null);
  assert.equal(await as({ host: "localhost:3000", "x-forwarded-host": "localhost:3000, evil.example" }), null);
  assert.equal(await as({ host: "localhost:3000", "x-forwarded-host": "localhost:3000" }), "olive");
  // With no Host (an in-process call), the request's own address; from a server, nobody.
  assert.equal(await as({}, "http://site.example/"), null);
  assert.equal(await as({ "x-forwarded-host": "localhost" }), null);
  assert.equal(await auth.authenticate({ headers: new Headers({ cookie: `${DEV_USER_COOKIE}=olive` }) }), null);
});

await test(`${DEV_HOSTS_ENV} names the other addresses that may, exactly`, async () => {
  const env = (hosts: string) => ({ [DEV_HOSTS_ENV]: hosts });
  const on = (host: string, hosts: string, forwarded?: string) =>
    devHostAllowed({ headers: new Headers({ host, ...(forwarded ? { "x-forwarded-host": forwarded } : {}) }) }, env(hosts));
  assert.equal(on("dev.example.com:3000", "192.168.1.20, Dev.Example.com"), true);
  assert.equal(on("192.168.1.20:3000", "192.168.1.20, dev.example.com"), true);
  assert.equal(on("localhost:3000", "dev.example.com"), true, "this machine still may");
  assert.equal(on("localhost:3000", "dev.example.com", "dev.example.com"), true, "a tunnel that rewrites Host");
  assert.equal(on("sub.dev.example.com", "dev.example.com"), false);
  assert.equal(on("dev.example.com", "dev.example.com", "evil.example"), false);
  assert.equal(on("evil.example", " , "), false);
  for (const bad of ["*", "*.example.com", "https://dev.example.com", "dev.example.com:3000", "dev.example.com/x"])
    assert.throws(() => on("localhost", bad), /ENID_DEV_HOSTS.*host names/s, bad);
  const saved = process.env;
  process.env = { ...saved, [DEV_HOSTS_ENV]: "*" };
  try {
    assert.throws(() => devAuth({ users: [] }), /ENID_DEV_HOSTS/, "a mistake is told at start");
  } finally {
    process.env = saved;
  }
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
