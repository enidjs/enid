/**
 * The owner signs in through the service that hosts the site (T-65): only the owner secret makes a
 * way in, it works once and for a minute, it signs in the owner and nobody else, and the hosting
 * service's word alone is never a passkey: no step-up, no new passkey, no recovery codes.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/host.test.ts
 */
import assert from "node:assert/strict";
import { decide, type Classification } from "@enidjs/core";
import { LIFETIMES } from "@enidjs/identity";
import { addPasskey, Browser, enrollOwner, linkToken, ORIGIN, SECRET, signIn, site, type Site } from "./harness";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const MIN = 60_000;
const HOUR = 60 * MIN;
const HOST = { name: "Example Hosting", url: "https://hosting.example/open/my-site" };
const SECURITY: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };
const CONTENT: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const hosted = (over = {}) => site({ host: HOST, ...over });
const secret = { "x-enid-owner-secret": SECRET };

/** What the hosting service's server gets back. */
async function wayIn(s: Site, body: Record<string, unknown> = { passkey: false }) {
  const r = await new Browser(s, "198.51.100.9").post("owner/sign-in", body, secret);
  assert.equal(r.status, 201, await r.clone().text());
  const { url, expiresAt } = (await r.json()) as { url: string; expiresAt: string };
  return { url, expiresAt, token: url.split("#t=")[1] as string };
}
/** The owner's browser arriving with it. */
async function arrive(s: Site, body: Record<string, unknown> = { passkey: false }, b = new Browser(s)) {
  const { token } = await wayIn(s, body);
  const r = await b.post("host/verify", { token, next: "/_enid/edit" });
  assert.equal(r.status, 200, await r.clone().text());
  return b;
}
type Me = { account: { id: string; kind: string; role: string }; steppedUp: boolean; passkeys: unknown[] };
const me = async (b: Browser) => (await (await b.get("me")).json()) as Me;
const may = async (s: Site, b: Browser, capability: "publish" | "policy.manage", what: Classification) => {
  const session = await s.auth.adapter.authenticate(b.asRequest());
  assert.ok(session);
  const ctx = await s.auth.adapter.policyContext(
    "site",
    { type: "user", id: session.actor.id, session: session.sessionId as string },
    what,
  );
  return decide({ ...(ctx as NonNullable<typeof ctx>), capability, classification: what }).decision;
};

await test("the owner arrives signed in, with no passkey here, and may do ordinary work", async () => {
  const s = hosted();
  const { url, expiresAt } = await wayIn(s, { passkey: false, next: "/_enid/edit?page=1" });
  assert.match(url, /^https:\/\/site\.example\/_enid\/sign-in\/host\?next=%2F_enid%2Fedit%3Fpage%3D1#t=enid_e_[A-Za-z0-9_-]{43}$/);
  assert.equal(Date.parse(expiresAt) - (await s.store.now()).getTime(), LIFETIMES.hostLinkMs);
  const b = await arrive(s);
  const who = await me(b);
  assert.deepEqual([who.account.kind, who.account.role, who.steppedUp, who.passkeys.length], ["staff", "owner", false, 0]);
  assert.equal(await may(s, b, "publish", CONTENT), "allow");
  assert.deepEqual(
    s.audit.filter((e) => e.decision === "allow").map((e) => [e.action, e.reason]),
    [
      ["auth.host_sign_in", "link"],
      ["auth.host_sign_in", "link"],
      ["auth.sign_in", "host"],
    ],
  );
  assert.ok(!JSON.stringify(s.audit).includes("enid_e_") && !JSON.stringify(s.audit).includes(SECRET), "no secret is audited");
});

await test("the hosting service's word is not a passkey: no step-up, no security change, no first passkey, no recovery codes", async () => {
  const s = hosted();
  const b = await arrive(s);
  const session = await s.auth.adapter.authenticate(b.asRequest());
  assert.equal(session?.authenticatedAt, undefined);
  assert.equal(await may(s, b, "policy.manage", SECURITY), "deny");
  const add = await addPasskey(s, b);
  assert.equal(add.status, 403);
  assert.equal(((await add.json()) as { reason: string }).reason, "step_up_required");
  assert.equal((await b.post("recovery/regenerate")).status === 200, false);
  assert.equal((await b.post("invite", { email: "new@example.com", role: "owner" })).status === 201, false);
  assert.equal(s.mail.length, 0);
});

await test("after a passkey ceremony there it is a recent sign-in, for ten minutes", async () => {
  const s = hosted();
  const b = await arrive(s, { passkey: true });
  assert.equal((await me(b)).steppedUp, true);
  assert.equal(await may(s, b, "policy.manage", SECURITY), "allow");
  assert.equal((await addPasskey(s, b)).status, 201);
  s.advance(10 * MIN + 1000);
  assert.equal((await me(b)).steppedUp, false);
  assert.equal(await may(s, b, "policy.manage", SECURITY), "deny");
  // Opening the site again without a ceremony does not bring it back.
  await arrive(s, { passkey: false }, b);
  assert.equal((await me(b)).steppedUp, false);
});

await test("a server asks with the secret alone, as the owner's invite does: no browser, no cookie, no Origin", async () => {
  const s = hosted();
  const ask = (headers: Record<string, string>) =>
    s.auth.handle(
      new Request(`${ORIGIN}/_enid/auth/owner/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ passkey: false }),
      }),
      { address: "198.51.100.9" },
    );
  assert.equal((await ask(secret))?.status, 201);
  assert.equal((await ask({}))?.status, 401);
  assert.equal((await ask({ ...secret, origin: "https://evil.example" }))?.status, 403);
});

await test("a way in works once, for a minute, and only at its own door", async () => {
  const s = hosted();
  const { token } = await wayIn(s);
  for (const [path, body] of [
    ["email/verify", { token }],
    ["enroll/options", { token }],
  ] as const)
    assert.equal((await new Browser(s).post(path, body)).status, 400, `${path} does not take it`);
  const both = await Promise.all([new Browser(s), new Browser(s)].map((b) => b.post("host/verify", { token })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400], "of two at once, one gets in");
  const late = await wayIn(s);
  s.advance(LIFETIMES.hostLinkMs + 1);
  const expired = await new Browser(s).post("host/verify", { token: late.token });
  assert.equal(expired.status, 400);
  assert.match(((await expired.json()) as { error: string }).error, /Go back to Example Hosting/);
  // Nor does any other link open this door.
  const invite = await new Browser(s).post("owner/invite", undefined, secret);
  const enroll = ((await invite.json()) as { url: string }).url.split("#t=")[1];
  assert.equal((await new Browser(s).post("host/verify", { token: enroll })).status, 400);
  await new Browser(s).post("email/start", { email: "vic@example.com" });
  await s.settle();
  assert.equal((await new Browser(s).post("host/verify", { token: linkToken(s) })).status, 400);
});

await test("only the owner secret makes one, with a strict body, and floods write a bounded audit", async () => {
  const s = hosted();
  assert.equal((await new Browser(s, "a").post("owner/sign-in", { passkey: true })).status, 401);
  assert.equal((await new Browser(s, "a").post("owner/sign-in", { passkey: true }, { "x-enid-owner-secret": "x".repeat(40) })).status, 401);
  // A signed-in owner's browser cannot make one either.
  assert.equal((await (await arrive(s)).post("owner/sign-in", { passkey: true })).status, 401);
  for (const body of [{}, { passkey: "true" }, { passkey: true, role: "owner" }, { passkey: true, accountId: "x" }, []])
    assert.equal((await new Browser(s, "b").post("owner/sign-in", body, secret)).status, 400, JSON.stringify(body));
  const before = s.audit.length;
  for (let i = 0; i < 200; i++)
    await new Browser(s, `flood-${i}`).post("owner/sign-in", { passkey: true }, { "x-enid-owner-secret": "x".repeat(40) });
  assert.ok(s.audit.length - before <= 11, `${s.audit.length - before} rows`);
  assert.equal((await new Browser(s, "real").post("owner/sign-in", { passkey: false }, secret)).status, 201, "the real one still works");
});

await test("a post from another site is refused, and next stays on this site", async () => {
  const s = hosted();
  const { token } = await wayIn(s);
  const b = new Browser(s);
  assert.equal((await b.post("host/verify", { token }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" })).status, 403);
  for (const next of ["https://evil.example", "//evil.example", "/\\evil.example"]) {
    const made = await wayIn(s, { passkey: false, next });
    assert.ok(made.url.startsWith(`${ORIGIN}/_enid/sign-in/host?next=%2F#t=`), made.url);
    const r = await new Browser(s).post("host/verify", { token: made.token, next });
    assert.equal(((await r.json()) as { next: string }).next, "/");
  }
});

await test("it is always the same owner: one made on the first visit, or the one who already has a passkey here", async () => {
  const s = hosted();
  const ids = await Promise.all([arrive(s), arrive(s), arrive(s)].map(async (b) => (await me(await b)).account.id));
  assert.equal(new Set(ids).size, 1, "three first visits at once make one account");
  assert.equal(await s.store.countRole("owner"), 1);

  const old = hosted();
  const { passkey } = await enrollOwner(old);
  const before = await old.store.listOwnersBySecret();
  const b = await arrive(old);
  assert.equal((await me(b)).account.id, before[0]?.id, "an owner from before keeps their account");
  assert.equal((await signIn(old, new Browser(old), passkey)).status, 200, "and their passkey");
  assert.equal((await addPasskey(old, b)).status, 403, "which this session cannot add to");
});

await test("an owner who was invited by email, an admin, and a visitor are never who it signs in", async () => {
  const s = hosted();
  const invited = await s.store.createAccount({ kind: "staff", role: "owner", email: "partner@example.com", displayName: "" });
  const admin = await s.store.createAccount({ kind: "staff", role: "admin", email: null, displayName: "" });
  const visitor = await s.store.createAccount({ kind: "visitor", role: null, email: "vic@example.com", displayName: "" });
  const who = (await me(await arrive(s))).account;
  assert.ok(![invited.id, admin.id, visitor.id].includes(who.id));
  assert.equal(who.role, "owner");
});

await test("an account turned off meanwhile does not get in", async () => {
  const s = hosted();
  const b = await arrive(s);
  const { token } = await wayIn(s);
  await s.store.disableAccount((await me(b)).account.id);
  assert.equal((await new Browser(s).post("host/verify", { token })).status, 400);
  const again = await new Browser(s).post("owner/sign-in", { passkey: true }, secret);
  assert.equal(again.status, 403);
  assert.equal(((await again.json()) as { reason: string }).reason, "disabled");
});

await test("the session ends after twelve hours, and signing out ends it at once", async () => {
  const s = hosted();
  const b = await arrive(s);
  for (let h = 0; h < 11; h++) {
    s.advance(HOUR);
    assert.equal((await b.get("me")).status, 200);
  }
  s.advance(HOUR + 1000);
  assert.equal((await b.get("me")).status, 401);
  const c = await arrive(s);
  assert.equal((await c.post("sign-out")).status, 200);
  assert.equal((await c.get("me")).status, 401);
});

await test("a site with no hosting service has none of it", async () => {
  const s = site();
  assert.equal((await new Browser(s).post("owner/sign-in", { passkey: true }, secret)).status, 404);
  assert.equal((await new Browser(s).post("host/verify", { token: `enid_e_${"a".repeat(43)}` })).status, 404);
  const page = await s.auth.handle(new Request(`${ORIGIN}/_enid/sign-in/host`), { address: "x" });
  assert.equal(page?.status ?? 404, 404);
});

await test("the hosting service's name and address are checked when the app starts", async () => {
  for (const url of [
    "http://hosting.example/open",
    "https://hosting.example/open?x=1",
    "https://hosting.example/open#x",
    "https://hosting.example/open?",
    "https://user:pass@hosting.example/open",
    "javascript:alert(1)",
    "/open",
    "",
  ])
    assert.throws(() => hosted({ host: { name: "Example", url } }), /https with no query or fragment/, url);
  for (const name of ["", "  ", "\u0007"]) assert.throws(() => hosted({ host: { ...HOST, name } }), /plain text/, JSON.stringify(name));
  assert.throws(() => hosted({ ownerSecret: undefined }), /ENID_OWNER_SECRET/);
});

console.log(`\n${passed} tests passed`);
