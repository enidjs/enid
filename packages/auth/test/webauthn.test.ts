/**
 * The ceremonies (plan Task 3.2; threat T-36): the WebAuthn Level 3 test vectors (§16), a software
 * authenticator for each algorithm, and every check broken alone. Security-critical: never weaken
 * a case here to make a change pass.
 * Run: tsx test/webauthn.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  creationOptions,
  credentialIdOf,
  requestOptions,
  toBase64url,
  verifyAuthentication,
  verifyRegistration,
  type RelyingParty,
  type StoredCredential,
} from "../src/webauthn/index";
import { importCoseKey } from "../src/webauthn/cose";
import { decodeCbor, type CborMap } from "../src/webauthn/cbor";
import { concat, sha256, WebAuthnError } from "../src/webauthn/bytes";
import { Authenticator, FLAGS, type Alg, type Faults, type Passkey } from "./authenticator";
import { cbor, type Enc } from "./cbor-encode";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const h = (s: string) => Uint8Array.from((s.match(/../g) ?? []).map((x) => parseInt(x, 16)));
const b64 = (bytes: Uint8Array) => toBase64url(bytes);

/* ---------------------------------------------------------------------------------------------- */
/* The specification's test vectors                                                              */
/* ---------------------------------------------------------------------------------------------- */

interface Vector {
  section: string;
  registration: { challenge: string; credential_id: string; clientDataJSON: string; attestationObject: string };
  authentication: { challenge: string; authenticatorData: string; clientDataJSON: string; signature: string };
}
const fixture = JSON.parse(readFileSync(new URL("./vectors/webauthn-l3.json", import.meta.url), "utf8")) as {
  rpId: string;
  origin: string;
  vectors: Vector[];
};
const specRp: RelyingParty = { id: fixture.rpId, origins: [fixture.origin], name: "Example" };
const vector = (prefix: string) => fixture.vectors.find((v) => v.section.startsWith(`${prefix} `)) as Vector;
const registrationOf = (v: Vector) => {
  const id = b64(h(v.registration.credential_id));
  return {
    id,
    rawId: id,
    type: "public-key",
    clientExtensionResults: {},
    response: { clientDataJSON: b64(h(v.registration.clientDataJSON)), attestationObject: b64(h(v.registration.attestationObject)) },
  };
};
/** The COSE key inside a vector's registration (read directly, so refused vectors can be checked too). */
const coseOf = (v: Vector): Uint8Array => {
  const authData = (decodeCbor(h(v.registration.attestationObject)).value as CborMap).get("authData") as Uint8Array;
  const idLen = ((authData[53] as number) << 8) | (authData[54] as number);
  const start = 55 + idLen;
  return authData.slice(start, start + decodeCbor(authData.subarray(start), { whole: false }).length);
};

// What each vector must give: registered, or refused for this reason. Attestation is never used
// (plan P2), so the attestation formats register like "none" when their flags allow.
const REGISTRATION: Record<string, string> = {
  "16.2": "user_not_verified",
  "16.3": "ok",
  "16.4": "cross_origin",
  "16.5": "cross_origin",
  "16.6": "user_not_verified",
  "16.7": "ok",
  "16.8": "user_not_verified",
  "16.9": "too_large",
  "16.10": "ok",
  "16.11": "user_not_verified",
  "16.12": "user_not_verified",
  "16.13": "ok",
  "16.14": "ok",
  "16.15": "user_not_verified",
  "16.16": "user_not_verified",
};

await test("the WebAuthn Level 3 vectors: each registers, or is refused for its own reason", async () => {
  assert.equal(fixture.vectors.length, Object.keys(REGISTRATION).length);
  for (const v of fixture.vectors) {
    const key = v.section.split(" ")[0] as string;
    const r = await verifyRegistration({ response: registrationOf(v), challenge: b64(h(v.registration.challenge)), rp: specRp });
    assert.equal(r.ok ? "ok" : r.reason, REGISTRATION[key], v.section);
    if (r.ok) {
      assert.equal(r.credential.credentialId, b64(h(v.registration.credential_id)));
      assert.equal(r.credential.publicKey, b64(coseOf(v)));
    }
  }
});

await test("the vectors' signatures verify for ES256, RS256, and Ed25519; ES384, ES512, and Ed448 keys are refused", async () => {
  const unsupported = ["16.8", "16.9", "16.12"];
  for (const v of fixture.vectors) {
    const key = v.section.split(" ")[0] as string;
    if (unsupported.includes(key)) {
      await assert.rejects(importCoseKey(coseOf(v)), (e: Error) => e instanceof WebAuthnError && e.reason === "public_key", v.section);
      continue;
    }
    const k = await importCoseKey(coseOf(v));
    const a = v.authentication;
    const signed = concat(h(a.authenticatorData), await sha256(h(a.clientDataJSON)));
    assert.equal(await k.verify(h(a.signature), signed), true, `${v.section} verifies`);
    const tampered = signed.slice();
    tampered[0] = (tampered[0] as number) ^ 1;
    assert.equal(await k.verify(h(a.signature), tampered), false, `${v.section}: changed data`);
  }
});

await test("the vectors' sign-ins: full ceremonies where the vector verified the person, refusals where it did not", async () => {
  const want: Record<string, string> = {
    "16.3": "user_not_verified",
    "16.7": "ok",
    "16.10": "user_not_verified",
    "16.13": "ok",
    "16.14": "user_not_verified",
  };
  for (const [key, expected] of Object.entries(want)) {
    const v = vector(key);
    const reg = await verifyRegistration({ response: registrationOf(v), challenge: b64(h(v.registration.challenge)), rp: specRp });
    assert.ok(reg.ok, key);
    const handle = "dXNlcg";
    const credential: StoredCredential = { ...reg.credential, userHandle: handle };
    const response = {
      id: reg.credential.credentialId,
      rawId: reg.credential.credentialId,
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(h(v.authentication.clientDataJSON)),
        authenticatorData: b64(h(v.authentication.authenticatorData)),
        signature: b64(h(v.authentication.signature)),
        userHandle: handle,
      },
    };
    const r = await verifyAuthentication({ response, challenge: b64(h(v.authentication.challenge)), rp: specRp, credential });
    assert.equal(r.ok ? "ok" : r.reason, expected, v.section);
    // A vector's challenge is its own: any other is refused.
    const other = await verifyAuthentication({ response, challenge: b64(new Uint8Array(32)), rp: specRp, credential });
    assert.equal(other.ok, false, `${v.section}: another challenge`);
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* A software authenticator                                                                       */
/* ---------------------------------------------------------------------------------------------- */

const rp: RelyingParty = { id: "site.example", origins: ["https://site.example"], name: "Site" };
const auth = new Authenticator(rp.id, "https://site.example");
const challenge = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const userHandle = crypto.getRandomValues(new Uint8Array(16));

async function enroll(alg: Alg = -7, backupEligible = true) {
  const c = challenge();
  const made = await auth.create(c, userHandle, alg, {}, backupEligible);
  const r = await verifyRegistration({ response: made.response, challenge: c, rp });
  assert.ok(r.ok, r.ok ? "" : r.message);
  return { passkey: made.passkey, stored: { ...r.credential, userHandle: b64(userHandle) }, response: made.response, challenge: c };
}
const registerWith = async (f: Faults, alg: Alg = -7) => {
  const c = challenge();
  const made = await auth.create(c, userHandle, alg, f);
  return verifyRegistration({ response: made.response, challenge: c, rp });
};
const signIn = async (p: Passkey, stored: StoredCredential, f: Faults = {}, expected = challenge()) =>
  verifyAuthentication({ response: await auth.get(p, expected, f), challenge: expected, rp, credential: stored });

await test("each algorithm registers and signs in, and the counter moves forward", async () => {
  for (const alg of [-7, -8, -257] as const) {
    const { passkey, stored } = await enroll(alg);
    assert.equal(stored.algorithm, alg);
    assert.equal(stored.signCount, 0);
    assert.deepEqual(stored.transports, ["internal", "hybrid"]);
    assert.equal(stored.backupEligible, true);
    for (let i = 1; i <= 2; i++) {
      const r = await signIn(passkey, stored);
      assert.ok(r.ok, `${alg} sign-in ${i}: ${r.ok ? "" : r.message}`);
      assert.equal(r.signCount, i);
      stored.signCount = r.signCount;
    }
  }
});

await test("transports the site does not know are ignored, not refused (WebAuthn §5.8.4)", async () => {
  const c = challenge();
  const made = await auth.create(c, userHandle, -7, { transports: ["cable", "internal", "x".repeat(32)] });
  const r = await verifyRegistration({ response: made.response, challenge: c, rp });
  assert.ok(r.ok);
  assert.deepEqual(r.credential.transports, ["internal"]);
});

await test("a challenge under 16 bytes is never accepted, whatever the response says", async () => {
  const short = b64(new Uint8Array(8));
  const made = await auth.create(short, userHandle);
  const r = await verifyRegistration({ response: made.response, challenge: short, rp });
  assert.equal(r.ok ? "ok" : r.reason, "challenge");
});

await test("the browser may add members to clientDataJSON; they are ignored (WebAuthn §5.8.1)", async () => {
  assert.equal((await registerWith({ clientDataExtra: { other_keys_can_be_added_here: "x" } })).ok, true);
});

/* ---------------------------------------------------------------------------------------------- */
/* Registration: each check broken alone                                                         */
/* ---------------------------------------------------------------------------------------------- */

await test("registration: every check, broken alone, is refused with its reason", async () => {
  const cases: [string, Faults, string][] = [
    ["a sign-in's type", { type: "webauthn.get" }, "type"],
    ["another challenge", { challenge: challenge() }, "challenge"],
    ["a challenge that is not base64url", { challenge: "not+base64" }, "challenge"],
    ["another origin", { origin: "https://evil.example" }, "origin"],
    ["an origin with another port", { origin: "https://site.example:8443" }, "origin"],
    ["the http origin", { origin: "http://site.example" }, "origin"],
    ["a cross-origin frame", { crossOrigin: true }, "cross_origin"],
    ["crossOrigin not a boolean", { crossOrigin: "false" }, "cross_origin"],
    ["a top origin", { topOrigin: "https://evil.example" }, "cross_origin"],
    ["another RP ID", { rpId: "evil.example" }, "rp_id"],
    ["a parent domain's RP ID", { rpId: "example" }, "rp_id"],
    ["no user presence", { flags: FLAGS.UV | FLAGS.AT }, "user_present"],
    ["no user verification", { flags: FLAGS.UP | FLAGS.AT }, "user_not_verified"],
    ["backed up but not eligible", { flags: FLAGS.UP | FLAGS.UV | FLAGS.AT | FLAGS.BS }, "authenticator_data"],
    ["no attested credential (AT clear, data present)", { flags: FLAGS.UP | FLAGS.UV }, "authenticator_data"],
    ["no attested credential at all", { flags: FLAGS.UP | FLAGS.UV, noAttestedData: true }, "authenticator_data"],
    ["AT set but no credential data", { noAttestedData: true }, "authenticator_data"],
    ["a credential id of zero bytes", { credentialIdInAuthData: new Uint8Array(0) }, "credential_id"],
    ["another credential id inside", { credentialIdInAuthData: new Uint8Array(32).fill(7) }, "credential_id"],
    ["a credential id over 1023 bytes", { credentialIdInAuthData: new Uint8Array(1024) }, "credential_id"],
    ["bytes after the key", { extraAuthData: Uint8Array.of(0) }, "authenticator_data"],
    ["extensions flagged but missing", { flags: FLAGS.UP | FLAGS.UV | FLAGS.AT | FLAGS.ED }, "cbor"],
    ["extensions that are not a map", { flags: FLAGS.UP | FLAGS.UV | FLAGS.AT | FLAGS.ED, extraAuthData: cbor([1]) }, "authenticator_data"],
  ];
  for (const [name, f, reason] of cases) {
    const r = await registerWith(f);
    assert.equal(r.ok ? "ok" : r.reason, reason, name);
  }
  // Extensions, when flagged and well formed, are allowed (and not used).
  const ok = await registerWith({
    flags: FLAGS.UP | FLAGS.UV | FLAGS.AT | FLAGS.ED,
    extraAuthData: cbor(new Map<string, Enc>([["credProtect", 2]])),
  });
  assert.equal(ok.ok, true);
});

await test("registration: an attestation statement of any format is ignored, but the object must be {fmt, attStmt, authData}", async () => {
  assert.equal(
    (
      await registerWith({
        fmt: "packed",
        attStmt: new Map<string, Enc>([
          ["alg", -7],
          ["sig", new Uint8Array(70)],
        ]),
      })
    ).ok,
    true,
  );
  const c = challenge();
  const made = await auth.create(c, userHandle);
  const ao = decodeCbor(
    Uint8Array.from(atob(made.response.response.attestationObject.replace(/-/g, "+").replace(/_/g, "/")), (x) => x.charCodeAt(0)),
  ).value as Map<string, Enc>;
  const variants: Map<string, Enc>[] = [
    new Map([...ao, ["extra", 1]]),
    new Map([...ao].filter(([k]) => k !== "fmt")),
    new Map([...ao].map(([k, v]) => [k, k === "authData" ? "not bytes" : v] as [string, Enc])),
    new Map([...ao].map(([k, v]) => [k, k === "fmt" ? 1 : v] as [string, Enc])),
  ];
  for (const m of variants) {
    const response = { ...made.response, response: { ...made.response.response, attestationObject: b64(cbor(m)) } };
    const r = await verifyRegistration({ response, challenge: c, rp });
    assert.equal(r.ok ? "ok" : r.reason, "attestation");
  }
});

await test("registration: the JSON is strict, and every byte field is canonical base64url within its limit", async () => {
  const { response, challenge: c } = await (async () => {
    const ch = challenge();
    return { response: (await auth.create(ch, userHandle)).response, challenge: ch };
  })();
  const check = async (r: unknown, reason: string, name: string) => {
    const out = await verifyRegistration({ response: r, challenge: c, rp });
    assert.equal(out.ok ? "ok" : out.reason, reason, name);
  };
  await check({ ...response, extra: 1 }, "format", "an unknown member");
  await check({ ...response, response: { ...response.response, extra: 1 } }, "format", "an unknown response member");
  await check({ ...response, type: "password" }, "format", "another type");
  await check({ ...response, id: `${response.id}A` }, "format", "id and rawId differ");
  await check(
    { ...response, response: { ...response.response, clientDataJSON: `${response.response.clientDataJSON}=` } },
    "format",
    "padding",
  );
  await check(
    { ...response, response: { ...response.response, clientDataJSON: b64(new Uint8Array(4097)) } },
    "too_large",
    "an oversized clientDataJSON",
  );
  await check(
    { ...response, response: { ...response.response, clientDataJSON: b64(new TextEncoder().encode("[1]")) } },
    "client_data",
    "not an object",
  );
  await check(
    { ...response, response: { ...response.response, clientDataJSON: b64(Uint8Array.of(0xff, 0xfe)) } },
    "client_data",
    "not UTF-8",
  );
  await check({ ...response, response: { ...response.response, attestationObject: b64(cbor([1, 2])) } }, "attestation", "not a map");
  const nonCanonical = response.rawId.slice(0, -1) + String.fromCharCode(response.rawId.charCodeAt(response.rawId.length - 1) + 1);
  await check({ ...response, id: nonCanonical, rawId: nonCanonical }, "encoding", "unused bits set (two encodings of one id)");
  await check(null, "format", "nothing");
  await check("string", "format", "a string");
});

/* ---------------------------------------------------------------------------------------------- */
/* Authentication: each check broken alone                                                       */
/* ---------------------------------------------------------------------------------------------- */

await test("sign-in: every check, broken alone, is refused with its reason", async () => {
  const { passkey, stored } = await enroll(-7);
  const cases: [string, Faults, string][] = [
    ["a registration's type", { type: "webauthn.create" }, "type"],
    ["another challenge", { challenge: challenge() }, "challenge"],
    ["another origin", { origin: "https://evil.example" }, "origin"],
    ["a cross-origin frame", { crossOrigin: true }, "cross_origin"],
    ["a top origin", { topOrigin: "https://site.example" }, "cross_origin"],
    ["another RP ID", { rpId: "evil.example" }, "rp_id"],
    ["no user presence", { flags: FLAGS.UV | FLAGS.BE }, "user_present"],
    ["no user verification", { flags: FLAGS.UP | FLAGS.BE }, "user_not_verified"],
    ["a new credential inside a sign-in", { flags: FLAGS.UP | FLAGS.UV | FLAGS.BE | FLAGS.AT }, "authenticator_data"],
    ["bytes after the data", { extraAuthData: Uint8Array.of(0) }, "authenticator_data"],
    ["no longer backup-eligible", { flags: FLAGS.UP | FLAGS.UV }, "backup_eligibility"],
    ["a signature over another challenge", { signWithOtherChallenge: challenge() }, "signature"],
    ["a changed signature", { corruptSignature: true }, "signature"],
    ["no user handle", { userHandle: null }, "user_handle"],
    ["another account's user handle", { userHandle: b64(new Uint8Array(16)) }, "user_handle"],
  ];
  // A stored credential without a user handle is never matched, even by an empty one.
  const c0 = challenge();
  const empty = await verifyAuthentication({
    response: await auth.get(passkey, c0, { userHandle: "" }),
    challenge: c0,
    rp,
    credential: { ...stored, userHandle: "" },
  });
  assert.equal(empty.ok ? "ok" : empty.reason, "user_handle");
  for (const [name, f, reason] of cases) {
    const r = await signIn(passkey, stored, f);
    assert.equal(r.ok ? "ok" : r.reason, reason, name);
  }
});

await test("sign-in: the passkey must be the one stored, with its own key and algorithm", async () => {
  const one = await enroll(-7);
  const two = await enroll(-7);
  const c = challenge();
  const response = await auth.get(one.passkey, c);
  const swapped = await verifyAuthentication({
    response,
    challenge: c,
    rp,
    credential: { ...one.stored, publicKey: two.stored.publicKey },
  });
  assert.equal(swapped.ok ? "ok" : swapped.reason, "signature", "a key swapped for another passkey's");
  const other = await verifyAuthentication({ response, challenge: c, rp, credential: two.stored });
  assert.equal(other.ok ? "ok" : other.reason, "credential_id", "the response names another passkey");
  const wrongAlg = await verifyAuthentication({ response, challenge: c, rp, credential: { ...one.stored, algorithm: -8 } });
  assert.equal(wrongAlg.ok ? "ok" : wrongAlg.reason, "public_key", "the stored algorithm decides which key type is accepted");
});

await test("sign-in: a counter that does not move forward is refused as a possible copy; two zeros are not", async () => {
  const { passkey, stored } = await enroll(-7);
  const first = await signIn(passkey, stored);
  assert.ok(first.ok);
  stored.signCount = first.signCount;
  assert.equal((await signIn(passkey, stored, { counter: first.signCount })).ok ? "ok" : "refused", "refused", "the same count");
  const back = await signIn(passkey, stored, { counter: 0 });
  assert.equal(back.ok ? "ok" : back.reason, "counter", "a lower count (zero after counting)");
  const zero = await enroll(-8);
  for (let i = 0; i < 3; i++)
    assert.equal((await signIn(zero.passkey, zero.stored, { counter: 0 })).ok, true, "an authenticator that does not count");
});

await test("sign-in: a challenge is the caller's; a response replayed against a new challenge is refused", async () => {
  const { passkey, stored } = await enroll(-7);
  const c1 = challenge();
  const response = await auth.get(passkey, c1);
  assert.equal((await verifyAuthentication({ response, challenge: c1, rp, credential: stored })).ok, true);
  const replay = await verifyAuthentication({ response, challenge: challenge(), rp, credential: { ...stored, signCount: 0 } });
  assert.equal(replay.ok ? "ok" : replay.reason, "challenge");
});

await test("credentialIdOf reads only well-formed responses", async () => {
  const { passkey } = await enroll(-7);
  const response = await auth.get(passkey, challenge());
  assert.deepEqual(credentialIdOf(response), { credentialId: response.rawId, userHandle: response.response.userHandle });
  assert.equal(credentialIdOf({ ...response, id: "x" }), null);
  assert.equal(credentialIdOf({ ...response, extra: true }), null);
  assert.equal(credentialIdOf({}), null);
});

await test("the options ask for discoverable passkeys with user verification, no attestation, and list no credentials to sign in", () => {
  const c = challenge();
  const create = creationOptions({
    rp,
    challenge: c,
    userId: b64(userHandle),
    userName: "olive@example.com",
    userDisplayName: "Olive",
    exclude: [{ credentialId: "Y3JlZA", transports: ["internal"] }],
    timeoutMs: 300_000,
  });
  assert.deepEqual(create.authenticatorSelection, { residentKey: "required", requireResidentKey: true, userVerification: "required" });
  assert.equal(create.attestation, "none");
  assert.deepEqual(
    create.pubKeyCredParams.map((p) => p.alg),
    [-7, -8, -257],
  );
  assert.deepEqual(create.excludeCredentials, [{ type: "public-key", id: "Y3JlZA", transports: ["internal"] }]);
  assert.deepEqual(create.rp, { id: "site.example", name: "Site" });
  const get = requestOptions({ rp, challenge: c, timeoutMs: 300_000 });
  assert.deepEqual(get.allowCredentials, []);
  assert.equal(get.userVerification, "required");
  assert.equal(get.rpId, "site.example");
});

console.log(`\n${passed} tests passed`);
