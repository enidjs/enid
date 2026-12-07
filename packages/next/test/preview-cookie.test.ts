/**
 * The preview cookie and the check on every preview render (third audit, N2): Next's draft-mode
 * bypass cookie is the same on every site of one build, so a preview needs a cookie this site
 * sealed for this previewer, and the previewer allowed now. Security-critical.
 * Run: tsx test/preview-cookie.test.ts
 */
import assert from "node:assert/strict";
import { devStore, ROLE_CAPABILITIES } from "@enidjs/server";
import { type ActorRef, type AuthAdapter, type PolicyContextProvider, type Role } from "@enidjs/core";
import { createEnidApp } from "../src/app";
import { previewCookies } from "../src/preview-cookie";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

// Test-only secrets, not real ones.
const SECRET = "preview-secret-for-tests-only-0123456789abcdef";
const OTHER_SECRET = "another-sites-secret-for-tests-only-0123456789";

await test("a sealed cookie opens only with this site's key and project, unchanged, and before it expires", async () => {
  let t = Date.parse("2026-12-07T12:00:00Z");
  const now = () => t;
  const mine = previewCookies({ projectId: "pv", secret: SECRET, now });
  const binding = { kind: "session" as const, actor: { type: "user" as const, id: "editor", session: "s1" } };
  const cookie = await mine.seal("v-draft", binding);
  assert.deepEqual(await mine.open(cookie), { version: "v-draft", binding, expiresAt: t + mine.ttlMs });
  assert.ok(!cookie.includes(SECRET), "the secret is not in the cookie");

  // Another site: another key, or the same secret on another project. Neither opens it.
  assert.equal(await previewCookies({ projectId: "pv", secret: OTHER_SECRET, now }).open(cookie), null, "another site's key");
  assert.equal(await previewCookies({ projectId: "other", secret: SECRET, now }).open(cookie), null, "another project");
  assert.equal(await previewCookies({ projectId: "pv", now }).open(cookie), null, "this process's random key, not this secret");
  // Another site's cookie here.
  const theirs = await previewCookies({ projectId: "pv", secret: OTHER_SECRET, now }).seal("v-draft", binding);
  assert.equal(await mine.open(theirs), null);

  // Forged: the old plain version id, a changed version, a changed binding, a changed MAC, junk.
  const [payload, mac] = cookie.split(".") as [string, string];
  const json = JSON.parse(Buffer.from(payload, "base64url").toString());
  const reseal = (claim: unknown) => `${Buffer.from(JSON.stringify(claim)).toString("base64url")}.${mac}`;
  for (const forged of [
    "v-draft",
    reseal({ ...json, v: "v-old" }),
    reseal({ ...json, b: { kind: "host" } }),
    reseal({ ...json, e: json.e + 1 }),
    `${payload}.${mac.slice(0, -2)}AA`,
    `${payload}.`,
    `${payload}.${mac}.x`,
    `.${mac}`,
    "",
    "x".repeat(5000),
  ])
    assert.equal(await mine.open(forged), null, forged.slice(0, 60));

  // Replayed after it expires.
  t += mine.ttlMs;
  assert.equal(await mine.open(cookie), null, "expired");
});

await test("what may be sealed is strict: a version id and a known previewer, never the system", async () => {
  const mine = previewCookies({ projectId: "pv", secret: SECRET });
  await assert.rejects(mine.seal("", { kind: "host" }));
  await assert.rejects(mine.seal("v", { kind: "session", actor: { type: "system", id: "enid.setup" } } as never));
  await assert.rejects(mine.seal("v", { kind: "token", actor: { type: "user", id: "a" } } as never), "a token binding names its token");
  assert.throws(() => previewCookies({ projectId: "pv", secret: "short" }), /shorter than 32 characters/);
});

/* ---------- the check on every preview render, through createEnidApp ---------- */

/** An AuthAdapter with sessions, like Enid Auth: a session id in a cookie, live until revoked; roles changeable. */
function sessions() {
  const live = new Map<string, string>(); // session id -> user id
  const roles = new Map<string, Role>([
    ["ed", "editor"],
    ["olive", "owner"],
    ["vic", "viewer"],
  ]);
  const auth: AuthAdapter & PolicyContextProvider = {
    async authenticate(request) {
      const m = /(?:^|;\s*)sid=([A-Za-z0-9-]+)/.exec(request.headers.get("cookie") ?? "");
      const user = m?.[1] ? live.get(m[1]) : undefined;
      const role = user ? roles.get(user) : undefined;
      return user && role && m?.[1] ? { actor: { type: "user", id: user, role }, sessionId: m[1] } : null;
    },
    async policyContext(_p: string, actor: ActorRef) {
      // Session-aware, as Enid Auth's is: a named session must still be live and the user's.
      if (actor.session !== undefined && live.get(actor.session) !== actor.id) return null;
      const role = actor.type === "user" ? roles.get(actor.id) : undefined;
      return role ? { actor: { type: "user", id: actor.id, role }, granted: [...ROLE_CAPABILITIES[role]], stepUp: false } : null;
    },
  };
  return { auth, live, roles };
}

async function app(secret: string | undefined, auth: AuthAdapter & PolicyContextProvider) {
  if (secret === undefined) delete process.env.ENID_PREVIEW_SECRET;
  else process.env.ENID_PREVIEW_SECRET = secret;
  const site = createEnidApp({ projectId: "pv", storage: await devStore(), auth, inline: false });
  await site.ready;
  return site;
}
const req = (cookie: string) => new Request("http://localhost:3000/", { headers: cookie ? { cookie } : {} });
const session = (id: string, user: string) => ({ kind: "session" as const, actor: { type: "user" as const, id: user, session: id } });

await test("a session's preview shows only to that same session, while decide() still allows pages.write", async () => {
  const { auth, live, roles } = sessions();
  const site = await app(SECRET, auth);
  live.set("s1", "ed");
  live.set("s2", "ed");
  live.set("s3", "olive");
  const seal = previewCookies({ projectId: "pv", secret: SECRET });
  const cookie = await seal.seal("v-draft", session("s1", "ed"));
  const shown = (sid: string | null, value: string | undefined = cookie, draft = true) =>
    site.previewFor(req(sid ? `sid=${sid}` : ""), value, draft);

  assert.deepEqual(await shown("s1"), { version: "v-draft", stale: false }, "the session that opened it");
  assert.deepEqual(await shown(null), { version: null, stale: true }, "copied to a browser with no session");
  assert.deepEqual(await shown("s2"), { version: null, stale: true }, "another session of the same person");
  assert.deepEqual(await shown("s3"), { version: null, stale: true }, "an owner's session: not the one it was opened for");
  assert.deepEqual(await shown("s1", cookie, false), { version: null, stale: true }, "draft mode off");
  assert.deepEqual(
    await site.previewFor(req("sid=s1"), undefined, true),
    { version: null, stale: false },
    "no preview cookie: nothing to clear",
  );

  // Forged with the session it names, or from another site on the same build (the shared bypass cookie).
  assert.deepEqual(await shown("s1", "v-draft"), { version: null, stale: true }, "a plain version id");
  const elsewhere = await previewCookies({ projectId: "pv", secret: OTHER_SECRET }).seal("v-draft", session("s1", "ed"));
  assert.deepEqual(await shown("s1", elsewhere), { version: null, stale: true }, "another site's cookie");

  // No longer allowed: the role is now a viewer's (no pages.write), then back.
  roles.set("ed", "viewer");
  assert.deepEqual(await shown("s1"), { version: null, stale: true }, "demoted to viewer");
  roles.set("ed", "editor");
  assert.equal((await shown("s1")).version, "v-draft");

  // Revoked: the session ends (signed out, or signed out everywhere).
  live.delete("s1");
  assert.deepEqual(await shown("s1"), { version: null, stale: true }, "the session was revoked");
});

await test("an operator token's preview lasts while the token is valid and allowed; the cookie alone carries it", async () => {
  const { auth, live } = sessions();
  const site = await app(SECRET, auth);
  live.set("s1", "ed");
  const seal = previewCookies({ projectId: "pv", secret: SECRET });
  // A token the store never issued: the policy finds no such token, so nothing is shown.
  const cookie = await seal.seal("v-draft", { kind: "token", actor: { type: "user", id: "ed", token: "tok-unknown" } });
  assert.deepEqual(await site.previewFor(req(""), cookie, true), { version: null, stale: true });
  assert.deepEqual(
    await site.previewFor(req("sid=s1"), cookie, true),
    { version: null, stale: true },
    "a session does not stand in for the token",
  );
});

await test("without a preview secret, a random key for this process: a cookie sealed with any chosen secret never opens", async () => {
  const { auth, live } = sessions();
  live.set("s1", "ed");
  const site = await app(undefined, auth);
  const chosen = await previewCookies({ projectId: "pv", secret: SECRET }).seal("v-draft", session("s1", "ed"));
  assert.deepEqual(await site.previewFor(req("sid=s1"), chosen, true), { version: null, stale: true });
  // The key is one per process and project, so a page's bundle opens what the preview route's bundle sealed.
  const a = previewCookies({ projectId: "pv" });
  const b = previewCookies({ projectId: "pv" });
  assert.equal((await b.open(await a.seal("v-draft", { kind: "host" })))?.version, "v-draft", "the same key across bundles");
  assert.equal(await previewCookies({ projectId: "other" }).open(await a.seal("v-draft", { kind: "host" })), null, "not another project's");
});

await test("no other credential stands in for the preview secret: a cookie sealed under the owner or tick secret never opens", async () => {
  // A previewer can read their own cookie; a key derived from the owner secret would let them guess it offline.
  const { auth, live } = sessions();
  live.set("s1", "ed");
  process.env.ENID_OWNER_SECRET = SECRET;
  process.env.ENID_TICK_SECRET = OTHER_SECRET;
  try {
    const site = await app(undefined, auth);
    for (const secret of [SECRET, OTHER_SECRET]) {
      const cookie = await previewCookies({ projectId: "pv", secret }).seal("v-draft", session("s1", "ed"));
      assert.deepEqual(await site.previewFor(req("sid=s1"), cookie, true), { version: null, stale: true });
    }
  } finally {
    delete process.env.ENID_OWNER_SECRET;
    delete process.env.ENID_TICK_SECRET;
  }
});

delete process.env.ENID_PREVIEW_SECRET;
console.log(`\n${passed} tests passed`);
