/**
 * The secrets of Enid Auth: made from 32 (or 10) random bytes, shown once, stored as SHA-256 hex.
 * Formats are @enidjs/identity's (rules.ts).
 */
import { CROCKFORD, EMAIL_TOKEN_PREFIX, RECOVERY_CODES_PER_BATCH, SESSION_TOKEN_PREFIX, formatRecoveryCode } from "@enidjs/identity";
import { hex, sha256, toBase64url } from "./webauthn/bytes";

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

export const newSessionToken = (): string => `${SESSION_TOKEN_PREFIX}${toBase64url(random(32))}`;
export const newEmailToken = (): string => `${EMAIL_TOKEN_PREFIX}${toBase64url(random(32))}`;
/** 32 random bytes, base64url: a WebAuthn challenge. */
export const newChallenge = (): string => toBase64url(random(32));

/** One recovery code: 80 random bits as 16 Crockford characters (canonical, without hyphens). */
export function newRecoveryCode(): string {
  const bytes = random(10);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return out;
}

/** A batch of recovery codes: canonical (to hash) and formatted (to show once). */
export function newRecoveryCodes(): { canonical: string[]; shown: string[] } {
  const canonical = Array.from({ length: RECOVERY_CODES_PER_BATCH }, newRecoveryCode);
  return { canonical, shown: canonical.map(formatRecoveryCode) };
}

/** SHA-256 of a secret, lowercase hex: what the store keeps. */
export const hashSecret = async (secret: string): Promise<string> => hex(await sha256(secret));

/** A UUID as 16 bytes, base64url: an account's WebAuthn user handle. */
export function userHandleOf(accountId: string): string {
  const hexits = accountId.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hexits)) throw new Error(`An account id is a UUID, got ${JSON.stringify(accountId)}.`);
  return toBase64url(Uint8Array.from(hexits.match(/../g) as string[], (x) => parseInt(x, 16)));
}
