/**
 * The two WebAuthn ceremonies, verified as WebAuthn Level 3 §7.1 (registration) and §7.2
 * (authentication) say, for a relying party that requires user verification and does not use
 * attestation (plan P1-P4). Security-critical: every check here has a test that breaks it alone
 * (test/webauthn.test.ts), and the spec's own test vectors pass through it.
 *
 * Stricter than §7.2 in one place: a sign-in whose authenticator data carries a new credential (AT)
 * is refused. An attestation object must be exactly {fmt, attStmt, authData}.
 *
 * What a caller does around these functions:
 * - registration: make a challenge (32 random bytes, single use, 5 minutes) bound to the account
 *   and the browser, send creationOptions(), then give the browser's JSON and the stored challenge
 *   to verifyRegistration(); store what it returns, refusing a credential id already registered
 *   (§7.1 step 25: the store's unique key does this).
 * - authentication: make a challenge, send requestOptions() (no credential list, so nobody learns
 *   which credentials exist), read the credential id with credentialIdOf(), look the passkey up,
 *   then give everything to verifyAuthentication(); store the new counter only if it succeeds.
 */
import { z } from "zod";
import type { CoseAlgorithm } from "@enidjs/identity";
import { equalBytes, fromBase64url, sha256, concat, toBase64url, WebAuthnError } from "./bytes";
import { decodeCbor, isBytes, isMap } from "./cbor";
import { importCoseKey, EDDSA, ES256, RS256 } from "./cose";

/** Who the browser must be talking to. */
export interface RelyingParty {
  /** The RP ID: this site's registrable domain or host, e.g. "example.org" (no scheme or port). */
  id: string;
  /** The exact origins pages may run on, e.g. ["https://example.org"]. */
  origins: readonly string[];
  /** A name people see in their passkey manager. */
  name: string;
}

export const ALGORITHMS: readonly CoseAlgorithm[] = [ES256, EDDSA, RS256];
const MAX_CLIENT_DATA = 4096;
const MAX_ATTESTATION = 65536;
const MAX_AUTH_DATA = 8192;
const MAX_CREDENTIAL_ID = 1023;
const MAX_SIGNATURE = 1024;

const UP = 0x01;
const UV = 0x04;
const BE = 0x08;
const BS = 0x10;
const AT = 0x40;
const ED = 0x80;

const B64 = z
  .string()
  .max(90_000)
  .regex(/^[A-Za-z0-9_-]*$/);
/** Hints only: values not in this list are ignored, as WebAuthn says (§5.8.4), never refused. */
const KNOWN_TRANSPORTS = ["usb", "nfc", "ble", "smart-card", "hybrid", "internal"];
const Transports = z.array(z.string().max(32)).max(8);
const Extensions = z
  .record(z.string(), z.unknown())
  .refine((v) => JSON.stringify(v).length <= 2048, "client extension results are too large");
const Attachment = z.enum(["platform", "cross-platform"]).nullable().optional();

/** RegistrationResponseJSON (WebAuthn Level 3 §5.1). Unknown members are refused (rule 6). */
const RegistrationJSON = z
  .object({
    id: B64,
    rawId: B64,
    type: z.literal("public-key"),
    authenticatorAttachment: Attachment,
    clientExtensionResults: Extensions,
    response: z
      .object({
        clientDataJSON: B64,
        attestationObject: B64,
        authenticatorData: B64.optional(),
        transports: Transports.optional(),
        publicKeyAlgorithm: z.number().int().optional(),
        publicKey: B64.optional(),
      })
      .strict(),
  })
  .strict();

/** AuthenticationResponseJSON (WebAuthn Level 3 §5.1). */
const AuthenticationJSON = z
  .object({
    id: B64,
    rawId: B64,
    type: z.literal("public-key"),
    authenticatorAttachment: Attachment,
    clientExtensionResults: Extensions,
    response: z
      .object({
        clientDataJSON: B64,
        authenticatorData: B64,
        signature: B64,
        userHandle: B64.nullable().optional(),
      })
      .strict(),
  })
  .strict();

export type Refusal = { ok: false; reason: string; message: string };
const refusal = (e: unknown): Refusal => {
  if (e instanceof WebAuthnError) return { ok: false, reason: e.reason, message: e.message };
  throw e;
};
const no = (reason: string, message: string): never => {
  throw new WebAuthnError(reason, message);
};

/** The parts of clientDataJSON a ceremony checks (§5.8.1). Other members are the browser's and are ignored. */
function checkClientData(bytes: Uint8Array, type: "webauthn.create" | "webauthn.get", challenge: Uint8Array, rp: RelyingParty): void {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return no("client_data", "clientDataJSON is not UTF-8 JSON.");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return no("client_data", "clientDataJSON is not a JSON object.");
  const c = data as Record<string, unknown>;
  if (c.type !== type) no("type", `This is not a ${type} ceremony (clientDataJSON type ${JSON.stringify(c.type)}).`);
  if (typeof c.challenge !== "string") return no("challenge", "clientDataJSON has no challenge.");
  let got: Uint8Array;
  try {
    got = fromBase64url(c.challenge, 64, "challenge");
  } catch {
    return no("challenge", "The challenge in clientDataJSON is not base64url.");
  }
  // A challenge this site issued is 32 random bytes; anything under 16 is a caller's mistake, refused.
  if (challenge.length < 16 || !equalBytes(got, challenge))
    no("challenge", "The challenge does not match the one this site issued. Start again.");
  if (typeof c.origin !== "string" || !rp.origins.includes(c.origin))
    no("origin", `The ceremony ran on ${JSON.stringify(String(c.origin).slice(0, 100))}, which is not this site.`);
  // Not in a cross-origin iframe: this site's sign-in runs only on its own pages.
  if (c.crossOrigin !== undefined && c.crossOrigin !== false) no("cross_origin", "The ceremony ran in a cross-origin frame.");
  if (c.topOrigin !== undefined) no("cross_origin", "The ceremony ran inside another site's page (topOrigin).");
}

interface AuthData {
  rpIdHash: Uint8Array;
  flags: number;
  signCount: number;
  attested?: { aaguid: Uint8Array; credentialId: Uint8Array; publicKey: Uint8Array };
}

/** Reads authenticator data (§6.1), refusing anything left over or missing. */
function parseAuthData(bytes: Uint8Array, expectAttested: boolean): AuthData {
  if (bytes.length < 37) no("authenticator_data", "The authenticator data is shorter than 37 bytes.");
  if (bytes.length > MAX_AUTH_DATA) no("authenticator_data", "The authenticator data is too large.");
  const flags = bytes[32] as number;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: AuthData = { rpIdHash: bytes.slice(0, 32), flags, signCount: view.getUint32(33) };
  let at = 37;
  if (Boolean(flags & AT) !== expectAttested)
    no(
      "authenticator_data",
      expectAttested ? "The registration carries no credential (AT is not set)." : "A sign-in must not carry a new credential (AT is set).",
    );
  if (flags & AT) {
    if (bytes.length < at + 18) no("authenticator_data", "The attested credential data is cut short.");
    const aaguid = bytes.slice(at, at + 16);
    const idLen = view.getUint16(at + 16);
    at += 18;
    if (idLen < 1 || idLen > MAX_CREDENTIAL_ID) no("credential_id", `A credential id is 1 to ${MAX_CREDENTIAL_ID} bytes, not ${idLen}.`);
    if (bytes.length < at + idLen) no("authenticator_data", "The credential id is cut short.");
    const credentialId = bytes.slice(at, at + idLen);
    at += idLen;
    const key = decodeCbor(bytes.subarray(at), { whole: false });
    out.attested = { aaguid, credentialId, publicKey: bytes.slice(at, at + key.length) };
    at += key.length;
  }
  if (flags & ED) {
    const ext = decodeCbor(bytes.subarray(at), { whole: false });
    if (!isMap(ext.value)) no("authenticator_data", "Authenticator extensions are not a CBOR map.");
    at += ext.length;
  }
  if (at !== bytes.length) no("authenticator_data", `${bytes.length - at} unexpected bytes at the end of the authenticator data.`);
  return out;
}

/** The checks both ceremonies make on the authenticator data (§7.1 steps 13-17, §7.2 steps 15-19). */
async function checkAuthData(a: AuthData, rp: RelyingParty): Promise<void> {
  if (!equalBytes(a.rpIdHash, await sha256(rp.id))) no("rp_id", "The passkey is for another site (RP ID hash).");
  if (!(a.flags & UP)) no("user_present", "The authenticator did not confirm a person was present.");
  if (!(a.flags & UV)) no("user_not_verified", "The authenticator did not verify the person (PIN or biometric). Use a passkey that does.");
  if (a.flags & BS && !(a.flags & BE)) no("authenticator_data", "The authenticator says it is backed up but cannot be.");
}

export interface RegisteredCredential {
  /** base64url */
  credentialId: string;
  /** The COSE key, base64url. */
  publicKey: string;
  algorithm: CoseAlgorithm;
  signCount: number;
  transports: string[];
  backupEligible: boolean;
  backedUp: boolean;
}

/** Verifies a registration ceremony (§7.1). `challenge` is the one this site issued, base64url. */
export async function verifyRegistration(input: {
  response: unknown;
  challenge: string;
  rp: RelyingParty;
}): Promise<{ ok: true; credential: RegisteredCredential } | Refusal> {
  try {
    const parsed = RegistrationJSON.safeParse(input.response);
    if (!parsed.success) return no("format", "The passkey response is not a WebAuthn registration in JSON form.");
    const r = parsed.data;
    if (r.id !== r.rawId) no("format", "The credential's id and rawId differ.");
    const rawId = fromBase64url(r.rawId, MAX_CREDENTIAL_ID, "credential id");
    checkClientData(
      fromBase64url(r.response.clientDataJSON, MAX_CLIENT_DATA, "clientDataJSON"),
      "webauthn.create",
      fromBase64url(input.challenge, 64, "challenge"),
      input.rp,
    );
    const { value } = decodeCbor(fromBase64url(r.response.attestationObject, MAX_ATTESTATION, "attestation object"));
    if (!isMap(value) || value.size !== 3 || typeof value.get("fmt") !== "string" || !isMap(value.get("attStmt")))
      return no("attestation", "The attestation object is not {fmt, attStmt, authData}.");
    const authBytes = value.get("authData");
    if (!isBytes(authBytes)) return no("attestation", "The attestation object has no authenticator data.");
    // The attestation statement is not verified or used (plan P2): only the key and flags are kept.
    const auth = parseAuthData(authBytes, true);
    await checkAuthData(auth, input.rp);
    const attested = auth.attested as NonNullable<AuthData["attested"]>;
    if (!equalBytes(attested.credentialId, rawId)) no("credential_id", "The credential id in the authenticator data is not the one sent.");
    const key = await importCoseKey(attested.publicKey, ALGORITHMS);
    return {
      ok: true,
      credential: {
        credentialId: toBase64url(rawId),
        publicKey: toBase64url(attested.publicKey),
        algorithm: key.algorithm,
        signCount: auth.signCount,
        transports: [...new Set((r.response.transports ?? []).filter((t) => KNOWN_TRANSPORTS.includes(t)))],
        backupEligible: Boolean(auth.flags & BE),
        backedUp: Boolean(auth.flags & BS),
      },
    };
  } catch (e) {
    return refusal(e);
  }
}

/**
 * The credential id and user handle a sign-in response names, so the caller can look the passkey
 * up before verifying. Null for anything that is not a well-formed response. Both are untrusted
 * until verifyAuthentication() succeeds.
 */
export function credentialIdOf(response: unknown): { credentialId: string; userHandle: string | null } | null {
  const parsed = AuthenticationJSON.safeParse(response);
  if (!parsed.success || parsed.data.id !== parsed.data.rawId) return null;
  try {
    const id = toBase64url(fromBase64url(parsed.data.rawId, MAX_CREDENTIAL_ID, "credential id"));
    return { credentialId: id, userHandle: parsed.data.response.userHandle ?? null };
  } catch {
    return null;
  }
}

export interface StoredCredential {
  credentialId: string;
  publicKey: string;
  algorithm: CoseAlgorithm;
  signCount: number;
  backupEligible: boolean;
  /** The user handle this site gave the credential (the account's id as bytes), base64url. */
  userHandle: string;
}

/**
 * Verifies an authentication ceremony (§7.2) against the passkey it names. A counter that does
 * not move forward is refused as a possible clone (unless both are zero: the authenticator does
 * not count). The caller stores signCount and backedUp only when this succeeds.
 */
export async function verifyAuthentication(input: {
  response: unknown;
  challenge: string;
  rp: RelyingParty;
  credential: StoredCredential;
}): Promise<{ ok: true; signCount: number; backedUp: boolean } | Refusal> {
  try {
    const parsed = AuthenticationJSON.safeParse(input.response);
    if (!parsed.success) return no("format", "The passkey response is not a WebAuthn sign-in in JSON form.");
    const r = parsed.data;
    if (r.id !== r.rawId || r.rawId !== input.credential.credentialId) no("credential_id", "The response is for another passkey.");
    const clientData = fromBase64url(r.response.clientDataJSON, MAX_CLIENT_DATA, "clientDataJSON");
    checkClientData(clientData, "webauthn.get", fromBase64url(input.challenge, 64, "challenge"), input.rp);
    const authBytes = fromBase64url(r.response.authenticatorData, MAX_AUTH_DATA, "authenticator data");
    const auth = parseAuthData(authBytes, false);
    await checkAuthData(auth, input.rp);
    const key = await importCoseKey(fromBase64url(input.credential.publicKey, 1536, "public key"), [input.credential.algorithm]);
    const signature = fromBase64url(r.response.signature, MAX_SIGNATURE, "signature");
    const signed = concat(authBytes, await sha256(clientData));
    if (!(await key.verify(signature, signed))) no("signature", "The passkey's signature does not verify.");
    // After the signature, so nobody learns these without the passkey. Discoverable sign-in sends no
    // credential list, so the user handle is required (§7.2 step 6), and a stored one must exist.
    if (!input.credential.userHandle || !r.response.userHandle || r.response.userHandle !== input.credential.userHandle)
      no("user_handle", "The passkey does not belong to the account it names.");
    if (Boolean(auth.flags & BE) !== input.credential.backupEligible)
      no("backup_eligibility", "The passkey's backup eligibility changed since it was registered.");
    const stored = input.credential.signCount;
    if ((auth.signCount !== 0 || stored !== 0) && auth.signCount <= stored)
      no(
        "counter",
        "The passkey's signature counter did not move forward: it may have been copied. Use another passkey or a recovery code.",
      );
    return { ok: true, signCount: auth.signCount, backedUp: Boolean(auth.flags & BS) };
  } catch (e) {
    return refusal(e);
  }
}

/** PublicKeyCredentialCreationOptionsJSON for a new passkey (§5.4). */
export function creationOptions(input: {
  rp: RelyingParty;
  challenge: string;
  /** The account id as bytes, base64url: opaque, and never an email address. */
  userId: string;
  /** What the passkey manager shows; the address or name the person gave. */
  userName: string;
  userDisplayName: string;
  /** The account's passkeys, so an authenticator that already holds one is not registered twice. */
  exclude: readonly { credentialId: string; transports: readonly string[] }[];
  timeoutMs: number;
}) {
  return {
    rp: { id: input.rp.id, name: input.rp.name },
    user: { id: input.userId, name: input.userName, displayName: input.userDisplayName },
    challenge: input.challenge,
    pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: "public-key" as const, alg })),
    timeout: input.timeoutMs,
    excludeCredentials: input.exclude.map((c) => ({ type: "public-key" as const, id: c.credentialId, transports: [...c.transports] })),
    authenticatorSelection: { residentKey: "required" as const, requireResidentKey: true, userVerification: "required" as const },
    attestation: "none" as const,
    hints: [] as string[],
    extensions: { credProps: true },
  };
}

/** PublicKeyCredentialRequestOptionsJSON for signing in (§5.5): no credential list (no enumeration). */
export function requestOptions(input: { rp: RelyingParty; challenge: string; timeoutMs: number }) {
  return {
    challenge: input.challenge,
    rpId: input.rp.id,
    timeout: input.timeoutMs,
    allowCredentials: [] as { type: "public-key"; id: string }[],
    userVerification: "required" as const,
    hints: [] as string[],
  };
}
