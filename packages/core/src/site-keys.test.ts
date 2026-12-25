/**
 * Site identity's pure parts (BUILD_PLAN M4-8; T-20): which addresses can name a site, what a
 * published key looks like, and the agent card's pointer to the keys.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx src/site-keys.test.ts
 */
import assert from "node:assert/strict";
import {
  PEER_KEYS_TTL_MS,
  SIGNATURE_LIMITS,
  SITE_KEYS_EXTENSION,
  SITE_KEY_OVERLAP_MS,
  SitePublicJwk,
  agentCard,
  isSiteDomain,
  siteDomain,
} from "./index";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

test("a site is named by its https domain, and nothing else can name one", () => {
  for (const [address, domain] of [
    ["https://hotel.example", "hotel.example"],
    ["https://hotel.example/", "hotel.example"],
    ["https://Hotel.Example:443", "hotel.example"],
    ["https://www.book.hotel.example", "www.book.hotel.example"],
  ] as const)
    assert.equal(siteDomain(address), domain, address);
  for (const address of [
    "http://hotel.example",
    "https://hotel.example:8443",
    "https://hotel.example/path",
    "https://hotel.example?x=1",
    "https://hotel.example#x",
    "https://user@hotel.example",
    "https://user:pass@hotel.example",
    "https://localhost",
    "https://localhost:3000",
    "https://127.0.0.1",
    "https://[::1]",
    "https://169.254.169.254",
    "https://0x7f.1",
    "https://*.example",
    "https://hotel.example.",
    "https://hotel example",
    "https://",
    "hotel.example",
    "ftp://hotel.example",
    "javascript:alert(1)",
    "",
    `https://${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(20)}.example`,
  ])
    assert.equal(siteDomain(address), null, address);
  assert.equal(isSiteDomain("hotel.example"), true);
  for (const text of ["Hotel.example", "hotel.example:443", " hotel.example", "hotel.example\n", "hotel", "10.0.0.1", "*.example"])
    assert.equal(isSiteDomain(text), false, JSON.stringify(text));
});

test("a published key has exactly its members: no private part, no other algorithm, one spelling", () => {
  const x = "JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs";
  const key = { kty: "OKP", crv: "Ed25519", x, kid: "poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U", use: "sig", alg: "Ed25519" };
  assert.equal(SitePublicJwk.safeParse(key).success, true);
  for (const bad of [
    { ...key, d: "n4Ni-HpISpVObnQMW0wOhCKROaIKqKtW_2ZYb2p9KcU" },
    { ...key, extra: 1 },
    { ...key, crv: "X25519" },
    { ...key, kty: "RSA" },
    { ...key, alg: "none" },
    { ...key, use: "enc" },
    { ...key, x: x.slice(1) },
    { ...key, x: `${x.slice(0, -1)}t` }, // the same 32 bytes, spelled another way
    { ...key, kid: "short" },
  ])
    assert.equal(SitePublicJwk.safeParse(bad).success, false, JSON.stringify(bad));
});

test("the overlap outlasts the time another site may keep a key and the life of a signature", () => {
  assert.equal(SIGNATURE_LIMITS.maxValiditySeconds, 300);
  assert.equal(SIGNATURE_LIMITS.clockSkewSeconds, 60);
  assert.ok(SITE_KEY_OVERLAP_MS > PEER_KEYS_TTL_MS + (SIGNATURE_LIMITS.maxValiditySeconds + 2 * SIGNATURE_LIMITS.clockSkewSeconds) * 1000);
});

test("the agent card points at the keys only for a site that has them", () => {
  const site = { name: "Harbor Hotel", description: "By the harbor.", base: "https://hotel.example" };
  const extensions = (card: ReturnType<typeof agentCard>) =>
    (card.capabilities as { extensions?: { uri: string; params?: unknown }[] }).extensions;
  assert.equal(extensions(agentCard(site, [])), undefined);
  const e = extensions(agentCard(site, [], { signs: true }))?.[0];
  assert.equal(e?.uri, SITE_KEYS_EXTENSION);
  assert.deepEqual(e?.params, { jwksUrl: "https://hotel.example/_enid/jwks.json" });
});

console.log(`\n${passed} site identity tests passed`);
