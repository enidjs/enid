/**
 * Enid Auth's rules at their edges (plan Part 1; threats T-37 to T-41). Security-critical.
 * Run: tsx src/rules.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CROCKFORD,
  emailKey,
  formatRecoveryCode,
  isEmailToken,
  isHash,
  isSessionToken,
  isSteppedUp,
  LIFETIMES,
  mayAddPasskey,
  mayRemovePasskey,
  mayReplaceRecoveryCodes,
  normalizeEmail,
  normalizeRecoveryCode,
  planEmail,
  plainText,
  safeNext,
  SESSION_LIFETIMES,
  sessionState,
  STEP_UP_WINDOW_MS,
  UNIFORM,
  userAgentSummary,
  type Account,
  type SessionRecord,
} from "./index";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms);
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const staff: Account = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "staff",
  role: "owner",
  email: "olive@example.com",
  displayName: "Olive",
  createdAt: iso(-10 * DAY),
  disabledAt: null,
};
const visitor: Account = { ...staff, id: "22222222-2222-4222-8222-222222222222", kind: "visitor", role: null };
const session = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "33333333-3333-4333-8333-333333333333",
  accountId: staff.id,
  kind: "staff",
  method: "passkey",
  createdAt: iso(0),
  authenticatedAt: iso(0),
  lastSeenAt: iso(0),
  expiresAt: iso(7 * DAY),
  revokedAt: null,
  userAgent: "",
  ...over,
});
const one: { revokedAt: string | null }[] = [{ revokedAt: null }];
const none: { revokedAt: string | null }[] = [{ revokedAt: iso(-DAY) }];

/* ---------- sessions ---------- */

test("a session is active until its idle limit, by kind, measured from when it was last seen", () => {
  const s = session();
  assert.equal(sessionState(s, at(0)), "active");
  assert.equal(sessionState(s, at(12 * HOUR - 1)), "active");
  assert.equal(sessionState(s, at(12 * HOUR)), "idle");
  assert.equal(sessionState(session({ lastSeenAt: iso(6 * HOUR) }), at(12 * HOUR)), "active");
  const v = session({ kind: "visitor", accountId: visitor.id, expiresAt: iso(30 * DAY) });
  assert.equal(sessionState(v, at(7 * DAY - 1)), "active");
  assert.equal(sessionState(v, at(7 * DAY)), "idle");
});

test("a session ends at its absolute limit, by kind, or at its stored end, whichever is first", () => {
  const recent = (ms: number) => iso(ms - MIN);
  assert.equal(sessionState(session({ lastSeenAt: recent(7 * DAY), expiresAt: iso(30 * DAY) }), at(7 * DAY - 1)), "active");
  assert.equal(sessionState(session({ lastSeenAt: recent(7 * DAY), expiresAt: iso(30 * DAY) }), at(7 * DAY)), "expired", "staff: 7 days");
  assert.equal(sessionState(session({ expiresAt: iso(HOUR) }), at(HOUR)), "expired", "the stored end");
  const v = session({ kind: "visitor", lastSeenAt: recent(30 * DAY), expiresAt: iso(31 * DAY) });
  assert.equal(sessionState(v, at(30 * DAY - 1)), "active");
  assert.equal(sessionState(v, at(30 * DAY)), "expired", "visitors: 30 days");
  assert.equal(SESSION_LIFETIMES.staff.absoluteMs, 7 * DAY);
});

test("a revoked session, or one with unreadable or future times, is never active", () => {
  assert.equal(sessionState(session({ revokedAt: iso(1) }), at(2)), "revoked");
  assert.equal(sessionState(session({ createdAt: "yesterday" }), at(0)), "invalid");
  assert.equal(sessionState(session({ createdAt: iso(MIN), authenticatedAt: iso(MIN), lastSeenAt: iso(MIN) }), at(0)), "invalid");
  assert.equal(sessionState(session({ kind: "robot" as never }), at(0)), "invalid");
  for (const kind of ["constructor", "__proto__", "toString", "hasOwnProperty"])
    assert.equal(sessionState(session({ kind: kind as never }), at(0)), "invalid", `a prototype key (${kind}) is not a kind`);
  assert.equal(sessionState(session({ authenticatedAt: iso(1) }), at(MIN)), "invalid", "signed in after it began");
  assert.equal(sessionState(session({ lastSeenAt: iso(-1) }), at(MIN)), "invalid", "seen before it began");
  assert.equal(sessionState(session({ lastSeenAt: iso(2 * MIN) }), at(MIN)), "invalid", "seen in the future");
  const skewed = iso(4_000);
  assert.equal(sessionState(session({ createdAt: skewed, authenticatedAt: skewed, lastSeenAt: skewed }), at(0)), "active", "5 s of skew");
});

test("step-up: only a passkey sign-in, only within ten minutes, never from the future (P6, P7)", () => {
  assert.equal(STEP_UP_WINDOW_MS, 10 * MIN);
  assert.equal(isSteppedUp(session(), at(10 * MIN)), true);
  assert.equal(isSteppedUp(session(), at(10 * MIN + 1)), false);
  assert.equal(isSteppedUp(session({ authenticatedAt: iso(MIN) }), at(0)), false, "a ceremony after now");
  assert.equal(isSteppedUp(session({ method: "host_passkey" }), at(10 * MIN)), true, "a ceremony at the hosting service");
  assert.equal(isSteppedUp(session({ method: "host_passkey" }), at(10 * MIN + 1)), false);
  for (const method of ["email", "email_recovery", "recovery_code", "host"] as const)
    assert.equal(isSteppedUp(session({ method }), at(MIN)), false, `${method} is never step-up`);
  assert.equal(isSteppedUp(session({ revokedAt: iso(1) }), at(MIN)), false, "revoked");
  assert.equal(isSteppedUp(session({ expiresAt: iso(MIN) }), at(MIN)), false, "expired");
});

/* ---------- security settings ---------- */

test("adding a passkey: step-up, the first one, a recent recovery, or a visitor's email sign-in", () => {
  const add = (s: SessionRecord, passkeys = one, account = staff, now = at(MIN)) => mayAddPasskey({ account, session: s, passkeys, now });
  assert.deepEqual(add(session()), { ok: true, via: "step_up" });
  assert.deepEqual(add(session({ method: "email" }), none), { ok: true, via: "first_passkey" });
  // The hosting service's word may rest on an email alone, so it never makes a passkey, not even the first.
  assert.deepEqual(add(session({ method: "host" }), none), { ok: false, reason: "step_up_required" });
  assert.deepEqual(add(session({ method: "host" })), { ok: false, reason: "step_up_required" });
  assert.deepEqual(add(session({ method: "host_passkey" })), { ok: true, via: "step_up" }, "a ceremony there counts");
  assert.deepEqual(add(session({ method: "host_passkey" }), one, staff, at(11 * MIN)), { ok: false, reason: "step_up_required" });
  assert.deepEqual(add(session({ method: "email" })), { ok: false, reason: "step_up_required" }, "staff email sign-in waits for recovery");
  assert.deepEqual(add(session(), one, staff, at(11 * MIN)), { ok: false, reason: "step_up_required" }, "an old passkey sign-in");
  for (const method of ["recovery_code", "email_recovery"] as const) {
    assert.deepEqual(add(session({ method }), one, staff, at(LIFETIMES.freshSignInMs)), { ok: true, via: "recovery" });
    assert.deepEqual(add(session({ method }), none), { ok: true, via: "recovery" }, "a recovery, whether or not a passkey is left");
    assert.deepEqual(add(session({ method }), one, staff, at(LIFETIMES.freshSignInMs + 1)), {
      ok: false,
      reason: "step_up_required",
    });
  }
  const v = session({ kind: "visitor", accountId: visitor.id, method: "email", expiresAt: iso(30 * DAY) });
  assert.deepEqual(add(v, one, visitor), { ok: true, via: "visitor_email" });
});

test("without step-up, a passkey is added only within ten minutes of signing in: an older stolen session cannot plant one", () => {
  const add = (s: SessionRecord, passkeys: { revokedAt: string | null }[], account: Account, ms: number) =>
    mayAddPasskey({ account, session: { ...s, lastSeenAt: iso(ms) }, passkeys, now: at(ms) });
  const limit = LIFETIMES.freshSignInMs;
  const email = session({ method: "email" });
  assert.deepEqual(add(email, none, staff, limit), { ok: true, via: "first_passkey" });
  assert.deepEqual(add(email, none, staff, limit + 1), { ok: false, reason: "step_up_required" }, "a first passkey, from an old session");
  const v = session({ kind: "visitor", accountId: visitor.id, method: "email", expiresAt: iso(30 * DAY) });
  assert.deepEqual(add(v, one, visitor, limit), { ok: true, via: "visitor_email" });
  assert.deepEqual(add(v, one, visitor, limit + 1), { ok: false, reason: "step_up_required" }, "a visitor's email session days later");
  assert.deepEqual(add(v, one, visitor, 3 * DAY), { ok: false, reason: "step_up_required" });
  assert.deepEqual(add(session({ method: "email" }), none, staff, -1), { ok: false, reason: "not_signed_in" }, "before it began");
});

test("adding a passkey needs the account's own active session on an enabled account", () => {
  const add = (s: SessionRecord, account = staff) => mayAddPasskey({ account, session: s, passkeys: none, now: at(MIN) });
  assert.deepEqual(add(session({ accountId: visitor.id })), { ok: false, reason: "not_signed_in" }, "someone else's session");
  assert.deepEqual(add(session({ kind: "visitor" })), { ok: false, reason: "not_signed_in" }, "a session of another kind");
  assert.deepEqual(add(session({ revokedAt: iso(1) })), { ok: false, reason: "not_signed_in" });
  assert.deepEqual(add(session(), { ...staff, disabledAt: iso(-1) }), { ok: false, reason: "disabled" });
});

test("removing a passkey needs step-up, and staff keep a way in", () => {
  const rm = (s: SessionRecord, passkeys: { revokedAt: string | null }[], recoveryCodes: number, account = staff) =>
    mayRemovePasskey({ account, session: s, passkeys, recoveryCodes, now: at(MIN) });
  assert.deepEqual(rm(session(), [...one, ...one], 0), { ok: true, via: "step_up" });
  assert.deepEqual(rm(session(), one, 0), { ok: false, reason: "last_passkey" });
  assert.deepEqual(rm(session(), one, 3), { ok: true, via: "step_up" }, "recovery codes remain");
  assert.deepEqual(rm(session({ method: "recovery_code" }), [...one, ...one], 5), { ok: false, reason: "step_up_required" });
  const v = session({ kind: "visitor", accountId: visitor.id, expiresAt: iso(30 * DAY) });
  assert.deepEqual(rm(v, one, 0, visitor), { ok: true, via: "step_up" }, "a visitor can still sign in by email");
});

test("new recovery codes need step-up", () => {
  assert.deepEqual(mayReplaceRecoveryCodes({ account: staff, session: session(), now: at(MIN) }), { ok: true, via: "step_up" });
  assert.deepEqual(mayReplaceRecoveryCodes({ account: staff, session: session({ method: "recovery_code" }), now: at(MIN) }), {
    ok: false,
    reason: "step_up_required",
  });
});

/* ---------- email ---------- */

test("what an email request sends, by account and intent (P8)", () => {
  const plan = (intent: "sign_in" | "recover", account: Account | null, passkeys = one, visitorSignUp = true, staffEmailSignIn = false) =>
    planEmail({ intent, account, passkeys, visitorSignUp, staffEmailSignIn });
  assert.deepEqual(plan("sign_in", null), { send: "sign_up", delayMs: 0, ttlMs: 15 * MIN });
  assert.deepEqual(plan("sign_in", null, one, false), { send: "none" }, "sign-up off");
  assert.deepEqual(plan("recover", null), { send: "none" });
  assert.deepEqual(plan("sign_in", { ...visitor, disabledAt: iso(0) }), { send: "none" });
  assert.deepEqual(plan("sign_in", visitor), { send: "sign_in", delayMs: 0, ttlMs: 15 * MIN });
  assert.deepEqual(plan("recover", visitor), { send: "sign_in", delayMs: 0, ttlMs: 15 * MIN });
  assert.deepEqual(plan("sign_in", staff), { send: "notice" }, "staff use a passkey");
  assert.deepEqual(plan("sign_in", staff, one, true, true), { send: "notice" }, "even when allowed, not while a passkey exists");
  assert.deepEqual(plan("sign_in", staff, none, true, true), { send: "sign_in", delayMs: 0, ttlMs: 15 * MIN });
  assert.deepEqual(plan("recover", staff), { send: "recovery", delayMs: 24 * HOUR, ttlMs: 72 * HOUR });
  assert.deepEqual(plan("recover", staff, none), { send: "recovery", delayMs: 24 * HOUR, ttlMs: 72 * HOUR }, "always delayed for staff");
  assert.deepEqual(plan("recover", staff, none, true, true), { send: "recovery", delayMs: 24 * HOUR, ttlMs: 72 * HOUR });
});

test("email addresses: one stored form, or refused", () => {
  assert.equal(normalizeEmail("  Olive.Smith+x@Example.COM "), "Olive.Smith+x@example.com");
  assert.equal(emailKey("Olive.Smith+x@example.com"), "olive.smith+x@example.com");
  assert.equal(normalizeEmail("o@xn--bcher-kva.example"), "o@xn--bcher-kva.example");
  for (const bad of [
    "",
    "olive",
    "@example.com",
    "olive@",
    "olive@example",
    "olive@@example.com",
    "ol ive@example.com",
    "olive@exa mple.com",
    "olive@exam\nple.com",
    "olive\u0000@example.com",
    ".olive@example.com",
    "olive.@example.com",
    "ol..ive@example.com",
    "olive@-example.com",
    "olive@example..com",
    "olive@example.123",
    "olivé@example.com",
    "olive@bücher.example",
    "o%live@example.com",
    "o!live@example.com",
    "o<live@example.com",
    `${"a".repeat(65)}@example.com`,
    `o@${"a".repeat(250)}.com`,
    42,
    null,
  ])
    assert.equal(normalizeEmail(bad), null, JSON.stringify(bad));
});

/* ---------- secrets and text ---------- */

test("secret formats are exact", () => {
  const b = "A".repeat(43);
  assert.ok(isSessionToken(`enid_s_${b}`));
  assert.ok(isEmailToken(`enid_e_${b}`));
  assert.ok(!isSessionToken(`enid_e_${b}`) && !isEmailToken(`enid_s_${b}`), "one kind is never the other");
  assert.ok(!isSessionToken(`enid_s_${b}A`) && !isSessionToken(`enid_s_${"A".repeat(42)}`) && !isSessionToken(`enid_s_${"+".repeat(43)}`));
  assert.ok(isHash("a".repeat(64)) && !isHash("A".repeat(64)) && !isHash("a".repeat(63)));
});

test("recovery codes: any case, spacing, and the misreadable letters, to one canonical form", () => {
  assert.equal(CROCKFORD.length, 32);
  assert.equal(normalizeRecoveryCode("abcd-efgh-jkmn-pqrs"), "ABCDEFGHJKMNPQRS");
  assert.equal(normalizeRecoveryCode(" 0o1i l234 5678 9xyz "), "0011123456789XYZ");
  assert.equal(normalizeRecoveryCode("0o1i l234 5678 9xyzz"), null, "17 characters");
  assert.equal(normalizeRecoveryCode("oOiI-lL23-4567-89XY"), "00111123456789XY");
  assert.equal(normalizeRecoveryCode("ABCD-EFGH-JKMN-PQRU"), null, "U is not in the alphabet");
  assert.equal(normalizeRecoveryCode("ABCD-EFGH-JKMN-PQR"), null);
  assert.equal(normalizeRecoveryCode("x".repeat(65)), null);
  assert.equal(normalizeRecoveryCode(1234), null);
  assert.equal(normalizeRecoveryCode("ABCD-EFGH-JKMN-PQRſ"), null, "ſ would fold to S");
  assert.equal(normalizeRecoveryCode("ABCD-EFGH-JKMN-PQRı"), null, "ı would fold to I");
  assert.equal(formatRecoveryCode("ABCDEFGHJKMNPQRS"), "ABCD-EFGH-JKMN-PQRS");
});

test("plain text, browser summaries, and where to go next", () => {
  assert.equal(plainText("  Olive   Smith "), "Olive Smith");
  assert.equal(plainText(""), null);
  assert.equal(plainText("x".repeat(81)), null);
  assert.equal(plainText("a\u0007b"), null);
  assert.equal(plainText("<b>Olive</b>"), "<b>Olive</b>", "kept as text; pages escape it");
  assert.equal(userAgentSummary("Mozilla/5.0\u0000\n(X)é"), "Mozilla/5.0(X)");
  assert.equal(userAgentSummary("x".repeat(500)).length, 120);
  assert.equal(safeNext("/_enid/approvals?x=1"), "/_enid/approvals?x=1");
  for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", "/a\nb", "evil", "", null, `/${"a".repeat(2048)}`])
    assert.equal(safeNext(bad), "/", JSON.stringify(bad));
  // Long enough for a request to connect an agent, which a person comes back to (R1-3).
  const long = `/_enid/connect/authorize?${"a".repeat(2000)}`;
  assert.equal(safeNext(long), long);
});

test("the uniform answers are fixed strings", () => {
  for (const v of Object.values(UNIFORM)) assert.ok(typeof v === "string" && v.length > 10 && !/\$\{/.test(v));
});

test("@enidjs/identity has no dependencies (plan: pure, like core)", () => {
  const m = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) assert.equal(m[field], undefined, field);
});

console.log(`\n${passed} tests passed`);
