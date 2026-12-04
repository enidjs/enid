/**
 * A software authenticator for tests (WebAuthn §6): makes passkeys with Web Crypto and answers
 * both ceremonies the way a browser and a platform authenticator would, with switches to get any
 * one thing wrong. Tests only.
 */
import { cbor, type Enc } from "./cbor-encode";
import { sha256, toBase64url, concat } from "../src/webauthn/bytes";

export type Alg = -7 | -8 | -257;

export interface Passkey {
  alg: Alg;
  credentialId: Uint8Array;
  privateKey: CryptoKey;
  cose: Uint8Array;
  userHandle: Uint8Array;
  counter: number;
  backupEligible: boolean;
}

const u8 = (b: ArrayBuffer) => new Uint8Array(b);

async function keyPair(alg: Alg): Promise<{ privateKey: CryptoKey; cose: Uint8Array }> {
  if (alg === -7) {
    const k = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const raw = u8(await crypto.subtle.exportKey("raw", k.publicKey));
    const cose = cbor(
      new Map<number, Enc>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, raw.slice(1, 33)],
        [-3, raw.slice(33, 65)],
      ]),
    );
    return { privateKey: k.privateKey, cose };
  }
  if (alg === -8) {
    const k = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const raw = u8(await crypto.subtle.exportKey("raw", k.publicKey));
    return {
      privateKey: k.privateKey,
      cose: cbor(
        new Map<number, Enc>([
          [1, 1],
          [3, -8],
          [-1, 6],
          [-2, raw],
        ]),
      ),
    };
  }
  const k = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", k.publicKey);
  const b = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  return {
    privateKey: k.privateKey,
    cose: cbor(
      new Map<number, Enc>([
        [1, 3],
        [3, -257],
        [-1, b(jwk.n as string)],
        [-2, b(jwk.e as string)],
      ]),
    ),
  };
}

/** Raw r ‖ s (Web Crypto) to DER (what authenticators send). */
export function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (x: Uint8Array) => {
    let i = 0;
    while (i < x.length - 1 && x[i] === 0) i++;
    let v: Uint8Array = x.slice(i);
    if ((v[0] as number) & 0x80) v = concat(new Uint8Array([0]), v);
    return concat(new Uint8Array([0x02, v.length]), v);
  };
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

async function sign(p: Passkey, data: Uint8Array): Promise<Uint8Array> {
  if (p.alg === -7) return rawToDer(u8(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, p.privateKey, data as BufferSource)));
  if (p.alg === -8) return u8(await crypto.subtle.sign({ name: "Ed25519" }, p.privateKey, data as BufferSource));
  return u8(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, p.privateKey, data as BufferSource));
}

export interface Faults {
  type?: string;
  origin?: string;
  challenge?: string;
  crossOrigin?: unknown;
  topOrigin?: string;
  rpId?: string;
  flags?: number;
  counter?: number;
  credentialIdInAuthData?: Uint8Array;
  signWithOtherChallenge?: string;
  extraAuthData?: Uint8Array;
  userHandle?: string | null;
  fmt?: string;
  attStmt?: Enc;
  clientDataExtra?: Record<string, unknown>;
  corruptSignature?: boolean;
  /** Registration only: leave out the attested credential data entirely. */
  noAttestedData?: boolean;
  transports?: string[];
}

export const FLAGS = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40, ED: 0x80 };

function clientData(type: string, challenge: string, origin: string, f: Faults): Uint8Array {
  const c: Record<string, unknown> = { type: f.type ?? type, challenge: f.challenge ?? challenge, origin: f.origin ?? origin };
  if (f.crossOrigin !== undefined) c.crossOrigin = f.crossOrigin;
  else c.crossOrigin = false;
  if (f.topOrigin !== undefined) c.topOrigin = f.topOrigin;
  Object.assign(c, f.clientDataExtra ?? {});
  return new TextEncoder().encode(JSON.stringify(c));
}

const u32 = (n: number) => new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);

export class Authenticator {
  constructor(
    readonly rpId: string,
    readonly origin: string,
  ) {}

  /** A new passkey and the registration response for `challenge`. */
  async create(challenge: string, userHandle: Uint8Array, alg: Alg = -7, f: Faults = {}, backupEligible = true) {
    const { privateKey, cose } = await keyPair(alg);
    const credentialId = crypto.getRandomValues(new Uint8Array(32));
    const p: Passkey = { alg, credentialId, privateKey, cose, userHandle, counter: 0, backupEligible };
    const flags = f.flags ?? FLAGS.UP | FLAGS.UV | FLAGS.AT | (backupEligible ? FLAGS.BE | FLAGS.BS : 0);
    const id = f.credentialIdInAuthData ?? credentialId;
    const authData = concat(
      await sha256(f.rpId ?? this.rpId),
      new Uint8Array([flags]),
      u32(f.counter ?? 0),
      ...(f.noAttestedData ? [] : [new Uint8Array(16), new Uint8Array([id.length >> 8, id.length & 0xff]), id, cose]),
      f.extraAuthData ?? new Uint8Array(),
    );
    const attestationObject = cbor(
      new Map<string, Enc>([
        ["fmt", f.fmt ?? "none"],
        ["attStmt", f.attStmt ?? new Map()],
        ["authData", authData],
      ]),
    );
    const response = {
      id: toBase64url(credentialId),
      rawId: toBase64url(credentialId),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: toBase64url(clientData("webauthn.create", challenge, this.origin, f)),
        attestationObject: toBase64url(attestationObject),
        transports: f.transports ?? ["internal", "hybrid"],
      },
    };
    return { passkey: p, response };
  }

  /** The authentication response of `p` for `challenge`. Moves the counter forward (or not, with f.counter). */
  async get(p: Passkey, challenge: string, f: Faults = {}) {
    if (f.counter === undefined) p.counter += 1;
    const flags = f.flags ?? FLAGS.UP | FLAGS.UV | (p.backupEligible ? FLAGS.BE | FLAGS.BS : 0);
    const authData = concat(
      await sha256(f.rpId ?? this.rpId),
      new Uint8Array([flags]),
      u32(f.counter ?? p.counter),
      f.extraAuthData ?? new Uint8Array(),
    );
    const cd = clientData("webauthn.get", challenge, this.origin, f);
    const signedCd = f.signWithOtherChallenge ? clientData("webauthn.get", f.signWithOtherChallenge, this.origin, {}) : cd;
    let signature = await sign(p, concat(authData, await sha256(signedCd)));
    if (f.corruptSignature) {
      signature = signature.slice();
      signature[signature.length - 1] = (signature[signature.length - 1] as number) ^ 1;
    }
    return {
      id: toBase64url(p.credentialId),
      rawId: toBase64url(p.credentialId),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: toBase64url(cd),
        authenticatorData: toBase64url(authData),
        signature: toBase64url(signature),
        userHandle: f.userHandle === undefined ? toBase64url(p.userHandle) : f.userHandle,
      },
    };
  }
}
