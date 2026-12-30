/**
 * postgresIdentityStore (Enid Auth; plan Task 2.2), on real PostgreSQL as the application role:
 * every method, single winners when requests race for one secret, one-way changes, and nothing
 * across projects or organizations. Security-critical.
 * Run: ENID_TEST_DB=postgres tsx test/identity-store.test.ts
 */
import assert from "node:assert/strict";
import { IdentityConflictError, type IdentityStore } from "@enidjs/identity";
import { connectAsApp, migrate, postgresIdentityStore, StorageError } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
console.log(`# engine: ${db.label}`);
if (db.engine !== "postgres") throw new Error("Run with ENID_TEST_DB=postgres: this test connects as the application role.");

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const first = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as R;
await migrate({
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, p: readonly unknown[] = []) => (await db.query(sql, [...p])).rows as R[],
});
const A = (await first<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const B = (await first<{ id: string }>(`insert into orgs (name) values ('Org B') returning id`)).id;
const pA = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'a', 'A') returning id`, [A])).id;
const pA2 = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'a2', 'A2') returning id`, [A])).id;
const pB = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'b', 'B') returning id`, [B])).id;
const storage = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 8 });
const store: IdentityStore = postgresIdentityStore(storage, A, pA);
const other: IdentityStore = postgresIdentityStore(storage, A, pA2);
const otherOrg: IdentityStore = postgresIdentityStore(storage, B, pB);
const wrongOrg: IdentityStore = postgresIdentityStore(storage, B, pA);

let n = 0;
const hash = () => (++n).toString(16).padStart(64, "0");
const challengeValue = () => `${"C".repeat(36)}${(++n).toString().padStart(7, "0")}`;
const HOUR = 3_600_000;

const owner = await store.createAccount({ kind: "staff", role: "owner", email: "Olive@example.com", displayName: "Olive" });
const visitor = await store.createAccount({ kind: "visitor", role: null, email: "vic@example.com", displayName: "" });

await test("accounts: made, found by address in any case, counted by role, disabled once", async () => {
  assert.equal(owner.kind, "staff");
  assert.equal(owner.role, "owner");
  assert.match(owner.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal((await store.findAccountByEmail("olive@EXAMPLE.com"))?.id, owner.id);
  assert.equal(await store.findAccountByEmail("nobody@example.com"), null);
  await assert.rejects(
    store.createAccount({ kind: "visitor", role: null, email: "OLIVE@example.com", displayName: "" }),
    (e: Error) => e instanceof IdentityConflictError && e.what === "email",
  );
  assert.equal(await store.countRole("owner"), 1);
  const temp = await store.createAccount({ kind: "staff", role: "owner", email: null, displayName: "" });
  assert.equal(await store.countRole("owner"), 2);
  assert.deepEqual(
    (await store.listOwnersBySecret()).map((a) => a.id),
    [temp.id],
    "the owner with no address, never the one invited by email",
  );
  assert.deepEqual(await other.listOwnersBySecret(), [], "another project's");
  assert.deepEqual(await wrongOrg.listOwnersBySecret(), [], "another organization's");
  assert.equal(await store.disableAccount(temp.id), true);
  assert.equal(await store.disableAccount(temp.id), false, "once");
  assert.equal(await store.countRole("owner"), 1, "a disabled owner does not count");
  assert.deepEqual(await store.listOwnersBySecret(), []);
  assert.equal(await store.getAccount("not-a-uuid"), null);
  const chosen = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  assert.equal(
    (await store.createAccount({ id: chosen, kind: "staff", role: "editor", email: null, displayName: "" })).id,
    chosen,
    "an id chosen before the account existed",
  );
  await assert.rejects(
    store.createAccount({ id: "nope", kind: "visitor", role: null, email: null, displayName: "" }),
    (e: Error) => e instanceof StorageError,
  );
});

await test("another project, or another organization, sees none of it", async () => {
  assert.equal(await other.getAccount(owner.id), null);
  assert.equal(await other.findAccountByEmail("olive@example.com"), null);
  assert.equal(await otherOrg.getAccount(owner.id), null);
  assert.equal(await wrongOrg.getAccount(owner.id), null, "an organization's adapter cannot read another's project");
  assert.equal(await wrongOrg.disableAccount(visitor.id), false);
  await assert.rejects(
    wrongOrg.createAccount({ kind: "visitor", role: null, email: null, displayName: "" }),
    /row-level security|foreign key/,
  );
  // The same address may have an account in another project.
  await other.createAccount({ kind: "visitor", role: null, email: "olive@example.com", displayName: "" });
});

await test("passkeys: unique per project, active ones found, the counter only forward, revocation by the account only", async () => {
  const base = { accountId: owner.id, publicKey: "pQECAyYgASFYIAAAAA", algorithm: -7 as const, transports: ["internal"], label: "Mac" };
  const pk = await store.addPasskey({ ...base, credentialId: "Y3JlZC0x", signCount: 3, backupEligible: true, backedUp: true });
  await assert.rejects(
    store.addPasskey({ ...base, accountId: visitor.id, credentialId: "Y3JlZC0x", signCount: 0, backupEligible: false, backedUp: false }),
    (e: Error) => e instanceof IdentityConflictError && e.what === "credential",
  );
  assert.equal((await store.findPasskey("Y3JlZC0x"))?.id, pk.id);
  assert.equal(await other.findPasskey("Y3JlZC0x"), null);
  assert.equal(await store.recordPasskeyUse(pk.id, 3, true), false, "the same count is refused");
  assert.equal(await store.recordPasskeyUse(pk.id, 2, true), false, "a lower count is refused");
  assert.equal(await store.recordPasskeyUse(pk.id, 4, false), true);
  const used = (await store.listPasskeys(owner.id))[0];
  assert.equal(used?.signCount, 4);
  assert.equal(used?.backedUp, false);
  assert.ok(used?.lastUsedAt);
  const zero = await store.addPasskey({ ...base, credentialId: "Y3JlZC0y", signCount: 0, backupEligible: false, backedUp: false });
  assert.equal(await store.recordPasskeyUse(zero.id, 0, true), true, "an authenticator that does not count stays at zero");
  assert.equal((await store.listPasskeys(owner.id)).find((p) => p.id === zero.id)?.backedUp, false, "backed up only if eligible");
  assert.equal(await store.renamePasskey(pk.id, owner.id, "Phone"), true);
  assert.equal(await store.revokePasskey(pk.id, visitor.id), false, "another account cannot revoke it");
  assert.equal(await store.revokePasskey(pk.id, owner.id), true);
  assert.equal(await store.revokePasskey(pk.id, owner.id), false);
  assert.equal(await store.findPasskey("Y3JlZC0x"), null, "a revoked passkey is not found");
  assert.equal(await store.recordPasskeyUse(pk.id, 9, true), false, "nor used");
  assert.equal(await store.renamePasskey(pk.id, owner.id, "x"), false);
  const list = await store.listPasskeys(owner.id);
  assert.deepEqual(
    list.map((p) => p.revokedAt === null),
    [true, false],
    "active first",
  );
});

await test("sessions: found by hash in their project only, touched at most once a minute, revoked once, ended ones not listed", async () => {
  const h = hash();
  const s = await store.createSession({
    accountId: owner.id,
    kind: "staff",
    method: "passkey",
    hash: h,
    ttlMs: 7 * 24 * HOUR,
    userAgent: "Mac",
  });
  assert.equal(s.createdAt, s.authenticatedAt);
  assert.equal((await store.findSessionByHash(h))?.id, s.id);
  assert.equal(await other.findSessionByHash(h), null);
  assert.equal(await otherOrg.findSessionByHash(h), null);
  assert.equal(await store.findSessionByHash("not a hash"), null);
  await store.touchSession(s.id);
  assert.equal((await store.getSession(s.id))?.lastSeenAt, s.lastSeenAt, "not again within a minute");
  await assert.rejects(
    store.createSession({ accountId: visitor.id, kind: "staff", method: "email", hash: hash(), ttlMs: HOUR, userAgent: "" }),
    /foreign key/,
    "a session cannot claim another kind than its account's",
  );
  await assert.rejects(
    store.createSession({ accountId: owner.id, kind: "staff", method: "passkey", hash: hash(), ttlMs: 31 * 24 * HOUR, userAgent: "" }),
    (e: Error) => e instanceof StorageError,
  );
  const s2 = await store.createSession({ accountId: owner.id, kind: "staff", method: "email", hash: hash(), ttlMs: HOUR, userAgent: "" });
  const s3 = await store.createSession({ accountId: owner.id, kind: "staff", method: "email", hash: hash(), ttlMs: HOUR, userAgent: "" });
  assert.equal(await store.revokeAccountSessions(owner.id, s.id), 2, "all but the one kept");
  assert.equal((await store.getSession(s2.id))?.revokedAt !== null && (await store.getSession(s3.id))?.revokedAt !== null, true);
  assert.deepEqual(
    (await store.listSessions(owner.id)).map((x) => x.id),
    [s.id],
  );
  assert.equal(await store.revokeSession(s.id), true);
  assert.equal(await store.revokeSession(s.id), false);
  assert.deepEqual(await store.listSessions(owner.id), []);
});

await test("email tokens: used once, by purpose, not before their time, revoked by account and purpose", async () => {
  const h = hash();
  const t = await store.createEmailToken({
    purpose: "sign_in",
    email: "vic@example.com",
    accountId: visitor.id,
    role: null,
    hash: h,
    delayMs: 0,
    ttlMs: 15 * 60_000,
  });
  assert.equal(t.consumedAt, null);
  assert.equal(await store.consumeEmailToken(h, ["sign_up"]), null, "another purpose");
  assert.equal(await other.consumeEmailToken(h, ["sign_in"]), null, "another project");
  assert.equal((await store.consumeEmailToken(h, ["sign_in"]))?.id, t.id);
  assert.equal(await store.consumeEmailToken(h, ["sign_in"]), null, "once");
  assert.ok((await store.findEmailToken(h))?.consumedAt);

  const later = hash();
  await store.createEmailToken({
    purpose: "recovery",
    email: "olive@example.com",
    accountId: owner.id,
    role: null,
    hash: later,
    delayMs: 24 * HOUR,
    ttlMs: 72 * HOUR,
  });
  assert.equal(await store.consumeEmailToken(later, ["recovery"]), null, "not before its delay");
  assert.equal(await store.revokeEmailTokens(owner.id, "recovery"), 1);
  assert.ok((await store.findEmailToken(later))?.revokedAt);

  const enroll = hash();
  const e = await store.createEmailToken({
    purpose: "enroll",
    email: null,
    accountId: null,
    role: "owner",
    hash: enroll,
    delayMs: 0,
    ttlMs: HOUR,
  });
  assert.equal(e.role, "owner");
  await assert.rejects(
    store.createEmailToken({ purpose: "enroll", email: null, accountId: null, role: "owner", hash: hash(), delayMs: 0, ttlMs: 73 * HOUR }),
    (x: Error) => x instanceof StorageError,
  );
  await assert.rejects(
    store.createEmailToken({ purpose: "sign_in", email: null, accountId: null, role: null, hash: hash(), delayMs: 0, ttlMs: HOUR }),
    /auth_email_tokens_shape/,
  );
});

await test("racing for one secret: exactly one request wins an email token, a recovery code, or a challenge", async () => {
  const h = hash();
  await store.createEmailToken({
    purpose: "sign_in",
    email: "vic@example.com",
    accountId: visitor.id,
    role: null,
    hash: h,
    delayMs: 0,
    ttlMs: HOUR,
  });
  const tokens = await Promise.all(Array.from({ length: 8 }, () => store.consumeEmailToken(h, ["sign_in"])));
  assert.equal(tokens.filter(Boolean).length, 1);

  const code = hash();
  await store.replaceRecoveryCodes(owner.id, "55555555-5555-4555-8555-555555555555", [code]);
  const codes = await Promise.all(Array.from({ length: 8 }, () => store.useRecoveryCode(code)));
  assert.equal(codes.filter(Boolean).length, 1);

  const c = await store.createChallenge({
    purpose: "sign_in",
    accountId: null,
    emailTokenId: null,
    challenge: challengeValue(),
    ttlMs: 60_000,
  });
  const challenges = await Promise.all(Array.from({ length: 8 }, () => store.consumeChallenge(c.id, "sign_in")));
  assert.equal(challenges.filter(Boolean).length, 1);
});

await test("two batches made at once: one revokes the other, so one batch is live (a row lock orders them)", async () => {
  const batches = ["88888888-8888-4888-8888-888888888888", "99999999-9999-4999-8999-999999999999", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"];
  await Promise.all(batches.map((b) => store.replaceRecoveryCodes(owner.id, b, [hash(), hash(), hash()])));
  assert.equal(await store.countRecoveryCodes(owner.id), 3, "exactly one batch of three is usable");
  await assert.rejects(
    store.replaceRecoveryCodes(
      owner.id,
      batches[0] as string,
      [hash(), hash()].map((x, _, a) => a[0] ?? x),
    ),
    (e: Error) => e instanceof StorageError && /twice/.test(e.message),
  );
  await assert.rejects(
    store.replaceRecoveryCodes("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", batches[0] as string, [hash()]),
    (e: Error) => e instanceof StorageError,
  );
});

await test("recovery codes: a new batch revokes the unused old ones together; each code works once", async () => {
  const old = [hash(), hash()];
  await store.replaceRecoveryCodes(owner.id, "66666666-6666-4666-8666-666666666666", old);
  assert.equal(await store.countRecoveryCodes(owner.id), 2);
  const fresh = [hash(), hash(), hash()];
  const batch = await store.replaceRecoveryCodes(owner.id, "77777777-7777-4777-8777-777777777777", fresh);
  assert.equal(batch.length, 3);
  assert.equal(await store.countRecoveryCodes(owner.id), 3);
  assert.equal(await store.useRecoveryCode(old[0] as string), null, "an old batch is revoked");
  assert.equal((await store.useRecoveryCode(fresh[0] as string))?.accountId, owner.id);
  assert.equal(await store.useRecoveryCode(fresh[0] as string), null);
  assert.equal(await other.useRecoveryCode(fresh[1] as string), null, "another project");
  assert.equal(await store.countRecoveryCodes(owner.id), 2);
});

await test("a session that came from the host proved nothing here: its last ceremony is never recent", async () => {
  const at = async (method: "host" | "host_passkey" | "passkey") => {
    const s = await store.createSession({ accountId: owner.id, kind: "staff", method, hash: hash(), ttlMs: HOUR, userAgent: "" });
    return Date.parse(s.createdAt) - Date.parse(s.authenticatedAt);
  };
  assert.equal(await at("host"), 24 * HOUR, "a release from before `host` reads only the time, and must not take it for a passkey");
  assert.equal(await at("host_passkey"), 0);
  assert.equal(await at("passkey"), 0);
});

await test("challenges: used once, by purpose, within five minutes", async () => {
  const c = await store.createChallenge({
    purpose: "register",
    accountId: owner.id,
    emailTokenId: null,
    challenge: challengeValue(),
    ttlMs: 5 * 60_000,
  });
  assert.equal(await store.consumeChallenge(c.id, "sign_in"), null, "another purpose");
  assert.equal(await other.consumeChallenge(c.id, "register"), null, "another project");
  assert.equal((await store.consumeChallenge(c.id, "register"))?.accountId, owner.id);
  assert.equal(await store.consumeChallenge(c.id, "register"), null);
  await assert.rejects(
    store.createChallenge({ purpose: "sign_in", accountId: null, emailTokenId: null, challenge: challengeValue(), ttlMs: 5 * 60_000 + 1 }),
    (e: Error) => e instanceof StorageError,
  );
  const expired = await store.createChallenge({
    purpose: "sign_in",
    accountId: null,
    emailTokenId: null,
    challenge: challengeValue(),
    ttlMs: 1,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await store.consumeChallenge(expired.id, "sign_in"), null, "expired");
});

await storage.close();
await db.close();
console.log(`\n${passed} tests passed`);
