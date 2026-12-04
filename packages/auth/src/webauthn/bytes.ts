/**
 * Bytes for WebAuthn: strict base64url, constant-time comparison, and SHA-256. Web Crypto only.
 */

/** Thrown for anything a ceremony's input gets wrong; `reason` is a stable code for audit and tests. */
export class WebAuthnError extends Error {
  override name = "WebAuthnError";
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

const B64URL = /^[A-Za-z0-9_-]*$/;

/**
 * Decodes unpadded base64url, refusing padding, other alphabets, and an impossible length, so one
 * value has exactly one encoding. `max` bounds the decoded size before anything is allocated.
 */
export function fromBase64url(s: unknown, max: number, what = "value"): Uint8Array {
  if (typeof s !== "string" || !B64URL.test(s) || s.length % 4 === 1)
    throw new WebAuthnError("encoding", `The ${what} is not base64url without padding.`);
  if (Math.floor((s.length * 3) / 4) > max) throw new WebAuthnError("too_large", `The ${what} is larger than ${max} bytes.`);
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new WebAuthnError("encoding", `The ${what} is not base64url.`);
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  // The canonical encoding only: unused low bits of the last character must be zero.
  if (toBase64url(out) !== s) throw new WebAuthnError("encoding", `The ${what} is not in canonical base64url.`);
  return out;
}

export function toBase64url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Equal bytes, in time that depends only on the length. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

export async function sha256(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
