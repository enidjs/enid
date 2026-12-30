/**
 * Enid Auth as the default sign-in (Enid Identity Phase 1, plan Task 5.3; D9 as amended by I1): in
 * production with no AuthAdapter of the host's and ENID_OWNER_SECRET set, createEnidApp serves Enid
 * Auth's routes and pages; the owner enrolls a passkey from the secret's link, opens the approvals
 * page with that session, and needs a recent passkey sign-in to unfreeze. The secret still mints owner
 * tokens for the CLI. A host's own adapter keeps the paths off. Security-critical.
 * Run: tsx test/enid-auth.test.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { devStore } from "@enidjs/server";
import { hashSecret, memoryIdentityStore } from "@enidjs/auth";
import { fromBase64url } from "@enidjs/auth/webauthn";
import { Authenticator } from "../../auth/test/authenticator";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const ORIGIN = "https://site.example";
const SECRET = "o".repeat(40);
const CSRF = "c".repeat(43);
let t = Date.parse("2026-12-01T12:00:00.000Z");
const identity = memoryIdentityStore({ now: () => t });
const store = Object.assign(await devStore(), { identity: () => identity });

const saved = { ...process.env };
Object.assign(process.env, { NODE_ENV: "production", ENID_OWNER_SECRET: SECRET, ENID_RESOURCE: ORIGIN, ENID_TRUSTED_PROXIES: "1" });
const app = createEnidApp({ projectId: "p", storage: store, inline: false });
await app.ready;
process.env = saved;

const params = (path: string) => ({ params: Promise.resolve({ path: path.split("/").filter(Boolean) }) });
const jar = new Map<string, string>([["__Host-enid-csrf", CSRF]]);
const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
const remember = (r: Response) => {
  for (const c of r.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const [k, v] = [(pair as string).slice(0, (pair as string).indexOf("=")), (pair as string).slice((pair as string).indexOf("=") + 1)];
    if (/Max-Age=0\b/.test(c)) jar.delete(k);
    else jar.set(k, v);
  }
  return r;
};
const headers = (extra: Record<string, string> = {}) => ({
  origin: ORIGIN,
  "sec-fetch-site": "same-origin",
  cookie: cookie(),
  "x-enid-csrf": CSRF,
  "content-type": "application/json",
  ...extra,
});
const post = async (path: string, body: unknown = {}, extra: Record<string, string> = {}) =>
  remember(
    await app.POST(
      new Request(`${ORIGIN}/_enid/${path}`, { method: "POST", headers: headers(extra), body: JSON.stringify(body) }),
      params(path),
    ),
  );
const get = async (path: string) =>
  remember(await app.GET(new Request(`${ORIGIN}/_enid/${path}`, { headers: { cookie: cookie() } }), params(path.split("?")[0] as string)));
const authenticator = new Authenticator("site.example", ORIGIN);
let recoveryCodes: string[] = [];

await test("the pages are served, and the owner enrolls a passkey from the secret's link", async () => {
  const page = await get("sign-in");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  const invite = await post("auth/owner/invite", undefined, { "x-enid-owner-secret": SECRET });
  assert.equal(invite.status, 201);
  const token = ((await invite.json()) as { url: string }).url.split("#t=")[1] as string;
  const options = (await (await post("auth/enroll/options", { token })).json()) as {
    publicKey: { challenge: string; user: { id: string } };
  };
  const made = await authenticator.create(options.publicKey.challenge, fromBase64url(options.publicKey.user.id, 64));
  const done = await post("auth/enroll/verify", { token, credential: made.response });
  assert.equal(done.status, 201);
  recoveryCodes = ((await done.json()) as { recoveryCodes: string[] }).recoveryCodes;
  (globalThis as { passkey?: unknown }).passkey = made.passkey;
});

await test("the approvals page knows the owner by the session; a later unfreeze asks for a recent passkey sign-in", async () => {
  const approvals = await get("approvals");
  assert.equal(approvals.status, 200);
  assert.match(await approvals.text(), /owner/);
  assert.equal((await post("api/freeze", { frozen: true })).status, 200);
  t += 11 * 60_000;
  const unfreeze = await post("api/freeze", { frozen: false });
  assert.equal(unfreeze.status, 403);
  const body = (await unfreeze.json()) as { reason: string; stepUp: string };
  assert.equal(body.reason, "step_up_required");
  assert.equal(body.stepUp, "/_enid/sign-in?step-up=1&next=%2F", "an API call is sent back to a page, never to the API");
  const fromPage = await post("api/freeze", { frozen: false }, { referer: `${ORIGIN}/_enid/approvals` });
  assert.equal(((await fromPage.json()) as { stepUp: string }).stepUp, "/_enid/sign-in?step-up=1&next=%2F_enid%2Fapprovals");
  // A passkey sign-in again, then it works.
  const options = (await (await post("auth/passkey/sign-in/options")).json()) as { publicKey: { challenge: string } };
  const passkey = (globalThis as { passkey?: Parameters<Authenticator["get"]>[0] }).passkey as Parameters<Authenticator["get"]>[0];
  const signed = await post("auth/passkey/sign-in/verify", { credential: await authenticator.get(passkey, options.publicKey.challenge) });
  assert.equal(signed.status, 200);
  assert.equal((await post("api/freeze", { frozen: false })).status, 200);
});

/** The passkey added in the recovery below: a passkey signs in ten times a minute, and this file needs more. */
let added: Parameters<Authenticator["get"]>[0] | undefined;
const passkeySignIn = async () => {
  const options = (await (await post("auth/passkey/sign-in/options")).json()) as { publicKey: { challenge: string } };
  const passkey =
    added ?? ((globalThis as { passkey?: Parameters<Authenticator["get"]>[0] }).passkey as Parameters<Authenticator["get"]>[0]);
  const signed = await post("auth/passkey/sign-in/verify", { credential: await authenticator.get(passkey, options.publicKey.challenge) });
  assert.equal(signed.status, 200);
};

const send = async (path: string, body: URLSearchParams, to = app) =>
  remember(
    await to.POST(
      new Request(`${ORIGIN}/_enid/${path}`, {
        method: "POST",
        headers: headers({ "content-type": "application/x-www-form-urlencoded" }),
        body,
      }),
      params(path),
    ),
  );
const BACK = "http://127.0.0.1:4000/callback";
const VERIFIER = "v".repeat(43);
let clientId = "";
/** The signed-in owner opens the agent's request and presses Allow: the site's answer. */
const pressAllow = async () => {
  if (!clientId)
    clientId = ((await (await post("connect/register", { client_name: "Helper", redirect_uris: [BACK] })).json()) as { client_id: string })
      .client_id;
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: BACK,
    code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const page = await (await get(`connect/authorize?${query}`)).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] as string;
  return () => send("connect/authorize", new URLSearchParams({ csrf, request: query, answer: "allow" }));
};
const allowAgent = async () => new URL((await (await pressAllow())()).headers.get("location") as string).searchParams.get("code") as string;
/** The agent, with no session of its own, exchanges the code. */
const exchange = (code: string) =>
  send(
    "connect/token",
    new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: BACK, code_verifier: VERIFIER }),
  );
const reads = async (token: string) =>
  (
    await app.GET(
      new Request(`${ORIGIN}/_enid/api/graph/nodes?type=page`, { headers: { authorization: `Bearer ${token}` } }),
      params("api/graph/nodes"),
    )
  ).status;
const everywhere = () => post("auth/sessions/revoke", { all: true });
const connected = async () => (await store.listConnections("p", null)).length;

await test("signing out everywhere also ends the agents the owner connected, so nobody stays in through one (T-64)", async () => {
  const tokens = (await (await exchange(await allowAgent())).json()) as { access_token: string; refresh_token: string };
  assert.equal(await reads(tokens.access_token), 200);
  assert.equal((await everywhere()).status, 200);
  assert.equal(await reads(tokens.access_token), 401);
  const refresh = new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
  assert.equal((await send("connect/token", refresh)).status, 400);
  await passkeySignIn();
});

await test("signing out everywhere also ends approvals not used yet (T-64)", async () => {
  const code = await allowAgent();
  assert.equal((await everywhere()).status, 200);
  const r = await exchange(code);
  assert.deepEqual([r.status, ((await r.json()) as { error: string }).error], [400, "invalid_grant"]);
  assert.equal(await connected(), 0);
  await passkeySignIn();
  assert.equal((await exchange(await allowAgent())).status, 200, "what is allowed after signing in again works");
});

await test("recovering the account also ends its agents and approvals not used yet (T-64)", async () => {
  assert.equal(await connected(), 1);
  const code = await allowAgent();
  assert.equal((await post("auth/recovery/verify", { code: recoveryCodes[0] })).status, 200);
  const options = (await (await post("auth/passkey/register/options")).json()) as {
    publicKey: { challenge: string; user: { id: string } };
  };
  const made = await authenticator.create(options.publicKey.challenge, fromBase64url(options.publicKey.user.id, 64));
  assert.equal((await post("auth/passkey/register/verify", { credential: made.response })).status, 201);
  added = made.passkey;
  assert.equal((await exchange(code)).status, 400);
  assert.equal(await connected(), 0);
  await passkeySignIn();
});

await test("an Allow, or an agent added with a token, at the moment of a sign-out everywhere connects nothing, wherever the two meet", async () => {
  const addWithToken = () => post("api/tokens", { scopes: ["graph.read"], agent: "Helper" });
  // Just before the session is read for the last time, and just before the approval or the agent is stored.
  for (const [step, how] of [
    ["signInEnds", "allow"],
    ["createSignInCode", "allow"],
    ["signInEnds", "token"],
    ["createConnection", "token"],
  ] as const) {
    const press = how === "allow" ? await pressAllow() : addWithToken;
    const kept = store[step].bind(store) as (...a: unknown[]) => Promise<unknown>;
    let signedOut = 0;
    Object.assign(store, {
      [step]: async (...a: unknown[]) => {
        const before = step === "signInEnds" ? await kept(...a) : undefined;
        signedOut = (await everywhere()).status;
        return step === "signInEnds" ? before : kept(...a);
      },
    });
    const answer = await press();
    Object.assign(store, { [step]: kept });
    assert.equal(signedOut, 200);
    assert.deepEqual([answer.status, answer.headers.get("location")], [403, null], `${how}: ${step}`);
    if (how === "allow") assert.match(await answer.text(), /Nothing was allowed/);
    else assert.equal(((await answer.json()) as { token?: string }).token, undefined);
    assert.equal(await connected(), 0, `${how}: ${step}`);
    await passkeySignIn();
  }
  assert.equal(await connected(), 0);
});

await test("when the agents cannot be ended, signing out everywhere does not say it worked, and works when tried again", async () => {
  const tokens = (await (await exchange(await allowAgent())).json()) as { access_token: string };
  const kept = store.endAgentsOf.bind(store);
  const logged = console.error;
  store.endAgentsOf = async () => {
    throw new Error("the database is away");
  };
  console.error = () => undefined;
  const failed = await everywhere();
  console.error = logged;
  store.endAgentsOf = kept;
  assert.equal(failed.status, 503);
  assert.match(((await failed.json()) as { error: string }).error, /still connected\. Sign in and choose "Sign out everywhere" again/);
  await passkeySignIn();
  assert.equal((await everywhere()).status, 200);
  assert.equal(await reads(tokens.access_token), 401);
  await passkeySignIn();
});

await test("with agentSignIn off, signing out everywhere still ends an agent connected with a minted token", async () => {
  const before = { ...process.env };
  Object.assign(process.env, { NODE_ENV: "production", ENID_OWNER_SECRET: SECRET, ENID_RESOURCE: ORIGIN, ENID_TRUSTED_PROXIES: "1" });
  const off = createEnidApp({ projectId: "p", storage: store, inline: false, agentSignIn: false });
  await off.ready;
  process.env = before;
  const me = (await (await get("auth/me")).json()) as { account: { id: string } };
  await store.createConnection({
    projectId: "p",
    person: { type: "user", id: me.account.id },
    name: "Minted",
    scopes: ["graph.read"],
    ttlSeconds: 600,
    ends: await store.signInEnds("p", me.account.id),
  });
  assert.equal(await connected(), 1);
  const out = remember(
    await off.POST(
      new Request(`${ORIGIN}/_enid/auth/sessions/revoke`, { method: "POST", headers: headers(), body: JSON.stringify({ all: true }) }),
      params("auth/sessions/revoke"),
    ),
  );
  assert.equal(out.status, 200);
  assert.equal(await connected(), 0);
  await passkeySignIn();
});

await test("Approve and publish on a rung 3 change: a stale session is sent to the passkey sign-in and back to the change, then publishes", async () => {
  const id = await store.createChangeSet({
    projectId: "p",
    baseVersion: (await store.getPublishedVersion("p", "production")) as string,
    actor: { type: "agent", id: "someone" },
    intent: "A collection of ideas",
    ops: [
      {
        op: "createNode",
        nodeId: "collection:ideas",
        type: "collection",
        data: { name: "ideas", fields: { name: { type: "text", label: "Name" } } },
      },
    ],
    status: "awaiting_approval",
    classification: { rung: 3, riskClass: "data", destructive: false, touched: ["collection:ideas"] },
    findings: [],
    tainted: false,
  });
  t += 11 * 60_000;
  const press = async () => {
    const html = await (await get(`approvals/${id}`)).text();
    assert.match(html, /Approve and publish<\/button>/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
    return remember(
      await app.POST(
        new Request(`${ORIGIN}/_enid/approvals/${id}/approve-and-publish`, {
          method: "POST",
          headers: { ...headers(), "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf }).toString(),
        }),
        params(`approvals/${id}/approve-and-publish`),
      ),
    );
  };
  const stale = await press();
  assert.equal(stale.status, 303);
  const next = `/_enid/approvals/${id}?again=1`;
  assert.equal(stale.headers.get("location"), `/_enid/sign-in?step-up=1&next=${encodeURIComponent(next)}`);
  assert.equal((await store.getChangeSet("p", id))?.status, "awaiting_approval", "nothing was done on the way");
  const options = (await (await post("auth/passkey/sign-in/options")).json()) as { publicKey: { challenge: string } };
  const passkey = (globalThis as { passkey?: Parameters<Authenticator["get"]>[0] }).passkey as Parameters<Authenticator["get"]>[0];
  const signed = await post("auth/passkey/sign-in/verify", {
    credential: await authenticator.get(passkey, options.publicKey.challenge),
    next,
  });
  assert.equal(((await signed.json()) as { next: string }).next, next, "the sign-in leads back to the change");
  assert.match(await (await get(next.slice("/_enid/".length))).text(), /Press it again to finish/);
  assert.equal((await press()).headers.get("location"), "/_enid/approvals?done=published");
  assert.equal((await store.getChangeSet("p", id))?.status, "published");
});

await test("the site editor knows the owner by the session: a step-up change publishes from /_enid/edit just after a passkey sign-in, and not once it is stale", async () => {
  const passkeySignIn = async () => {
    const options = (await (await post("auth/passkey/sign-in/options")).json()) as { publicKey: { challenge: string } };
    const passkey = (globalThis as { passkey?: Parameters<Authenticator["get"]>[0] }).passkey as Parameters<Authenticator["get"]>[0];
    const signed = await post("auth/passkey/sign-in/verify", { credential: await authenticator.get(passkey, options.publicKey.challenge) });
    assert.equal(signed.status, 200);
  };
  // A collection is rung 3: an owner needs a recent sign-in to propose it, and again to publish it.
  const propose = async (name: string) => {
    const r = await post("api/change-sets", {
      intent: `Site editor: ${name}`,
      ops: [{ op: "createNode", nodeId: name, type: "collection", data: { name, fields: { name: { type: "text", label: "Name" } } } }],
    });
    assert.equal(r.status, 201, (await r.clone().text()).slice(0, 600));
    assert.equal(((await r.json()) as { status: string }).status, "approved");
  };
  const publishFromEditor = async () => {
    const page = await get("edit/publish");
    assert.equal(page.status, 200);
    const html = await page.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const draft = /name="draft" value="([^"]+)"/.exec(html)?.[1] ?? "none";
    return remember(
      await app.POST(
        new Request(`${ORIGIN}/_enid/edit/publish`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            "sec-fetch-site": "same-origin",
            cookie: cookie(),
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ csrf, draft }).toString(),
        }),
        params("edit/publish"),
      ),
    );
  };

  await passkeySignIn();
  await propose("leads-fresh");
  const fresh = await publishFromEditor();
  assert.equal(
    fresh.status,
    303,
    (await fresh.clone().text())
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .slice(-1500),
  );
  assert.equal(
    fresh.headers.get("location"),
    "/_enid/edit/publish?done=published",
    "a recent passkey sign-in is step-up in the editor too",
  );

  await propose("leads-stale");
  t += 11 * 60_000; // the session is still live, but its sign-in is no longer recent
  const stale = await publishFromEditor();
  assert.equal(stale.status, 403);
  assert.match(await stale.text(), /That was refused \(step_up_required\)\..*Confirm it is you at \/_enid\/sign-in\?step-up=1/s);
  await passkeySignIn();
});

await test("a visitor's session is refused by the approvals page and the operator API (T-41)", async () => {
  const visitor = await identity.createAccount({ kind: "visitor", role: null, email: "vic@example.com", displayName: "" });
  const token = "enid_s_" + "V".repeat(43);
  await identity.createSession({
    accountId: visitor.id,
    kind: "visitor",
    method: "email",
    hash: await hashSecret(token),
    ttlMs: 3_600_000,
    userAgent: "",
  });
  const cookieHeader = `__Host-enid-session=${token}; __Host-enid-csrf=${CSRF}`;
  const page = await app.GET(new Request(`${ORIGIN}/_enid/approvals`, { headers: { cookie: cookieHeader } }), params("approvals"));
  assert.equal(page.status, 403);
  assert.match(await page.text(), /staff/);
  const api = await app.POST(
    new Request(`${ORIGIN}/_enid/api/freeze`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        cookie: cookieHeader,
        "x-enid-csrf": CSRF,
        "content-type": "application/json",
      },
      body: JSON.stringify({ frozen: true }),
    }),
    params("api/freeze"),
  );
  assert.equal(api.status, 403);
});

await test("the secret still mints owner tokens for the CLI and the control plane", async () => {
  const minted = await app.POST(
    new Request(`${ORIGIN}/_enid/api/owner/token`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-enid-owner-secret": SECRET },
      body: JSON.stringify({ scopes: ["graph.read"] }),
    }),
    params("api/owner/token"),
  );
  assert.equal(minted.status, 201);
});

await test("storage without Enid Auth's records keeps the owner-token sign-in alone: paths off, no session, tokens work", async () => {
  const storage = await devStore();
  const before = { ...process.env };
  Object.assign(process.env, { NODE_ENV: "production", ENID_OWNER_SECRET: SECRET, ENID_RESOURCE: ORIGIN, ENID_TRUSTED_PROXIES: "1" });
  const plain = createEnidApp({ projectId: "r", storage, inline: false });
  await plain.ready;
  process.env = before;
  assert.equal((await plain.GET(new Request(`${ORIGIN}/_enid/sign-in`), params("sign-in"))).status, 404);
  const approvals = await plain.GET(
    new Request(`${ORIGIN}/_enid/approvals`, { headers: { cookie: "__Host-enid-session=enid_s_" + "A".repeat(43) } }),
    params("approvals"),
  );
  assert.notEqual(approvals.status, 500, "a cookie is nobody, not an error");
  const minted = await plain.POST(
    new Request(`${ORIGIN}/_enid/api/owner/token`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-enid-owner-secret": SECRET },
      body: JSON.stringify({ scopes: ["graph.read"] }),
    }),
    params("api/owner/token"),
  );
  assert.equal(minted.status, 201);
});

await test("a host's own adapter keeps Enid Auth's paths off", async () => {
  const other = createEnidApp({ projectId: "q", storage: await devStore(), inline: false });
  await other.ready;
  const r = await other.GET(new Request(`${ORIGIN}/_enid/sign-in`), params("sign-in"));
  assert.equal(r.status, 404);
  const p = await other.POST(
    new Request(`${ORIGIN}/_enid/auth/owner/invite`, { method: "POST", headers: { "x-enid-owner-secret": SECRET } }),
    params("auth/owner/invite"),
  );
  assert.equal(p.status, 404);
});

/* ---------- a hosted site: its owner signs in where it is hosted (T-65) ---------- */
const HOSTED = { ENID_HOST_SIGN_IN_NAME: "Example Hosting", ENID_HOST_SIGN_IN_URL: "https://hosting.example/open/my-site" };
const hostedApp = async (extra: Record<string, string>) => {
  const records = memoryIdentityStore({ now: () => t });
  const storage = Object.assign(await devStore(), { identity: () => records });
  const before = { ...process.env };
  Object.assign(process.env, {
    NODE_ENV: "production",
    ENID_OWNER_SECRET: SECRET,
    ENID_RESOURCE: ORIGIN,
    ENID_TRUSTED_PROXIES: "1",
    ...extra,
  });
  try {
    const made = createEnidApp({ projectId: "p", storage, inline: false });
    await made.ready;
    return made;
  } finally {
    process.env = before;
  }
};

await test("a hosted site: the owner arrives signed in, does ordinary work, and confirms where it is hosted for the rest", async () => {
  const hosted = await hostedApp(HOSTED);
  const cookies = new Map<string, string>([["__Host-enid-csrf", CSRF]]);
  const line = () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  const call = async (method: "GET" | "POST", path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const r = await hosted[method](
      new Request(`${ORIGIN}/_enid/${path}`, {
        method,
        headers: { ...headers(extra), cookie: line() },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      params(path.split("?")[0] as string),
    );
    for (const c of r.headers.getSetCookie()) {
      const pair = (c.split(";")[0] as string).split("=");
      if (/Max-Age=0\b/.test(c)) cookies.delete(pair[0] as string);
      else cookies.set(pair[0] as string, pair.slice(1).join("="));
    }
    return r;
  };
  assert.match(await (await call("GET", "sign-in?next=%2F_enid%2Fedit")).text(), /Continue with Example Hosting/);
  const enter = async (passkey: boolean) => {
    const made = await call("POST", "auth/owner/sign-in", { passkey, next: "/_enid/edit" }, { "x-enid-owner-secret": SECRET });
    assert.equal(made.status, 201, await made.clone().text());
    const url = new URL(((await made.json()) as { url: string }).url);
    assert.equal(url.pathname, "/_enid/sign-in/host");
    assert.equal((await call("GET", `sign-in/host${url.search}`)).status, 200);
    const r = await call("POST", "auth/host/verify", { token: url.hash.slice(3), next: "/_enid/edit" });
    assert.deepEqual([r.status, ((await r.json()) as { next: string }).next], [200, "/_enid/edit"]);
  };
  await enter(false);
  assert.equal((await call("GET", "approvals")).status, 200);
  assert.equal((await call("GET", "edit")).status, 200);
  assert.equal((await call("POST", "api/freeze", { frozen: true })).status, 200);
  const unfreeze = await call("POST", "api/freeze", { frozen: false }, { referer: `${ORIGIN}/_enid/approvals` });
  assert.equal(unfreeze.status, 403);
  const { stepUp } = (await unfreeze.json()) as { stepUp: string };
  const confirm = await (await call("GET", stepUp.replace("/_enid/", ""))).text();
  assert.ok(confirm.includes(`${HOSTED.ENID_HOST_SIGN_IN_URL}?next=%2F_enid%2Fapprovals&amp;confirm=1`), confirm);
  await enter(true);
  assert.equal((await call("POST", "api/freeze", { frozen: false })).status, 200);
});

await test("the two settings go together, and a wrong address stops the site with what to change", async () => {
  await assert.rejects(hostedApp({ ENID_HOST_SIGN_IN_NAME: "Example" }), /both ENID_HOST_SIGN_IN_NAME and ENID_HOST_SIGN_IN_URL/);
  await assert.rejects(
    hostedApp({ ...HOSTED, ENID_HOST_SIGN_IN_URL: "http://hosting.example/open" }),
    /must be https with no query or fragment/,
  );
});

console.log(`\n${passed} tests passed`);
