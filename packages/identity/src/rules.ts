/**
 * The rules of Enid Auth, as pure functions (plan Part 1, decisions P4-P9).
 *
 * Nothing here reads a clock, a database, or a request: every input is passed in, so each rule is
 * tested at its edges. Enid Auth decides who a request is; what that person may do is decide()'s
 * (AGENTS.md rule 3). Security-critical: change only with tests.
 */
import type { Account, AccountKind, Passkey, SessionMethod, SessionRecord } from "./types";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How recent a passkey sign-in must be to count as step-up. Equal to core's STEP_UP_WINDOW_MS. */
export const STEP_UP_WINDOW_MS = 10 * MINUTE;

/** Session lifetimes by kind: idle (since last seen) and absolute (since sign-in). */
export const SESSION_LIFETIMES: Readonly<Record<AccountKind, { idleMs: number; absoluteMs: number }>> = {
  staff: { idleMs: 12 * HOUR, absoluteMs: 7 * DAY },
  visitor: { idleMs: 7 * DAY, absoluteMs: 30 * DAY },
};
/** The longest any session may live (the database refuses more). */
export const MAX_SESSION_MS = 30 * DAY;
/** last_seen_at moves at most this often. */
export const TOUCH_INTERVAL_MS = MINUTE;

export const LIFETIMES = {
  /** A WebAuthn challenge (P10). */
  challengeMs: 5 * MINUTE,
  /** A sign-in or sign-up link. */
  emailLinkMs: 15 * MINUTE,
  /** An owner's enrollment link, minted with the owner secret (P11). */
  ownerEnrollMs: HOUR,
  /** The owner's way in from the service that hosts this site: their browser goes straight there. */
  hostLinkMs: MINUTE,
  /** How long a session from the hosting service lives: coming back takes one press. */
  hostSessionMs: 12 * HOUR,
  /** A staff invite, sent by email. */
  inviteMs: 72 * HOUR,
  /** Email recovery of an account with a passkey waits this long (P8)... */
  recoveryDelayMs: 24 * HOUR,
  /** ...and its link then works until this long after it was sent. */
  recoveryExpiresMs: 72 * HOUR,
  /**
   * How long after signing in a session may add a passkey without step-up: after a recovery, a
   * visitor's email sign-in, or to an account with none yet. A stolen older session cannot.
   */
  freshSignInMs: 10 * MINUTE,
} as const;
/** The longest any email token may live (the database refuses more). */
export const MAX_EMAIL_TOKEN_MS = 72 * HOUR;

/** Recovery codes per batch. */
export const RECOVERY_CODES_PER_BATCH = 10;

/* ---------------------------------------------------------------------------------------------- */
/* Sessions                                                                                       */
/* ---------------------------------------------------------------------------------------------- */

export type SessionState = "active" | "revoked" | "expired" | "idle" | "invalid";

const time = (iso: string): number => Date.parse(iso);
/** The clock skew tolerated between a row's times and `now` (both come from the store's clock). */
export const CLOCK_SKEW_MS = 5_000;

/**
 * Whether a session may be used at `now`. "invalid" covers times that cannot be read or are out of
 * order (a session from the future), so a bad row never counts as signed in.
 */
export function sessionState(s: SessionRecord, now: Date): SessionState {
  const created = time(s.createdAt);
  const seen = time(s.lastSeenAt);
  const expires = time(s.expiresAt);
  const authenticated = time(s.authenticatedAt);
  const at = now.getTime();
  if (![created, seen, expires, authenticated].every(Number.isFinite)) return "invalid";
  // Out of order: a session from the future, signed in after it began, or seen before it began.
  if (created > at + CLOCK_SKEW_MS || authenticated > created || seen < created || seen > at + CLOCK_SKEW_MS) return "invalid";
  if (s.revokedAt !== null) return "revoked";
  // Own keys only: a kind such as "constructor" must not find a prototype's member.
  if (!Object.hasOwn(SESSION_LIFETIMES, s.kind)) return "invalid";
  const life = SESSION_LIFETIMES[s.kind];
  if (at >= expires || at >= created + life.absoluteMs) return "expired";
  if (at >= Math.max(seen, created) + life.idleMs) return "idle";
  return "active";
}

/** The sign-in methods that are a passkey ceremony: here, or at the hosting service moments before. */
const CEREMONIES: ReadonlySet<SessionMethod> = new Set<SessionMethod>(["passkey", "host_passkey"]);
export const isCeremony = (method: SessionMethod): boolean => CEREMONIES.has(method);

/**
 * Step-up (P6, P7): an active session from a passkey ceremony within STEP_UP_WINDOW_MS. An email
 * link, a recovery code, or the hosting service's word without a ceremony ("host") never counts,
 * and a sign-in time in the future never counts.
 */
export function isSteppedUp(s: SessionRecord, now: Date): boolean {
  if (!isCeremony(s.method) || sessionState(s, now) !== "active") return false;
  const at = time(s.authenticatedAt);
  return Number.isFinite(at) && at <= now.getTime() && now.getTime() - at <= STEP_UP_WINDOW_MS;
}

/** Whether a sign-in method came from recovery (a code, or an email recovery link after its delay). */
const RECOVERY_METHODS: ReadonlySet<SessionMethod> = new Set<SessionMethod>(["recovery_code", "email_recovery"]);

/* ---------------------------------------------------------------------------------------------- */
/* Security settings                                                                              */
/* ---------------------------------------------------------------------------------------------- */

export type SettingDecision =
  | { ok: true; via: "step_up" | "first_passkey" | "recovery" | "visitor_email" }
  | { ok: false; reason: "not_signed_in" | "step_up_required" | "last_passkey" | "disabled" };

const activePasskeys = (passkeys: readonly Pick<Passkey, "revokedAt">[]): number => passkeys.filter((p) => p.revokedAt === null).length;

/** The common part: the session is the account's, active, and the account is enabled. */
function signedIn(account: Account, session: SessionRecord, now: Date): SettingDecision | null {
  if (account.disabledAt !== null) return { ok: false, reason: "disabled" };
  if (session.accountId !== account.id || session.kind !== account.kind || sessionState(session, now) !== "active")
    return { ok: false, reason: "not_signed_in" };
  return null;
}

/**
 * Whether this session may add a passkey to the account (P7, P8):
 * - a passkey sign-in within the step-up window;
 * and, only within 10 minutes of signing in (so a stolen older session cannot plant one):
 * - the account's first passkey (it has none to protect), from any sign-in;
 * - after a recovery sign-in (a recovery code, or an email recovery link after its delay);
 * - for a visitor, after an email sign-in: email is already a visitor's way in, so it adds no power.
 * A staff email sign-in to an account that has a passkey may not: that is what the recovery delay is for.
 * A sign-in from the hosting service without a ceremony never may, not even the first: it may rest on
 * an email alone, and a passkey made here would turn that into step-up.
 */
export function mayAddPasskey(input: {
  account: Account;
  session: SessionRecord;
  passkeys: readonly Pick<Passkey, "revokedAt">[];
  now: Date;
}): SettingDecision {
  const { account, session, now } = input;
  const refused = signedIn(account, session, now);
  if (refused) return refused;
  if (isSteppedUp(session, now)) return { ok: true, via: "step_up" };
  if (session.method === "host") return { ok: false, reason: "step_up_required" };
  const at = time(session.authenticatedAt);
  const fresh = at <= now.getTime() && now.getTime() - at <= LIFETIMES.freshSignInMs;
  if (!fresh) return { ok: false, reason: "step_up_required" };
  // Before first_passkey: a recovery ends the other sessions and the agents, also with no passkey left.
  if (RECOVERY_METHODS.has(session.method)) return { ok: true, via: "recovery" };
  if (activePasskeys(input.passkeys) === 0) return { ok: true, via: "first_passkey" };
  if (account.kind === "visitor" && session.method === "email") return { ok: true, via: "visitor_email" };
  return { ok: false, reason: "step_up_required" };
}

/**
 * Whether this session may remove one of the account's passkeys: step-up always. A staff account
 * keeps a way in: its last passkey may go only while unused recovery codes remain.
 */
export function mayRemovePasskey(input: {
  account: Account;
  session: SessionRecord;
  passkeys: readonly Pick<Passkey, "revokedAt">[];
  recoveryCodes: number;
  now: Date;
}): SettingDecision {
  const { account, session, now } = input;
  const refused = signedIn(account, session, now);
  if (refused) return refused;
  if (!isSteppedUp(session, now)) return { ok: false, reason: "step_up_required" };
  if (account.kind === "staff" && activePasskeys(input.passkeys) <= 1 && input.recoveryCodes === 0)
    return { ok: false, reason: "last_passkey" };
  return { ok: true, via: "step_up" };
}

/** Whether this session may make a new batch of recovery codes (revoking the old): step-up only. */
export function mayReplaceRecoveryCodes(input: { account: Account; session: SessionRecord; now: Date }): SettingDecision {
  const { account, session, now } = input;
  const refused = signedIn(account, session, now);
  if (refused) return refused;
  return isSteppedUp(session, now) ? { ok: true, via: "step_up" } : { ok: false, reason: "step_up_required" };
}

/* ---------------------------------------------------------------------------------------------- */
/* Email                                                                                          */
/* ---------------------------------------------------------------------------------------------- */

export type EmailIntent = "sign_in" | "recover";

/** What to send for an email request. "notice" is a message with no link (tells staff to use a passkey). */
export type EmailPlan =
  | { send: "sign_in" | "sign_up"; delayMs: 0; ttlMs: number }
  | { send: "recovery"; delayMs: number; ttlMs: number }
  | { send: "notice" }
  | { send: "none" };

/**
 * What an email request sends. The requester always gets the same answer (uniform responses); only
 * the inbox learns which of these it was.
 * - Unknown address: a sign-up link when the app lets visitors sign up, else nothing.
 * - A disabled account: nothing.
 * - A visitor: a sign-in link, for either intent (email is a visitor's own way in).
 * - Staff signing in: a notice to use a passkey or a recovery code, unless the app allows staff
 *   email sign-in (off by default: passkeys first).
 * - Staff recovering: a recovery link, always delayed 24 hours (P8), whether or not the account
 *   still has a passkey: email never signs staff in at once unless the app allows staff email
 *   sign-in and the account has no passkey.
 */
export function planEmail(input: {
  intent: EmailIntent;
  account: Account | null;
  passkeys: readonly Pick<Passkey, "revokedAt">[];
  visitorSignUp: boolean;
  staffEmailSignIn: boolean;
}): EmailPlan {
  const { intent, account } = input;
  if (!account)
    return input.visitorSignUp && intent === "sign_in" ? { send: "sign_up", delayMs: 0, ttlMs: LIFETIMES.emailLinkMs } : { send: "none" };
  if (account.disabledAt !== null) return { send: "none" };
  if (account.kind === "visitor") return { send: "sign_in", delayMs: 0, ttlMs: LIFETIMES.emailLinkMs };
  if (intent === "sign_in")
    return input.staffEmailSignIn && activePasskeys(input.passkeys) === 0
      ? { send: "sign_in", delayMs: 0, ttlMs: LIFETIMES.emailLinkMs }
      : { send: "notice" };
  return { send: "recovery", delayMs: LIFETIMES.recoveryDelayMs, ttlMs: LIFETIMES.recoveryExpiresMs };
}

// eslint-disable-next-line no-control-regex -- matching control characters is the point: they are refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// No % or ! (old source-routing forms) and nothing a shell or a header would treat specially.
const LOCAL = /^[A-Za-z0-9.#$&'*+/=?^_`{|}~-]{1,64}$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * An email address in the one form Enid Auth stores, or null. ASCII only (an internationalized
 * domain is written in its xn-- form); the domain is lowercased and needs at least two labels;
 * the local part keeps its case. At most 254 characters.
 */
export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.trim();
  if (s.length < 3 || s.length > 254 || CONTROL.test(s)) return null;
  const at = s.lastIndexOf("@");
  if (at <= 0 || s.indexOf("@") !== at) return null;
  const local = s.slice(0, at);
  const domain = s.slice(at + 1).toLowerCase();
  if (!LOCAL.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
  if (domain.length > 253) return null;
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l)) || /^[0-9]+$/.test(labels[labels.length - 1] as string)) return null;
  return `${local}@${domain}`;
}

/** The key an address is looked up and rate-limited by: the whole normalized address, lowercased. */
export const emailKey = (normalized: string): string => normalized.toLowerCase();

/* ---------------------------------------------------------------------------------------------- */
/* Secrets and text                                                                               */
/* ---------------------------------------------------------------------------------------------- */

export const SESSION_TOKEN_PREFIX = "enid_s_";
export const EMAIL_TOKEN_PREFIX = "enid_e_";
const SESSION_TOKEN = /^enid_s_[A-Za-z0-9_-]{43}$/;
const EMAIL_TOKEN = /^enid_e_[A-Za-z0-9_-]{43}$/;
/** 32 random bytes, base64url, without padding. */
const RANDOM32 = /^[A-Za-z0-9_-]{43}$/;

export const isSessionToken = (v: unknown): v is string => typeof v === "string" && SESSION_TOKEN.test(v);
export const isEmailToken = (v: unknown): v is string => typeof v === "string" && EMAIL_TOKEN.test(v);
/** A challenge or a CSRF-style token: 32 random bytes, base64url. */
export const isRandom32 = (v: unknown): v is string => typeof v === "string" && RANDOM32.test(v);
/** A SHA-256 hash as stored: 64 lowercase hex characters. */
export const isHash = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

/** Crockford's base32: no I, L, O, or U, so a code read aloud or retyped is not misread. */
export const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A recovery code is 16 Crockford characters: 80 random bits. */
export const RECOVERY_CODE_LENGTH = 16;

/**
 * A recovery code as typed (any case, spaces or hyphens, O for 0 and I or L for 1) in its one
 * canonical form, or null.
 */
export function normalizeRecoveryCode(input: unknown): string | null {
  // ASCII only before folding case: toUpperCase() would turn "ſ" into S and "ı" into I.
  if (typeof input !== "string" || input.length > 64 || /[^\x20-\x7e]/.test(input)) return null;
  const s = input.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (s.length !== RECOVERY_CODE_LENGTH) return null;
  for (const c of s) if (!CROCKFORD.includes(c)) return null;
  return s;
}

/** A canonical recovery code as people read it: XXXX-XXXX-XXXX-XXXX. */
export function formatRecoveryCode(canonical: string): string {
  return canonical.match(/.{1,4}/g)?.join("-") ?? canonical;
}

/**
 * Plain text a person typed (a display name, a passkey label), or null: trimmed, no control
 * characters, 1 to `max` characters. It is always shown as text, never as markup.
 */
export function plainText(input: unknown, max = 80): string | null {
  if (typeof input !== "string") return null;
  const s = input.trim().replace(/\s+/g, " ");
  if (s.length === 0 || s.length > max || CONTROL.test(s)) return null;
  return s;
}

/** A short, printable description of a browser for the session list: at most 120 characters. */
export function userAgentSummary(input: string | null | undefined): string {
  return (input ?? "")
    .replace(/[^\x20-\x7e]/g, "")
    .trim()
    .slice(0, 120);
}

/**
 * Where to go after signing in: a same-site path, or "/". Refuses absolute URLs, scheme-relative
 * ("//host") and backslash forms, and anything with control characters (an open redirect, T-32).
 */
export function safeNext(input: unknown): string {
  if (typeof input !== "string" || input.length === 0 || input.length > 2048) return "/";
  if (!input.startsWith("/") || input.startsWith("//") || input.startsWith("/\\") || input.includes("\\") || CONTROL.test(input))
    return "/";
  return input;
}

/* ---------------------------------------------------------------------------------------------- */
/* What people are told                                                                           */
/* ---------------------------------------------------------------------------------------------- */

/**
 * The answers that must not differ between a known and an unknown identity (T-39). Every handler
 * uses these exact strings; the enumeration tests compare responses byte for byte.
 */
export const UNIFORM = {
  emailSent:
    "If that address can sign in here, a message is on its way to it. A link in it works for a short time. Check your spam folder if it does not arrive.",
  signInFailed: "That sign-in did not work. Try again, or use another way to sign in.",
  linkUnusable: "This link cannot be used. It may have expired or been used already. Ask for a new one.",
  codeRefused: "That recovery code did not work. Check it and try again. Each code works once.",
  tooMany: "Too many attempts. Wait a little, then try again.",
} as const;
