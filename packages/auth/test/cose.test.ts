/**
 * COSE keys and ECDSA signatures (plan Task 3.1, P3; threat T-36): the three accepted algorithms
 * import and verify; every other algorithm, parameter set, size, or point is refused; DER
 * signatures are read strictly. Security-critical.
 * Run: tsx test/cose.test.ts
 */
import assert from "node:assert/strict";
import { derToRaw, importCoseKey } from "../src/webauthn/cose";
import { WebAuthnError } from "../src/webauthn/bytes";
import { cbor, type Enc } from "./cbor-encode";
import { Authenticator, rawToDer } from "./authenticator";
import { decodeCbor, type CborMap } from "../src/webauthn/cbor";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const refused = async (cose: Uint8Array, why: RegExp, allowed?: (-7 | -8 | -257)[]) =>
  assert.rejects(
    importCoseKey(cose, allowed),
    (e: Error) => e instanceof WebAuthnError && e.reason === "public_key" && why.test(e.message),
  );
const key = (entries: [number, Enc][]) => cbor(new Map<number, Enc>(entries));
const edit = (cose: Uint8Array, f: (m: CborMap) => void) => {
  const m = decodeCbor(cose).value as CborMap;
  f(m);
  return cbor(m as Map<number, Enc>);
};

const auth = new Authenticator("example.org", "https://example.org");
const keys: Record<string, Uint8Array> = {};
for (const alg of [-7, -8, -257] as const) keys[alg] = (await auth.create("AAAA", new Uint8Array([1]), alg)).passkey.cose;

await test("ES256, EdDSA, and RS256 keys import and verify their own signatures, and no other", async () => {
  const data = new TextEncoder().encode("signed bytes");
  for (const alg of [-7, -8, -257] as const) {
    const made = await auth.create("AAAA", new Uint8Array([1]), alg);
    const k = await importCoseKey(made.passkey.cose);
    assert.equal(k.algorithm, alg);
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        alg === -7 ? { name: "ECDSA", hash: "SHA-256" } : alg === -8 ? { name: "Ed25519" } : { name: "RSASSA-PKCS1-v1_5" },
        made.passkey.privateKey,
        data,
      ),
    );
    const sent = alg === -7 ? rawToDer(sig) : sig;
    assert.equal(await k.verify(sent, data), true, `${alg} verifies`);
    assert.equal(await k.verify(sent, new TextEncoder().encode("other bytes")), false, `${alg}: other data`);
    const flipped = sent.slice();
    flipped[flipped.length - 1] = (flipped[flipped.length - 1] as number) ^ 1;
    assert.equal(await k.verify(flipped, data), false, `${alg}: a changed signature`);
    const other = await importCoseKey((await auth.create("AAAA", new Uint8Array([1]), alg)).passkey.cose);
    assert.equal(await other.verify(sent, data), false, `${alg}: another key`);
  }
  // An ES256 signature in raw form (not DER) is refused, not misread.
  const es = await auth.create("AAAA", new Uint8Array([1]), -7);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, es.passkey.privateKey, data));
  assert.equal(await (await importCoseKey(es.passkey.cose)).verify(raw, data), false);
});

await test("only the algorithms asked for: ES384, ES512, Ed448, PS256, RS1, and unknown ones are refused", async () => {
  for (const alg of [-35, -36, -37, -65535, -258, 1, 0])
    await refused(
      edit(keys[-7] as Uint8Array, (m) => m.set(3, alg)),
      /algorithm/,
    );
  await refused(keys[-8] as Uint8Array, /algorithm -8 is not one of -7/, [-7]);
  await refused(
    key([
      [1, 2],
      [-1, 1],
      [-2, new Uint8Array(32)],
      [-3, new Uint8Array(32)],
    ]),
    /algorithm/,
  );
});

await test("each key type has exactly its parameters, of the right sizes", async () => {
  const es = keys[-7] as Uint8Array;
  await refused(
    edit(es, (m) => m.set(-1, 2)),
    /P-256/,
  );
  await refused(
    edit(es, (m) => m.set(1, 1)),
    /P-256/,
  );
  await refused(
    edit(es, (m) => m.set(4, 1)),
    /exactly the parameters/,
  );
  await refused(
    edit(es, (m) => m.delete(-3)),
    /exactly the parameters/,
  );
  await refused(
    edit(es, (m) => m.set(-2, new Uint8Array(31))),
    /31 bytes/,
  );
  await refused(
    edit(es, (m) => m.set(-3, "y")),
    /byte string/,
  );
  await refused(
    edit(keys[-8] as Uint8Array, (m) => m.set(-1, 7)),
    /Ed25519/,
  );
  await refused(
    edit(keys[-8] as Uint8Array, (m) => m.set(-2, new Uint8Array(57))),
    /57 bytes/,
  );
  await refused(
    edit(keys[-257] as Uint8Array, (m) => m.set(-3, new Uint8Array(1))),
    /exactly the parameters/,
  );
  await refused(
    edit(keys[-257] as Uint8Array, (m) => m.set(1, 2)),
    /RSA/,
  );
  await refused(
    edit(keys[-8] as Uint8Array, (m) => m.set(4, 1)),
    /exactly the parameters/,
  );
});

await test("an EC point not on P-256 is refused when it is imported", async () => {
  const off = edit(keys[-7] as Uint8Array, (m) => {
    m.set(-2, new Uint8Array(32).fill(1));
    m.set(-3, new Uint8Array(32).fill(1));
  });
  await refused(off, /not on P-256/);
});

await test("RSA: 2048 to 4096 bits, no leading zero, a small odd exponent", async () => {
  const rsa = keys[-257] as Uint8Array;
  const n = (decodeCbor(rsa).value as CborMap).get(-1) as Uint8Array;
  await refused(
    edit(rsa, (m) => m.set(-1, n.slice(0, 128))),
    /2048 to 4096/,
  );
  await refused(
    edit(rsa, (m) => m.set(-1, new Uint8Array(513).fill(0xff))),
    /2048 to 4096/,
  );
  await refused(
    edit(rsa, (m) => m.set(-1, Uint8Array.of(0, ...n.slice(1)))),
    /leading zero/,
  );
  await refused(
    edit(rsa, (m) => m.set(-2, Uint8Array.of(1, 0, 0))),
    /odd/,
  );
  await refused(
    edit(rsa, (m) => m.set(-2, new Uint8Array(5).fill(1))),
    /odd/,
  );
  await refused(
    edit(rsa, (m) => m.set(-1, Uint8Array.of(1, ...n.slice(1)))),
    /got 2041 bits/,
  );
  await refused(
    edit(rsa, (m) => m.set(-1, Uint8Array.of(...n.slice(0, -1), 2))),
    /odd number of 2048/,
  );
  await refused(
    edit(rsa, (m) => m.set(-2, Uint8Array.of(1))),
    /at least 3/,
  );
});

await test("not a key: not a map, too large, or malformed CBOR", async () => {
  await refused(cbor([1, 2]), /not a CBOR map/);
  await refused(new Uint8Array(1537), /longer than 1536/);
  await assert.rejects(importCoseKey(Uint8Array.of(0xa5, 0x01)), (e: Error) => e instanceof WebAuthnError && e.reason === "cbor");
});

await test("DER signatures are read strictly", () => {
  const r = new Uint8Array(32).fill(0x11);
  const s = new Uint8Array(32).fill(0x22);
  const good = rawToDer(Uint8Array.of(...r, ...s));
  assert.deepEqual(derToRaw(good), Uint8Array.of(...r, ...s));
  const high = rawToDer(Uint8Array.of(...new Uint8Array(32).fill(0x81), ...s));
  assert.equal(high[3], 33, "a high bit gets a leading zero");
  assert.deepEqual(derToRaw(high)?.slice(0, 32), new Uint8Array(32).fill(0x81));
  const short = rawToDer(Uint8Array.of(...new Uint8Array(31), 5, ...s));
  assert.deepEqual(derToRaw(short)?.slice(0, 32), Uint8Array.of(...new Uint8Array(31), 5), "a short integer is left-padded");
  assert.equal(derToRaw(Uint8Array.of(...good, 0)), null, "trailing bytes");
  assert.equal(derToRaw(good.slice(0, -1)), null, "cut short");
  assert.equal(derToRaw(Uint8Array.of(0x31, ...good.slice(1))), null, "not a SEQUENCE");
  assert.equal(derToRaw(Uint8Array.of(0x30, 0x81, 0x44, ...good.slice(2))), null, "a long-form length");
  const negative = Uint8Array.of(0x30, 0x44, 0x02, 0x20, 0x81, ...new Uint8Array(31), 0x02, 0x20, ...s);
  assert.equal(derToRaw(negative), null, "a negative integer");
  const padded = Uint8Array.of(0x30, 0x45, 0x02, 0x21, 0x00, 0x11, ...new Uint8Array(31), 0x02, 0x20, ...s);
  assert.equal(derToRaw(padded), null, "an unneeded leading zero");
  const long = Uint8Array.of(0x30, 0x46, 0x02, 0x22, 0x00, 0x00, 0x81, ...new Uint8Array(31), 0x02, 0x20, ...s);
  assert.equal(derToRaw(long), null, "more than 33 bytes");
  assert.equal(derToRaw(new Uint8Array()), null);
  const wide = Uint8Array.of(0x30, 0x46, 0x02, 0x22, 0x00, 0x81, ...new Uint8Array(32), 0x02, 0x20, ...s);
  assert.equal(derToRaw(wide), null, "a 34-byte integer");
});

console.log(`\n${passed} tests passed`);
