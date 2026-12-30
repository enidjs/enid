/**
 * Where Enid Auth keeps its records: one project's accounts, passkeys, sessions, email tokens,
 * recovery codes, and challenges (plan Part 2). @enidjs/postgres implements it under row-level
 * security (migration 0022); @enidjs/auth has an in-memory one for development and tests.
 *
 * Every change is one-way (revoked, consumed, used, disabled), and each "consume" or "use" is a
 * single conditional write: when two requests race for one token or code, exactly one wins. Hashes
 * are SHA-256 of the secret, 64 lowercase hex characters. Nothing here decides who may do what;
 * that is decide()'s (AGENTS.md rule 3).
 */
import type {
  Account,
  AccountKind,
  Challenge,
  ChallengePurpose,
  CoseAlgorithm,
  EmailPurpose,
  EmailToken,
  Passkey,
  RecoveryCode,
  SessionMethod,
  SessionRecord,
  StaffRole,
} from "./types";

export interface NewAccount {
  /**
   * The id to give the account, when the caller chose it before the account existed: an
   * enrollment's passkey is made for its user handle before the account is stored. A UUID.
   */
  id?: string;
  kind: AccountKind;
  role: StaffRole | null;
  email: string | null;
  displayName: string;
}

export interface NewPasskey {
  accountId: string;
  credentialId: string;
  publicKey: string;
  algorithm: CoseAlgorithm;
  signCount: number;
  transports: string[];
  backupEligible: boolean;
  backedUp: boolean;
  label: string;
}

export interface NewSession {
  accountId: string;
  kind: AccountKind;
  method: SessionMethod;
  /** SHA-256 of the session token. */
  hash: string;
  /** Milliseconds from now (database clock) to the absolute end. */
  ttlMs: number;
  userAgent: string;
}

export interface NewEmailToken {
  purpose: EmailPurpose;
  email: string | null;
  accountId: string | null;
  role: StaffRole | null;
  hash: string;
  /** Milliseconds from now until it may be used (0 for at once). */
  delayMs: number;
  /** Milliseconds from now until it expires. */
  ttlMs: number;
}

export interface NewChallenge {
  purpose: ChallengePurpose;
  accountId: string | null;
  emailTokenId: string | null;
  challenge: string;
  ttlMs: number;
}

/** A unique value (an email or a credential id) is already taken in this project. */
export class IdentityConflictError extends Error {
  override name = "IdentityConflictError";
  constructor(
    readonly what: "email" | "credential",
    message: string,
  ) {
    super(message);
  }
}

export interface IdentityStore {
  /** The store's clock (the database's), so every lifetime is measured on one clock. */
  now(): Promise<Date>;

  /* Accounts */
  /** Throws IdentityConflictError("email") when the address belongs to another account. */
  createAccount(a: NewAccount): Promise<Account>;
  getAccount(id: string): Promise<Account | null>;
  /** By normalized email, compared case-insensitively. */
  findAccountByEmail(email: string): Promise<Account | null>;
  /** How many enabled accounts hold this role (to keep an owner). */
  countRole(role: StaffRole): Promise<number>;
  /** The enabled owner accounts with no address, which only the owner secret makes, newest first. */
  listOwnersBySecret(): Promise<Account[]>;
  /** Sets disabled_at once; false if it was already disabled or does not exist. */
  disableAccount(id: string): Promise<boolean>;

  /* Passkeys */
  /** Throws IdentityConflictError("credential") when the credential id is already registered. */
  addPasskey(p: NewPasskey): Promise<Passkey>;
  /** An active (not revoked) passkey by its credential id. */
  findPasskey(credentialId: string): Promise<Passkey | null>;
  /** The account's passkeys, active first, newest first. */
  listPasskeys(accountId: string): Promise<Passkey[]>;
  /**
   * Records a use: the new sign count and backup state. Refused (false) when the passkey is revoked
   * or the count does not move forward (both zero is allowed: the authenticator does not count).
   */
  recordPasskeyUse(id: string, signCount: number, backedUp: boolean): Promise<boolean>;
  renamePasskey(id: string, accountId: string, label: string): Promise<boolean>;
  revokePasskey(id: string, accountId: string): Promise<boolean>;

  /* Sessions */
  createSession(s: NewSession): Promise<SessionRecord>;
  findSessionByHash(hash: string): Promise<SessionRecord | null>;
  getSession(id: string): Promise<SessionRecord | null>;
  /** Moves last_seen_at to now, at most once a minute. */
  touchSession(id: string): Promise<void>;
  revokeSession(id: string): Promise<boolean>;
  /** Revokes every active session of the account but `except`; returns how many. */
  revokeAccountSessions(accountId: string, except?: string): Promise<number>;
  /** The account's sessions that are not revoked or past their absolute end, newest first. */
  listSessions(accountId: string): Promise<SessionRecord[]>;

  /* Email tokens */
  createEmailToken(t: NewEmailToken): Promise<EmailToken>;
  /** By hash, whatever its state (to say why it cannot be used). */
  findEmailToken(hash: string): Promise<EmailToken | null>;
  /**
   * Uses a token once: only if it has one of `purposes`, is neither consumed nor revoked, its
   * notBefore has passed, and it has not expired. Returns it, or null.
   */
  consumeEmailToken(hash: string, purposes: readonly EmailPurpose[]): Promise<EmailToken | null>;
  /** Revokes the account's unused tokens of one purpose (a passkey sign-in cancels recovery). */
  revokeEmailTokens(accountId: string, purpose: EmailPurpose): Promise<number>;

  /* Recovery codes */
  /** Stores a new batch and revokes every unused code of the account's earlier batches, together. */
  replaceRecoveryCodes(accountId: string, batch: string, hashes: readonly string[]): Promise<RecoveryCode[]>;
  /** Uses a code once: returns it, or null when it is unknown, used, or revoked. */
  useRecoveryCode(hash: string): Promise<RecoveryCode | null>;
  /** How many of the account's codes are still usable. */
  countRecoveryCodes(accountId: string): Promise<number>;

  /* Challenges */
  createChallenge(c: NewChallenge): Promise<Challenge>;
  /** Uses a challenge once: only with this purpose, unconsumed and unexpired. */
  consumeChallenge(id: string, purpose: ChallengePurpose): Promise<Challenge | null>;
}
