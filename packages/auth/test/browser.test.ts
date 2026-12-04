/**
 * @enidjs/auth/browser against the real handlers (plan Task 5.2): its fetch goes to an Enid Auth
 * site in memory with a cookie jar, and navigator.credentials is the software authenticator. It
 * signs in with a passkey, adds one, sends the per-session token from the cookie, and reads an email
 * link from the fragment, removing it from the address bar.
 * Run: tsx test/browser.test.ts
 */
import assert from "node:assert/strict";
import { authClient } from "../src/browser";
import { toBase64url } from "../src/webauthn/bytes";
import { Browser, enrollOwner, linkToken, ORIGIN, site } from "./harness";
import type { Passkey } from "./authenticator";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

/** A fetch that is this browser, and credentials that are the software authenticator with one passkey. */
function wire(s: ReturnType<typeof site>, b: Browser, passkey?: Passkey) {
  const seen: { path: string; csrf: string | null }[] = [];
  const f = (async (input: string | URL, init?: RequestInit) => {
    const path = String(input);
    const headers = new Headers(init?.headers);
    seen.push({ path, csrf: headers.get("x-enid-csrf") });
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    return b.request(
      method,
      path,
      body,
      headers.get("x-enid-csrf") === null ? {} : { "x-enid-csrf": headers.get("x-enid-csrf") as string },
    );
  }) as typeof fetch;
  const buf = (x: unknown) => new Uint8Array(x as ArrayBuffer);
  const credentials = {
    async get(o: CredentialRequestOptions) {
      const challenge = toBase64url(buf(o.publicKey?.challenge));
      const r = await s.authenticator.get(passkey as Passkey, challenge);
      return toCredential(r, "get");
    },
    async create(o: CredentialCreationOptions) {
      const pk = o.publicKey as PublicKeyCredentialCreationOptions;
      const made = await s.authenticator.create(toBase64url(buf(pk.challenge)), buf(pk.user.id));
      return toCredential(made.response, "create");
    },
  };
  return { client: authClient({ fetch: f, credentials: credentials as never, cookie: () => `__Host-enid-csrf=${"c".repeat(43)}` }), seen };
}
const fromB64 = (s: string) => Uint8Array.from(Buffer.from(s, "base64url")).buffer;
/** A PublicKeyCredential-shaped object from the authenticator's JSON, as a browser would hand over. */
function toCredential(r: { id: string; rawId: string; type: string; response: Record<string, unknown> }, kind: "get" | "create") {
  const res = r.response;
  return {
    id: r.id,
    rawId: fromB64(r.rawId),
    type: r.type,
    authenticatorAttachment: "platform",
    getClientExtensionResults: () => ({}),
    response:
      kind === "get"
        ? {
            clientDataJSON: fromB64(res.clientDataJSON as string),
            authenticatorData: fromB64(res.authenticatorData as string),
            signature: fromB64(res.signature as string),
            userHandle: fromB64(res.userHandle as string),
          }
        : {
            clientDataJSON: fromB64(res.clientDataJSON as string),
            attestationObject: fromB64(res.attestationObject as string),
            getTransports: () => ["internal"],
          },
  };
}

await test("signs in with a passkey and adds another, sending the per-session token on every post", async () => {
  const s = site();
  const { passkey } = await enrollOwner(s);
  const b = new Browser(s);
  const { client, seen } = wire(s, b, passkey);
  const r = await client.signInWithPasskey("/_enid/approvals");
  assert.deepEqual(r, { ok: true, status: 200, next: "/_enid/approvals" });
  assert.equal((await client.me())?.account.role, "owner");
  const added = await client.addPasskey("Phone");
  assert.equal(added.ok, true, added.error);
  assert.ok(seen.filter((x) => x.path !== "/_enid/auth/me").every((x) => x.csrf === "c".repeat(43)));
  assert.equal((await client.signOut()).ok, true);
  assert.equal(await client.me(), null);
});

await test("a refusal carries the server's words and the step-up path", async () => {
  const s = site();
  const { browser } = await enrollOwner(s);
  s.advance(11 * 60_000);
  const { client } = wire(s, browser);
  const r = await client.addPasskey();
  assert.deepEqual(
    [r.ok, r.status, r.reason, r.stepUp],
    [false, 403, "step_up_required", "/_enid/sign-in?step-up=1&next=%2F_enid%2Faccount"],
  );
});

await test("an email link is read from the fragment and removed from the address bar before it is sent", async () => {
  const s = site();
  const b = new Browser(s);
  const { client } = wire(s, b);
  assert.equal((await client.emailStart("vic@example.com")).status, 202);
  await s.settle();
  const token = linkToken(s);
  const replaced: string[] = [];
  Object.assign(globalThis, {
    location: { hash: `#t=${token}`, pathname: "/_enid/sign-in/email", search: "" },
    history: { replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) },
  });
  const r = await client.emailVerifyFromLocation("/members");
  assert.deepEqual(r, { ok: true, status: 200, next: "/members" });
  assert.deepEqual(replaced, ["/_enid/sign-in/email"]);
  Object.assign(globalThis, { location: { hash: "#t=nope", pathname: "/x", search: "" } });
  assert.equal((await client.emailVerifyFromLocation()).ok, false);
  assert.ok(ORIGIN);
});

console.log(`\n${passed} tests passed`);
