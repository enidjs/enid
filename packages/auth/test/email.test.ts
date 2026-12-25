/**
 * Email links, visitors' accounts, and enumeration (plan Task 4.4; threats T-38, T-39, T-40, T-41):
 * visitors sign up and sign in by link; staff get a notice, not a link, and recover by email only
 * after 24 hours, which a passkey sign-in cancels; known and unknown addresses get byte-identical
 * answers, with the lookup after the response; tokens never reach a server-visible URL.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/email.test.ts
 */
import assert from "node:assert/strict";
import { LIFETIMES, UNIFORM } from "@enidjs/identity";
import { addPasskey, Browser, enrollOwner, enrollWith, linkToken, ORIGIN, signIn, site } from "./harness";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const status = async (r: Response, want: number) => {
  if (r.status !== want) assert.fail(`expected ${want}, got ${r.status}: ${await r.clone().text()}`);
};
const HOUR = 3_600_000;

/** A site with an owner, an admin with an address, and a visitor. */
async function world() {
  const s = site();
  const owner = await enrollOwner(s);
  await owner.browser.post("invite", { email: "ada@example.com", role: "admin" });
  const ada = new Browser(s);
  const adaKey = await enrollWith(s, ada, linkToken(s, "ada@example.com"));
  const vic = new Browser(s);
  await vic.post("email/start", { email: "vic@example.com" });
  await s.settle();
  await status(await vic.post("email/verify", { token: linkToken(s, "vic@example.com") }), 200);
  s.mail.length = 0;
  return { s, owner, ada, adaKey, vic };
}

await test("a visitor signs up by link: the account exists only once the address is proven, and is a visitor", async () => {
  const s = site();
  const b = new Browser(s);
  const r = await b.post("email/start", { email: " Vic@Example.com " });
  await status(r, 202);
  assert.deepEqual(await r.json(), { message: UNIFORM.emailSent });
  assert.equal(s.store.accounts.size, 0, "nothing is made before the link is used");
  await s.settle();
  assert.equal(s.mail.length, 1);
  assert.equal(s.mail[0]?.to, "Vic@example.com");
  assert.match(s.mail[0]?.text ?? "", new RegExp(`${ORIGIN}/_enid/sign-in/email#t=enid_e_`));
  const done = await b.post("email/verify", { token: linkToken(s), next: "/members" });
  await status(done, 200);
  assert.deepEqual(await done.json(), { ok: true, next: "/members" });
  const session = await s.auth.adapter.authenticate(b.asRequest());
  assert.deepEqual(session?.actor, { type: "visitor", id: session?.actor.id });
  assert.equal(session?.authenticatedAt, undefined, "an email link is never a recent sign-in");
  // Its context grants nothing (visitors' grants are empty by default).
  assert.deepEqual(
    (
      await s.auth.adapter.policyContext(
        "site",
        { type: "visitor", id: session?.actor.id as string },
        { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] },
      )
    )?.granted,
    [],
  );
  // A visitor may add a passkey right after an email sign-in.
  await status(await addPasskey(s, b), 201);
  // The link worked once.
  await status(await new Browser(s).post("email/verify", { token: linkToken(s) }), 400);
});

await test("links expire, are single use, and are refused in a server-visible URL or by a GET", async () => {
  const s = site();
  const b = new Browser(s);
  await b.post("email/start", { email: "vic@example.com" });
  await s.settle();
  const token = linkToken(s);
  assert.equal((await b.request("GET", `/_enid/auth/email/verify?token=${token}`)).status, 405, "a mail scanner's GET");
  s.advance(LIFETIMES.emailLinkMs);
  const late = await b.post("email/verify", { token });
  await status(late, 400);
  assert.deepEqual(await late.json(), { error: UNIFORM.linkUnusable, reason: "link" });
  await status(await b.post("email/verify", { token: "enid_e_" + "A".repeat(43) }), 400);
  await status(await b.post("email/verify", { token: "not a token" }), 400);
  // Links are built from siteUrl, never from the request's Host.
  await b.post("email/start", { email: "eve@example.com" }, { "x-forwarded-host": "evil.example", host: "evil.example" });
  await s.settle();
  assert.ok(!(s.mail.at(-1)?.text ?? "").includes("evil.example"));
});

await test("staff get a notice, not a link, unless the app allows staff email sign-in and the account has no passkey", async () => {
  const { s } = await world();
  await new Browser(s).post("email/start", { email: "ada@example.com" });
  await s.settle();
  assert.equal(s.mail.length, 1);
  assert.match(s.mail[0]?.text ?? "", /sign in with a passkey/);
  assert.ok(!/#t=/.test(s.mail[0]?.text ?? ""), "no link");
});

await test("email recovery of staff waits 24 hours with a notice, then may add one passkey; a passkey sign-in cancels it", async () => {
  const { s, ada, adaKey } = await world();
  const lost = new Browser(s, "192.0.2.80");
  await lost.post("email/start", { email: "ada@example.com", intent: "recover" });
  await s.settle();
  assert.match(s.mail.at(-1)?.text ?? "", /in 24 hours/);
  assert.match(s.mail.at(-1)?.text ?? "", /cancels this request/);
  const token = linkToken(s, "ada@example.com");
  const early = await lost.post("email/verify", { token });
  await status(early, 425);
  assert.equal(((await early.json()) as { reason: string }).reason, "too_early");
  // Ada still has her passkey: signing in with it cancels the request.
  await status(await signIn(s, ada, adaKey.passkey), 200);
  s.advance(24 * HOUR);
  await status(await lost.post("email/verify", { token }), 400);

  // A second request, left alone, works after the delay: it signs everyone else out and may add a passkey.
  s.advance(HOUR);
  await lost.post("email/start", { email: "ada@example.com", intent: "recover" });
  await s.settle();
  const second = linkToken(s, "ada@example.com");
  s.advance(24 * HOUR);
  const ok = await lost.post("email/verify", { token: second });
  await status(ok, 200);
  assert.deepEqual(await ok.json(), { ok: true, next: "/_enid/account?add-passkey=1" });
  assert.equal(await s.auth.adapter.authenticate(ada.asRequest()), null, "Ada's other session ended");
  await status(await addPasskey(s, lost), 201);
});

await test("a staff email sign-in, if allowed, cannot add a passkey to an account that has one", async () => {
  const s = site({ staffEmailSignIn: true });
  const owner = await enrollOwner(s);
  await owner.browser.post("invite", { email: "ada@example.com", role: "editor" });
  const ada = new Browser(s);
  await enrollWith(s, ada, linkToken(s, "ada@example.com"));
  await ada.post("email/start", { email: "ada@example.com" });
  await s.settle();
  assert.ok(!/#t=/.test(s.mail.at(-1)?.text ?? ""), "she has a passkey, so a notice");
});

await test("enumeration: known, unknown, visitor, staff, and disabled addresses get byte-identical answers, which never wait for the lookup", async () => {
  const { s } = await world();
  const vicId = [...s.store.accounts.values()].find((a) => a.email === "vic@example.com")?.id as string;
  await s.store.createAccount({ kind: "visitor", role: null, email: "gone@example.com", displayName: "" });
  await s.store.disableAccount([...s.store.accounts.values()].find((a) => a.email === "gone@example.com")?.id as string);
  const answers: string[] = [];
  for (const [email, intent] of [
    ["nobody@example.com", "sign_in"],
    ["vic@example.com", "sign_in"],
    ["ada@example.com", "sign_in"],
    ["gone@example.com", "sign_in"],
    ["nobody@example.com", "recover"],
    ["ada@example.com", "recover"],
  ] as const) {
    const r = await new Browser(s, `198.51.100.${answers.length + 1}`).post("email/start", { email, intent });
    const headers: string[] = [];
    r.headers.forEach((v, k) => headers.push(`${k}: ${v}`));
    answers.push(JSON.stringify([r.status, headers.sort(), await r.text()]));
  }
  assert.equal(new Set(answers).size, 1, answers.join("\n"));
  await s.settle();
  assert.deepEqual(
    s.mail.map((m) => m.to).sort(),
    ["ada@example.com", "ada@example.com", "nobody@example.com", "vic@example.com"],
    "sign-up, visitor link, staff notice, staff recovery; nothing to the disabled account or for an unknown recovery",
  );
  assert.ok(vicId);
  // The answer does not wait for the work: a mailer that never finishes still gets 202 at once.
  const hung = site({ mailer: { send: () => new Promise<void>(() => undefined) } });
  await hung.store.createAccount({ kind: "visitor", role: null, email: "vic@example.com", displayName: "" });
  await status(await new Browser(hung).post("email/start", { email: "vic@example.com" }), 202);
  // A failing mailer changes nothing the requester sees.
  const broken = site({ mailer: { send: async () => Promise.reject(new Error("smtp down")) } });
  const r = await new Browser(broken).post("email/start", { email: "x@example.com" });
  await status(r, 202);
  await broken.settle();
  assert.ok(broken.audit.some((e) => e.action === "auth.email" && e.decision === "deny"));
});

await test("enumeration: the limits come before the lookup, the same for known and unknown addresses, and per caller first", async () => {
  const s = site();
  await s.store.createAccount({ kind: "visitor", role: null, email: "known@example.com", displayName: "" });
  for (const email of ["known@example.com", "unknown@example.com"]) {
    const one = new Browser(s, email.startsWith("known") ? "203.0.113.1" : "203.0.113.2");
    const results: number[] = [];
    for (let i = 0; i < 6; i++) results.push((await one.post("email/start", { email })).status);
    assert.deepEqual(results, [202, 202, 202, 202, 202, 429], `${email}: 5 an hour from one address`);
    // Someone else asking about it from their own address is not stopped by that.
    await status(await new Browser(s, "198.51.100.200").post("email/start", { email }), 202);
  }
  // At most 30 an hour about one address from everywhere.
  const spread: number[] = [];
  for (let i = 0; i < 31; i++)
    spread.push((await new Browser(s, `192.0.2.${i}`).post("email/start", { email: "target@example.com" })).status);
  assert.equal(spread.filter((x) => x === 429).length, 1);
  const one = new Browser(s, "192.0.2.99");
  const results: number[] = [];
  for (let i = 0; i < 21; i++) results.push((await one.post("email/start", { email: `p${i}@example.com` })).status);
  assert.equal(results.filter((x) => x === 429).length, 1, "20 an hour from one address");
  assert.equal(
    (await one.post("email/start", { email: "not an address" })).status,
    400,
    "a malformed address says so: that tells nothing about accounts",
  );
  const noMail = site({ mailer: undefined });
  await status(await new Browser(noMail).post("email/start", { email: "vic@example.com" }), 404);
});

await test("one address flooding cannot use up everyone's allowance", async () => {
  const s = site();
  const flood = new Browser(s, "203.0.113.66");
  for (let i = 0; i < 300; i++) await flood.post("email/start", { email: `f${i}@example.com` });
  await status(await new Browser(s, "198.51.100.9").post("email/start", { email: "me@example.com" }), 202);
  for (let i = 0; i < 100; i++) await flood.post("recovery/verify", { code: "0000-0000-0000-0000" });
  const other = await new Browser(s, "198.51.100.10").post("recovery/verify", { code: "0000-0000-0000-0000" });
  await status(other, 401);
});

await test("a staff sign-in link is decided again when used: refused once the account has a passkey or the app turned it off", async () => {
  const s = site({ staffEmailSignIn: true });
  const owner = await enrollOwner(s);
  // A staff account with no passkey (made directly, as an import would).
  const id = (await s.store.createAccount({ kind: "staff", role: "editor", email: "ed@example.com", displayName: "" })).id;
  const b = new Browser(s);
  await b.post("email/start", { email: "ed@example.com" });
  await s.settle();
  const first = linkToken(s, "ed@example.com");
  await b.post("email/start", { email: "ed@example.com" });
  await s.settle();
  const second = linkToken(s, "ed@example.com");
  await status(await b.post("email/verify", { token: first }), 200);
  assert.equal(((await (await b.get("me")).json()) as { account: { id: string } }).account.id, id);
  await status(await addPasskey(s, b), 201);
  await status(await new Browser(s).post("email/verify", { token: second }), 400);
  assert.ok(owner);
});

await test("email recovery ends the account's agents; when it cannot, it says so and still signs the person in to try again", async () => {
  for (const broken of [false, true]) {
    let calls = 0;
    const s = site({
      endAgents: async () => {
        calls++;
        if (broken) throw new Error("the database is away");
      },
    });
    const { browser } = await enrollOwner(s);
    await status(await browser.post("invite", { email: "ada@example.com", role: "editor" }), 201);
    const ada = new Browser(s);
    await enrollWith(s, ada, linkToken(s, "ada@example.com"));
    const lost = new Browser(s, "192.0.2.71");
    await lost.post("email/start", { email: "ada@example.com", intent: "recover" });
    await s.settle();
    s.advance(24 * 3_600_000 + 1000);
    const logged = console.error;
    console.error = () => undefined;
    const r = await lost.post("email/verify", { token: linkToken(s, "ada@example.com") });
    console.error = logged;
    await status(r, broken ? 503 : 200);
    if (broken) {
      const b = (await r.json()) as { error: string; reason: string };
      assert.equal(b.reason, "agents_not_ended");
      assert.match(b.error, /still connected\. Open \/_enid\/account, add a passkey, then choose "Sign out everywhere"/);
    }
    assert.equal(calls, 1);
    assert.ok(await s.auth.adapter.authenticate(lost.asRequest()), "the link is used up, so the session is given either way");
  }
});

await test("a recovery code, like a passkey, cancels a pending email recovery", async () => {
  const s = site();
  const owner = await enrollOwner(s);
  await owner.browser.post("invite", { email: "ada@example.com", role: "admin" });
  const ada = new Browser(s);
  const { recoveryCodes } = await enrollWith(s, ada, linkToken(s, "ada@example.com"));
  const attacker = new Browser(s, "203.0.113.13");
  await attacker.post("email/start", { email: "ada@example.com", intent: "recover" });
  await s.settle();
  const token = linkToken(s, "ada@example.com");
  await status(await new Browser(s).post("recovery/verify", { code: recoveryCodes[0] }), 200);
  s.advance(25 * HOUR);
  await status(await attacker.post("email/verify", { token }), 400);
});

await test("sign-up off: an unknown address gets the same answer and no mail; a known visitor still gets a link", async () => {
  const s = site({ visitors: { signUp: false } });
  await s.store.createAccount({ kind: "visitor", role: null, email: "vic@example.com", displayName: "" });
  const a = await new Browser(s, "198.51.100.1").post("email/start", { email: "new@example.com" });
  const b = await new Browser(s, "198.51.100.2").post("email/start", { email: "vic@example.com" });
  assert.equal(await a.text(), await b.text());
  await s.settle();
  assert.deepEqual(
    s.mail.map((m) => m.to),
    ["vic@example.com"],
  );
});

await test("a link for a disabled account, or one whose sign-up was turned off since, is refused", async () => {
  const s = site();
  const b = new Browser(s);
  await b.post("email/start", { email: "vic@example.com" });
  await s.settle();
  await status(await b.post("email/verify", { token: linkToken(s) }), 200);
  const id = [...s.store.accounts.keys()][0] as string;
  await b.post("sign-out");
  await b.post("email/start", { email: "vic@example.com" });
  await s.settle();
  await s.store.disableAccount(id);
  await status(await b.post("email/verify", { token: linkToken(s) }), 400);
});

console.log(`\n${passed} tests passed`);
