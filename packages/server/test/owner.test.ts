/**
 * The token-only owner sign-in (BUILD_PLAN M3-14): production with no browser sign-in. The owner
 * presents ENID_OWNER_SECRET and gets a short-lived owner token; nothing else signs in.
 * Run: tsx test/owner.test.ts
 */
import assert from "node:assert/strict";
import { freezeService, ownerSignIn, ownerTokenAuth, PolicyDeniedError, ROLE_CAPABILITIES, tokenScoped, tokenService } from "../src/index";
import type { Classification } from "@enidjs/core";
import { MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const SECRET = "owner-secret-for-tests-only-0123456789abcdef";

function world() {
  const store = new MemoryStore();
  store.bootstrap(P);
  const auth = ownerTokenAuth();
  const policy = tokenScoped(auth, store);
  const clock = { t: Date.parse("2026-11-24T12:00:00Z") };
  const tokens = tokenService({
    tokens: store,
    policy,
    control: store,
    audience: "https://site.example",
    audit: (e) => store.appendAudit(e),
  });
  const owner = ownerSignIn({ secret: SECRET, tokens, audit: (e) => store.appendAudit(e), now: () => clock.t });
  assert.ok(owner);
  return { store, auth, policy, tokens, owner, clock };
}
const ownerAudits = (store: MemoryStore) => store.audit.filter((e) => e.action === "owner.token");

await test("off without a secret; a short secret is refused at start, with how to make one", async () => {
  const { tokens, store } = world();
  assert.equal(ownerSignIn({ secret: undefined, tokens, audit: (e) => store.appendAudit(e) }), null);
  assert.equal(ownerSignIn({ secret: "", tokens, audit: (e) => store.appendAudit(e) }), null);
  assert.throws(
    () => ownerSignIn({ secret: "short", tokens, audit: (e) => store.appendAudit(e) }),
    /ENID_OWNER_SECRET is shorter than 32 characters\. Use openssl rand -base64 32\./,
  );
});

await test("the right secret mints an owner token with the scopes asked for; a wrong or missing one is 401 and says nothing more", async () => {
  const { owner, tokens, store } = world();
  const good = await owner.mint(P, SECRET, "203.0.113.1", { scopes: ["graph.read", "pages.write"], ttlSeconds: 600 });
  assert.equal(good.status, 201);
  // The same shape as POST /_enid/api/tokens: the token and its record.
  const { token, ...info } = good.body as { token: string; scopes: string[]; actor: { id: string } };
  assert.deepEqual(info.scopes, ["graph.read", "pages.write"]);
  assert.equal(info.actor.id, "owner");
  const verified = await tokens.verify(P, token);
  assert.equal(verified.ok, true);

  for (const presented of [null, "", "wrong", `${SECRET}x`, SECRET.slice(0, -1)]) {
    const bad = await owner.mint(P, presented, "203.0.113.2", { scopes: ["graph.read"] });
    assert.equal(bad.status, 401, String(presented));
    assert.deepEqual(bad.body, { error: "Send the owner secret in the X-Enid-Owner-Secret header (the site's ENID_OWNER_SECRET)." });
  }
  const audits = ownerAudits(store);
  assert.deepEqual(
    audits.map((e) => e.decision),
    ["allow", "deny", "deny", "deny", "deny", "deny"],
  );
  assert.ok(!JSON.stringify(store.audit).includes(SECRET), "the secret is never audited");
  assert.ok(!JSON.stringify(good.body).includes(SECRET), "nor returned");
});

await test("the 11th attempt in a minute from one address is 429 with Retry-After; another address is not limited", async () => {
  const { owner, clock, store } = world();
  for (let i = 0; i < 10; i++) assert.equal((await owner.mint(P, "wrong", "198.51.100.9", { scopes: ["graph.read"] })).status, 401);
  const limited = await owner.mint(P, SECRET, "198.51.100.9", { scopes: ["graph.read"] });
  assert.equal(limited.status, 429, "even the right secret waits once the limit is reached");
  assert.ok((limited.retryAfter ?? 0) >= 1);
  assert.equal((await owner.mint(P, SECRET, "198.51.100.10", { scopes: ["graph.read"] })).status, 201);
  // Each wrong secret has its row; the 429 has none (H2: a flood must not grow audit_log); the mint has its own.
  assert.deepEqual(
    ownerAudits(store).map((e) => [e.decision, e.reason]),
    [...Array.from({ length: 10 }, () => ["deny", "bad_secret"]), ["allow", "graph.read"]],
  );
  clock.t += 60_000;
  assert.equal((await owner.mint(P, SECRET, "198.51.100.9", { scopes: ["graph.read"] })).status, 201, "a new minute opens");
});

await test("a bad request is 400 with what to send, and audited too: every attempt with the right secret is", async () => {
  const { owner, store } = world();
  const bad = await owner.mint(P, SECRET, "203.0.113.3", { scopes: ["nope"] });
  assert.equal(bad.status, 400);
  assert.match((bad.body as { error: string }).error, /Send \{"scopes"/);
  const notJson = await owner.mint(P, SECRET, "203.0.113.3", null);
  assert.equal(notJson.status, 400);
  assert.match((notJson.body as { error: string }).error, /Send \{"scopes"/);
  assert.deepEqual(
    ownerAudits(store).map((e) => [e.decision, e.reason]),
    [
      ["deny", "bad_request"],
      ["deny", "bad_request"],
    ],
  );
});

await test("guessing from many addresses meets a site-wide ceiling of 30 a minute, so a spoofed address does not help", async () => {
  const { owner, clock } = world();
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) statuses.push((await owner.mint(P, "guess", `10.0.${i}.1`, { scopes: ["graph.read"] })).status);
  assert.deepEqual(statuses.slice(0, 30), Array(30).fill(401));
  assert.equal(statuses[30], 429, "the 31st attempt in a minute is refused, whatever address it claims");
  clock.t += 60_000;
  assert.equal((await owner.mint(P, SECRET, "10.0.99.1", { scopes: ["graph.read"] })).status, 201);
});

await test("no flood of wrong or refused attempts, from any number of addresses, stops the right secret", async () => {
  const { owner } = world();
  // Wrong secrets from a thousand made-up addresses in one minute: refused, 401 then 429.
  const statuses = new Set<number>();
  for (let i = 0; i < 1000; i++)
    statuses.add((await owner.mint(P, "guess", `10.${i >> 8}.${i & 255}.7`, { scopes: ["graph.read"] })).status);
  assert.deepEqual([...statuses].sort(), [401, 429]);
  // One address hammering past its own limit, with the right secret: refused for itself, counted nowhere else.
  for (let i = 0; i < 100; i++) await owner.mint(P, SECRET, "192.0.2.66", { scopes: ["graph.read"] });
  // The same minute: the real owner, from its own address, still mints (enid deploy, the control plane).
  const real = await owner.mint(P, SECRET, "198.51.100.200", { scopes: ["graph.read"] });
  assert.equal(real.status, 201);
});

await test("a flood writes at most 11 audit rows a minute, however many requests: ten refusals, then one count", async () => {
  const { owner, clock, store } = world();
  const start = clock.t;
  const MINUTES = 5;
  for (let m = 0; m < MINUTES; m++) {
    // 500 wrong secrets from 500 addresses (30 are 401, the rest 429), and one address past its own limit.
    for (let i = 0; i < 500; i++) await owner.mint(P, "guess", `10.${m}.${i >> 8}.${i & 255}`, { scopes: ["graph.read"] });
    for (let i = 0; i < 100; i++) await owner.mint(P, "guess", "192.0.2.66", { scopes: ["graph.read"] });
    const rows = ownerAudits(store).filter((e) => Date.parse(e.at) >= clock.t && Date.parse(e.at) < clock.t + 60_000);
    assert.ok(rows.length <= 11, `minute ${m}: ${rows.length} rows for 600 refused attempts`);
    assert.equal(rows.filter((e) => e.reason === "bad_secret").length, 10, "the first ten wrong secrets, each with its row");
    assert.equal(rows[m === 0 ? 0 : 1]?.reason, "bad_secret", "the minute's first refusal is audited");
    clock.t += 60_000;
  }
  // The next minute, the real owner: the last flood minute's count, then the mint, both audited.
  assert.equal((await owner.mint(P, SECRET, "198.51.100.200", { scopes: ["graph.read"] })).status, 201);
  const audits = ownerAudits(store);
  assert.equal(audits.length, MINUTES * 10 + MINUTES + 1, "10 rows and one count a minute, then the mint");
  assert.ok(!audits.some((e) => e.reason === "rate_limited"), "no rate-limited attempt has a row of its own");
  const counts = audits.filter((e) => e.reason?.startsWith("refusals_not_audited"));
  assert.deepEqual(
    counts.map((e) => e.reason),
    Array.from({ length: MINUTES }, (_, m) => `refusals_not_audited 590 since ${new Date(start + m * 60_000).toISOString()}`),
    "each minute's unaudited refusals are counted exactly, in one row",
  );
  assert.ok(counts.every((e) => e.decision === "deny" && e.actor.id === "anonymous"));
  assert.deepEqual([audits.at(-1)?.decision, audits.at(-1)?.actor.id], ["allow", "owner"]);
});

await test("N1: a flooded minute's count is written when the minute ends, with no request after it", async () => {
  const { store, tokens, clock } = world();
  const timers: (() => void)[] = [];
  const owner = ownerSignIn({
    secret: SECRET,
    tokens,
    audit: (e) => store.appendAudit(e),
    now: () => clock.t,
    schedule: (fn) => void timers.push(fn),
  });
  assert.ok(owner);
  const start = clock.t;
  for (let i = 0; i < 200; i++) await owner.mint(P, "guess", `10.9.${i >> 8}.${i & 255}`, { scopes: ["graph.read"] });
  assert.equal(ownerAudits(store).length, 10);
  assert.equal(timers.length, 1);
  clock.t += 60_000;
  timers[0]?.();
  await new Promise((r) => setTimeout(r, 0));
  const rows = ownerAudits(store);
  assert.equal(rows.length, 11);
  assert.equal(rows.at(-1)?.reason, `refusals_not_audited 190 since ${new Date(start).toISOString()}`);
  // The next attempt does not write it again.
  await owner.mint(P, SECRET, "198.51.100.200", { scopes: ["graph.read"] });
  assert.deepEqual(
    ownerAudits(store)
      .slice(11)
      .map((e) => e.decision),
    ["allow"],
  );
});

await test("N1: when the summary row cannot be written, the next attempt still gets its own answer, and the failure is logged", async () => {
  const { store, tokens, clock } = world();
  let failing = false;
  const owner = ownerSignIn({
    secret: SECRET,
    tokens,
    audit: async (e) => {
      if (failing && e.reason?.startsWith("refusals_not_audited")) throw new Error("audit store down");
      await store.appendAudit(e);
    },
    now: () => clock.t,
    schedule: () => undefined, // no timer: the next attempt writes the summary
  });
  assert.ok(owner);
  for (let i = 0; i < 20; i++) await owner.mint(P, "guess", `10.8.0.${i}`, { scopes: ["graph.read"] });
  clock.t += 60_000;
  failing = true;
  const logged: string[] = [];
  const original = console.error;
  console.error = (m: string) => void logged.push(m);
  try {
    assert.equal((await owner.mint(P, SECRET, "198.51.100.201", { scopes: ["graph.read"] })).status, 201);
  } finally {
    console.error = original;
  }
  assert.deepEqual(logged, ["enid: could not audit 10 refusals: audit store down"]);
  assert.equal(ownerAudits(store).at(-1)?.decision, "allow", "the sign-in itself is still audited");
});

await test("the right secret has a ceiling of its own: 30 mints a minute across all addresses", async () => {
  const { owner, clock } = world();
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) statuses.push((await owner.mint(P, SECRET, `10.1.${i}.1`, { scopes: ["graph.read"] })).status);
  assert.deepEqual(statuses.slice(0, 30), Array(30).fill(201));
  assert.equal(statuses[30], 429);
  clock.t += 60_000;
  assert.equal((await owner.mint(P, SECRET, "10.1.99.1", { scopes: ["graph.read"] })).status, 201);
});

await test("a browser never signs in; only the owner principal gets the owner's grants; a token is never a recent sign-in", async () => {
  const { auth, policy, owner, store } = world();
  const request = { headers: new Headers({ cookie: "enid_dev_user=owner", authorization: "Bearer x" }) };
  assert.equal(await auth.authenticate(request as never), null);
  const c: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
  const ctx = await auth.policyContext(P, { type: "user", id: "owner" }, c);
  assert.deepEqual(ctx?.granted, [...ROLE_CAPABILITIES.owner]);
  assert.equal(ctx?.actor.role, "owner");
  for (const other of [
    { type: "user" as const, id: "admin" },
    { type: "agent" as const, id: "owner" },
    { type: "external-agent" as const, id: "anonymous" },
  ])
    assert.equal(await auth.policyContext(P, other, c), null, `${other.type}:${other.id}`);

  const minted = await owner.mint(P, SECRET, "203.0.113.4", { scopes: ["policy.manage"] });
  const info = minted.body as { id: string };
  const freeze = freezeService({ control: store, policy, audit: (e) => store.appendAudit(e) });
  const asToken = { type: "user" as const, id: "owner", token: info.id };
  await freeze.set(P, true, asToken);
  await assert.rejects(freeze.set(P, false, asToken), (e: Error) => e instanceof PolicyDeniedError && e.reason === "step_up_required");
});

console.log(`\n${passed} tests passed`);
