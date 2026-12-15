/**
 * The egress guard and the secret broker (BUILD_PLAN M3-9; threats T-10 and T-11): the SSRF
 * corpus (schemes, credentials, IP literals, private and metadata answers, IPv4 inside IPv6,
 * DNS rebinding, redirect chains), policy through decide(), secrets and redaction, caps, and the
 * circuit breaker. Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/egress.test.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DIGEST_JOB, URGENT_JOB, type AuditEvent } from "@enidjs/core";
import {
  APP_CALLER,
  digestService,
  EgressError,
  MODEL_PROVIDER_HOSTS,
  egressGuard,
  envSecretBroker,
  executor,
  outboxWorker,
  secretHeader,
  secretProblems,
  egressProblems,
  webhook,
  type EgressCaller,
  type EgressRequest,
  type PinnedRequest,
  type ResolvedAddress,
  type TransportResponse,
} from "../src/index";
import * as serverApi from "../src/index";
import { providerEgress } from "../src/internal";
import type { Meter } from "../src/meter";
import { MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const PUBLIC = "93.184.216.34";
const KEY = "test-crm-value-0123456789";
const HOOK_KEY = "test-hook-value-abcdefgh";

type Route = (req: PinnedRequest) => Promise<TransportResponse> | TransportResponse;
const reply = (status: number, body = "", headers: [string, string][] = []): TransportResponse => ({
  status,
  headers,
  body: new TextEncoder().encode(body),
});

/** A world with a fake DNS and a fake network: answers by host, routes by host. */
function world(
  options: {
    dns?: Record<string, string[] | (() => string[])>;
    routes?: Record<string, Route>;
    allow?: string[];
    clock?: { t: number };
  } = {},
) {
  const sent: PinnedRequest[] = [];
  const lookups: string[] = [];
  const audit: AuditEvent[] = [];
  const env: Record<string, string> = { CRM_API_KEY: KEY, HOOK_SECRET: HOOK_KEY, SHORT_KEY: "abc" };
  const secrets = envSecretBroker(
    {
      crm: { env: "CRM_API_KEY", hosts: ["api.crm.example"] },
      hook: { env: "HOOK_SECRET", hosts: ["hooks.example.net"] },
      short: { env: "SHORT_KEY", hosts: ["api.crm.example"] },
      missing: { env: "NOT_SET_ANYWHERE", hosts: ["api.crm.example"] },
    },
    (name) => env[name],
  );
  const clock = options.clock ?? { t: Date.parse("2026-11-23T10:00:00Z") };
  const dns = options.dns ?? {};
  const routes = options.routes ?? {};
  const guard = egressGuard({
    projectId: P,
    allow: options.allow ?? [
      "api.crm.example",
      "hooks.example.net",
      "*.cdn.example",
      "other.example",
      "alt.example:8443",
      "rebind.example",
      "loop.example",
    ],
    secrets,
    audit: async (e) => void audit.push(e),
    now: () => new Date(clock.t),
    resolve: async (host): Promise<ResolvedAddress[]> => {
      lookups.push(host);
      const answer = Object.hasOwn(dns, host) ? dns[host] : [PUBLIC];
      const list = typeof answer === "function" ? answer() : (answer as string[]);
      return list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    },
    transport: async (req) => {
      sent.push(req);
      const route = Object.hasOwn(routes, req.host) ? routes[req.host] : undefined;
      return route ? route(req) : reply(200, "ok");
    },
  });
  return { guard, fetch: guard.fetchFor(APP_CALLER), sent, lookups, audit, secrets, clock };
}

const rejects = async (p: Promise<unknown>, code: string, pattern?: RegExp) =>
  assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof EgressError, `expected an EgressError, got ${String(e)}`);
    assert.equal(e.code, code, e.message);
    if (pattern) assert.match(e.message, pattern);
    return true;
  });

/* ------------------------------------------------------------------------------------------ */

await test("an allowed https request goes out to the checked, pinned address", async () => {
  const w = world();
  const res = await w.fetch({
    url: "https://API.crm.example./v1/leads?x=1#frag",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 200);
  assert.equal(res.text(), "ok");
  const s = w.sent[0] as PinnedRequest;
  assert.deepEqual([s.address, s.family, s.host, s.port, s.method, s.path], [PUBLIC, 4, "api.crm.example", 443, "POST", "/v1/leads?x=1"]);
  assert.equal(s.headers["content-type"], "application/json");
  assert.equal(new TextDecoder().decode(s.body ?? new Uint8Array()), "{}");
  assert.deepEqual(w.audit, [], "allowed requests without secrets are not audited");
});

await test("SSRF corpus: schemes, credentials, IP literals, and hosts or ports off the allowlist never leave", async () => {
  const w = world();
  const refused: [string, string, RegExp][] = [
    ["http://api.crm.example/", "invalid_request", /Only https/],
    ["ftp://api.crm.example/", "invalid_request", /Only https/],
    ["file:///etc/passwd", "invalid_request", /Only https/],
    ["gopher://api.crm.example/", "invalid_request", /Only https/],
    ["data:text/plain,hi", "invalid_request", /Only https/],
    ["//api.crm.example/", "invalid_request", /not an absolute URL/],
    ["https://user:pass@api.crm.example/", "invalid_request", /user name or password/],
    ["https://user@api.crm.example/", "invalid_request", /user name or password/],
    ["https://127.0.0.1/", "destination_not_allowed", /IP address/],
    ["https://169.254.169.254/latest/meta-data/", "destination_not_allowed", /IP address/],
    ["https://[::1]/", "destination_not_allowed", /IP address/],
    ["https://[::ffff:127.0.0.1]/", "destination_not_allowed", /IP address/],
    ["https://[fd00:ec2::254]/", "destination_not_allowed", /IP address/],
    ["https://2130706433/", "destination_not_allowed", /IP address/], // 127.0.0.1 as one number
    ["https://0x7f.0.0.1/", "destination_not_allowed", /IP address/],
    ["https://0177.0.0.1/", "destination_not_allowed", /IP address/],
    ["https://localhost/", "destination_not_allowed", /not on the egress allowlist/],
    ["https://metadata.google.internal/", "destination_not_allowed", /not on the egress allowlist/],
    ["https://api.crm.example.evil.com/", "destination_not_allowed", /not on the egress allowlist/],
    ["https://evil.com/?api.crm.example", "destination_not_allowed", /not on the egress allowlist/],
    ["https://api.crm.example:8443/", "destination_not_allowed", /api\.crm\.example:8443 is not on/],
    ["https://cdn.example/", "destination_not_allowed", /not on the egress allowlist/],
    ["https://evil.com\\@api.crm.example/", "destination_not_allowed", /evil\.com is not on the egress allowlist/],
  ];
  for (const [url, code, pattern] of refused) await rejects(w.fetch({ url }), code, pattern);
  assert.equal(w.sent.length, 0, "nothing was sent");
  assert.equal(w.lookups.length, 0, "nothing was even looked up");
  await w.fetch({ url: "https://a.b.cdn.example/x" });
  await w.fetch({ url: "https://alt.example:8443/x" });
  // One parse decides both the check and the connection, so a parser trick cannot split them.
  await w.fetch({ url: "https://api.crm.example\\@evil.com/" });
  assert.deepEqual(
    w.sent.map((s) => `${s.host}:${s.port}${s.path}`),
    ["a.b.cdn.example:443/x", "alt.example:8443/x", "api.crm.example:443/@evil.com/"],
  );
});

await test("SSRF corpus: a name that resolves to any private, metadata, or tunnelled address is refused", async () => {
  const answers: [string[], RegExp][] = [
    [["10.0.0.5"], /10\.0\.0\.5.*private/],
    [["127.0.0.1"], /loopback/],
    [["169.254.169.254"], /cloud metadata/],
    [["fd00:ec2::254"], /unique local/],
    [["::1"], /loopback/],
    [["::ffff:169.254.169.254"], /169\.254\.169\.254 is link-local/],
    [["::ffff:a9fe:a9fe"], /169\.254\.169\.254 is link-local/],
    [["64:ff9b::a9fe:a9fe"], /link-local/],
    [["2002:a9fe:a9fe::"], /6to4/],
    [["2001:0:4136:e378:8000:63bf:3fff:fdd2"], /Teredo/],
    [["0.0.0.0"], /this network/],
    [["100.100.100.200"], /carrier-grade NAT/], // Alibaba Cloud metadata
    [[PUBLIC, "192.168.0.10"], /192\.168\.0\.10/], // mixed answers: one private address is enough
    [["2606:4700::1", "fe80::1"], /link-local/],
    [["not-an-ip"], /not an IP address/],
    [[], /no address/],
  ];
  for (const [answer, pattern] of answers) {
    const w = world({ dns: { "api.crm.example": answer } });
    await rejects(w.fetch({ url: "https://api.crm.example/" }), answer.length ? "address_blocked" : "dns_failed", pattern);
    assert.equal(w.sent.length, 0, `nothing sent for ${answer.join(", ")}`);
  }
  const broken = egressGuard({
    projectId: P,
    allow: ["api.crm.example"],
    resolve: async () => Promise.reject(new Error("ENOTFOUND")),
    transport: async () => reply(200),
  });
  await rejects(broken.fetchFor(APP_CALLER)({ url: "https://api.crm.example/" }), "dns_failed", /could not be resolved/);
});

await test("SSRF corpus: DNS rebinding cannot swap the address after the check", async () => {
  // The first answer is public; every later one is the metadata address.
  let calls = 0;
  const w = world({
    dns: { "rebind.example": () => (calls++ === 0 ? [PUBLIC] : ["169.254.169.254"]) },
    routes: {
      "rebind.example": (req) => (req.path === "/start" ? reply(302, "", [["location", "/next"]]) : reply(200, "secret meta-data")),
    },
  });
  await rejects(w.fetch({ url: "https://rebind.example/start" }), "address_blocked", /169\.254\.169\.254/);
  assert.equal(w.sent.length, 1, "only the first, checked hop was sent");
  assert.equal(w.sent[0]?.address, PUBLIC, "and it went to the address that was checked");
  assert.deepEqual(w.lookups, ["rebind.example", "rebind.example"], "each hop is resolved and checked again");
});

await test("SSRF corpus: redirect chains are checked hop by hop and capped at 3", async () => {
  const to =
    (location: string): Route =>
    () =>
      reply(302, "", [["location", location]]);
  const cases: [string, string, RegExp][] = [
    ["http://other.example/", "invalid_request", /A redirect from api\.crm\.example was refused: Only https/],
    ["https://127.0.0.1/", "destination_not_allowed", /IP address/],
    ["https://[::ffff:7f00:1]/", "destination_not_allowed", /IP address/],
    ["https://evil.com/", "destination_not_allowed", /evil\.com is not on the egress allowlist/],
    ["https://user:pw@other.example/", "invalid_request", /user name or password/],
    ["file:///etc/passwd", "invalid_request", /Only https/],
  ];
  for (const [location, code, pattern] of cases) {
    const w = world({ routes: { "api.crm.example": to(location) } });
    await rejects(w.fetch({ url: "https://api.crm.example/" }), code, pattern);
    assert.equal(w.sent.length, 1, location);
  }
  const loop = world({ routes: { "loop.example": (req) => reply(301, "", [["location", `/hop${Number(req.path.slice(4) || 0) + 1}`]]) } });
  await rejects(loop.fetch({ url: "https://loop.example/hop0" }), "too_many_redirects", /more than 3 times/);
  assert.equal(loop.sent.length, 4, "the request and three redirects");
  const none = world({ routes: { "loop.example": to("/x") } });
  await rejects(none.fetch({ url: "https://loop.example/", redirects: 0 }), "too_many_redirects");
  const ok = world({ routes: { "api.crm.example": to("https://other.example/landed") } });
  const res = await ok.fetch({ url: "https://api.crm.example/" });
  assert.equal(res.url, "https://other.example/landed");
});

await test("a redirect to another origin drops secrets, the signature, and credentials; methods follow fetch rules", async () => {
  const w = world({
    allow: ["api.crm.example", "other.example"],
    routes: {
      "api.crm.example": (req) =>
        req.path === "/same"
          ? reply(307, "", [["location", "/kept"]])
          : req.path === "/kept"
            ? reply(308, "", [["location", "https://other.example/elsewhere"]])
            : reply(200, "done"),
      "other.example": () => reply(200, "landed"),
    },
  });
  await w.fetch({
    url: "https://api.crm.example/same",
    method: "POST",
    headers: { authorization: secretHeader("crm", "Bearer {secret}"), cookie: "a=1", "x-trace": "t1", "content-type": "text/plain" },
    body: "payload",
  });
  const [first, kept, elsewhere] = w.sent;
  assert.equal(first?.headers.authorization, `Bearer ${KEY}`);
  assert.equal(kept?.headers.authorization, `Bearer ${KEY}`, "same origin: kept");
  assert.equal(kept?.method, "POST");
  assert.equal(new TextDecoder().decode(kept?.body ?? new Uint8Array()), "payload", "307 keeps the body");
  assert.equal(elsewhere?.host, "other.example");
  assert.equal(elsewhere?.headers.authorization, undefined, "the secret does not follow to another origin");
  assert.equal(elsewhere?.headers.cookie, undefined);
  assert.equal(elsewhere?.headers["x-trace"], "t1", "other headers do");
  assert.equal(elsewhere?.method, "POST", "308 keeps the method");

  const signed = world({
    allow: ["hooks.example.net", "other.example"],
    routes: { "hooks.example.net": () => reply(307, "", [["location", "https://other.example/x"]]) },
  });
  await signed.fetch({ url: "https://hooks.example.net/in", method: "POST", body: "x", sign: { secret: "hook" } });
  assert.match(signed.sent[0]?.headers["x-enid-signature"] ?? "", /^t=/);
  assert.equal(signed.sent[1]?.headers["x-enid-signature"], undefined, "the signature does not follow either");

  const see = world({
    routes: { "api.crm.example": (req) => (req.path === "/form" ? reply(303, "", [["location", "/result"]]) : reply(200)) },
  });
  await see.fetch({ url: "https://api.crm.example/form", method: "PUT", headers: { "content-type": "text/plain" }, body: "x" });
  assert.deepEqual(
    [see.sent[1]?.method, see.sent[1]?.body, see.sent[1]?.headers["content-type"]],
    ["GET", null, undefined],
    "303 becomes a GET with no body",
  );
  const moved = world({ routes: { "api.crm.example": (req) => (req.path === "/a" ? reply(302, "", [["location", "/b"]]) : reply(200)) } });
  await moved.fetch({ url: "https://api.crm.example/a", method: "POST", body: "x" });
  assert.equal(moved.sent[1]?.method, "GET", "302 after POST becomes a GET");
});

await test("every refused request is audited: one net.fetch deny for its origin, with its reason, and nothing left", async () => {
  type Case = {
    name: string;
    req: EgressRequest;
    code: string;
    target: string;
    reason: string;
    options?: Parameters<typeof world>[0];
    meter?: Meter;
  };
  const stopped = {
    runId: "run-9",
    scopes: [],
    signal: new AbortController().signal,
    stopped: () => ({ message: "The run's budget is spent." }),
    record: async () => true,
  } as unknown as Meter;
  const cancelled = new AbortController();
  cancelled.abort();
  const cases: Case[] = [
    {
      name: "http",
      req: { url: "http://api.crm.example/x?q=1" },
      code: "invalid_request",
      target: "http://api.crm.example",
      reason: "not_https",
    },
    { name: "file", req: { url: "file:///etc/passwd" }, code: "invalid_request", target: "file:", reason: "not_https" },
    { name: "data", req: { url: "data:text/plain,hello" }, code: "invalid_request", target: "data:", reason: "not_https" },
    { name: "not a URL", req: { url: "//api.crm.example/x" }, code: "invalid_request", target: "(not a url)", reason: "not_a_url" },
    {
      name: "credentials in the URL",
      req: { url: "https://user:pass@api.crm.example/x" },
      code: "invalid_request",
      target: "api.crm.example:443",
      reason: "credentials_in_url",
    },
    {
      name: "an IP address",
      req: { url: "https://169.254.169.254/latest/meta-data/?token=1" },
      code: "destination_not_allowed",
      target: "169.254.169.254:443",
      reason: "ip_address",
    },
    {
      name: "an IPv6 address",
      req: { url: "https://[::1]:8443/" },
      code: "destination_not_allowed",
      target: "[::1]:8443",
      reason: "ip_address",
    },
    {
      name: "a host off the allowlist",
      req: { url: "https://evil.com/steal?key=abc#frag" },
      code: "destination_not_allowed",
      target: "evil.com:443",
      reason: "not_on_allowlist",
    },
    {
      name: "a port off the allowlist",
      req: { url: "https://api.crm.example:8443/" },
      code: "destination_not_allowed",
      target: "api.crm.example:8443",
      reason: "not_on_allowlist",
    },
    {
      name: "a model provider, even when listed",
      req: { url: "https://api.anthropic.com/v1/messages" },
      code: "destination_not_allowed",
      target: "api.anthropic.com:443",
      reason: "model_provider",
      options: { allow: ["api.anthropic.com"] },
    },
    {
      name: "a bad option",
      req: { url: "https://api.crm.example/", follow: true } as unknown as EgressRequest,
      code: "invalid_request",
      target: "api.crm.example:443",
      reason: "invalid_request",
    },
    {
      name: "a request that is not an object",
      req: null as unknown as EgressRequest,
      code: "invalid_request",
      target: "(no url)",
      reason: "invalid_request",
    },
    {
      name: "a private address",
      req: { url: "https://api.crm.example/x" },
      code: "address_blocked",
      target: "api.crm.example:443",
      reason: "address_blocked",
      options: { dns: { "api.crm.example": ["10.0.0.5"] } },
    },
    {
      name: "no address",
      req: { url: "https://api.crm.example/x" },
      code: "dns_failed",
      target: "api.crm.example:443",
      reason: "dns_failed",
      options: { dns: { "api.crm.example": [] } },
    },
    {
      name: "a stopped budget",
      req: { url: "https://api.crm.example/x" },
      code: "budget_stopped",
      target: "api.crm.example:443",
      reason: "budget_stopped",
      meter: stopped,
    },
    {
      name: "a request its caller cancelled before it left",
      req: { url: "https://api.crm.example/x", signal: cancelled.signal },
      code: "timeout",
      target: "api.crm.example:443",
      reason: "timeout",
    },
    {
      name: "a secret with no value",
      req: { url: "https://api.crm.example/x", headers: { authorization: secretHeader("missing") } },
      code: "secret",
      target: "api.crm.example:443",
      reason: "secret",
    },
  ];
  const caller: EgressCaller = { actor: { type: "agent", id: "agent-1", runId: "run-7" }, granted: ["net.fetch", "secrets.use"] };
  for (const c of cases) {
    const w = world(c.options);
    await rejects(w.guard.fetchFor(caller, c.meter ? { meter: c.meter } : {})(c.req), c.code);
    assert.equal(w.sent.length, 0, `${c.name}: nothing was sent`);
    const denies = w.audit.filter((e) => e.action === "net.fetch");
    assert.deepEqual(
      denies.map((e) => [e.projectId, e.actor, e.action, e.target, e.decision, e.reason, e.runId]),
      [[P, caller.actor, "net.fetch", c.target, "deny", c.reason, "run-7"]],
      c.name,
    );
    for (const e of w.audit) {
      const row = JSON.stringify(e);
      for (const leak of ["pass", "meta-data", "steal", "key=", "frag", "/etc", "hello", "/x", KEY])
        assert.ok(!row.includes(leak), `${c.name}: the audit row holds "${leak}": ${row}`);
    }
  }

  // The app's own caller is audited too, with its actor.
  const app = world();
  await rejects(app.fetch({ url: "https://evil.com/" }), "destination_not_allowed");
  assert.deepEqual(
    app.audit.map((e) => [e.actor, e.target, e.decision, e.reason, e.runId ?? null]),
    [[APP_CALLER.actor, "evil.com:443", "deny", "not_on_allowlist", null]],
  );

  // A host name that carries a secret's value is logged without it.
  const smuggle = world();
  await rejects(smuggle.fetch({ url: `https://${KEY}.evil.com/` }), "destination_not_allowed");
  assert.deepEqual(
    smuggle.audit.map((e) => e.target),
    ["[secret:crm].evil.com:443"],
  );

  // An open circuit refuses without sending, and says so in the log.
  const clock = { t: Date.parse("2026-11-23T10:00:00Z") };
  const down = world({ clock, routes: { "api.crm.example": () => reply(503) } });
  for (let i = 0; i < 5; i++) await down.fetch({ url: "https://api.crm.example/" });
  assert.equal(down.audit.length, 0, "a request that went out and failed is not a refusal");
  await rejects(down.fetch({ url: "https://api.crm.example/x?q=1" }), "circuit_open");
  assert.equal(down.sent.length, 5);
  assert.deepEqual(
    down.audit.map((e) => [e.action, e.target, e.decision, e.reason]),
    [["net.fetch", "api.crm.example:443", "deny", "circuit_open"]],
  );
});

await test("a refused redirect is audited for where it would have gone; a request that left and failed is not a refusal", async () => {
  const to =
    (location: string): Route =>
    () =>
      reply(302, "", [["location", location]]);
  const cases: [string, string, string, string][] = [
    ["https://evil.com/steal?key=1", "destination_not_allowed", "evil.com:443", "not_on_allowlist"],
    ["https://127.0.0.1/x", "destination_not_allowed", "127.0.0.1:443", "ip_address"],
    ["http://other.example/x", "invalid_request", "http://other.example", "not_https"],
    ["https://user:pw@other.example/x", "invalid_request", "other.example:443", "credentials_in_url"],
    ["https://api.anthropic.com/v1/messages", "destination_not_allowed", "api.anthropic.com:443", "model_provider"],
    ["https://[", "invalid_request", "(not a url)", "not_a_url"],
  ];
  for (const [location, code, target, reason] of cases) {
    const w = world({ routes: { "api.crm.example": to(location) } });
    await rejects(w.fetch({ url: "https://api.crm.example/start" }), code, /A redirect from api\.crm\.example was refused/);
    assert.equal(w.sent.length, 1, `${location}: only the first hop left`);
    assert.deepEqual(
      w.audit.map((e) => [e.action, e.target, e.decision, e.reason]),
      [["net.fetch", target, "deny", reason]],
      location,
    );
    assert.ok(!JSON.stringify(w.audit).includes("steal") && !JSON.stringify(w.audit).includes(":pw"), location);
  }
  // A redirect that leads to a private address: the second hop is refused before it leaves.
  let calls = 0;
  const rebind = world({
    dns: { "rebind.example": () => (calls++ === 0 ? [PUBLIC] : ["169.254.169.254"]) },
    routes: { "rebind.example": () => reply(302, "", [["location", "/next"]]) },
  });
  await rejects(rebind.fetch({ url: "https://rebind.example/start" }), "address_blocked");
  assert.deepEqual(
    rebind.audit.map((e) => [e.target, e.reason]),
    [["rebind.example:443", "address_blocked"]],
  );
  // One redirect too many: the hop it refuses to follow is audited.
  const loop = world({ routes: { "loop.example": (req) => reply(301, "", [["location", `/hop${Number(req.path.slice(4) || 0) + 1}`]]) } });
  await rejects(loop.fetch({ url: "https://loop.example/hop0" }), "too_many_redirects");
  assert.equal(loop.sent.length, 4);
  assert.deepEqual(
    loop.audit.map((e) => [e.target, e.reason]),
    [["loop.example:443", "too_many_redirects"]],
  );

  // What left and then failed, timed out, or ran over is not a refusal, and neither is a success.
  const failed = world({
    routes: {
      "api.crm.example": () => Promise.reject(new Error("ECONNRESET")),
      "other.example": () => reply(200, "x".repeat(2048)),
      "hooks.example.net": (req) =>
        new Promise<TransportResponse>((_, reject) => req.signal.addEventListener("abort", () => reject(new Error("aborted")))),
    },
  });
  await rejects(failed.fetch({ url: "https://api.crm.example/" }), "network");
  await rejects(failed.fetch({ url: "https://other.example/", maxBytes: 1024 }), "too_large");
  await rejects(failed.fetch({ url: "https://hooks.example.net/", timeoutMs: 100 }), "timeout");
  await failed.fetch({ url: "https://a.b.cdn.example/" });
  assert.equal(failed.sent.length, 4);
  assert.deepEqual(failed.audit, []);

  // A transport that refuses to connect to a blocked address is a refusal too.
  const audit: AuditEvent[] = [];
  const blocking = egressGuard({
    projectId: P,
    allow: ["api.crm.example"],
    audit: async (e) => void audit.push(e),
    resolve: async () => [{ address: PUBLIC, family: 4 }],
    transport: async () => {
      throw new EgressError("address_blocked", "The connected address is private.");
    },
  });
  await rejects(blocking.fetchFor(APP_CALLER)({ url: "https://api.crm.example/x?q=1" }), "address_blocked");
  assert.deepEqual(
    audit.map((e) => [e.action, e.target, e.decision, e.reason]),
    [["net.fetch", "api.crm.example:443", "deny", "address_blocked"]],
  );

  // An audit sink that fails does not hide the refusal: the caller still gets its code, with the
  // sink's error as the cause, and nothing left.
  const sinkDown = new Error("sink down");
  let sent = 0;
  const failing = egressGuard({
    projectId: P,
    allow: ["api.crm.example"],
    audit: async () => {
      throw sinkDown;
    },
    resolve: async () => [{ address: PUBLIC, family: 4 }],
    transport: async () => {
      sent++;
      return reply(200);
    },
  });
  for (const [url, code] of [
    ["http://api.crm.example/", "invalid_request"],
    ["https://evil.com/", "destination_not_allowed"],
    ["https://127.0.0.1/", "destination_not_allowed"],
  ] as const) {
    await assert.rejects(failing.fetchFor(APP_CALLER)({ url }), (e: unknown) => {
      assert.ok(e instanceof EgressError, `${url}: expected an EgressError, got ${String(e)}`);
      assert.equal(e.code, code, url);
      assert.equal(e.cause, sinkDown, url);
      return true;
    });
  }
  assert.equal(sent, 0);

  // A refusal by decide() is audited once, by decide(), not again as a refused request.
  const tainted = world();
  await rejects(tainted.guard.fetchFor({ ...APP_CALLER, tainted: true })({ url: "https://api.crm.example/" }), "denied");
  assert.deepEqual(
    tainted.audit.map((e) => [e.action, e.reason]),
    [["net.fetch", "tainted_run"]],
  );
});

await test("policy: decide() judges every request; a tainted run and an ungranted agent cannot call out", async () => {
  const w = world();
  const tainted: EgressCaller = { ...APP_CALLER, tainted: true };
  await rejects(w.guard.fetchFor(tainted)({ url: "https://api.crm.example/" }), "denied", /read untrusted content/);
  const agent: EgressCaller = { actor: { type: "agent", id: "agent-1", runId: "run-1" }, granted: ["graph.read"] };
  await rejects(w.guard.fetchFor(agent)({ url: "https://api.crm.example/" }), "denied", /capability_not_granted/);
  const fetcher: EgressCaller = { actor: { type: "agent", id: "agent-1", runId: "run-2" }, granted: ["net.fetch"] };
  await w.guard.fetchFor(fetcher)({ url: "https://api.crm.example/" });
  await rejects(
    w.guard.fetchFor(fetcher)({ url: "https://api.crm.example/", headers: { authorization: secretHeader("crm") } }),
    "denied",
    /secrets\.use is not allowed/,
  );
  const outside: EgressCaller = { actor: { type: "external-agent", id: "peer-1", tier: "linked" }, granted: ["net.fetch"] };
  await rejects(w.guard.fetchFor(outside)({ url: "https://api.crm.example/" }), "denied", /external_actor/);
  assert.equal(w.sent.length, 1, "only the granted, untainted request went out");
  assert.deepEqual(
    w.audit.map((e) => [e.action, e.decision, e.reason, e.runId ?? null]),
    [
      ["net.fetch", "deny", "tainted_run", null],
      ["net.fetch", "deny", "capability_not_granted", "run-1"],
      ["secret.use", "deny", "capability_not_granted", "run-2"],
      ["net.fetch", "deny", "external_actor", null],
    ],
  );
});

await test("secrets: put into the header only for their hosts, every use audited, never returned", async () => {
  const w = world({
    routes: {
      // A careless server that echoes the credential back, in the body and a header.
      "api.crm.example": (req) =>
        reply(401, `{"error":"bad key ${req.headers.authorization}"}`, [["www-authenticate", `Bearer key=${KEY}`]]),
    },
  });
  const res = await w.fetch({ url: "https://api.crm.example/v1", headers: { authorization: secretHeader("crm", "Bearer {secret}") } });
  assert.equal(w.sent[0]?.headers.authorization, `Bearer ${KEY}`, "the far end got the value");
  assert.equal(res.text(), '{"error":"bad key Bearer [secret:crm]"}', "the caller does not");
  assert.equal(res.headers["www-authenticate"], "Bearer key=[secret:crm]");
  assert.ok(!JSON.stringify(res).includes(KEY));
  assert.deepEqual(
    w.audit.map((e) => [e.action, e.target, e.decision, e.reason]),
    [["secret.use", "secret:crm api.crm.example:443", "allow", "system"]],
  );

  await rejects(
    w.fetch({ url: "https://other.example/", headers: { authorization: secretHeader("crm") } }),
    "secret",
    /may be sent only to api\.crm\.example, not to other\.example/,
  );
  await rejects(
    w.fetch({ url: "https://api.crm.example/", headers: { authorization: secretHeader("nope") } }),
    "secret",
    /"nope" is not declared/,
  );
  await rejects(
    w.fetch({ url: "https://api.crm.example/", headers: { authorization: secretHeader("missing") } }),
    "secret",
    /set NOT_SET_ANYWHERE/,
  );
  await rejects(
    w.fetch({ url: "https://api.crm.example/", headers: { authorization: secretHeader("short") } }),
    "secret",
    /at least 8 characters/,
  );
  assert.equal(w.sent.length, 1);
  // A refused secret's host or id is audited once, by that check; a secret with no value is a
  // refused request, audited as net.fetch.
  assert.deepEqual(
    w.audit.slice(1).map((e) => [e.action, e.target, e.decision, e.reason]),
    [
      ["secret.use", "secret:crm other.example:443", "deny", "host_not_listed"],
      ["secret.use", "secret:nope api.crm.example:443", "deny", "secret_not_declared"],
      ["secret.use", "secret:missing api.crm.example:443", "allow", "system"],
      ["net.fetch", "api.crm.example:443", "deny", "secret"],
      ["secret.use", "secret:short api.crm.example:443", "allow", "system"],
      ["net.fetch", "api.crm.example:443", "deny", "secret"],
    ],
  );
  for (const e of w.audit) assert.ok(!JSON.stringify(e).includes(KEY), "no audit row holds a value");
});

await test("secrets: an error that quotes the value is redacted, and so is a stored delivery error", async () => {
  const w = world({
    routes: { "api.crm.example": (req) => Promise.reject(new Error(`socket hang up after sending ${req.headers.authorization}`)) },
  });
  await assert.rejects(
    w.fetch({ url: "https://api.crm.example/", headers: { authorization: secretHeader("crm", "Bearer {secret}") } }),
    (e: Error) => {
      assert.match(e.message, /Bearer \[secret:crm\]/);
      assert.ok(!e.message.includes(KEY) && !(e.stack ?? "").includes(KEY));
      return true;
    },
  );
  assert.equal(
    w.secrets.redact(`a ${KEY} b ${HOOK_KEY} c abc`),
    "a [secret:crm] b [secret:hook] c abc",
    "values shorter than 8 are never secrets",
  );
});

await test("signing: HMAC-SHA256 over the timestamp and body, under a secret the receiver shares", async () => {
  const w = world();
  await w.fetch({ url: "https://hooks.example.net/in", method: "POST", body: '{"a":1}', sign: { secret: "hook" } });
  const header = w.sent[0]?.headers["x-enid-signature"] ?? "";
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  assert.ok(m, header);
  assert.equal(m[1], String(Math.floor(w.clock.t / 1000)));
  assert.equal(m[2], createHmac("sha256", HOOK_KEY).update(`${m[1]}.{"a":1}`).digest("hex"));
  await rejects(
    w.fetch({ url: "https://api.crm.example/", method: "POST", body: "x", sign: { secret: "hook" } }),
    "secret",
    /only to hooks\.example\.net/,
  );
  await rejects(w.fetch({ url: "https://hooks.example.net/", sign: { secret: "hook" } }), "invalid_request", /needs a body/);
});

await test("caps: the whole request has one time limit, and the response body a size limit", async () => {
  const slow = world({
    routes: {
      "api.crm.example": (req) =>
        new Promise<TransportResponse>((_, reject) => req.signal.addEventListener("abort", () => reject(new Error("aborted")))),
    },
  });
  const started = Date.now();
  await rejects(slow.fetch({ url: "https://api.crm.example/", timeoutMs: 150 }), "timeout", /longer than 150 ms/);
  assert.ok(Date.now() - started < 2_000);
  const caller = new AbortController();
  const pending = slow.fetch({ url: "https://api.crm.example/", signal: caller.signal });
  caller.abort();
  await rejects(pending, "timeout", /cancelled/);
  const slowDns = egressGuard({
    projectId: P,
    allow: ["api.crm.example"],
    resolve: () => new Promise(() => undefined),
    transport: async () => reply(200),
  });
  await rejects(slowDns.fetchFor(APP_CALLER)({ url: "https://api.crm.example/", timeoutMs: 100 }), "timeout", /longer than 100 ms/);

  const big = world({ routes: { "api.crm.example": () => reply(200, "x".repeat(2048)) } });
  await rejects(big.fetch({ url: "https://api.crm.example/", maxBytes: 1024 }), "too_large", /larger than 1024 bytes/);
  assert.equal((await big.fetch({ url: "https://api.crm.example/", maxBytes: 4096 })).body.length, 2048);
  await rejects(big.fetch({ url: "https://api.crm.example/", maxBytes: 11 * 1024 * 1024 }), "invalid_request", /maxBytes/);
  await rejects(big.fetch({ url: "https://api.crm.example/", timeoutMs: 120_000 }), "invalid_request", /timeoutMs/);
  await rejects(
    big.fetch({ url: "https://api.crm.example/", method: "POST", body: new Uint8Array(1024 * 1024 + 1) }),
    "invalid_request",
    /at most 1048576/,
  );
});

await test("requests are parsed strictly: unknown options, guard-owned headers, and header injection are refused", async () => {
  const w = world();
  const bad: [EgressRequest, RegExp][] = [
    [{ url: "https://api.crm.example/", follow: true } as unknown as EgressRequest, /"follow" is not a request option/],
    [{ url: "https://api.crm.example/", method: "CONNECT" as "GET" }, /method is one of/],
    [{ url: "https://api.crm.example/", headers: { host: "169.254.169.254" } }, /host header is set by the guard/],
    [{ url: "https://api.crm.example/", headers: { "Transfer-Encoding": "chunked" } }, /transfer-encoding header/],
    [{ url: "https://api.crm.example/", headers: { "proxy-x": "1" } }, /set by the guard/],
    [{ url: "https://api.crm.example/", headers: { "x-a": "1\r\nhost: evil" } }, /line break/],
    [{ url: "https://api.crm.example/", headers: { "bad name": "1" } }, /not valid/],
    [{ url: "https://api.crm.example/", headers: { "X-A": "1", "x-a": "2" } }, /given twice/],
    [{ url: "https://api.crm.example/", headers: { authorization: { secret: "crm", format: "no placeholder" } } }, /\{secret\} once/],
    [
      { url: "https://api.crm.example/", headers: { authorization: { secret: "crm", format: "{secret}", extra: 1 } as never } },
      /\{secret\} once/,
    ],
    [{ url: "https://api.crm.example/", body: "x" }, /GET request has no body/],
    [{ url: `https://api.crm.example/${"a".repeat(5000)}` }, /at most 4096/],
  ];
  for (const [req, pattern] of bad) await rejects(w.fetch(req), "invalid_request", pattern);
  assert.equal(w.sent.length, 0);
});

await test("circuit breaker: 5 failures open it for 30 s, then one trial call closes or reopens it", async () => {
  let down = true;
  const clock = { t: Date.parse("2026-11-23T10:00:00Z") };
  const w = world({ clock, routes: { "api.crm.example": () => (down ? reply(503, "busy") : reply(200, "up")) } });
  for (let i = 0; i < 5; i++) assert.equal((await w.fetch({ url: "https://api.crm.example/" })).status, 503);
  await rejects(w.fetch({ url: "https://api.crm.example/" }), "circuit_open", /failed 5 times in a row.*until 2026-11-23T10:00:30\.000Z/);
  assert.equal(w.sent.length, 5, "an open circuit sends nothing");
  assert.deepEqual(
    w.guard.circuits().map((c) => [c.destination, c.state, c.failures]),
    [["api.crm.example:443", "open", 5]],
  );
  await w.fetch({ url: "https://other.example/" }); // other destinations are not affected
  clock.t += 30_000;
  assert.equal(w.guard.circuits()[0]?.state, "half_open");
  assert.equal((await w.fetch({ url: "https://api.crm.example/" })).status, 503, "the trial call goes out");
  await rejects(w.fetch({ url: "https://api.crm.example/" }), "circuit_open", /until 2026-11-23T10:01:00\.000Z/);
  clock.t += 30_000;
  down = false;
  assert.equal((await w.fetch({ url: "https://api.crm.example/" })).status, 200);
  assert.deepEqual(w.guard.circuits(), [], "a success closes it");

  let failing = true;
  const net = world({ clock, routes: { "api.crm.example": () => (failing ? Promise.reject(new Error("ECONNRESET")) : reply(200)) } });
  for (let i = 0; i < 4; i++) await rejects(net.fetch({ url: "https://api.crm.example/" }), "network", /ECONNRESET/);
  failing = false;
  await net.fetch({ url: "https://api.crm.example/" });
  failing = true;
  for (let i = 0; i < 4; i++) await rejects(net.fetch({ url: "https://api.crm.example/" }), "network");
  assert.equal(net.guard.circuits()[0]?.state, "closed", "failures must be in a row");
  const ok404 = world({ clock, routes: { "api.crm.example": () => reply(404) } });
  for (let i = 0; i < 6; i++) await ok404.fetch({ url: "https://api.crm.example/" });
  assert.deepEqual(ok404.guard.circuits(), [], "a 4xx answer is not a failure of the destination");
});

await test("configuration is checked with what to change", async () => {
  assert.deepEqual(egressProblems(["api.example.com", "*.example.net"]), []);
  assert.match(egressProblems(["10.0.0.1", "localhost"]).join(" "), /IP address.*not a host name/);
  assert.match(egressProblems("api.example.com").join(" "), /list of host names/);
  assert.throws(
    () => egressGuard({ projectId: P, allow: ["127.0.0.1"], resolve: async () => [], transport: async () => reply(200) }),
    /IP address/,
  );
  const allow = ["api.crm.example", "*.slack.com"];
  assert.deepEqual(
    secretProblems(
      { crm: { env: "CRM_API_KEY", hosts: ["api.crm.example"] }, slack: { env: "SLACK_TOKEN", hosts: ["hooks.slack.com"] } },
      allow,
    ),
    [],
  );
  const problems = secretProblems(
    {
      Bad: { env: "X_KEY", hosts: ["api.crm.example"] },
      pub: { env: "NEXT_PUBLIC_CRM_KEY", hosts: ["api.crm.example"] },
      own: { env: "ENID_TICK_SECRET", hosts: ["api.crm.example"] },
      lower: { env: "crm_key", hosts: ["api.crm.example"] },
      nohosts: { env: "A_KEY", hosts: [] },
      offlist: { env: "B_KEY", hosts: ["api.other.example"] },
      ip: { env: "C_KEY", hosts: ["10.0.0.1"] },
      extra: { env: "D_KEY", hosts: ["api.crm.example"], value: "inline" } as never,
    },
    allow,
  );
  assert.equal(problems.length, 8, problems.join("\n"));
  // A connector's secret names have dotted parts ("billing.token"); anything looser is still refused.
  assert.deepEqual(secretProblems({ "crm.token": { env: "CRM_TOKEN", hosts: ["api.crm.example"] } }, allow), []);
  for (const id of ["crm.", ".crm", "crm..token", "crm.Token", "crm.to ken", "a.b.c.d.e.f", "crm/token"])
    assert.match(secretProblems({ [id]: { env: "CRM_TOKEN", hosts: ["api.crm.example"] } }, allow).join(" "), /lowercase letters/, id);
  assert.match(
    problems.join(" "),
    /lowercase letters.*would be sent to browsers.*ENID_ variables are the framework's own.*name of an environment variable.*list the hosts.*not on the egress allowlist.*IP address.*declare it as/,
  );
});

await test("webhook(): deliveries are POSTed through the guard, signed, and retried until a 2xx", async () => {
  const w = world({ routes: { "hooks.example.net": (req) => (req.path === "/down" ? reply(500, `nope ${HOOK_KEY}`) : reply(204)) } });
  const store = new MemoryStore();
  await store.insertRecord({
    projectId: P,
    collection: "leads",
    data: { service: "plumbing" },
    pii: null,
    consent: null,
    source: "form:x@v1",
    idempotencyKey: "key-0000000000000001",
    deleteAfter: null,
    jobs: [
      { kind: "crm", payload: { formId: "x", collection: "leads" } },
      { kind: "down", payload: { formId: "x", collection: "leads" } },
    ],
  });
  const worker = outboxWorker({
    outbox: store,
    records: store,
    fetch: () => w.fetch,
    redact: w.secrets.redact,
    handlers: {
      crm: webhook("https://hooks.example.net/leads", { sign: "hook" }),
      down: async (d) => {
        const res = await d.fetch({ url: "https://hooks.example.net/down", method: "POST", body: "x" });
        throw new Error(`the CRM said: ${res.text()} / raw ${HOOK_KEY}`);
      },
    },
  });
  const r = await worker.runDue(P);
  assert.deepEqual([r.sent, r.failed], [1, 1]);
  const posted = w.sent.find((s) => s.path === "/leads") as PinnedRequest;
  const json = JSON.parse(new TextDecoder().decode(posted.body ?? new Uint8Array())) as {
    id: string;
    kind: string;
    record: { collection: string };
  };
  assert.deepEqual(
    [json.kind, json.record.collection, posted.headers["idempotency-key"], posted.headers["content-type"]],
    ["crm", "leads", json.id, "application/json"],
  );
  assert.match(posted.headers["x-enid-signature"] ?? "", /^t=\d+,v1=[0-9a-f]{64}$/);
  const jobs = await store.listJobs(P, { limit: 50 });
  const failedJob = jobs.find((j) => j.kind === "down");
  assert.ok(failedJob?.lastError?.includes("[secret:hook]"), failedJob?.lastError ?? "no error");
  assert.ok(!JSON.stringify(jobs).includes(HOOK_KEY), "no stored error holds the value");

  const plain = outboxWorker({ outbox: store, records: store, handlers: { crm: webhook("https://hooks.example.net/leads") } });
  await store.insertRecord({
    projectId: P,
    collection: "leads",
    data: {},
    pii: null,
    consent: null,
    source: "form:x@v1",
    idempotencyKey: "key-0000000000000002",
    deleteAfter: null,
    jobs: [{ kind: "crm", payload: { formId: "x", collection: "leads" } }],
  });
  assert.equal((await plain.runDue(P)).failed, 1, "without a guard, nothing goes out");
  const last = (await store.listJobs(P, { limit: 50 })).find((j) => j.kind === "crm" && j.lastError);
  assert.match(last?.lastError ?? "", /Outbound requests go through the egress guard/);
});

await test("the digest and an urgent notice reach a webhook() receiver end to end, with no record and no contact", async () => {
  const received: { kind: string; record: unknown; payload: { text: string; json: string } }[] = [];
  const w = world({
    routes: {
      "hooks.example.net": (req) => {
        if (req.path === "/enid") received.push(JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())));
        return reply(204);
      },
    },
  });
  const store = new MemoryStore();
  store.bootstrap(P);
  const base = (await store.getPublishedVersion(P, "production")) as string;
  await store.createChangeSet({
    projectId: P,
    baseVersion: base,
    actor: { type: "agent", id: "core.copy" },
    intent: "Answer jane.canary@example.org about her roof",
    ops: [{ op: "setField", nodeId: "home", path: ["title"], value: "Roofs" }],
    status: "awaiting_approval",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: ["home"] },
    findings: [],
    tainted: true,
  });
  const digest = digestService({
    projectId: P,
    changeSets: store,
    digests: store,
    outbox: store,
    now: () => new Date("2026-11-30T09:00:00Z"),
  });
  await digest.urgent({ kind: "budget_stopped", summary: "Run r1 was stopped by its budget.", runId: "r1" });
  assert.equal((await digest.tick()).sent, true);
  const hook = webhook("https://hooks.example.net/enid", { sign: "hook" });
  const worker = outboxWorker({
    outbox: store,
    records: store,
    fetch: () => w.fetch,
    redact: w.secrets.redact,
    handlers: { [DIGEST_JOB]: hook, [URGENT_JOB]: hook },
  });
  const r = await worker.runDue(P);
  assert.deepEqual([r.sent, r.failed], [2, 0]);
  assert.deepEqual(received.map((b) => b.kind).sort(), [DIGEST_JOB, URGENT_JOB]);
  for (const b of received) {
    assert.equal(b.record, null, "a job with no record");
    assert.ok(typeof b.payload.text === "string" && typeof b.payload.json === "string", "the payload is delivered");
    assert.ok(!JSON.stringify(b).includes("jane.canary"), "no contact reaches the receiver");
  }
  const d = received.find((b) => b.kind === DIGEST_JOB);
  assert.match(d?.payload.text ?? "", /Urgent since the last digest \(1\)/);
  assert.match(d?.payload.text ?? "", /\[written by a run that read untrusted content\]/);
  const posted = w.sent.filter((x) => x.path === "/enid");
  assert.ok(
    posted.every((x) => /^t=\d+,v1=[0-9a-f]{64}$/.test(x.headers["x-enid-signature"] ?? "")),
    "signed",
  );
});

await test("scheduled tasks get the same guarded fetch", async () => {
  const w = world();
  const store = new MemoryStore();
  store.clock = () => new Date(w.clock.t);
  const ex = executor({
    projectId: P,
    runs: store,
    now: () => new Date(w.clock.t),
    fetch: () => w.fetch,
    redact: w.secrets.redact,
    tasks: {
      probe: { cron: "* * * * *", run: async ({ fetch }) => void (await fetch({ url: "https://api.crm.example/health" })) },
      leaky: { cron: "* * * * *", run: async () => Promise.reject(new Error(`token ${KEY}`)) },
      blocked: { cron: "* * * * *", run: async ({ fetch }) => void (await fetch({ url: "https://169.254.169.254/" })) },
    },
  });
  const r = await ex.tick();
  assert.deepEqual(
    r.tasks.map((t) => [t.task, t.status]),
    [
      ["probe", "ran"],
      ["leaky", "failed"],
      ["blocked", "failed"],
    ],
  );
  assert.equal(r.tasks[1]?.error, "Error: token [secret:crm]");
  assert.match(r.tasks[2]?.error ?? "", /EgressError: 169\.254\.169\.254 is an IP address/);
  assert.equal(w.sent.length, 1);
});

await test("model providers: the app's guard never reaches one; the gateway's guard reaches only them (M4-1)", async () => {
  assert.deepEqual(MODEL_PROVIDER_HOSTS, ["api.anthropic.com"]);
  assert.ok(!("providerEgress" in serverApi), "the provider guard is not in @enidjs/server's public API");
  // Even when the owner lists it, exactly or by a wildcard, app code cannot call a model around the gateway.
  for (const allow of [["api.anthropic.com"], ["*.anthropic.com"]]) {
    const w = world({ allow });
    for (const url of ["https://api.anthropic.com/v1/messages", "https://API.Anthropic.COM./v1/messages"])
      await rejects(w.fetch({ url, method: "POST", body: new Uint8Array(2) }), "destination_not_allowed", /ModelGateway/);
    assert.equal(w.sent.length, 0);
    assert.equal(w.lookups.length, 0, "refused before any lookup");
  }
  // A secret declared for a provider host is refused, and so is the framework's own key variable.
  const problems = secretProblems(
    {
      sneaky: { env: "MY_KEY", hosts: ["api.anthropic.com"] },
      wide: { env: "MY_OTHER", hosts: ["*.anthropic.com"] },
      own: { env: "ENID_ANTHROPIC_API_KEY", hosts: ["api.crm.example"] },
    },
    ["api.anthropic.com", "*.anthropic.com", "api.crm.example"],
  ).join(" ");
  assert.match(problems, /Secret "sneaky": .*model provider/);
  assert.match(problems, /Secret "wide": .*model provider/);
  assert.match(problems, /Secret "own": ENID_ variables are the framework's own/);

  const sent: PinnedRequest[] = [];
  const audit: AuditEvent[] = [];
  const dns: Record<string, string[]> = { "api.anthropic.com": [PUBLIC] };
  const key = "test-provider-value-0123456789";
  const secrets = envSecretBroker({ anthropic: { env: "ENID_ANTHROPIC_API_KEY", hosts: ["api.anthropic.com"] } }, (n) =>
    n === "ENID_ANTHROPIC_API_KEY" ? key : undefined,
  );
  const provider = providerEgress({
    projectId: P,
    secrets,
    audit: async (e) => void audit.push(e),
    resolve: async (host) =>
      (dns[host] ?? [PUBLIC]).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }) as ResolvedAddress),
    transport: async (req) => {
      sent.push(req);
      return req.path === "/redirect"
        ? reply(307, "", [["location", "https://api.anthropic.com/v1/messages"]])
        : reply(200, `{"echo":"${key}"}`);
    },
  });
  const call = provider.fetchFor({ actor: { type: "system", id: "system:model-gateway" } as never, granted: [] });
  const r = await call({
    url: "https://api.anthropic.com/v1/messages",
    method: "POST",
    headers: { "x-api-key": secretHeader("anthropic") },
    body: new TextEncoder().encode("{}"),
    timeoutMs: 600_000,
    maxBytes: 10 * 1024 * 1024,
  });
  assert.equal(r.status, 200);
  assert.equal(new TextDecoder().decode(r.body), '{"echo":"[secret:anthropic]"}', "the key never comes back");
  assert.equal(sent[0]?.address, PUBLIC, "pinned to the checked address");
  assert.ok(audit.some((e) => e.action === "secret.use" && e.decision === "allow"));
  // Every other host is refused, the timeout stops at 10 minutes, there are no redirects, and private answers are refused.
  await rejects(call({ url: "https://api.crm.example/" }), "destination_not_allowed");
  await rejects(call({ url: "https://evil.anthropic.com/" }), "destination_not_allowed");
  await rejects(
    call({ url: "https://api.anthropic.com/", timeoutMs: 600_001 }),
    "invalid_request",
    /timeoutMs is a whole number from \d+ to 600000/,
  );
  await rejects(call({ url: "https://api.anthropic.com/", redirects: 1 }), "invalid_request", /redirects is a whole number from 0 to 0/);
  await rejects(call({ url: "https://api.anthropic.com/", maxBytes: 11 * 1024 * 1024 }), "invalid_request", /maxBytes/);
  await assert.rejects(call({ url: "https://api.anthropic.com/redirect" }), EgressError, "a redirect is not followed");
  dns["api.anthropic.com"] = ["10.0.0.7"];
  await rejects(call({ url: "https://api.anthropic.com/v1/messages" }), "address_blocked", /private range/);
  assert.equal(sent.filter((q) => q.address === "10.0.0.7").length, 0);
  // The app's own limits are unchanged by the provider profile.
  const w = world();
  await rejects(w.fetch({ url: "https://api.crm.example/", timeoutMs: 120_000 }), "invalid_request", /from \d+ to 60000/);
});

console.log(`\n${passed} tests passed`);
