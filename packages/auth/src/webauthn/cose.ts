/**
 * COSE public keys (RFC 9052/9053; WebAuthn §5.8.5) for the three algorithms Enid Auth accepts
 * (plan P3): ES256 (EC2, P-256), EdDSA (OKP, Ed25519), and RS256 (RSA, 2048 to 4096 bits).
 * Security-critical: a key is read strictly (exactly its parameters, the right sizes) and imported
 * into Web Crypto for verification only, which also checks that an EC point is on the curve.
 */
import { WebAuthnError } from "./bytes";
import { decodeCbor, isBytes, isMap, type CborMap } from "./cbor";
import type { CoseAlgorithm } from "@enidjs/identity";

export const ES256 = -7;
export const EDDSA = -8;
export const RS256 = -257;

export interface PublicKey {
  algorithm: CoseAlgorithm;
  /** Verifies a WebAuthn signature over `data` (authenticatorData ‖ SHA-256(clientDataJSON)). */
  verify(signature: Uint8Array, data: Uint8Array): Promise<boolean>;
}

const refuse = (message: string): never => {
  throw new WebAuthnError("public_key", `The passkey's public key is not usable: ${message}.`);
};

/** Exactly these labels, each present: an unknown or missing parameter is refused. */
function only(key: CborMap, labels: readonly number[]): void {
  if (key.size !== labels.length || !labels.every((l) => key.has(l)))
    refuse(`expected exactly the parameters ${labels.join(", ")}, got ${[...key.keys()].join(", ")}`);
}
function bytesOf(key: CborMap, label: number, length?: number): Uint8Array {
  const v = key.get(label);
  if (!isBytes(v)) return refuse(`parameter ${label} is not a byte string`);
  if (length !== undefined && v.length !== length) refuse(`parameter ${label} is ${v.length} bytes, not ${length}`);
  return v;
}

/** DER ECDSA-Sig-Value { r INTEGER, s INTEGER } to the 64-byte r ‖ s that Web Crypto verifies. */
export function derToRaw(der: Uint8Array): Uint8Array | null {
  let at = 0;
  const take = (): number | null => (at < der.length ? (der[at++] as number) : null);
  if (take() !== 0x30) return null;
  const seqLen = take();
  if (seqLen === null || seqLen >= 0x80 || seqLen !== der.length - 2) return null;
  const out = new Uint8Array(64);
  for (const offset of [0, 32]) {
    if (take() !== 0x02) return null;
    const n = take();
    if (n === null || n < 1 || n > 33 || at + n > der.length) return null;
    const int = der.subarray(at, at + n);
    at += n;
    // DER: no negative values, and no leading zero unless the next byte's high bit is set.
    if (((int[0] as number) & 0x80) !== 0) return null;
    if (int.length > 1 && int[0] === 0 && ((int[1] as number) & 0x80) === 0) return null;
    const value = int[0] === 0 ? int.subarray(1) : int;
    if (value.length > 32) return null;
    out.set(value, offset + 32 - value.length);
  }
  return at === der.length ? out : null;
}

const toArray = (b: Uint8Array): ArrayBuffer => b.slice().buffer as ArrayBuffer;
/** Web Crypto's key type, named without the DOM library (the Node and edge hosts have no DOM types). */
type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/**
 * Reads a COSE key, refusing any algorithm not in `allowed`, and imports it. Throws WebAuthnError
 * ("public_key") for anything else, including a point not on the curve.
 */
export async function importCoseKey(cose: Uint8Array, allowed: readonly CoseAlgorithm[] = [ES256, EDDSA, RS256]): Promise<PublicKey> {
  if (cose.length > 1536) refuse("it is longer than 1536 bytes");
  const { value } = decodeCbor(cose);
  if (!isMap(value)) return refuse("it is not a CBOR map");
  const kty = value.get(1);
  const alg = value.get(3);
  if (typeof alg !== "number" || !allowed.includes(alg as CoseAlgorithm))
    refuse(`algorithm ${String(alg)} is not one of ${allowed.join(", ")}`);

  if (alg === ES256) {
    if (kty !== 2 || value.get(-1) !== 1) refuse("ES256 needs an EC2 key on P-256 (kty 2, crv 1)");
    only(value, [1, 3, -1, -2, -3]);
    const point = new Uint8Array(65);
    point[0] = 0x04;
    point.set(bytesOf(value, -2, 32), 1);
    point.set(bytesOf(value, -3, 32), 33);
    let key: Key;
    try {
      key = await crypto.subtle.importKey("raw", toArray(point), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    } catch {
      return refuse("the point is not on P-256");
    }
    return {
      algorithm: ES256,
      async verify(signature, data) {
        const raw = derToRaw(signature);
        if (!raw) return false;
        return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, toArray(raw), toArray(data)).catch(() => false);
      },
    };
  }

  if (alg === EDDSA) {
    if (kty !== 1 || value.get(-1) !== 6) refuse("EdDSA needs an OKP key on Ed25519 (kty 1, crv 6)");
    only(value, [1, 3, -1, -2]);
    const x = bytesOf(value, -2, 32);
    let key: Key;
    try {
      key = await crypto.subtle.importKey("raw", toArray(x), { name: "Ed25519" }, false, ["verify"]);
    } catch {
      return refuse("the Ed25519 key is invalid");
    }
    return {
      algorithm: EDDSA,
      verify: async (signature, data) =>
        signature.length === 64 && crypto.subtle.verify({ name: "Ed25519" }, key, toArray(signature), toArray(data)).catch(() => false),
    };
  }

  // RS256
  if (kty !== 3) refuse("RS256 needs an RSA key (kty 3)");
  only(value, [1, 3, -1, -2]);
  const n = bytesOf(value, -1);
  const e = bytesOf(value, -2);
  // 2048 to 4096 bits, counted exactly (a modulus need not fill its last byte), with no leading zero byte.
  const bits = n.length === 0 || n[0] === 0 ? 0 : (n.length - 1) * 8 + (32 - Math.clz32(n[0] as number));
  if (bits < 2048 || bits > 4096 || ((n[n.length - 1] as number) & 1) === 0)
    refuse(`the RSA modulus must be an odd number of 2048 to 4096 bits with no leading zero byte, got ${bits} bits`);
  const exponent = [...e].reduce((v, b) => v * 256 + b, 0);
  if (e.length < 1 || e.length > 4 || e[0] === 0 || exponent < 3 || exponent % 2 === 0)
    refuse("the RSA exponent is not an odd number of at least 3");
  const b64 = (b: Uint8Array) =>
    btoa(String.fromCharCode(...b))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  let key: Key;
  try {
    key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: b64(n), e: b64(e), alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    return refuse("the RSA key is invalid");
  }
  return {
    algorithm: RS256,
    verify: async (signature, data) =>
      signature.length === n.length &&
      crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, toArray(signature), toArray(data)).catch(() => false),
  };
}
