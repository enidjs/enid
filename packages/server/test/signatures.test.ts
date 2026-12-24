/**
 * Signed requests between sites (BUILD_PLAN M4-8; SPEC §11.3; threats T-20 and T-21): the
 * signature is RFC 9421's (checked here by a second, separate implementation), and anything
 * changed, moved to another site, out of time, or written another way is refused.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/signatures.test.ts
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { SignatureError, contentDigest, keyThumbprint, readSignature, signRequest, signatureMatches, type SiteSigner } from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const bytes = (s: string) => new TextEncoder().encode(s);
const T0 = Date.parse("2026-12-22T12:00:00Z");
const clock =
  (s = 0) =>
  () =>
    new Date(T0 + s * 1000);
const HOTEL = "https://hotel.example";
const TABLE = "https://table.example";

const pair = generateKeyPairSync("ed25519");
const x = pair.publicKey.export({ format: "jwk" }).x as string;
const kid = await keyThumbprint(x);
const signer: SiteSigner = async (data) => new Uint8Array(nodeSign(null, data(kid), pair.privateKey));

const request = { method: "POST", url: `${TABLE}/_enid/a2a?v=1`, body: bytes('{"question":"Table for six on Friday?"}') };
type Sent = Record<string, string>;
const signed = async (more: { validSeconds?: number } = {}, r = request) =>
  (await signRequest(r, { from: HOTEL, signer, now: clock(), ...more })).headers;
const received = (headers: Sent, over: Partial<typeof request> = {}) => ({ ...request, ...over, headers: new Headers(headers) });
const read = (headers: Sent, over: Partial<typeof request> = {}, at = 0, site = TABLE) =>
  readSignature(received(headers, over), { site, now: clock(at) });
const refused = async (p: Promise<unknown>, code: string, what = "") =>
  assert.rejects(p, (e: Error) => {
    assert.ok(e instanceof SignatureError, `${what}: ${e}`);
    assert.equal(e.code, code, `${what}: ${e.message}`);
    return true;
  });

await test("a signed request verifies, and a second implementation of RFC 9421 agrees", async () => {
  const h = await signed();
  const r = await read(h);
  assert.equal(r.claimedPeer, "hotel.example");
  assert.equal(r.keyId, kid);
  assert.equal(await signatureMatches(r, x), true);
  // By hand, from the RFC: Content-Digest (RFC 9530), then the signature base (RFC 9421 §2.5).
  assert.equal(h["content-digest"], `sha-256=:${createHash("sha256").update(request.body).digest("base64")}:`);
  const params = (h["signature-input"] as string).replace(/^enid=/, "");
  const base = [
    '"@method": POST',
    `"@target-uri": ${request.url}`,
    `"content-digest": ${h["content-digest"]}`,
    `"signature-agent": "${HOTEL}"`,
    `"@signature-params": ${params}`,
  ].join("\n");
  const sig = Buffer.from((h.signature as string).slice("enid=:".length, -1), "base64");
  assert.equal(nodeVerify(null, bytes(base), pair.publicKey, sig), true);
  assert.equal(r.requestHash, createHash("sha256").update(base).digest("hex"));
});

await test("each signature has its own nonce, and an empty body is signed too", async () => {
  const nonces = await Promise.all(Array.from({ length: 50 }, async () => (await read(await signed())).nonce));
  assert.equal(new Set(nonces).size, 50);
  const get = { method: "GET", url: `${TABLE}/_enid/a2a`, body: new Uint8Array(0) };
  const h = await signed({}, get);
  assert.equal(await signatureMatches(await read(h, get), x), true);
  await refused(read(h, { ...get, body: bytes("added") }), "body_changed");
});

await test("a changed method, path, query, or sender does not verify; a changed body is refused", async () => {
  const h = await signed();
  for (const over of [
    { method: "PUT" },
    { url: `${TABLE}/_enid/other?v=1` },
    { url: `${TABLE}/_enid/a2a?v=2` },
    { url: `${TABLE}/_enid/a2a` },
  ])
    assert.equal(await signatureMatches(await read(h, over), x), false, JSON.stringify(over));
  assert.equal(await signatureMatches(await read({ ...h, "signature-agent": '"https://other.example"' }), x), false);
  await refused(read(h, { body: bytes("{}") }), "body_changed");
  // The digest changed with the body: the form is right, the signature is not.
  const body = bytes("{}");
  assert.equal(await signatureMatches(await read({ ...h, "content-digest": await contentDigest(body) }, { body }), x), false);
});

await test("a request signed for one site is refused by another, whatever its Host says", async () => {
  const h = await signed();
  assert.equal(await signatureMatches(await read(h, {}, 0, "https://bank.example"), x), false);
  assert.equal(
    await signatureMatches(await read(h, { url: "http://127.0.0.1:3000/_enid/a2a?v=1" }), x),
    true,
    "behind a proxy, the site's own address counts",
  );
  await refused(read(h, {}, 0, "http://localhost:3000"), "wrong_address");
});

await test("another key, a forged signature, or changed parameters do not verify", async () => {
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
  const h = await signed();
  assert.equal(await signatureMatches(await read(h), other), false);
  const forged = { ...h, signature: `enid=:${Buffer.alloc(64, 7).toString("base64")}:` };
  assert.equal(await signatureMatches(await read(forged), x), false);
  const input = h["signature-input"] as string;
  const later = input.replace(/expires=(\d+)/, (_, n) => `expires=${Number(n) + 60}`);
  assert.equal(await signatureMatches(await read({ ...h, "signature-input": later }), x), false);
  const nonce = input.replace(/nonce="[^"]+"/, 'nonce="AAAAAAAAAAAAAAAAAAAAAA"');
  assert.equal(await signatureMatches(await read({ ...h, "signature-input": nonce }), x), false);
  assert.equal(await signatureMatches(await read(h), "not a key"), false);
});

await test("time: at most 300 seconds valid, 60 seconds of clock difference, and not a second more", async () => {
  const h = await signed({ validSeconds: 300 });
  for (const at of [-60, 0, 300, 360]) assert.equal(await signatureMatches(await read(h, {}, at), x), true, `at ${at}`);
  await refused(read(h, {}, 361), "expired");
  await refused(read(h, {}, -61), "not_yet_valid");
  for (const validSeconds of [301, 0, -5, 1.5, Number.NaN])
    await refused(signed({ validSeconds }), "validity_too_long", String(validSeconds));
  const input = h["signature-input"] as string;
  const long = input.replace(/expires=(\d+)/, (_, n) => `expires=${Number(n) + 1}`);
  await refused(read({ ...h, "signature-input": long }), "validity_too_long");
  await refused(read({ ...h, "signature-input": input.replace(/expires=\d+/, "expires=1") }), "malformed");
});

await test("a missing header, and any other way to write a signature, is refused", async () => {
  const h = await signed();
  for (const name of Object.keys(h)) {
    const rest = Object.fromEntries(Object.entries(h).filter(([k]) => k !== name));
    await refused(read(rest), "not_signed", name);
  }
  const input = h["signature-input"] as string;
  const signature = h.signature as string;
  for (const [what, bad] of Object.entries({
    "another label": input.replace("enid=", "sig1="),
    "a component left out": input.replace(' "content-digest"', ""),
    "components in another order": input.replace('"@method" "@target-uri"', '"@target-uri" "@method"'),
    "another algorithm": input.replace("ed25519", "hmac-sha256"),
    "no tag": input.replace(/;tag="[^"]+"/, ""),
    "another protocol's tag": input.replace("enid-site", "web-bot-auth"),
    "no nonce": input.replace(/;nonce="[^"]+"/, ""),
    "a short nonce": input.replace(/nonce="[^"]+"/, 'nonce="abc"'),
    "a parameter twice": input.replace(/;nonce=("[^"]+")/, ";nonce=$1;nonce=$1"),
    "a second signature": `${input}, other=("@method");created=1`,
    "the header sent twice": `${input}, ${input}`,
    "too long": input.replace(/nonce="[^"]+"/, `nonce="${"a".repeat(2048)}"`),
  }))
    await refused(read({ ...h, "signature-input": bad }), "malformed", what);
  for (const [what, bad] of Object.entries({
    "another label": signature.replace("enid=", "sig1="),
    "not base64": "enid=:!!!:",
    "too short": "enid=:AAAA:",
    twice: `${signature}, ${signature}`,
  }))
    await refused(read({ ...h, signature: bad }), "malformed", what);
  for (const agent of [
    "https://hotel.example",
    '"http://hotel.example"',
    '"https://hotel.example/"',
    '"https://HOTEL.example"',
    '"https://hotel.example:8443"',
    '"https://127.0.0.1"',
    '"https://localhost"',
    '"https://hotel.example", "https://bank.example"',
  ])
    await refused(read({ ...h, "signature-agent": agent }), "malformed", agent);
});

await test("a site with no public https address cannot sign", async () => {
  for (const from of ["http://localhost:3000", "https://hotel.example/shop", "https://10.0.0.8"])
    await refused(signRequest(request, { from, signer, now: clock() }), "malformed", from);
});

console.log(`\n${passed} signature tests passed`);
