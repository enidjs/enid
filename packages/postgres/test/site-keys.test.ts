/**
 * A site's keys and its exchanges with other sites in the PostgreSQL adapter (BUILD_PLAN M4-8;
 * threats T-20 and T-21), as the application role: one active key whoever rotates at once, keys
 * that only move forward, no private key accepted, a nonce that counts once even when copies
 * arrive together, rows that cannot be changed, and nothing of it for another organization.
 * Security-critical: never weaken a case here to make a change pass.
 * Needs real PostgreSQL: ENID_TEST_DB=postgres tsx test/site-keys.test.ts (see harness.mjs)
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { NewExchange, NewSiteKey } from "@enidjs/core";
import { SiteKeyStorageError, connectAsApp, migrate, postgresAdapter } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
if (db.engine !== "postgres") throw new Error("site-keys.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
console.log(`# engine: ${db.label}`);

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const first = async <R>(sql: string, params: unknown[] = []) => {
  const [row] = (await db.query(sql, params)).rows as R[];
  assert.ok(row, `no row from: ${sql}`);
  return row;
};
await migrate({
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, p: readonly unknown[] = []) => (await db.query(sql, [...p])).rows as R[],
});
const A = (await first<{ id: string }>(`insert into orgs (name) values ('Keys A') returning id`)).id;
const B = (await first<{ id: string }>(`insert into orgs (name) values ('Keys B') returning id`)).id;
const project = async (org: string, slug: string) =>
  (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, $2, $2) returning id`, [org, slug])).id;
const pA = await project(A, "keys-a");
const pA2 = await project(A, "keys-a2");
const pB = await project(B, "keys-b");
const app = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 10 });
const store = postgresAdapter(app, A);
const storeB = postgresAdapter(app, B);

function key(): NewSiteKey {
  const x = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
  const keyId = createHash("sha256").update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest("base64url");
  return {
    keyId,
    publicJwk: { kty: "OKP", crv: "Ed25519", x, kid: keyId, use: "sig", alg: "Ed25519" },
    secretRef: `site-key.${randomBytes(8).toString("hex")}.${randomBytes(16).toString("hex")}`,
  };
}

/* ---------- one active key ---------- */
assert.deepEqual(await store.siteKeys(pA), []);
const makers = await Promise.all(Array.from({ length: 8 }, () => store.replaceActiveSiteKey(pA, key(), null, "retiring")));
assert.equal(makers.filter(Boolean).length, 1, "of eight processes making the first key, one does");
const k1 = (await store.siteKeys(pA))[0];
assert.ok(k1 && k1.status === "active");
assert.match(k1.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
const rotations = await Promise.all(Array.from({ length: 8 }, () => store.replaceActiveSiteKey(pA, key(), k1.keyId, "retiring")));
assert.equal(rotations.filter(Boolean).length, 1, "of eight rotations at once, one counts");
const two = await store.siteKeys(pA);
assert.deepEqual(
  two.map((k) => k.status),
  ["active", "retiring"],
  "newest first",
);
assert.equal(two[1]?.keyId, k1.keyId);
assert.equal(await store.replaceActiveSiteKey(pA, key(), k1.keyId, "revoked"), false, "a stale view changes nothing");
ok("a site has one active key, however many processes make or rotate it at once");

/* ---------- forward only ---------- */
const active = two[0]?.keyId as string;
assert.deepEqual(await store.revokeRetiringSiteKeys(pA, [active, k1.keyId, "nobody"]), [k1.keyId], "an active key is only ever replaced");
assert.deepEqual(await store.revokeRetiringSiteKeys(pA, [k1.keyId]), [], "once");
assert.equal(await store.replaceActiveSiteKey(pA, key(), active, "revoked"), true);
assert.deepEqual(
  (await store.siteKeys(pA)).map((k) => k.status),
  ["active", "revoked", "revoked"],
);
await assert.rejects(store.replaceActiveSiteKey(pA, k1, (await store.siteKeys(pA))[0]?.keyId as string, "retiring"), /duplicate|unique/);
assert.equal(
  (await store.siteKeys(pA)).filter((k) => k.status === "active").length,
  1,
  "a revoked key does not come back, and the refusal kept the active one",
);
ok("a key goes from active to retiring to revoked, and never back");

/* ---------- never a private key ---------- */
const good = key();
for (const bad of [
  { ...good, secretRef: randomBytes(32).toString("base64") },
  { ...good, secretRef: "" },
  { ...good, secretRef: "-----BEGIN PRIVATE KEY-----" },
  { ...good, keyId: key().keyId },
  { ...good, publicJwk: { ...good.publicJwk, d: "n4Ni-HpISpVObnQMW0wOhCKROaIKqKtW_2ZYb2p9KcU" } as never },
])
  await assert.rejects(store.replaceActiveSiteKey(pA2, bad, null, "retiring"));
assert.deepEqual(await store.siteKeys(pA2), []);
await assert.rejects(store.siteKeys("not-a-uuid"), SiteKeyStorageError);
ok("only a public key and a reference are stored");

/* ---------- a nonce counts once ---------- */
const exchange = (over: Partial<NewExchange> = {}): NewExchange => ({
  direction: "inbound",
  peer: "hotel.example",
  action: "table.availability",
  nonce: randomBytes(16).toString("base64url"),
  requestHash: randomBytes(32).toString("hex"),
  status: "accepted",
  ...over,
});
const e = exchange();
const copies = await Promise.all(Array.from({ length: 10 }, () => store.recordExchange(pA, e)));
assert.equal(copies.filter(Boolean).length, 1, "of ten copies at once, one is recorded");
assert.equal(await store.recordExchange(pA, exchange({ nonce: e.nonce, action: "lead.refer" })), false, "for another action too");
assert.equal(await store.recordExchange(pA, exchange({ nonce: e.nonce, peer: "bank.example" })), true, "another site has its own nonces");
assert.equal(await store.recordExchange(pA2, e), true, "and so has another project");
await assert.rejects(store.recordExchange(pA, exchange({ nonce: "short" })), /check|violates/);
ok("a request is recorded once per sender and nonce, also when copies arrive at once");

const consentRef = "22222222-2222-4222-8222-222222222222";
const since = new Date(Date.now() - 60_000);
const lead = (over: Partial<NewExchange> = {}) => exchange({ peer: "florist.example", action: "network.lead.v1", ...over });
assert.equal(await store.acceptedExchanges(pA, "florist.example", ["network.lead.v1"], since), 0);
const referral = lead({ consentRef });
for (const x of [
  referral,
  lead({ action: "network.lead.v1.vans" }),
  lead({ action: "network.availability.v1" }),
  lead({ status: "denied" }),
  lead({ direction: "outbound" }),
  lead({ peer: "other.example" }),
])
  assert.equal(await store.recordExchange(pA, x), true);
assert.equal(await store.acceptedExchanges(pA, "florist.example", ["network.lead.v1", "network.lead.v1.vans"], since), 2);
assert.equal(await store.acceptedExchanges(pA, "florist.example", ["network.lead.v1"], new Date(Date.now() + 60_000)), 0);
assert.equal(await store.acceptedExchanges(pA2, "florist.example", ["network.lead.v1"], since), 0, "each project counts its own");
assert.equal(
  await storeB.acceptedExchanges(pA, "florist.example", ["network.lead.v1"], since),
  0,
  "another organization sees none of them",
);
const { rows: kept } = await app.withTenant(A, (tx) => tx.query(`select consent_ref from exchanges where nonce = $1`, [referral.nonce]));
assert.deepEqual(kept, [{ consent_ref: consentRef }]);
await assert.rejects(store.recordExchange(pA, lead({ consentRef: "c1" })), /uuid/);
ok("an exchange keeps the consent personal data crossed with, and a site's referrals of a day are counted");

await assert.rejects(
  app.withTenant(A, (tx) => tx.query(`update exchanges set status = 'denied'`)),
  /permission denied|append-only/,
);
await assert.rejects(
  app.withTenant(A, (tx) => tx.query(`delete from exchanges`)),
  /permission denied|append-only/,
);
await assert.rejects(
  app.withTenant(A, (tx) => tx.query(`delete from app_keys`)),
  /permission denied/,
);
ok("the application can change no exchange, and delete no key");

/* ---------- another organization ---------- */
assert.equal(await storeB.replaceActiveSiteKey(pB, key(), null, "retiring"), true);
assert.deepEqual(await storeB.siteKeys(pA), []);
const mine = await store.siteKeys(pA);
await assert.rejects(storeB.replaceActiveSiteKey(pA, key(), null, "retiring"), /foreign key|violates|row-level/);
assert.equal(await storeB.replaceActiveSiteKey(pA, key(), mine[0]?.keyId as string, "revoked"), false);
await store.replaceActiveSiteKey(pA, key(), mine[0]?.keyId as string, "retiring");
assert.deepEqual(await storeB.revokeRetiringSiteKeys(pA, [mine[0]?.keyId as string]), []);
await assert.rejects(storeB.recordExchange(pA, exchange()), /foreign key|violates|row-level/);
assert.equal((await store.siteKeys(pA))[1]?.status, "retiring", "B's revocation did not land");
assert.deepEqual(await store.siteKeys(randomUUID()), []);
ok("another organization reads, replaces, and revokes none of it");

await app.close?.();
await db.close();
console.log(`\n${passed} tests passed`);
