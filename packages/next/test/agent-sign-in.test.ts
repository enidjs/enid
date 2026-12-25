/**
 * Connecting an agent from one pasted address (R1-3; threats T-06, T-10, T-63, T-64;
 * security-critical), over HTTP as a client does it: a refusal that says where to sign in, discovery,
 * a page where a signed-in person answers, a code, tokens, and a proposal that waits.
 * Run: tsx test/agent-sign-in.test.ts
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { devStore } from "@enidjs/server";
import { starterGraph, STARTER_EMBEDS } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";
import { withEnid } from "../src/config";
import { enidProxy } from "../src/proxy";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "sign-in";
const SITE = "https://www.site.example";
const MCP = `${SITE}/_enid/mcp`;
const FORM = "f".repeat(43);
const ROLES = { olive: "owner", ed: "editor", vera: "viewer" } as const;
const DOC = "https://agent.example/client.json";
const BACK = "https://agent.example/callback";
/** The internet, as far as this site sees it: what each address answers, and every request that left. */
const names = new Map([["agent.example", "93.184.216.34"]]);
const documents = new Map<string, { status: number; body: string; headers?: [string, string][] }>([
  [
    DOC,
    { status: 200, body: JSON.stringify({ client_id: DOC, client_name: "Helper", redirect_uris: [BACK], logo_uri: "https://x.example/" }) },
  ],
]);
const left: string[] = [];
const network = {
  resolve: async (host: string) => {
    const address = names.get(host);
    if (!address) throw new Error("no such name");
    return [{ address, family: 4 as const }];
  },
  transport: async (r: { host: string; path: string; address: string; headers: Readonly<Record<string, string>>; maxBytes: number }) => {
    left.push(`${r.address} https://${r.host}${r.path}`);
    assert.equal(r.headers.cookie ?? r.headers.authorization, undefined);
    const d = documents.get(`https://${r.host}${r.path}`) ?? { status: 404, body: "" };
    return { status: d.status, headers: d.headers ?? [], body: new TextEncoder().encode(d.body) };
  },
};
const store = await devStore();
const options = {
  projectId: P,
  storage: store,
  resource: SITE,
  inline: false,
  initialGraph: () => starterGraph({ demo: true }),
  embeds: STARTER_EMBEDS,
  documentNetwork: network,
  auth: {
    authenticate: async (r: { headers: Headers }) => {
      const who = /(?:^|; )me=(\w+)/.exec(r.headers.get("cookie") ?? "")?.[1] as keyof typeof ROLES | "cust" | undefined;
      if (who === "cust") return { actor: { type: "visitor" as const, id: "cust" } };
      return who && ROLES[who] ? { actor: { type: "user" as const, id: who, role: ROLES[who] } } : null;
    },
    stepUpUrl: (r: unknown) => {
      const u = new URL((r as Request).url);
      return `/sign-in?next=${encodeURIComponent(u.pathname + u.search)}`;
    },
    policyContext: async (_p: string, a: { type: string; id: string }) => {
      const role = ROLES[a.id as keyof typeof ROLES];
      if (a.type !== "user" || !role) return null;
      const granted = role === "viewer" ? (["graph.read"] as const) : (["graph.read", "pages.write", "data.write", "publish"] as const);
      return { actor: { type: "user" as const, id: a.id, role }, granted: [...granted], stepUp: true };
    },
  },
} as unknown as Parameters<typeof createEnidApp>[0];
const app = createEnidApp(options);
await app.ready;

const rewrites = (await (withEnid().rewrites as () => Promise<{ afterFiles: { source: string; destination: string }[] }>)()).afterFiles;
/** A request as the site's own Next app routes it: its rewrites, then the handler. */
const send = (url: string, init: RequestInit = {}, to = app): Promise<Response> => {
  const u = new URL(url);
  const path = rewrites.find((r) => r.source === u.pathname)?.destination ?? u.pathname;
  const request = new Request(u, { redirect: "manual", ...init });
  const wellKnown = "/.well-known/oauth-protected-resource/";
  if (path.startsWith(wellKnown))
    return to.protectedResource(request, { params: Promise.resolve({ path: path.slice(wellKnown.length).split("/") }) });
  assert.ok(path.startsWith("/_enid/"), path);
  const context = { params: Promise.resolve({ path: path.slice("/_enid/".length).split("/") }) };
  return init.method === "POST" ? to.POST(request, context) : to.GET(request, context);
};
const jsonOf = async (r: Response) => (await r.json()) as Record<string, unknown>;
const form = (url: string, body: Record<string, string> | URLSearchParams, headers: Record<string, string> = {}) =>
  send(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(body),
  });
/** A person's browser: their session, the page's form cookie, and what a browser says of itself. */
const browser = (who: string, headers: Record<string, string> = {}) => ({
  cookie: `me=${who}; __Host-enid-approvals=${FORM}`,
  ...headers,
});
const fromPage = (who: string) => browser(who, { origin: SITE, "sec-fetch-site": "same-origin" });

const mcp = (token: string | null, method: string, params: object = {}) =>
  send(MCP, {
    method: "POST",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

/** What a client learns from the pasted address alone. */
async function discover() {
  const no = await mcp(null, "tools/list");
  assert.equal(no.status, 401);
  const challenge = no.headers.get("www-authenticate") ?? "";
  const metadata = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  const scope = /scope="([^"]+)"/.exec(challenge)?.[1];
  assert.ok(metadata && scope, challenge);
  const resource = await jsonOf(await send(metadata));
  assert.equal(resource.resource, MCP);
  // A client may ask for this whole list: it is the least that is useful, not all there is.
  assert.deepEqual(resource.scopes_supported, scope.split(" "));
  const [issuer] = resource.authorization_servers as string[];
  const server = await jsonOf(await send(`${issuer}/.well-known/oauth-authorization-server`));
  assert.equal(server.issuer, issuer);
  return { scope, server: server as Record<string, string> & { issuer: string } };
}
const { scope, server } = await discover();
const newVerifier = () => randomBytes(32).toString("base64url");
const authorizeUrl = (verifier: string, over: Record<string, string> = {}) =>
  `${server.authorization_endpoint}?${new URLSearchParams({
    response_type: "code",
    client_id: DOC,
    redirect_uri: BACK,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "st",
    scope,
    resource: MCP,
    ...over,
  })}`;
const answer = (url: string, who: string, fields: [string, string][] = [], headers = fromPage(who)) =>
  form(
    server.authorization_endpoint as string,
    new URLSearchParams([
      ["csrf", FORM],
      ["request", new URL(url).search.slice(1)],
      ...(fields.some(([k]) => k === "answer") ? [] : [["answer", "allow"]]),
      ...fields,
    ] as [string, string][]),
    headers,
  );
async function connect(who = "olive", scopes = ["pages.write"]) {
  const v = newVerifier();
  const back = new URL(
    (
      await answer(
        authorizeUrl(v),
        who,
        scopes.map((s) => ["scope", s]),
      )
    ).headers.get("location") as string,
  );
  assert.equal(back.searchParams.get("iss"), server.issuer);
  const r = await form(server.token_endpoint as string, {
    grant_type: "authorization_code",
    code: back.searchParams.get("code") as string,
    client_id: DOC,
    redirect_uri: BACK,
    code_verifier: v,
    resource: MCP,
  });
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal(r.headers.get("cache-control"), "no-store");
  return (await jsonOf(r)) as { access_token: string; refresh_token: string };
}

await test("from the pasted address to a proposal that waits, with nothing copied by hand", async () => {
  assert.equal(scope, "graph.read pages.write");
  const url = authorizeUrl(newVerifier());
  const page = await send(url, { headers: browser("olive", { "sec-fetch-site": "cross-site" }) });
  assert.equal(page.status, 200);
  const shown = (await page.text()).replace(/\s+/g, " ");
  for (const says of [
    "Let Helper work on www.site.example?",
    "Your answer goes to <strong>agent.example</strong>",
    "“Helper” is the name it gave itself; nobody has checked it",
    "is published at <strong>agent.example</strong>",
    "Go on only if you just started this yourself",
    "It will be able to see every page, draft and past version of this site",
    "It cannot put anything live",
  ])
    assert.ok(shown.includes(says), says);
  assert.doesNotMatch(shown, /<details/, "nothing a person needs to refuse is folded away");
  const t = await connect();
  const list = (await jsonOf(await mcp(t.access_token, "tools/list"))) as { result: { tools: { name: string }[] } };
  assert.ok(list.result.tools.length > 3);
  const before = await store.getPublishedVersion(P, "production");
  const made = await send(`${SITE}/_enid/api/change-sets`, {
    method: "POST",
    headers: { authorization: `Bearer ${t.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({
      intent: "From the agent",
      ops: [{ op: "setProp", nodeId: "guide", instanceId: "guide-h", prop: "text", value: "New" }],
    }),
  });
  assert.equal(made.status, 201, await made.clone().text());
  assert.equal((await jsonOf(made)).status, "awaiting_approval");
  assert.equal(await store.getPublishedVersion(P, "production"), before);
  const next = await form(server.token_endpoint as string, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: DOC });
  assert.equal(next.status, 200);
  assert.equal((await mcp((await jsonOf(next)).access_token as string, "tools/list")).status, 200);
});

await test("an agent with no document registers, and connects the same way", async () => {
  const r = await send(server.registration_endpoint as string, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Desk app",
      redirect_uris: ["http://127.0.0.1/cb"],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  assert.equal(r.status, 201);
  const client = (await jsonOf(r)) as { client_id: string; token_endpoint_auth_method: string };
  assert.equal(client.token_endpoint_auth_method, "none");
  const url = authorizeUrl(newVerifier(), { client_id: client.client_id, redirect_uri: "http://127.0.0.1:5123/cb" });
  const page = await send(url, { headers: browser("olive") });
  const shown = (await page.text()).replace(/\s+/g, " ");
  assert.match(shown, /is the name it gave itself; nobody has checked it/);
  assert.match(shown, /Your answer goes to <strong>an app on this computer<\/strong>/);
  assert.match(page.headers.get("content-security-policy") ?? "", /form-action 'self' http:\/\/127\.0\.0\.1:5123;/);
  assert.match((await answer(url, "olive")).headers.get("location") ?? "", /^http:\/\/127\.0\.0\.1:5123\/cb\?code=enid_code_/);
});

await test("someone not signed in signs in first and comes back; until then the site reads nothing", async () => {
  const url = authorizeUrl(newVerifier());
  const before = left.length;
  const r = await send(url.replace("client.json", "other.json"));
  assert.equal(r.status, 303);
  const next = new URL(r.headers.get("location") as string, SITE).searchParams.get("next") as string;
  assert.equal(new URL(next, SITE).href, new URL(url.replace("client.json", "other.json")).href);
  assert.equal(left.length, before, "no request left for a stranger");
  // Neither a customer, nor a token, nor an agent answers for a person.
  const t = await connect();
  for (const headers of [
    browser("cust"),
    { authorization: `Bearer ${t.access_token}` },
    { authorization: `Bearer ${t.access_token}`, ...browser("olive") },
  ])
    for (const r of [await send(url, { headers }), await answer(url, "olive", [], { ...fromPage("olive"), ...headers })]) {
      assert.equal(r.status, 403);
      assert.equal(r.headers.get("location"), null);
    }
});

await test("only this page's own form answers: not another site, a missing token, or an extra field", async () => {
  const url = authorizeUrl(newVerifier());
  const codes = store.signInCodes.size;
  for (const headers of [
    browser("olive", { origin: "https://evil.example", "sec-fetch-site": "cross-site" }),
    browser("olive", { origin: "null" }),
    browser("olive"),
    { ...fromPage("olive"), cookie: "me=olive" },
    { ...fromPage("olive"), cookie: `me=olive; __Host-enid-approvals=${"g".repeat(43)}` },
  ])
    assert.equal((await answer(url, "olive", [], headers)).status, 403, JSON.stringify(headers));
  for (const fields of [
    [["as", "owner"]],
    [
      ["answer", "allow"],
      ["answer", "deny"],
    ],
    [["answer", "maybe"]],
    [["request", "x"]],
  ] as [string, string][][])
    assert.equal((await answer(url, "olive", fields)).status, 400, JSON.stringify(fields));
  assert.equal((await answer(url, "olive", [["scope", "publish"]])).status, 403);
  assert.equal((await answer(url, "vera", [["scope", "pages.write"]])).status, 403);
  // What was asked is checked again with the answer, so a changed form gains nothing.
  assert.equal((await answer(authorizeUrl(newVerifier(), { redirect_uri: "https://evil.example/" }), "olive")).status, 400);
  assert.equal(store.signInCodes.size, codes);
  const no = await answer(url, "olive", [["answer", "deny"]]);
  assert.equal(no.status, 303);
  assert.match(no.headers.get("location") ?? "", /^https:\/\/agent\.example\/callback\?error=access_denied/);
});

await test("a request that is wrong stays on this site: it never sends anyone anywhere", async () => {
  for (const over of [
    { redirect_uri: "https://evil.example/" },
    { client_id: "https://evil.example/none.json" },
    { client_id: "x" },
    { code_challenge_method: "plain" },
    { resource: "https://other.example/_enid/mcp" },
    { response_type: "token" },
    { state: "s".repeat(2100) },
  ]) {
    const r = await send(authorizeUrl(newVerifier(), over), { headers: browser("olive") });
    assert.deepEqual([r.status, r.headers.get("location")], [400, null], JSON.stringify(over).slice(0, 80));
    assert.match(await r.text(), /This assistant cannot be connected/);
  }
});

await test("an agent's document is read from a public address only, with no redirect followed", async () => {
  const at = async (host: string, address: string) => {
    names.set(host, address);
    const id = `https://${host}/c.json`;
    documents.set(id, { status: 200, body: JSON.stringify({ client_id: id, redirect_uris: [BACK] }) });
    return (await send(authorizeUrl(newVerifier(), { client_id: id }), { headers: browser("ed") })).status;
  };
  assert.equal(await at("fine.example", "93.184.216.34"), 200);
  const before = left.length;
  for (const [host, address] of [
    ["loop.example", "127.0.0.1"],
    ["meta.example", "169.254.169.254"],
    ["lan.example", "10.0.0.8"],
    ["any.example", "0.0.0.0"],
  ] as const)
    assert.equal(await at(host, address), 400, host);
  assert.equal(left.length, before, "nothing left for a private address");
  documents.set("https://agent.example/moved.json", { status: 302, body: "", headers: [["location", DOC]] });
  for (const f of ["moved", "gone"])
    assert.equal(
      (await send(authorizeUrl(newVerifier(), { client_id: `https://agent.example/${f}.json` }), { headers: browser("ed") })).status,
      400,
      f,
    );
  assert.ok(!left.slice(before).some((l) => l.endsWith("/client.json")), "the redirect was not followed");
});

await test("whatever an agent calls itself stays text, and the page runs no script and cannot be framed", async () => {
  const id = "https://agent.example/hostile.json";
  const name = `<script>alert(1)</script>"><img src=x onerror=1>`;
  documents.set(id, { status: 200, body: JSON.stringify({ client_id: id, client_name: name, redirect_uris: [BACK] }) });
  const page = await send(authorizeUrl(newVerifier(), { client_id: id, state: `"><script>x</script>` }), { headers: browser("olive") });
  const shown = await page.text();
  assert.equal(page.status, 200);
  assert.doesNotMatch(shown, /<script|<img/i);
  assert.ok(shown.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  const policy = page.headers.get("content-security-policy") ?? "";
  assert.equal(
    policy,
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://agent.example; frame-ancestors 'none'; base-uri 'none'",
  );
  assert.deepEqual(
    [page.headers.get("x-frame-options"), page.headers.get("cache-control"), page.headers.get("referrer-policy")],
    ["DENY", "no-store", "same-origin"],
  );
  // The proxy leaves these pages their own policy, and only these.
  const proxy = enidProxy({ resource: SITE });
  const csp = (path: string) => proxy(new NextRequest(`${SITE}${path}`)).headers.get("content-security-policy");
  for (const own of ["/_enid/connect", "/_enid/connect/authorize"]) assert.equal(csp(own), null, own);
  for (const not of ["/_enid/connected", "/connect", "/_enid/approvals", "/"]) assert.match(csp(not) ?? "", /form-action 'self'/, not);
});

await test("connected agents: a person gives out one address, sees who is in, and ends it at once", async () => {
  const t = await connect("ed");
  const page = await send(`${SITE}/_enid/connect`, { headers: browser("ed") });
  const shown = await page.text();
  assert.ok(shown.includes(MCP) && shown.includes("Helper"));
  const id = /name="disconnect" value="([^"]+)"/.exec(shown)?.[1] as string;
  assert.doesNotMatch(await (await send(`${SITE}/_enid/connect`, { headers: browser("vera") })).text(), /name="disconnect"/);
  const end = (who: string, headers = fromPage(who)) => form(`${SITE}/_enid/connect`, { csrf: FORM, disconnect: id }, headers);
  assert.equal((await end("vera")).status, 403);
  assert.equal((await end("ed", browser("ed", { origin: "https://evil.example" }))).status, 403);
  assert.equal((await mcp(t.access_token, "tools/list")).status, 200);
  assert.equal((await end("ed")).status, 303);
  const out = await mcp(t.access_token, "tools/list");
  assert.equal(out.status, 401);
  assert.match(out.headers.get("www-authenticate") ?? "", /error="invalid_token"/, "so the client starts again");
  const again = await form(server.token_endpoint as string, {
    grant_type: "refresh_token",
    refresh_token: t.refresh_token,
    client_id: DOC,
  });
  assert.deepEqual([again.status, (await jsonOf(again)).error], [400, "invalid_grant"]);
  assert.equal((await send(`${SITE}/_enid/connect`)).status, 303, "signed out: sign in first");
});

await test("the token address takes a form only, of a bounded size, and slows down whoever hammers it", async () => {
  const at = server.token_endpoint as string;
  assert.equal((await send(at, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 400);
  assert.equal((await form(at, { grant_type: "refresh_token", refresh_token: "x".repeat(20_000) })).status, 413);
  assert.equal((await send(at)).status, 404, "never by GET, where a code would be in a log");
  let last = 0;
  for (let i = 0; i < 70; i++) last = (await form(at, { grant_type: "nothing" })).status;
  assert.equal(last, 429);
});

await test("a site that turned it off, or whose storage cannot keep it, offers none of it", async () => {
  const old = await devStore();
  (old as unknown as Record<string, unknown>).createSignInCode = undefined;
  for (const other of [
    createEnidApp({ ...options, projectId: "off", storage: await devStore(), agentSignIn: false }),
    createEnidApp({ ...options, projectId: "old", storage: old }),
  ]) {
    await other.ready;
    const no = await send(MCP, { method: "POST", body: "{}" }, other);
    assert.equal(no.status, 401);
    assert.doesNotMatch(no.headers.get("www-authenticate") ?? "", /scope=/);
    const about = await jsonOf(await send(`${SITE}/.well-known/oauth-protected-resource/_enid/mcp`, {}, other));
    assert.equal(about.authorization_servers, undefined);
    for (const path of ["", "/authorize", "/metadata"])
      assert.equal((await send(`${SITE}/_enid/connect${path}`, { headers: browser("olive") }, other)).status, 404, path);
    assert.equal((await send(`${SITE}/_enid/connect/token`, { method: "POST", body: "" }, other)).status, 404);
  }
});

console.log(`\n${passed} tests passed`);
process.exit(0);
