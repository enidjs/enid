/**
 * Sign-in for outside agents (R1-3; threats T-07, T-63, T-64): who an agent is, what a person
 * allowed, and that a code or a refresh token is used once by the one it was given to.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/agent-sign-in.test.ts
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { CAPABILITIES, createRegistry, defineComponent, type ActorRef, type AuditEvent, type Capability, type Role } from "@enidjs/core";
import {
  agentSignIn,
  changeSetService,
  isDocumentAddress,
  PolicyDeniedError,
  redirectProblem,
  redirectRegistered,
  SIGN_IN_SCOPES,
  TokenError,
  tokenScoped,
  tokenService,
  type SignInRequest,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const SITE = "https://site.example";
const BACK = "https://agent.example/callback";
const DOC = "https://agent.example/client.json";
/** A real agent's document, as published at this address on 2026-12-22, with members this site does not know. */
const CLI = "https://claude.ai/oauth/claude-code-client-metadata";
const CLI_DOC = {
  client_id: CLI,
  client_name: "Claude Code",
  client_uri: "https://claude.ai",
  redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  application_type: "native",
  token_endpoint_auth_method: "none",
};
const verifier = () => randomBytes(32).toString("base64url");
const challenge = (v: string) => createHash("sha256").update(v).digest("base64url");
const text = (e: unknown) => (e as Error).message;

function world() {
  let at = Date.parse("2026-12-22T09:00:00Z");
  const clock = () => new Date(at);
  const store = new MemoryStore();
  store.clock = clock;
  const dir = new Directory();
  const person = (id: string, role: Role, granted: readonly Capability[] = CAPABILITIES) =>
    dir.add({ type: "user", id }, { role, granted: [...granted], stepUp: true });
  const owner = person("owner", "owner");
  const editor = person("editor", "editor", ["graph.read", "pages.write", "data.write", "publish"]);
  const viewer = person("viewer", "viewer", ["graph.read"]);
  store.bootstrap(P);
  const log: AuditEvent[] = [];
  const audit = async (e: AuditEvent) => {
    log.push(e);
    await store.appendAudit(e);
  };
  const documents = new Map<string, unknown>([
    [DOC, { client_id: DOC, client_name: "An agent", redirect_uris: [BACK] }],
    [CLI, CLI_DOC],
  ]);
  const read: string[] = [];
  const site = (audience: string) =>
    agentSignIn({
      store,
      policy: dir,
      control: store,
      audience,
      audit,
      now: clock,
      readDocument: async (_project, url) => {
        read.push(url);
        if (!documents.has(url)) throw new Error("it answered 404");
        const d = documents.get(url);
        return typeof d === "string" ? d : JSON.stringify(d);
      },
    });
  const signIn = site(SITE);
  const policy = tokenScoped(dir, store);
  const tokens = tokenService({ tokens: store, policy, control: store, audience: SITE, audit, now: clock });
  const registry = createRegistry([defineComponent({ id: "core.box", version: 1, props: z.object({}), render: () => null })]);
  const changes = changeSetService({ storage: store, changeSets: store, control: store, policy, registry });
  const ask = (v: string, over: Record<string, string | null> = {}) => {
    const p = new URLSearchParams({
      response_type: "code",
      client_id: DOC,
      redirect_uri: BACK,
      code_challenge: challenge(v),
      code_challenge_method: "S256",
      state: "s 1&x=2",
      scope: "graph.read pages.write",
      resource: `${SITE}/_enid/mcp`,
    });
    for (const [k, x] of Object.entries(over))
      if (x === null) p.delete(k);
      else p.set(k, x);
    return p;
  };
  const checked = async (p: URLSearchParams): Promise<SignInRequest> => {
    const c = await signIn.check(P, p);
    assert.ok(c.ok, c.ok ? "" : c.problem);
    return c.request;
  };
  const problem = async (p: URLSearchParams) => {
    const c = await signIn.check(P, p);
    return c.ok ? "" : c.problem;
  };
  const allow = async (by: ActorRef, v: string, scopes: string[] = ["pages.write"], over: Record<string, string | null> = {}) => {
    const r = await checked(ask(v, over));
    const back = new URL((await signIn.allow(P, by, r, scopes)).redirect);
    return { code: back.searchParams.get("code") as string, back };
  };
  const form = (p: Record<string, string>) => signIn.token(P, new URLSearchParams(p));
  const exchange = (code: string, v: string, over: Record<string, string> = {}) =>
    form({
      grant_type: "authorization_code",
      code,
      client_id: DOC,
      redirect_uri: BACK,
      code_verifier: v,
      resource: `${SITE}/_enid/mcp`,
      ...over,
    });
  const refresh = (token: string, over: Record<string, string> = {}) =>
    form({ grant_type: "refresh_token", refresh_token: token, client_id: DOC, ...over });
  const connect = async (by: ActorRef = owner, scopes?: string[]) => {
    const v = verifier();
    const { code } = await allow(by, v, scopes);
    const r = await exchange(code, v);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { code, v, ...(r.body as { access_token: string; refresh_token: string; scope: string; expires_in: number }) };
  };
  const works = async (token: string) => (await tokens.verify(P, token)).ok;
  const later = (seconds: number) => void (at += seconds * 1000);
  return {
    site,
    store,
    dir,
    owner,
    editor,
    viewer,
    log,
    documents,
    read,
    signIn,
    tokens,
    changes,
    ask,
    checked,
    problem,
    allow,
    exchange,
    refresh,
    connect,
    works,
    later,
    form,
  };
}
const refused = (r: { status: number; body: Record<string, unknown> }, error = "invalid_grant") =>
  assert.deepEqual([r.status, r.body.error], [400, error]);

await test("where a person may be sent back to: https, or this computer on any port; and only an address the agent registered", () => {
  for (const good of [BACK, "http://localhost:7777/cb", "http://127.0.0.1/cb", "http://[::1]:9/cb", "https://a.example/?x=1"])
    assert.equal(redirectProblem(good), null, good);
  for (const bad of [
    "http://agent.example/cb",
    "http://localhost.evil.example/cb",
    "http://10.0.0.5/cb",
    "javascript:alert(1)",
    "data:text/html,x",
    "myapp://callback",
    "https://a.example/cb#x",
    "https://a.example/cb#",
    "https://user@a.example/cb",
    "https://user:pw@a.example/cb",
    "https://a.example/a b",
    "https://a.example/\n",
    "https:\\\\a.example\\cb",
    "https://[2001:db8::1]/cb",
    "//a.example/cb",
    "/cb",
    "",
    `https://a.example/${"x".repeat(512)}`,
  ])
    assert.notEqual(redirectProblem(bad), null, bad);
  const local = ["http://localhost/callback", "http://127.0.0.1/callback"];
  for (const [uri, want] of [
    ["http://localhost:53111/callback", true],
    ["http://127.0.0.1:1/callback", true],
    ["http://[::1]:1/callback", false],
    ["http://localhost:1/other", false],
    ["http://localhost:1/callback?x=1", false],
    ["https://localhost:1/callback", false],
    ["http://localhost.evil.example/callback", false],
  ] as const)
    assert.equal(redirectRegistered(local, uri), want, uri);
  for (const near of [
    `${BACK}/`,
    `${BACK}?x=1`,
    "https://agent.example:444/callback",
    "https://agent.example/Callback",
    "https://agent.example.evil.example/callback",
  ])
    assert.equal(redirectRegistered([BACK], near), false, near);
});

await test("a document's address is https on a host name, with a path and nothing hidden", () => {
  for (const good of [DOC, CLI, "https://a.example:8443/x"]) assert.equal(isDocumentAddress(good), true, good);
  for (const bad of [
    "http://agent.example/client.json",
    "https://agent.example",
    "https://agent.example/",
    "https://agent.example/a/../client.json",
    "https://agent.example/client.json#x",
    "https://agent.example/client.json?x=1",
    "https://user@agent.example/client.json",
    "https://AGENT.example/client.json",
    "https://127.0.0.1/client.json",
    "https://[::1]/client.json",
    "https://localhost/client.json",
    "https://2130706433/client.json",
    "agent",
    "",
  ])
    assert.equal(isDocumentAddress(bad), false, bad);
});

await test("the site says what it takes, in the open standard's words", () => {
  const m = world().signIn.metadata();
  assert.equal(m.issuer, SITE);
  assert.deepEqual(
    [m.authorization_endpoint, m.token_endpoint, m.registration_endpoint, m.revocation_endpoint],
    ["authorize", "token", "register", "revoke"].map((p) => `${SITE}/_enid/connect/${p}`),
  );
  assert.deepEqual(m.code_challenge_methods_supported, ["S256"], "plain is never offered");
  assert.deepEqual(m.token_endpoint_auth_methods_supported, ["none"]);
  assert.equal(m.client_id_metadata_document_supported, true);
  assert.equal(m.authorization_response_iss_parameter_supported, true);
  for (const never of ["publish", "leads.read", "policy.manage", "secrets.use"])
    assert.ok(!(m.scopes_supported as string[]).includes(never), never);
});

await test("a request that is wrong in any way is explained to the person, and goes nowhere", async () => {
  const w = world();
  const v = verifier();
  assert.equal(await w.problem(w.ask(v)), "");
  for (const [over, says] of [
    [{ client_id: null }, /does not say who it is/],
    [{ client_id: "someone" }, /does not say who it is/],
    [{ response_type: "token" }, /response_type/],
    [{ response_mode: "fragment" }, /response_type/],
    [{ code_challenge: null }, /not protected/],
    [{ code_challenge: "short" }, /not protected/],
    [{ code_challenge_method: "plain" }, /not protected/],
    [{ code_challenge_method: null }, /not protected/],
    [{ resource: "https://other.example/_enid/mcp" }, /another site/],
    [{ redirect_uri: "https://evil.example/cb" }, /did not register/],
    [{ redirect_uri: null }, /did not register/],
    [{ client_id: "https://agent.example/nothing.json" }, /could not read/],
    [{ client_id: "enid_c_x" }, /does not know the agent/],
  ] as [Record<string, string | null>, RegExp][])
    assert.match(await w.problem(w.ask(v, over)), says, JSON.stringify(over));
  const twice = w.ask(v);
  twice.append("redirect_uri", "https://evil.example/cb");
  assert.match(await w.problem(twice), /more than once/);
  const both = w.ask(v);
  both.append("resource", "https://other.example/");
  assert.match(await w.problem(both), /another site/);
});

await test("what an agent publishes about itself must be about its own address, public, and usable", async () => {
  const w = world();
  const v = verifier();
  const with_ = (doc: unknown) => {
    const id = `https://agent.example/${randomBytes(4).toString("hex")}.json`;
    w.documents.set(id, typeof doc === "string" ? doc : { client_id: id, redirect_uris: [BACK], ...(doc as object) });
    return w.ask(v, { client_id: id });
  };
  assert.equal(await w.problem(with_({ client_name: "Fine", anything_else: { is: "ignored" } })), "");
  for (const bad of [
    "not json",
    "[]",
    { client_id: DOC },
    { client_id: undefined },
    { redirect_uris: [] },
    { redirect_uris: "x" },
    { client_secret: "s" },
    { redirect_uris: ["myapp://cb"] },
  ])
    assert.notEqual(await w.problem(with_(bad)), "", JSON.stringify(bad));
  assert.match(await w.problem(with_({ token_endpoint_auth_method: "client_secret_basic" })), /public client/);
  // A name is a claim, and one that hides or reorders text is not shown at all: its host is.
  for (const name of ["Safe\u202Eexe", "a\u200Bb", "line\nbreak", "", "x".repeat(81), undefined])
    assert.equal((await w.checked(with_({ client_name: name }))).client.name, "agent.example", JSON.stringify(name));
  // Read once while it is fresh; a failure is never remembered.
  const before = w.read.length;
  await w.checked(w.ask(v));
  await w.checked(w.ask(v));
  assert.equal(w.read.length, before + 1);
  w.later(301);
  await w.checked(w.ask(v));
  assert.equal(w.read.length, before + 2);
  const missing = w.ask(v, { client_id: "https://agent.example/later.json" });
  assert.match(await w.problem(missing), /could not read/);
  w.documents.set("https://agent.example/later.json", { client_id: "https://agent.example/later.json", redirect_uris: [BACK] });
  assert.equal(await w.problem(missing), "");
});

await test("a command-line agent's published document works as it is, on the port the agent picked", async () => {
  const w = world();
  const v = verifier();
  const to = "http://localhost:53682/callback";
  const { code } = await w.allow(w.owner, v, ["pages.write"], { client_id: CLI, redirect_uri: to });
  refused(await w.exchange(code, v, { client_id: CLI, redirect_uri: "http://localhost:1/callback" }));
  assert.equal((await w.exchange(code, v, { client_id: CLI, redirect_uri: to })).status, 200);
});

await test("an agent with no document registers, and the site keeps nothing", async () => {
  const w = world();
  const out = w.signIn.register({ client_name: "Editor", redirect_uris: [BACK, "myapp://cb", "http://localhost/cb"], software_id: "x" });
  assert.equal(out.status, 201);
  const { client_id: id, redirect_uris: uris } = out.body as { client_id: string; redirect_uris: string[] };
  assert.deepEqual([uris, out.body.token_endpoint_auth_method, out.body.client_secret], [[BACK, "http://localhost/cb"], "none", undefined]);
  const r = await w.checked(w.ask(verifier(), { client_id: id }));
  assert.deepEqual([r.client.name, r.client.host], ["Editor", null]);
  assert.match(await w.problem(w.ask(verifier(), { client_id: id, redirect_uri: "https://evil.example/cb" })), /did not register/);
  const made = (v: unknown) => `enid_c_${Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url")}`;
  assert.equal(made(["Editor", BACK, "http://localhost/cb"]), id);
  // One that says more than the site would have written is nobody's.
  for (const forged of [
    ["Editor"],
    ["Editor", "javascript:alert(1)"],
    ["Editor", "http://evil.example/"],
    ["Ed\u202Eitor", BACK],
    [" Editor", BACK],
    ["Editor", BACK, BACK],
    { 0: "Editor", 1: BACK },
    `["Editor", "${BACK}"]`,
    "x",
  ])
    assert.match(await w.problem(w.ask(verifier(), { client_id: made(forged) })), /does not know the agent/, JSON.stringify(forged));
  for (const bad of [null, "x", {}, { redirect_uris: [] }, { redirect_uris: [1] }, { redirect_uris: ["myapp://cb"] }])
    assert.equal(w.signIn.register(bad).status, 400, JSON.stringify(bad));
});

await test("only a signed-in person allows an agent, and only what they may do themselves now", async () => {
  const w = world();
  const r = await w.checked(w.ask(verifier()));
  assert.deepEqual(await w.signIn.grantable(P, w.owner), [...SIGN_IN_SCOPES]);
  assert.deepEqual(await w.signIn.grantable(P, w.editor), ["graph.read", "pages.write", "data.write"]);
  assert.deepEqual(await w.signIn.grantable(P, w.viewer), ["graph.read"]);
  await assert.rejects(w.signIn.allow(P, w.viewer, r, ["pages.write"]), PolicyDeniedError);
  await assert.rejects(w.signIn.allow(P, w.editor, r, ["analytics.read"]), PolicyDeniedError);
  for (const never of ["publish", "leads.read", "policy.manage", "everything"])
    await assert.rejects(w.signIn.allow(P, w.owner, r, [never]), TokenError, never);
  const { info } = await w.tokens.mint(P, w.owner, { scopes: ["graph.read"] });
  for (const by of [
    { ...w.owner, token: info.id },
    { type: "delegate", id: "x" },
    { type: "visitor", id: "owner" },
    { type: "system", id: "s" },
  ] as ActorRef[]) {
    await assert.rejects(w.signIn.allow(P, by, r, []), TokenError);
    assert.deepEqual(await w.signIn.grantable(P, by), []);
  }
  await assert.rejects(w.signIn.allow(P, { type: "user", id: "stranger" }, r, []), PolicyDeniedError);
  assert.equal(w.store.signInCodes.size, 0, "no refusal left a code behind");
});

await test("the answer goes back with the code, the agent's own state, and this site's name", async () => {
  const w = world();
  const { back } = await w.allow(w.owner, verifier());
  assert.equal(`${back.origin}${back.pathname}`, BACK);
  assert.match(back.searchParams.get("code") as string, /^enid_code_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([back.searchParams.get("state"), back.searchParams.get("iss")], ["s 1&x=2", SITE]);
  const no = new URL(w.signIn.decline(await w.checked(w.ask(verifier()))).redirect);
  assert.deepEqual([no.searchParams.get("error"), no.searchParams.get("code"), no.searchParams.get("iss")], ["access_denied", null, SITE]);
});

await test("the agent it becomes acts for that person, sees the site, and publishes nothing", async () => {
  const w = world();
  const c = await w.connect(w.owner);
  assert.deepEqual([c.scope, c.expires_in], ["graph.read pages.write", 900]);
  const v = await w.tokens.verify(P, c.access_token);
  assert.ok(v.ok && v.connection);
  assert.deepEqual(
    [v.principal.type, v.connection.person.id, v.connection.name, v.connection.clientId],
    ["delegate", "owner", "An agent", DOC],
  );
  const base = (await w.store.getPublishedVersion(P, "production")) as string;
  const cs = await w.changes.propose(
    { projectId: P, intent: "A page", base, ops: [{ op: "createNode", nodeId: "a", type: "page", data: { title: "A" } }] },
    v.principal,
  );
  assert.equal(cs.status, "awaiting_approval");
  assert.equal(await w.store.getPublishedVersion(P, "production"), base);
  const connected = w.log.filter((e) => e.action.startsWith("agent."));
  assert.deepEqual(
    connected.map((e) => [e.action, e.decision, e.actor.id]),
    [
      ["agent.allow", "allow", "owner"],
      ["agent.connect", "allow", "owner"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(w.log), /enid_(agent|code|refresh)_/, "no token or code is ever logged");
  assert.doesNotMatch(JSON.stringify([...w.store.signInCodes.values(), ...w.store.refreshTokens.values()]), /enid_(agent|code|refresh)_/);
});

await test("a code is worth nothing without all it was given for, and a wrong guess does not spend it", async () => {
  const w = world();
  const v = verifier();
  const { code } = await w.allow(w.owner, v);
  refused(await w.exchange(code, verifier()));
  refused(await w.exchange(code, challenge(v)));
  refused(await w.exchange(code, v, { client_id: CLI }));
  refused(await w.exchange(code, v, { redirect_uri: `${BACK}/` }));
  refused(await w.exchange("enid_code_unknown", v));
  refused(await w.exchange(code, v, { resource: "https://other.example/_enid/mcp" }), "invalid_target");
  refused(await w.form({ grant_type: "authorization_code", code, client_id: DOC, redirect_uri: BACK }), "invalid_request");
  refused(await w.form({ grant_type: "password" }), "unsupported_grant_type");
  refused(await w.form({}), "invalid_request");
  assert.equal((await w.exchange(code, v)).status, 200, "its own agent still can");
  const old = await w.allow(w.owner, v);
  w.later(61);
  refused(await w.exchange(old.code, v));
});

await test("a code used twice ends what it opened; someone without its secret cannot do that", async () => {
  const w = world();
  const c = await w.connect();
  refused(await w.exchange(c.code, verifier()));
  assert.equal(await w.works(c.access_token), true);
  refused(await w.exchange(c.code, c.v));
  assert.equal(await w.works(c.access_token), false);
  refused(await w.refresh(c.refresh_token));
  assert.deepEqual(w.log.at(-1)?.reason, "code_reused");
});

await test("a refresh token gives the next pair once; used again, it ends the connection for both holders", async () => {
  const w = world();
  const c = await w.connect();
  w.later(901);
  assert.equal(await w.works(c.access_token), false, "fifteen minutes");
  refused(await w.refresh(c.refresh_token, { client_id: CLI }));
  refused(await w.refresh(c.refresh_token, { resource: "https://other.example/" }), "invalid_target");
  const r = await w.refresh(c.refresh_token, { scope: "graph.read pages.write publish" });
  assert.equal(r.status, 200);
  const next = r.body as { access_token: string; refresh_token: string; scope: string };
  assert.equal(next.scope, "graph.read pages.write", "asking for more gives no more");
  assert.equal(await w.works(next.access_token), true);
  assert.notEqual(next.refresh_token, c.refresh_token);
  refused(await w.refresh(c.refresh_token));
  assert.equal(await w.works(next.access_token), false, "whoever used it first is out too");
  refused(await w.refresh(next.refresh_token));
  assert.equal(w.log.filter((e) => e.reason === "refresh_token_reused").length, 1);
});

await test("a connection ends on its day, however often it is renewed, and one left alone ends sooner", async () => {
  const w = world();
  let { refresh_token: token } = await w.connect();
  for (let days = 0; days < 87; days += 29) {
    w.later(29 * 86_400);
    const r = await w.refresh(token);
    assert.equal(r.status, 200);
    token = r.body.refresh_token as string;
  }
  w.later(3 * 86_400 + 1);
  refused(await w.refresh(token));
  const idle = await w.connect();
  w.later(30 * 86_400 + 1);
  refused(await w.refresh(idle.refresh_token));
});

await test("a preview site on the same database takes neither the code nor the refresh token of another", async () => {
  const w = world();
  const preview = w.site("https://preview.example");
  const v = verifier();
  const { code } = await w.allow(w.owner, v);
  const exchange = { grant_type: "authorization_code", code, client_id: DOC, redirect_uri: BACK, code_verifier: v };
  refused(await preview.token(P, new URLSearchParams(exchange)));
  const r = await w.exchange(code, v);
  assert.equal(r.status, 200, "asking elsewhere did not spend it");
  const { refresh_token, access_token } = r.body as { refresh_token: string; access_token: string };
  const refresh = { grant_type: "refresh_token", refresh_token, client_id: DOC };
  refused(await preview.token(P, new URLSearchParams(refresh)));
  await preview.revoke(P, new URLSearchParams({ token: refresh_token }));
  assert.equal(await w.works(access_token), true);
  assert.equal((await w.refresh(refresh_token)).status, 200);
});

await test("two at once with the same code or refresh token: one is answered, and the connection ends", async () => {
  const w = world();
  const v = verifier();
  const { code } = await w.allow(w.owner, v);
  const both = await Promise.all([w.exchange(code, v), w.exchange(code, v)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400]);
  assert.equal(await w.works(both.find((r) => r.status === 200)?.body.access_token as string), false);
  const c = await w.connect();
  const pair = await Promise.all([w.refresh(c.refresh_token), w.refresh(c.refresh_token)]);
  assert.deepEqual(pair.map((r) => r.status).sort(), [200, 400]);
  assert.equal(await w.works(pair.find((r) => r.status === 200)?.body.access_token as string), false);
});

await test("an agent that refreshes in a loop is slowed down, and keeps its connection", async () => {
  const w = world();
  let token = (await w.connect()).refresh_token;
  for (let i = 0; i < 10; i++) token = (await w.refresh(token)).body.refresh_token as string;
  assert.equal((await w.refresh(token)).status, 429);
  w.later(61);
  assert.equal((await w.refresh(token)).status, 200);
});

await test("signing out everywhere ends every agent that person connected, and nobody else's", async () => {
  const w = world();
  const mine = [await w.connect(w.editor), await w.connect(w.editor)];
  const other = await w.connect(w.owner);
  assert.equal(await w.signIn.endAll(P, "editor"), 2);
  for (const c of mine) {
    assert.equal(await w.works(c.access_token), false);
    refused(await w.refresh(c.refresh_token));
  }
  assert.equal(await w.works(other.access_token), true);
  assert.equal(w.log.filter((e) => e.reason === "signed_out_everywhere").length, 2);
  assert.equal(await w.signIn.endAll(P, "editor"), 0);
});

await test("signing out everywhere also ends approvals not used yet, and nobody else's", async () => {
  const w = world();
  const [v, theirs] = [verifier(), verifier()];
  const { code } = await w.allow(w.editor, v);
  const other = await w.allow(w.owner, theirs);
  assert.equal(await w.signIn.endAll(P, "editor"), 0);
  refused(await w.exchange(code, v));
  assert.equal((await w.exchange(other.code, theirs)).status, 200);
  await w.connect(w.editor); // and what they allow after it works
  assert.equal(await w.signIn.endAll(P, "editor"), 1);
});

await test("signing out everywhere at the moment of an approval or an exchange leaves no agent", async () => {
  const w = world();
  const v = verifier();
  const during = async (work: () => Promise<unknown>) => {
    // The person's rights are read in the middle of both: the sign-out runs then.
    const read = w.dir.policyContext.bind(w.dir);
    w.dir.policyContext = async (...a: Parameters<typeof read>) => {
      const answer = await read(...a);
      w.dir.policyContext = read;
      await w.signIn.endAll(P, "editor");
      return answer;
    };
    await work();
    w.dir.policyContext = read;
  };
  const request = await w.checked(w.ask(v));
  await during(() =>
    assert.rejects(w.signIn.allow(P, w.editor, request, []), (e: unknown) => e instanceof TokenError && e.code === "connect.signed_out"),
  );
  assert.equal(w.store.signInCodes.size, 0);
  assert.equal(w.log.at(-1)?.reason, "signed_out_everywhere");
  const { code } = await w.allow(w.editor, v);
  await during(async () => refused(await w.exchange(code, v)));
  assert.deepEqual(await w.store.listConnections(P, "editor"), []);
});

await test("the dev store keeps what was ended across a restart", async () => {
  const w = world();
  const v = verifier();
  const { code } = await w.allow(w.editor, v);
  await w.signIn.endAll(P, "editor");
  w.store.restore(w.store.snapshot());
  refused(await w.exchange(code, v));
});

await test("someone who may no longer use the site takes their agents with them", async () => {
  const w = world();
  const c = await w.connect(w.editor);
  const v = verifier();
  const { code } = await w.allow(w.editor, v);
  w.dir.people.clear();
  refused(await w.refresh(c.refresh_token));
  refused(await w.exchange(code, v));
});

await test("an agent ends its own connection with either token, and learns nothing about others", async () => {
  const w = world();
  for (const which of ["access_token", "refresh_token"] as const) {
    const c = await w.connect();
    await w.signIn.revoke(P, new URLSearchParams({ token: c[which], client_id: CLI }));
    assert.equal(await w.works(c.access_token), true, "not for another agent's client_id");
    await w.signIn.revoke(P, new URLSearchParams({ token: c[which], client_id: DOC }));
    assert.equal(await w.works(c.access_token), false, which);
  }
  const { token } = await w.tokens.mint(P, w.owner, { scopes: ["graph.read"] });
  await w.signIn.revoke(P, new URLSearchParams({ token }));
  assert.equal(await w.works(token), true, "a person's own token is not an agent's to end here");
  await w.signIn.revoke(P, new URLSearchParams({ token: "nothing" }));
  await w.signIn.revoke(P, new URLSearchParams());
});

await test("a person sees and ends their own agents; someone who manages access, everyone's", async () => {
  const w = world();
  const mine = await w.connect(w.editor);
  const theirs = await w.connect(w.owner);
  const seen = async (by: ActorRef) => (await w.signIn.connections(P, by)).connections.map((c) => c.person.id).sort();
  assert.deepEqual([await seen(w.editor), await seen(w.owner), await seen(w.viewer)], [["editor"], ["editor", "owner"], []]);
  const idOf = async (t: string) => {
    const v = await w.tokens.verify(P, t);
    return v.ok ? (v.connection?.id as string) : "";
  };
  const [a, b] = [await idOf(mine.access_token), await idOf(theirs.access_token)];
  await assert.rejects(w.signIn.disconnect(P, b, w.editor), PolicyDeniedError);
  await assert.rejects(w.signIn.disconnect(P, "nothing", w.owner), (e) => /not connected/.test(text(e)));
  const agent = (await w.tokens.verify(P, theirs.access_token)) as { principal: ActorRef };
  await assert.rejects(w.signIn.disconnect(P, a, agent.principal), PolicyDeniedError);
  await assert.rejects(w.signIn.connections(P, agent.principal), PolicyDeniedError);
  assert.deepEqual(await w.signIn.disconnect(P, b, w.owner), { disconnected: true });
  assert.deepEqual(await w.signIn.disconnect(P, a, w.owner), { disconnected: true });
  assert.deepEqual([await w.works(mine.access_token), await w.works(theirs.access_token)], [false, false]);
  refused(await w.refresh(mine.refresh_token));
});

console.log(`\n${passed} tests passed`);
