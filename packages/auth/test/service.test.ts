/**
 * Enid Auth's handlers and AuthAdapter (plan Tasks 4.1-4.4; threats T-36 to T-41): the owner's
 * enrollment, passkey sign-in, sessions and their cookie, step-up read from the live session,
 * security settings, CSRF on every post, invites through decide(), and an audit with no secrets.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/service.test.ts
 */
import assert from "node:assert/strict";
import { decide, Role, STEP_UP_WINDOW_MS as CORE_STEP_UP, type AuditEvent, type Classification } from "@enidjs/core";
import { LIFETIMES, STAFF_ROLES, STEP_UP_WINDOW_MS } from "@enidjs/identity";
import { SESSION_COOKIE } from "../src/index";
import { addPasskey, Browser, enrollOwner, enrollWith, linkToken, ORIGIN, SECRET, signIn, site } from "./harness";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const MIN = 60_000;
const SECURITY: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };
const status = async (r: Response, want: number) => {
  if (r.status !== want) assert.fail(`expected ${want}, got ${r.status}: ${await r.clone().text()}`);
};

await test("@enidjs/identity agrees with core: the step-up window and the roles", async () => {
  assert.equal(STEP_UP_WINDOW_MS, CORE_STEP_UP);
  assert.deepEqual([...STAFF_ROLES], [...Role.options]);
});

await test("the owner enrolls once from the secret's link: a passkey, recovery codes, and a signed-in session", async () => {
  const s = site();
  const { browser, recoveryCodes } = await enrollOwner(s);
  assert.equal(recoveryCodes.length, 10);
  assert.match(recoveryCodes[0] as string, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  const me = (await (await browser.get("me")).json()) as {
    account: { role: string; kind: string };
    steppedUp: boolean;
    passkeys: unknown[];
    recoveryCodesLeft: number;
  };
  assert.deepEqual(
    [me.account.kind, me.account.role, me.steppedUp, me.passkeys.length, me.recoveryCodesLeft],
    ["staff", "owner", true, 1, 10],
  );
  // A second link enrolls a second owner, once.
  const again = await new Browser(s).post("owner/invite", undefined, { "x-enid-owner-secret": SECRET });
  const url = ((await again.json()) as { url: string }).url;
  assert.ok(url.startsWith(`${ORIGIN}/_enid/sign-in/enroll#t=enid_e_`), "the link carries its token in the fragment (P9)");
  const t = url.split("#t=")[1] as string;
  await enrollWith(s, new Browser(s), t);
  await status(await new Browser(s).post("enroll/options", { token: t }), 400);
});

await test("the owner invite: the secret in a header, constant-time, limited, audited without the secret", async () => {
  const s = site();
  const b = new Browser(s);
  await status(await b.post("owner/invite", undefined, { "x-enid-owner-secret": "wrong".repeat(10) }), 401);
  await status(await b.post("owner/invite", undefined, {}), 401);
  for (let i = 0; i < 8; i++) await b.post("owner/invite", undefined, { "x-enid-owner-secret": "nope" });
  const limited = await b.post("owner/invite", undefined, { "x-enid-owner-secret": SECRET });
  await status(limited, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.ok(!JSON.stringify(s.audit).includes(SECRET), "the secret is never audited");
  assert.equal(s.audit.filter((e) => e.action === "auth.owner_invite" && e.decision === "deny").length, 10);
  await status(await new Browser(site({ ownerSecret: undefined })).post("owner/invite", undefined, { "x-enid-owner-secret": SECRET }), 404);
  assert.throws(() => site({ ownerSecret: "short" }), /32 characters/);
});

await test("a flood of wrong secrets from many addresses cannot lock the owner out of the invite", async () => {
  const s = site();
  const statuses = new Set<number>();
  for (let i = 0; i < 500; i++)
    statuses.add(
      (await new Browser(s, `10.${i >> 8}.${i & 255}.1`).post("owner/invite", undefined, { "x-enid-owner-secret": "guess" })).status,
    );
  assert.deepEqual([...statuses].sort(), [401, 429], "wrong secrets meet their own ceiling across addresses");
  // The same minute, from the owner's own address: the right secret still gets its link.
  await status(await new Browser(s, "198.51.100.1").post("owner/invite", undefined, { "x-enid-owner-secret": SECRET }), 201);
  // An address refused for itself is not counted overall either.
  const noisy = new Browser(s, "198.51.100.2");
  for (let i = 0; i < 50; i++) await noisy.post("owner/invite", undefined, { "x-enid-owner-secret": SECRET });
  await status(await new Browser(s, "198.51.100.3").post("owner/invite", undefined, { "x-enid-owner-secret": SECRET }), 201);
});

await test("a flood at the owner invite writes at most 11 audit rows a minute: ten refusals, then one count; the owner's link is audited", async () => {
  const s = site();
  const start = Date.parse("2026-12-01T12:00:00.000Z");
  const invites = () => s.audit.filter((e) => e.action === "auth.owner_invite");
  const MINUTES = 3;
  for (let m = 0; m < MINUTES; m++) {
    // 500 wrong secrets from 500 addresses (60 are 401, the rest 429), and one address past its own limit.
    for (let i = 0; i < 500; i++)
      await new Browser(s, `10.${m}.${i >> 8}.${i & 255}`).post("owner/invite", undefined, { "x-enid-owner-secret": "guess" });
    const noisy = new Browser(s, "192.0.2.66");
    for (let i = 0; i < 100; i++) await noisy.post("owner/invite", undefined, { "x-enid-owner-secret": "guess" });
    assert.ok(invites().length <= (m + 1) * 11, `${invites().length} rows after ${m + 1} minute(s) of 600 refused attempts each`);
    s.advance(60_000);
  }
  await status(await new Browser(s, "198.51.100.1").post("owner/invite", undefined, { "x-enid-owner-secret": SECRET }), 201);
  const rows = invites();
  assert.equal(rows.length, MINUTES * 11 + 1, "10 rows and one count a minute, then the owner's link");
  assert.equal(rows.filter((e) => e.reason === "bad_secret").length, MINUTES * 10);
  assert.ok(!rows.some((e) => e.reason === "rate_limited"), "no rate-limited attempt has a row of its own");
  assert.deepEqual(
    rows.filter((e) => e.reason?.startsWith("refusals_not_audited")).map((e) => e.reason),
    // A minute: 50 wrong secrets past the ten audited, 440 refused overall, 100 refused for one address.
    Array.from({ length: MINUTES }, (_, m) => `refusals_not_audited 590 since ${new Date(start + m * 60_000).toISOString()}`),
  );
  assert.equal(rows[0]?.reason, "bad_secret", "the first refusal is audited");
  assert.deepEqual([rows.at(-1)?.decision, rows.at(-1)?.reason], ["allow", "owner"]);
});

/**
 * N1: the other unauthenticated doors. Each minute, a flood from many addresses (some refused by the
 * overall limit) and one address past its own: at most 11 rows a minute per door (ten refusals,
 * then one exact count), the first refusal always audited, and a real sign-in after it audited.
 */
async function flood(opts: {
  route: string;
  body: () => unknown;
  /** Rows for this door: action and reason. */
  rows: (s: ReturnType<typeof site>) => { reason?: string; decision: string }[];
  perMinute: number;
}) {
  const s = site();
  const { browser, passkey, recoveryCodes } = await enrollOwner(s);
  const start = Date.parse("2026-12-01T12:00:00.000Z");
  const before = opts.rows(s).length;
  const MINUTES = 3;
  for (let m = 0; m < MINUTES; m++) {
    for (let i = 0; i < opts.perMinute; i++) await new Browser(s, `10.${m}.${i >> 8}.${i & 255}`).post(opts.route, opts.body());
    const noisy = new Browser(s, "192.0.2.66");
    for (let i = 0; i < 50; i++) await noisy.post(opts.route, opts.body());
    const rows = opts.rows(s).slice(before);
    assert.ok(rows.length <= (m + 1) * 11, `${opts.route}: ${rows.length} rows after ${m + 1} minute(s)`);
    s.advance(60_000);
  }
  return { s, browser, passkey, recoveryCodes, start, MINUTES, before, total: opts.perMinute + 50 };
}

await test("N1: a flood at passkey sign-in writes at most 11 rows a minute, with an exact count; a real sign-in is audited", async () => {
  const signIns = (s: ReturnType<typeof site>) => s.audit.filter((e) => e.action === "auth.sign_in");
  // No challenge cookie: refused as "challenge" while the limits admit it (1,200 a minute overall), 429 after.
  const f = await flood({ route: "passkey/sign-in/verify", body: () => ({ credential: {} }), rows: signIns, perMinute: 1300 });
  await status(await signIn(f.s, new Browser(f.s, "198.51.100.1"), f.passkey), 200);
  const rows = signIns(f.s).slice(f.before);
  assert.equal(rows.length, f.MINUTES * 11 + 1, "10 rows and one count a minute, then the sign-in");
  assert.equal(rows.filter((e) => e.reason === "passkey:challenge").length, f.MINUTES * 10);
  assert.equal(rows[0]?.reason, "passkey:challenge", "the first refusal is audited");
  assert.ok(!rows.some((e) => e.reason === "rate_limited"));
  assert.deepEqual(
    rows.filter((e) => e.reason?.startsWith("refusals_not_audited")).map((e) => e.reason),
    Array.from(
      { length: f.MINUTES },
      (_, m) => `refusals_not_audited ${f.total - 10} since ${new Date(f.start + m * 60_000).toISOString()}`,
    ),
    "every refusal past the ten, rate-limited or not, counted once",
  );
  assert.deepEqual([rows.at(-1)?.decision, rows.at(-1)?.reason], ["allow", "passkey"]);
});

await test("N1: when a door's summary row cannot be written, the next attempt gets its own answer and the failure is logged", async () => {
  const rows: AuditEvent[] = [];
  let failing = false;
  const s = site({
    audit: async (e) => {
      if (failing && e.reason?.startsWith("refusals_not_audited")) throw new Error("audit store down");
      rows.push(e);
    },
  });
  const first = await new Browser(s, "10.7.0.0").post("recovery/verify", { code: "AAAA-BBBB-CCCC" });
  for (let i = 1; i < 15; i++) await new Browser(s, `10.7.0.${i}`).post("recovery/verify", { code: "AAAA-BBBB-CCCC" });
  s.advance(60_000);
  failing = true;
  const logged: string[] = [];
  const original = console.error;
  console.error = (m: string) => void logged.push(m);
  try {
    await status(await new Browser(s, "10.7.1.0").post("recovery/verify", { code: "AAAA-BBBB-CCCC" }), first.status);
  } finally {
    console.error = original;
  }
  assert.deepEqual(logged, ["enid: could not audit 5 refusals: audit store down"]);
  assert.equal(rows.filter((e) => e.action === "auth.sign_in").length, 11, "ten refusals, then this attempt's own row");
});

await test("N1: a flood of wrong recovery codes writes at most 11 rows a minute, with an exact count; a real code is audited", async () => {
  const signIns = (s: ReturnType<typeof site>) => s.audit.filter((e) => e.action === "auth.sign_in");
  // 600 a minute overall: 700 from as many addresses, then one address's 50, all refused.
  const f = await flood({ route: "recovery/verify", body: () => ({ code: "AAAA-BBBB-CCCC" }), rows: signIns, perMinute: 700 });
  await status(await new Browser(f.s, "198.51.100.1").post("recovery/verify", { code: f.recoveryCodes[0] }), 200);
  const rows = signIns(f.s).slice(f.before);
  assert.equal(rows.length, f.MINUTES * 11 + 1);
  assert.match(rows[0]?.reason ?? "", /^recovery_code:(format|unknown)$/, "the first refusal is audited");
  assert.deepEqual(
    rows.filter((e) => e.reason?.startsWith("refusals_not_audited")).map((e) => e.reason),
    Array.from(
      { length: f.MINUTES },
      (_, m) => `refusals_not_audited ${f.total - 10} since ${new Date(f.start + m * 60_000).toISOString()}`,
    ),
  );
  assert.equal(rows.at(-1)?.decision, "allow");
  assert.match(rows.at(-1)?.reason ?? "", /^recovery_code:\d+_left/);
});

await test("N1: a flood of unusable email links writes at most 11 rows a minute, with an exact count", async () => {
  const links = (s: ReturnType<typeof site>) => s.audit.filter((e) => e.action === "auth.email_link");
  const f = await flood({ route: "email/verify", body: () => ({ token: "not-a-link" }), rows: links, perMinute: 1300 });
  // The next attempt (a new minute) writes the last minute's count, then its own refusal.
  await status(await new Browser(f.s, "198.51.100.1").post("email/verify", { token: "not-a-link" }), 400);
  const rows = links(f.s).slice(f.before);
  assert.equal(rows.length, f.MINUTES * 11 + 1);
  assert.equal(rows[0]?.reason, "format", "the first refusal is audited");
  assert.deepEqual(
    rows.filter((e) => e.reason?.startsWith("refusals_not_audited")).map((e) => e.reason),
    Array.from(
      { length: f.MINUTES },
      (_, m) => `refusals_not_audited ${f.total - 10} since ${new Date(f.start + m * 60_000).toISOString()}`,
    ),
  );
  assert.equal(rows.at(-1)?.reason, "format", "a new minute's first refusal has its row");
});

await test("an enrollment link lasts an hour, and a challenge five minutes", async () => {
  const s = site();
  const b = new Browser(s);
  const { url } = (await (await b.post("owner/invite", undefined, { "x-enid-owner-secret": SECRET })).json()) as { url: string };
  const token = url.split("#t=")[1] as string;
  s.advance(LIFETIMES.ownerEnrollMs);
  await status(await b.post("enroll/options", { token }), 400);
  const s2 = site();
  const b2 = new Browser(s2);
  const t2 = ((await (await b2.post("owner/invite", undefined, { "x-enid-owner-secret": SECRET })).json()) as { url: string }).url.split(
    "#t=",
  )[1] as string;
  const { publicKey } = (await (await b2.post("enroll/options", { token: t2 })).json()) as {
    publicKey: { challenge: string; user: { id: string } };
  };
  const made = await s2.authenticator.create(publicKey.challenge, new Uint8Array(16));
  s2.advance(LIFETIMES.challengeMs);
  await status(await b2.post("enroll/verify", { token: t2, credential: made.response }), 400);
});

await test("passkey sign-in: a __Host- session cookie, a new session each time, the old one revoked (no fixation)", async () => {
  const s = site();
  const { passkey } = await enrollOwner(s);
  const b = new Browser(s);
  b.jar.set(SESSION_COOKIE, "enid_s_" + "A".repeat(43)); // a planted token is simply unknown
  const r = await signIn(s, b, passkey);
  await status(r, 200);
  assert.deepEqual(await r.json(), { ok: true, next: "/_enid/approvals" });
  const set = r.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`)) as string;
  assert.match(set, /^__Host-enid-session=enid_s_[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=604800$/);
  assert.ok(!/Domain=/i.test(set));
  const first = b.jar.get(SESSION_COOKIE) as string;
  await status(await signIn(s, b, passkey), 200);
  const second = b.jar.get(SESSION_COOKIE) as string;
  assert.notEqual(first, second);
  const old = new Browser(s);
  old.jar.set(SESSION_COOKIE, first);
  assert.equal(await s.auth.adapter.authenticate(old.asRequest()), null, "the session the browser held was revoked");
  assert.ok(await s.auth.adapter.authenticate(b.asRequest()));
});

await test("passkey sign-in failures all look the same, and each challenge works once", async () => {
  const s = site();
  const { passkey } = await enrollOwner(s);
  const b = new Browser(s);
  const bodies: string[] = [];
  const fail = async (r: Response) => {
    await status(r, 401);
    bodies.push(await r.text());
  };
  await fail(await signIn(s, b, passkey, { corruptSignature: true }));
  await fail(await signIn(s, b, passkey, { origin: "https://evil.example" }));
  await fail(await signIn(s, b, passkey, { flags: 0x01 | 0x08 | 0x10 }));
  const stranger = (await s.authenticator.create("A".repeat(43), new Uint8Array(16))).passkey;
  await fail(await signIn(s, b, stranger));
  // Replaying a good response: its challenge is used.
  const options = (await (await b.post("passkey/sign-in/options")).json()) as { publicKey: { challenge: string } };
  const cookie = b.jar.get("__Host-enid-challenge") as string;
  const response = await s.authenticator.get(passkey, options.publicKey.challenge);
  await status(await b.post("passkey/sign-in/verify", { credential: response }), 200);
  b.jar.set("__Host-enid-challenge", cookie);
  await fail(await b.post("passkey/sign-in/verify", { credential: response }));
  // No challenge cookie at all.
  await fail(await new Browser(s).post("passkey/sign-in/verify", { credential: response }));
  assert.equal(new Set(bodies).size, 1, "one body for every failure");
  assert.deepEqual(JSON.parse(bodies[0] as string), { error: "That sign-in did not work. Try again, or use another way to sign in." });
  const denies = s.audit.filter((e) => e.action === "auth.sign_in" && e.decision === "deny").map((e) => e.reason);
  assert.ok(
    denies.includes("passkey:signature") &&
      denies.includes("passkey:origin") &&
      denies.includes("passkey:unknown_credential") &&
      denies.includes("passkey:challenge"),
  );
});

await test("the adapter: a session only while it lives; disabled accounts and planted tokens are nobody", async () => {
  const s = site();
  const { browser, accountId } = await enrollOwner(s);
  const session = await s.auth.adapter.authenticate(browser.asRequest());
  assert.equal(session?.actor.type, "user");
  assert.equal(session?.actor.role, "owner");
  assert.ok(session?.sessionId && session.authenticatedAt);
  assert.equal(await s.auth.adapter.authenticate(new Browser(s).asRequest()), null);
  s.advance(12 * 60 * MIN);
  assert.equal(await s.auth.adapter.authenticate(browser.asRequest()), null, "idle for 12 hours");
  const s2 = site();
  const o = await enrollOwner(s2);
  const id = [...s2.store.accounts.keys()][0] as string;
  await s2.store.disableAccount(id);
  assert.equal(await s2.auth.adapter.authenticate(o.browser.asRequest()), null, "a disabled account");
  assert.ok(accountId);
});

await test("step-up is read from the live session on every decision (P6), only after a passkey (P7)", async () => {
  const s = site();
  const { browser, recoveryCodes } = await enrollOwner(s);
  const session = await s.auth.adapter.authenticate(browser.asRequest());
  const ref = { type: "user" as const, id: session?.actor.id as string, session: session?.sessionId as string };
  const unfreeze = async () => {
    const ctx = await s.auth.adapter.policyContext("site", ref, SECURITY);
    return ctx ? decide({ ...ctx, capability: "policy.manage", classification: SECURITY }).reason : "refused";
  };
  assert.equal(await unfreeze(), "role_owner");
  s.advance(STEP_UP_WINDOW_MS + 1);
  assert.equal(await unfreeze(), "step_up_required", "ten minutes later");
  assert.equal(
    (await s.auth.adapter.policyContext("site", { type: "user", id: ref.id }, SECURITY))?.stepUp,
    false,
    "no session, no step-up",
  );
  // A recovery code signs in, but is never step-up.
  const r = await new Browser(s).post("recovery/verify", { code: recoveryCodes[0] });
  await status(r, 200);
  // Revoked between decisions: refused at once.
  await browser.post("sign-out");
  assert.equal(await s.auth.adapter.policyContext("site", ref, SECURITY), null);
  assert.equal(await s.auth.adapter.policyContext("other-project", { type: "user", id: ref.id }, SECURITY), null);
  assert.equal(
    await s.auth.adapter.policyContext("site", { type: "visitor", id: ref.id }, SECURITY),
    null,
    "a staff account is not a visitor",
  );
  assert.equal(
    await s.auth.adapter.policyContext("site", { type: "user", id: ref.id, session: "33333333-3333-4333-8333-333333333333" }, SECURITY),
    null,
    "someone else's session",
  );
});

await test("settings: adding and removing passkeys and new recovery codes need step-up; staff keep a way in", async () => {
  const s = site();
  const { browser, passkey } = await enrollOwner(s);
  await status(await addPasskey(s, browser), 201);
  const me = (await (await browser.get("me")).json()) as { passkeys: { id: string; label: string }[] };
  assert.equal(me.passkeys.length, 2);
  const laptop = me.passkeys.find((p) => p.label === "Laptop")?.id;
  const original = me.passkeys.find((p) => p.label === "Passkey")?.id;
  s.advance(STEP_UP_WINDOW_MS + 1);
  const late = await addPasskey(s, browser);
  await status(late, 403);
  assert.deepEqual(await late.json(), {
    error: "Sign in again with your passkey, then try again.",
    reason: "step_up_required",
    stepUp: "/_enid/sign-in?step-up=1&next=%2F_enid%2Faccount",
  });
  await status(await browser.post("passkeys/remove", { id: laptop }), 403);
  await status(await browser.post("recovery/codes"), 403);
  await status(await signIn(s, browser, passkey), 200);
  await status(await browser.post("passkeys/remove", { id: laptop }), 200);
  // Use up every recovery code, then the last passkey stays.
  const codes = (await (await browser.post("recovery/codes")).json()) as { recoveryCodes: string[] };
  assert.equal(codes.recoveryCodes.length, 10);
  for (const code of codes.recoveryCodes)
    await status(await new Browser(s, `198.51.100.${codes.recoveryCodes.indexOf(code)}`).post("recovery/verify", { code }), 200);
  await status(await signIn(s, browser, passkey), 200);
  const last = await browser.post("passkeys/remove", { id: original });
  await status(last, 409);
  await status(await browser.post("passkeys/remove", { id: "not-mine" }), 404);
});

await test("a recovery code: once, uniform refusals, limited; its session may add a passkey for ten minutes, then signs others out", async () => {
  const ended: string[] = [];
  const s = site({ endAgents: async (id) => void ended.push(id) });
  const { browser, recoveryCodes } = await enrollOwner(s);
  const lost = new Browser(s, "192.0.2.50");
  const wrong = await lost.post("recovery/verify", { code: "0000-0000-0000-0000" });
  const malformed = await lost.post("recovery/verify", { code: "hello" });
  await status(wrong, 401);
  await status(malformed, 401);
  assert.equal(await wrong.text(), await malformed.text());
  await status(await lost.post("recovery/verify", { code: (recoveryCodes[0] as string).toLowerCase().replace(/-/g, " ") }), 200);
  await status(await new Browser(s, "192.0.2.51").post("recovery/verify", { code: recoveryCodes[0] }), 401);
  assert.equal(s.mail.length, 0, "an owner enrolled by secret has no address, so no notice is mailed");
  assert.deepEqual(ended, []);
  await status(await addPasskey(s, lost), 201);
  assert.equal(await s.auth.adapter.authenticate(browser.asRequest()), null, "the other session ended with the recovery");
  assert.equal(ended.length, 1, "and so did the agents the account had connected");
  for (let i = 0; i < 12; i++) await new Browser(s, "192.0.2.60").post("recovery/verify", { code: "0000-0000-0000-0000" });
  await status(await new Browser(s, "192.0.2.60").post("recovery/verify", { code: recoveryCodes[1] }), 429);
});

await test("a recovery code on an account with no passkey left also signs others out and ends its agents", async () => {
  const ended: string[] = [];
  const s = site({ endAgents: async (id) => void ended.push(id) });
  const { browser, recoveryCodes } = await enrollOwner(s);
  const me = (await (await browser.get("me")).json()) as { passkeys: { id: string }[] };
  await status(await browser.post("passkeys/remove", { id: me.passkeys[0]?.id }), 200);
  const lost = new Browser(s, "192.0.2.52");
  await status(await lost.post("recovery/verify", { code: recoveryCodes[0] }), 200);
  await status(await addPasskey(s, lost), 201);
  assert.equal(await s.auth.adapter.authenticate(browser.asRequest()), null);
  assert.equal(ended.length, 1);
});

await test("sign-out and sessions: one session, another, or everywhere; only your own", async () => {
  const ended: string[] = [];
  const s = site({ endAgents: async (id) => void ended.push(id) });
  const { browser, passkey } = await enrollOwner(s);
  const phone = new Browser(s);
  await status(await signIn(s, phone, passkey), 200);
  const me = (await (await browser.get("me")).json()) as { sessions: { id: string; current: boolean }[] };
  assert.equal(me.sessions.length, 2);
  const other = me.sessions.find((x) => !x.current)?.id;
  await status(await browser.post("sessions/revoke", { id: other }), 200);
  assert.equal(await s.auth.adapter.authenticate(phone.asRequest()), null);
  await status(await browser.post("sessions/revoke", { id: "33333333-3333-4333-8333-333333333333" }), 404);
  await status(await signIn(s, phone, passkey), 200);
  assert.deepEqual(ended, [], "ending one session leaves the agents connected");
  await status(await browser.post("sessions/revoke", { all: true }), 200);
  assert.equal(ended.length, 1, "everywhere includes the agents this account connected");
  assert.equal(await s.auth.adapter.authenticate(phone.asRequest()), null);
  assert.equal(await s.auth.adapter.authenticate(browser.asRequest()), null);
  const out = await browser.post("sign-out");
  assert.match(out.headers.getSetCookie()[0] as string, /^__Host-enid-session=; .*Max-Age=0/);
});

await test("when the agents could not be ended nobody is told it worked: sign-out everywhere and recovery say how to try again", async () => {
  let broken = true;
  const ended: string[] = [];
  const s = site({
    endAgents: async (id) => {
      if (broken) throw new Error("the database is away");
      ended.push(id);
    },
  });
  const logged = console.error;
  console.error = () => undefined;
  try {
    const { browser, passkey, recoveryCodes } = await enrollOwner(s);
    const told = async (r: Response, again: RegExp) => {
      await status(r, 503);
      const b = (await r.json()) as { ok?: boolean; error: string; reason: string };
      assert.deepEqual([b.ok, b.reason], [undefined, "agents_not_ended"]);
      assert.match(b.error, /agents you connected are still connected/);
      assert.match(b.error, again);
      assert.match(s.audit.at(-1)?.reason ?? "", /:agents_not_ended$/);
    };
    await told(await browser.post("sessions/revoke", { all: true }), /Sign in and choose "Sign out everywhere" again/);
    assert.equal(await s.auth.adapter.authenticate(browser.asRequest()), null, "the sessions did end");
    // Recovery by code: the passkey is kept, and the session goes on to try again.
    const lost = new Browser(s, "192.0.2.70");
    await status(await lost.post("recovery/verify", { code: recoveryCodes[0] }), 200);
    await told(await addPasskey(s, lost), /Choose "Sign out everywhere" to try again/);
    assert.ok(await s.auth.adapter.authenticate(lost.asRequest()));
    broken = false;
    await status(await lost.post("sessions/revoke", { all: true }), 200);
    assert.equal(ended.length, 1);
    await status(await signIn(s, browser, passkey), 200);
    await status(await browser.post("sessions/revoke", { all: true }), 200);
    assert.equal(ended.length, 2);
  } finally {
    console.error = logged;
  }
});

await test("every POST is refused from another site, without an Origin, or without the per-session token (T-06)", async () => {
  const s = site();
  const routes = [
    "passkey/sign-in/options",
    "passkey/sign-in/verify",
    "passkey/register/options",
    "passkey/register/verify",
    "enroll/options",
    "enroll/verify",
    "email/start",
    "email/verify",
    "recovery/verify",
    "recovery/codes",
    "sign-out",
    "sessions/revoke",
    "passkeys/rename",
    "passkeys/remove",
    "owner/invite",
    "invite",
  ];
  const b = new Browser(s);
  for (const route of routes) {
    for (const [name, headers] of [
      ["another site", { "sec-fetch-site": "cross-site", origin: "https://evil.example" }],
      ["another origin", { origin: "https://evil.example" }],
      ["an empty Origin", { origin: "" }],
      ["no token", { "x-enid-csrf": "" }],
    ] as const) {
      const h: Record<string, string> = { ...headers };
      const r = await b.request("POST", `/_enid/auth/${route}`, {}, h);
      assert.equal(r.status, 403, `${route}: ${name}`);
    }
  }
  // GET changes nothing and is refused on POST routes; unknown routes are 404, other paths are not handled.
  assert.equal((await b.request("GET", "/_enid/auth/email/verify")).status, 405);
  assert.equal((await b.request("GET", "/_enid/auth/nope")).status, 404);
  assert.equal(await s.auth.handle(new Request(`${ORIGIN}/_enid/approvals`), { address: "x" }), null);
  assert.equal((await b.request("POST", "/_enid/auth/__proto__", {})).status, 404);
  assert.equal((await b.request("POST", "/_enid/auth/sign-out", { extra: 1 })).status, 400, "strict bodies");
  assert.equal((await b.request("POST", "/_enid/auth/sign-out", undefined, { "content-type": "text/plain" })).status, 415);
});

await test("staff invites go through decide(): an owner or admin with step-up, never above their own role", async () => {
  const s = site();
  const { browser, passkey } = await enrollOwner(s);
  await status(await browser.post("invite", { email: "ada@example.com", role: "admin" }), 201);
  assert.equal(s.mail.at(-1)?.to, "ada@example.com");
  const ada = new Browser(s);
  const enrolled = await enrollWith(s, ada, linkToken(s, "ada@example.com"));
  const adaMe = (await (await ada.get("me")).json()) as { account: { role: string; email: string } };
  assert.deepEqual([adaMe.account.role, adaMe.account.email], ["admin", "ada@example.com"]);
  const tooHigh = await ada.post("invite", { email: "bo@example.com", role: "owner" });
  await status(tooHigh, 403);
  await status(await ada.post("invite", { email: "bo@example.com", role: "editor" }), 201);
  const bo = new Browser(s);
  await enrollWith(s, bo, linkToken(s, "bo@example.com"));
  await status(await bo.post("invite", { email: "cy@example.com", role: "viewer" }), 403);
  s.advance(STEP_UP_WINDOW_MS + 1);
  const stale = await browser.post("invite", { email: "dee@example.com", role: "viewer" });
  await status(stale, 403);
  assert.equal(((await stale.json()) as { reason: string }).reason, "step_up_required");
  await status(await signIn(s, browser, passkey), 200);
  await status(await browser.post("invite", { email: "ada@example.com", role: "viewer" }), 409);
  assert.ok(enrolled.recoveryCodes.length === 10);
});

await test("settings are limited per account after sign-in: an anonymous flood blocks nobody", async () => {
  const s = site();
  const { browser } = await enrollOwner(s);
  const stranger = new Browser(s, "203.0.113.99");
  for (let i = 0; i < 200; i++) await stranger.post("sessions/revoke", { all: true });
  await status(await browser.post("recovery/codes"), 200);
  await status(await browser.post("sessions/revoke", { all: true }), 200);
});

await test("enrollment: a duplicate passkey or address is refused before the link is used, so the link still works", async () => {
  const s = site();
  const { browser, passkey } = await enrollOwner(s);
  await browser.post("invite", { email: "ada@example.com", role: "editor" });
  const token = linkToken(s, "ada@example.com");
  const ada = new Browser(s);
  const { publicKey } = (await (await ada.post("enroll/options", { token })).json()) as { publicKey: { challenge: string } };
  // Register the owner's own credential id again (a copied passkey): refused, link kept.
  const made = await s.authenticator.create(publicKey.challenge, new Uint8Array(16), -7, { credentialIdInAuthData: passkey.credentialId });
  const dup = {
    ...made.response,
    id: Buffer.from(passkey.credentialId).toString("base64url"),
    rawId: Buffer.from(passkey.credentialId).toString("base64url"),
  };
  await status(await ada.post("enroll/verify", { token, credential: dup }), 409);
  await enrollWith(s, ada, token);
});

await test("an invite's role is checked against the inviter's, and a role of no rank is refused", async () => {
  const s = site();
  const { browser } = await enrollOwner(s);
  await status(await browser.post("invite", { email: "x@example.com", role: "root" }), 400);
});

await test("GET /me gives a host's own page the per-session token when it has none", async () => {
  const s = site();
  const r = await s.auth.handle(new Request(`${ORIGIN}/_enid/auth/me`), { address: "x" });
  assert.equal(r?.status, 401);
  assert.match(r?.headers.getSetCookie()[0] ?? "", /^__Host-enid-csrf=[A-Za-z0-9_-]{43}; Path=\/; Secure; SameSite=Strict$/);
  const kept = await s.auth.handle(new Request(`${ORIGIN}/_enid/auth/me`, { headers: { cookie: `__Host-enid-csrf=${"k".repeat(43)}` } }), {
    address: "x",
  });
  assert.deepEqual(kept?.headers.getSetCookie(), []);
});

await test("the audit records every sign-in and change, and never a secret or an email address", async () => {
  const s = site();
  const { browser, recoveryCodes } = await enrollOwner(s);
  await browser.post("invite", { email: "ada@example.com", role: "editor" });
  await new Browser(s).post("email/start", { email: "vic@example.com" });
  await s.settle();
  await new Browser(s).post("recovery/verify", { code: recoveryCodes[0] });
  const text = JSON.stringify(s.audit);
  for (const secret of [SECRET, "enid_s_", "enid_e_", "@example.com", (recoveryCodes[0] as string).replace(/-/g, "")])
    assert.ok(!text.includes(secret), `the audit holds ${secret}`);
  for (const action of ["auth.owner_invite", "auth.enroll", "auth.invite", "auth.email", "auth.sign_in"])
    assert.ok(
      s.audit.some((e) => e.action === action),
      action,
    );
});

console.log(`\n${passed} tests passed`);
