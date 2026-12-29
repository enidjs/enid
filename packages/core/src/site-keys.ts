/**
 * Site identity (BUILD_PLAN M4-8; SPEC §11.3; threats T-20 and T-21): the shapes shared by the
 * stores and the services. Pure: the cryptography is in @enidjs/server (site-keys.ts, signatures.ts).
 *
 * A site proves who it is with an Ed25519 key pair. The database holds the public key and a
 * reference to the private one, never the private key itself. The public keys are served at
 * /_enid/jwks.json on the site's own domain, so whoever can read them over https knows which
 * domain they belong to: a site's name to other sites is its domain.
 */
import { z } from "zod";
import { normalHost, allowlistEntryProblem } from "./egress";

/** What a signature may claim, in seconds (SPEC §11.3). */
export const SIGNATURE_LIMITS = Object.freeze({
  /** The longest a signature may be valid: expires minus created. */
  maxValiditySeconds: 300,
  /** How far two sites' clocks may differ. */
  clockSkewSeconds: 60,
});

/**
 * How long a replaced key is still published, in ms. Longer than another site may keep a key it
 * read (PEER_KEYS_TTL_MS) and a signature may live, so nothing signed just before a rotation is refused.
 */
export const SITE_KEY_OVERLAP_MS = 24 * 60 * 60 * 1000;
/** How long a site may go on using keys it read from another site: a revoked key is refused at most this much later. */
export const PEER_KEYS_TTL_MS = 5 * 60 * 1000;

/** 32 bytes in base64url without padding, in the one way that encodes them (the last character has two unused bits). */
const KEY_BYTES = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/** A public key as published: exactly these members. The key id is the key's RFC 7638 thumbprint. */
export const SitePublicJwk = z
  .object({
    kty: z.literal("OKP"),
    crv: z.literal("Ed25519"),
    x: z.string().regex(KEY_BYTES),
    kid: z.string().regex(KEY_BYTES),
    use: z.literal("sig"),
    alg: z.literal("Ed25519"),
  })
  .strict();
export type SitePublicJwk = z.infer<typeof SitePublicJwk>;

/** active signs; retiring no longer signs and is still published for the overlap; revoked is neither, for good. */
export const SITE_KEY_STATUSES = ["active", "retiring", "revoked"] as const;
export type SiteKeyStatus = (typeof SITE_KEY_STATUSES)[number];

export interface SiteKey {
  keyId: string;
  publicJwk: SitePublicJwk;
  /** Names the private key in the secret broker. Never the key itself. */
  secretRef: string;
  status: SiteKeyStatus;
  createdAt: string;
}

export type NewSiteKey = Pick<SiteKey, "keyId" | "publicJwk" | "secretRef">;

export interface SiteKeyStore {
  /** The project's keys, newest first (at most 100). */
  siteKeys(projectId: string): Promise<SiteKey[]>;
  /**
   * Makes `next` the active key and moves the one it replaces to `replaced`, in one step, only
   * when the active key is still `expected` (null: there is none). False, changing nothing, when
   * it is not: two processes that both start a rotation make one new key, not two.
   */
  replaceActiveSiteKey(
    projectId: string,
    next: NewSiteKey,
    expected: string | null,
    replaced: Exclude<SiteKeyStatus, "active">,
  ): Promise<boolean>;
  /** Revokes keys that are retiring. Returns the ids this call revoked. An active key is only ever replaced. */
  revokeRetiringSiteKeys(projectId: string, keyIds: readonly string[]): Promise<string[]>;
}

/** One signed request between two sites, as each side records it. */
export interface NewExchange {
  direction: "inbound" | "outbound";
  /** The other site's domain. */
  peer: string;
  action: string;
  nonce: string;
  /** SHA-256, in hex, of what was signed: it covers the method, the address, and the body's digest. */
  requestHash: string;
  status: "accepted" | "denied" | "failed";
  reason?: string;
  linkId?: string;
  /** The record of consent that personal data crossed with (M4-10): its id on the site that sent it. */
  consentRef?: string;
}

export interface ExchangeStore {
  /**
   * Records a signed request and claims its nonce, in one step. False when this peer's nonce was
   * already recorded: the request is a replay, and must not be acted on (I7).
   */
  recordExchange(projectId: string, exchange: NewExchange): Promise<boolean>;
  /** How many requests for these actions were accepted from a site since then, for a daily limit (M4-10). */
  acceptedExchanges(projectId: string, peer: string, actions: readonly string[], since: Date): Promise<number>;
}

/**
 * The domain of a site's address, as other sites name it, or null when it cannot be one: only
 * https on the usual port, a host name with a dot (never an IP address), and nothing after it.
 */
export function siteDomain(address: string): string | null {
  const host = /^https:\/\/([^/?#@:\s]+)(?::443)?\/?$/i.exec(address)?.[1]?.toLowerCase();
  return host && isSiteDomain(host) ? host : null;
}

/** A site is named by its domain wherever an actor is, and an actor's id has at most 128 characters. */
const MAX_DOMAIN = 128;

/** Whether text is a domain as siteDomain gives it: lowercase, no port, no wildcard, no trailing dot. */
export function isSiteDomain(text: string): boolean {
  return (
    text.length <= MAX_DOMAIN &&
    text === normalHost(text.trim()) &&
    text.includes(".") &&
    !/[*:]/.test(text) &&
    allowlistEntryProblem(text) === null
  );
}
