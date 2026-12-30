/**
 * The records of Enid Auth (design: docs/proposals/2026-12-01-enid-identity.md §1; plan Part 1).
 *
 * Pure types: no imports, no I/O. Times are ISO 8601 strings from the database clock. Secrets never
 * appear here: a session token, an email token, and a recovery code exist in plain form only once,
 * when they are made, and are stored as their SHA-256 hash (lowercase hex).
 */

/** Staff operate the app (the four roles); visitors are the app's own customers. */
export type AccountKind = "staff" | "visitor";

/** The roles of SPEC §9. Only staff have one. Kept equal to core's Role (constants test). */
export type StaffRole = "owner" | "admin" | "editor" | "viewer";

export const ACCOUNT_KINDS: readonly AccountKind[] = ["staff", "visitor"];
export const STAFF_ROLES: readonly StaffRole[] = ["owner", "admin", "editor", "viewer"];

export interface Account {
  /** A UUID. The actor id of every request this account makes. */
  id: string;
  kind: AccountKind;
  /** Staff only; null for a visitor. */
  role: StaffRole | null;
  /** Normalized (normalizeEmail), or null for an account with none (an owner enrolled by secret). */
  email: string | null;
  /** Plain text the person chose, at most 80 characters. Shown as text, never as markup. */
  displayName: string;
  createdAt: string;
  disabledAt: string | null;
}

/** The COSE algorithms Enid Auth accepts (plan P3): ES256, EdDSA (Ed25519), RS256. */
export type CoseAlgorithm = -7 | -8 | -257;
export const COSE_ALGORITHMS: readonly CoseAlgorithm[] = [-7, -8, -257];

export interface Passkey {
  id: string;
  accountId: string;
  /** The WebAuthn credential id, base64url, at most 1023 bytes decoded. Unique in the project. */
  credentialId: string;
  /** The credential's COSE public key, base64url. */
  publicKey: string;
  algorithm: CoseAlgorithm;
  /** The authenticator's signature counter; 0 for authenticators that do not count. Never goes down. */
  signCount: number;
  /** AuthenticatorTransport values the browser reported, as hints only. */
  transports: string[];
  /** The BE flag at registration: the credential may be synced. */
  backupEligible: boolean;
  /** The BS flag at last use: the credential is backed up. */
  backedUp: boolean;
  /** Plain text, at most 80 characters, e.g. "MacBook". */
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/**
 * How a session was signed in. Only a passkey ceremony can count as a recent sign-in (step-up, plan
 * P7): "passkey" here, or "host_passkey" at the service that hosts this site.
 * - passkey: a WebAuthn ceremony with user verification;
 * - email: an email link (sign-in or sign-up);
 * - email_recovery: an email recovery link, after its delay (P8);
 * - recovery_code: a one-time recovery code;
 * - host: the owner, signed in at the service that hosts this site, which vouched for them;
 * - host_passkey: the same, just after a passkey ceremony there.
 */
export type SessionMethod = "passkey" | "email" | "email_recovery" | "recovery_code" | "host" | "host_passkey";
export const SESSION_METHODS: readonly SessionMethod[] = ["passkey", "email", "email_recovery", "recovery_code", "host", "host_passkey"];

export interface SessionRecord {
  id: string;
  accountId: string;
  /** The account's kind when the session began; a session never changes kind. */
  kind: AccountKind;
  method: SessionMethod;
  createdAt: string;
  /** When the person proved who they are for this session (the ceremony, link, or code). */
  authenticatedAt: string;
  lastSeenAt: string;
  /** The absolute end of the session. */
  expiresAt: string;
  revokedAt: string | null;
  /** A short description of the browser, for the person's list of sessions. Text only. */
  userAgent: string;
}

/**
 * What an email token is for.
 * - sign_in: a link to an existing account;
 * - sign_up: a visitor's first sign-in; the account is made when the link is used (the address is proven);
 * - recovery: email recovery of an account, usable only after notBefore (P8);
 * - enroll: a new staff account's first passkey (an owner invite by secret, or a staff invite);
 * - host, host_passkey: the owner arriving from the service that hosts this site. Never sent by
 *   email: that service sends the person's browser straight here with it.
 */
export type EmailPurpose = "sign_in" | "sign_up" | "recovery" | "enroll" | "host" | "host_passkey";
export const EMAIL_PURPOSES: readonly EmailPurpose[] = ["sign_in", "sign_up", "recovery", "enroll", "host", "host_passkey"];

export interface EmailToken {
  id: string;
  purpose: EmailPurpose;
  /** The address the link was sent to (normalized), or null for one the owner secret made. */
  email: string | null;
  /** The account it signs in to, or null for sign_up and enroll (made when used). */
  accountId: string | null;
  /** enroll only: the role of the staff account it makes. */
  role: StaffRole | null;
  createdAt: string;
  notBefore: string;
  expiresAt: string;
  consumedAt: string | null;
  revokedAt: string | null;
}

export interface RecoveryCode {
  id: string;
  accountId: string;
  /** The batch it was made in; a new batch revokes the old one. */
  batch: string;
  createdAt: string;
  usedAt: string | null;
  revokedAt: string | null;
}

/** A WebAuthn ceremony in progress. */
export type ChallengePurpose = "register" | "sign_in" | "enroll";
export const CHALLENGE_PURPOSES: readonly ChallengePurpose[] = ["register", "sign_in", "enroll"];

export interface Challenge {
  id: string;
  purpose: ChallengePurpose;
  /** register: the account adding a passkey. */
  accountId: string | null;
  /** enroll: the email token being used; consumed with the ceremony. */
  emailTokenId: string | null;
  /** 32 random bytes, base64url. Public once sent, so stored as is, and used once. */
  challenge: string;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
}
