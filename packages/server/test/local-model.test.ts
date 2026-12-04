/**
 * The declared local model endpoint (the AI options design, A4): the egress guard's one exception
 * to "public addresses only", and the configured model providers. Security-critical: never weaken
 * a case here to make a change pass.
 *
 * - The exception sends one request shape only: POST to exactly the declared URL, no redirects,
 *   only its own key, to local addresses only, and a host name pinned to its first answer.
 * - SSRF attempts through it fail: other paths, methods, ports, hosts, schemes, a query, redirects,
 *   DNS rebinding (to another private address, to metadata, to a public address), and metadata
 *   endpoints declared as the endpoint.
 * - Nothing else can use it: it has no fetchFor, it is not in @enidjs/server's public API, and the
 *   app's guard (agents' tools, webhooks and form deliveries, linked apps and outside agents,
 *   scheduled tasks) still refuses every private address and every configured provider host.
 * Run: tsx test/local-model.test.ts
 */
import assert from "node:assert/strict";
import { localAddressProblem, localEndpointProblem, type AuditEvent } from "@enidjs/core";
import {
  APP_CALLER,
  EgressError,
  egressGuard,
  envSecretBroker,
  secretHeader,
  secretProblems,
  webhook,
  type EgressCaller,
  type PinnedRequest,
  type ResolvedAddress,
  type TransportResponse,
} from "../src/index";
import * as serverApi from "../src/index";
import { localModelEgress, providerEgress } from "../src/internal";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const KEY = "local-model-key-0123456789";
const URL_IP = "http://10.0.0.5:11434/v1/chat/completions";
const reply = (status: number, body = "", headers: [string, string][] = []): TransportResponse => ({
  status,
  headers,
  body: new TextEncoder().encode(body),
});
const rejects = async (p: Promise<unknown>, code: string, pattern?: RegExp) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof EgressError, `an EgressError, not ${String(e)}`);
    assert.equal(e.code, code, e.message);
    if (pattern) assert.match(e.message, pattern);
    return e;
  }
  assert.fail(`expected EgressError ${code}`);
};
const fam = (a: string): ResolvedAddress => ({ address: a, family: a.includes(":") ? 6 : 4 });

function local(url = URL_IP, options: { answers?: () => string[]; respond?: (req: PinnedRequest) => TransportResponse } = {}) {
  const sent: PinnedRequest[] = [];
  const lookups: string[] = [];
  const audit: AuditEvent[] = [];
  const secrets = envSecretBroker(
    { "model-box": { env: "BOX_KEY", hosts: [] }, crm: { env: "CRM_KEY", hosts: ["api.crm.example"] } },
    (n) => (n === "BOX_KEY" ? KEY : n === "CRM_KEY" ? "crm-value-0123456789" : undefined),
  );
  const guard = localModelEgress({
    projectId: P,
    url,
    secret: "model-box",
    secrets,
    audit: async (e) => void audit.push(e),
    resolve: async (host) => {
      lookups.push(host);
      return (options.answers?.() ?? []).map(fam);
    },
    transport: async (req) => {
      sent.push(req);
      return options.respond ? options.respond(req) : reply(200, `{"ok":true,"echo":"${KEY}"}`);
    },
  });
  const post = (over: Record<string, unknown> = {}) =>
    guard.fetch({
      url,
      method: "POST",
      headers: { "content-type": "application/json", authorization: secretHeader("model-box", "Bearer {secret}") },
      body: "{}",
      timeoutMs: 600_000,
      maxBytes: 10 * 1024 * 1024,
      redirects: 0,
      ...over,
    } as never);
  return { guard, sent, lookups, audit, post };
}

await test("which addresses are local: loopback, private, carrier-grade NAT, unique local; never metadata, link-local, or public", async () => {
  for (const a of [
    "127.0.0.1",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.20",
    "100.64.0.1",
    "100.127.255.1",
    "::1",
    "fd12:3456::1",
    "fc00::1",
    "::ffff:10.0.0.5",
  ])
    assert.equal(localAddressProblem(a), null, a);
  for (const a of [
    "169.254.169.254",
    "fd00:ec2::254",
    "fe80::1",
    "0.0.0.0",
    "::",
    "224.0.0.1",
    "255.255.255.255",
    "192.0.2.1",
    "93.184.216.34",
    "2606:4700::1111",
    "::ffff:169.254.169.254",
    "::ffff:8.8.8.8",
    "64:ff9b::a00:5",
    "2002:a00:5::1",
    "172.32.0.1",
    "100.128.0.1",
    "100.100.100.200",
    "::ffff:100.100.100.200",
    "not-an-ip",
  ])
    assert.ok(localAddressProblem(a), `${a} is refused`);
  assert.match(localAddressProblem("169.254.169.254") ?? "", /cannot be a local model endpoint/);
  assert.match(localAddressProblem("fd00:ec2::254") ?? "", /metadata/);
  assert.match(localAddressProblem("100.100.100.200") ?? "", /Alibaba Cloud's metadata/);
  assert.equal(localAddressProblem("100.100.100.199"), null, "the rest of carrier-grade NAT stays local");
  assert.match(localAddressProblem("93.184.216.34") ?? "", /public address/);
  assert.equal(localEndpointProblem("http://10.0.0.5:11434/v1"), null);
  assert.equal(localEndpointProblem("http://ollama:11434/v1"), null);
  assert.equal(localEndpointProblem("https://models.lan/v1"), null);
  assert.equal(localEndpointProblem("http://[::1]:8000/v1"), null);
  for (const [url, why] of [
    ["http://169.254.169.254/latest", /cannot be a local model endpoint/],
    ["http://[fd00:ec2::254]/", /metadata/],
    ["http://8.8.8.8/v1", /public address/],
    ["http://0x08080808/v1", /public address/],
    ["ftp://10.0.0.5/v1", /http or https/],
    ["http://u:p@10.0.0.5/v1", /user name or password/],
    ["http://10.0.0.5/v1?x=1", /query or a fragment/],
    ["http://10.0.0.5/v1#x", /query or a fragment/],
    ["http://10.0.0.5/v1?", /query or a fragment/],
    ["not a url", /not an absolute URL/],
  ] as const)
    assert.match(localEndpointProblem(url) ?? "", why, url);
  // The guard will not even be built for an endpoint that is not local, or that has no path.
  for (const url of [
    "http://169.254.169.254/v1/chat/completions",
    "http://8.8.8.8/v1/chat/completions",
    "http://10.0.0.5",
    "http://10.0.0.5/",
  ])
    assert.throws(() => local(url), /local model endpoint/);
  // Nor with a key its broker does not declare.
  assert.throws(
    () =>
      localModelEgress({
        projectId: P,
        url: URL_IP,
        secret: "nope",
        secrets: envSecretBroker({}, () => undefined),
        resolve: async () => [],
        transport: async () => reply(200),
      }),
    /not declared/,
  );
});

await test("the one request: POST to the declared URL, connected to the address as written, with its key, which never comes back", async () => {
  const l = local();
  const r = await l.post();
  assert.equal(r.status, 200);
  assert.equal(r.text(), '{"ok":true,"echo":"[secret:model-box]"}', "the key is redacted where it comes back");
  assert.equal(l.sent.length, 1);
  const s = l.sent[0] as PinnedRequest;
  assert.deepEqual(
    [s.address, s.family, s.host, s.port, s.method, s.path],
    ["10.0.0.5", 4, "10.0.0.5", 11434, "POST", "/v1/chat/completions"],
  );
  assert.equal(s.headers.authorization, `Bearer ${KEY}`);
  assert.equal(l.lookups.length, 0, "an IP address is never looked up");
  assert.ok(l.audit.some((e) => e.action === "secret.use" && e.decision === "allow" && e.actor.id === "system:model-gateway"));
  assert.ok(!JSON.stringify(l.audit).includes(KEY), "the key is never in the audit");
  assert.ok(!("fetchFor" in l.guard), "no fetch for any other caller");
  assert.ok(!("localModelEgress" in serverApi) && !("providerEgress" in serverApi), "not in @enidjs/server's public API");
});

await test("SSRF through the exception: other paths, ports, hosts, schemes, a query, credentials, methods, a signature, redirects", async () => {
  const l = local(URL_IP, {
    respond: (req) => (req.path === "/v1/chat/completions" ? reply(307, "", [["location", "http://10.0.0.9:6379/"]]) : reply(200)),
  });
  for (const url of [
    "http://10.0.0.5:11434/v1/models",
    "http://10.0.0.5:11434/api/generate",
    "http://10.0.0.5:11434/v1/chat/completions/",
    "http://10.0.0.5:11434/v1/chat/completions/../../admin",
    "http://10.0.0.5:11434/v1/chat/completions?stream=true",
    "http://10.0.0.5:11434/v1/chat/completions?",
    "http://10.0.0.5:11434/v1/chat/completions#x",
    "http://10.0.0.5:11435/v1/chat/completions",
    "http://10.0.0.5/v1/chat/completions",
    "http://10.0.0.6:11434/v1/chat/completions",
    "http://127.0.0.1:11434/v1/chat/completions",
    "http://169.254.169.254/latest/meta-data/",
    "https://10.0.0.5:11434/v1/chat/completions",
    "http://u:p@10.0.0.5:11434/v1/chat/completions",
    "http://localhost:11434/v1/chat/completions",
    "https://api.openai.com/v1/chat/completions",
    "file:///etc/passwd",
  ])
    await rejects(l.post({ url }), "destination_not_allowed", /only POST http:\/\/10\.0\.0\.5:11434\/v1\/chat\/completions/);
  for (const method of ["GET", "PUT", "DELETE", "PATCH", "HEAD"])
    await rejects(l.post({ method, body: method === "GET" || method === "HEAD" ? undefined : "{}" }), "invalid_request", /only a POST/);
  await rejects(l.post({ sign: { secret: "model-box" } }), "invalid_request", /only a POST/);
  await rejects(l.post({ redirects: 1 }), "invalid_request", /redirects is a whole number from 0 to 0/);
  // Another secret, declared for a real host, is not this endpoint's to send.
  await rejects(l.post({ headers: { authorization: secretHeader("crm", "Bearer {secret}") } }), "secret", /may be sent only to/);
  assert.equal(l.sent.length, 0, "nothing left");
  // A redirect is never followed: the one request is sent, the Location is not.
  await rejects(l.post(), "too_many_redirects");
  assert.equal(l.sent.length, 1);
  assert.ok(l.sent.every((q) => q.address === "10.0.0.5" && q.port === 11434 && q.path === "/v1/chat/completions"));
  // Every refusal is audited as a deny, with the origin and never the path.
  const denies = l.audit.filter((e) => e.decision === "deny");
  assert.ok(denies.length >= 24, `${denies.length} denies audited`);
  assert.ok(denies.some((e) => e.reason === "not_the_local_endpoint"));
  assert.ok(
    denies.every((e) => !(e.target ?? "").includes("/v1") && !(e.target ?? "").includes("latest")),
    "no path in the audit",
  );
});

await test("DNS rebinding: a named endpoint is pinned to its first answer; another private address, metadata, or a public one is refused", async () => {
  let answers = ["172.18.0.2"];
  const named = "http://ollama:11434/v1/chat/completions";
  const l = local(named, { answers: () => answers });
  await l.post();
  assert.equal(l.sent[0]?.address, "172.18.0.2", "connected to the checked address");
  assert.equal(l.sent[0]?.host, "ollama");
  await l.post();
  for (const [next, code, why] of [
    [["172.18.0.9"], "address_blocked", /now resolves to 172\.18\.0\.9/],
    [["172.18.0.2", "10.0.0.1"], "address_blocked", /now resolves to 10\.0\.0\.1/],
    [["127.0.0.1"], "address_blocked", /now resolves to 127\.0\.0\.1/],
    [["169.254.169.254"], "address_blocked", /cannot be a local model endpoint/],
    [["fd00:ec2::254"], "address_blocked", /metadata/],
    [["100.100.100.200"], "address_blocked", /metadata/],
    [["93.184.216.34"], "address_blocked", /public address/],
    [["172.18.0.2", "93.184.216.34"], "address_blocked", /public address/],
    [[], "dns_failed", /no address/],
  ] as const) {
    answers = [...next];
    await rejects(l.post(), code, why);
  }
  assert.equal(l.sent.length, 2, "nothing reached a moved address");
  assert.ok(l.audit.some((e) => e.reason === "local_endpoint_moved"));
  assert.ok(l.audit.some((e) => e.reason === "not_local"));
  // The first answer back again is still fine: the pin holds, it does not drift.
  answers = ["172.18.0.2"];
  await l.post();
  assert.equal(l.sent.length, 3);
  // A first answer that is not local is refused, and nothing is learned from it.
  answers = ["169.254.169.254"];
  const fresh = local("http://models.lan/v1/chat/completions", { answers: () => answers });
  await rejects(fresh.post(), "address_blocked", /cannot be a local model endpoint/);
  answers = ["192.168.1.20"];
  await fresh.post();
  assert.equal(fresh.sent[0]?.address, "192.168.1.20");
});

await test("nothing else can use it: the app's guard refuses the endpoint for every caller, and every configured provider host", async () => {
  const sent: PinnedRequest[] = [];
  const answers: Record<string, string[]> = {
    "models.lan": ["10.0.0.5"],
    "api.together.xyz": ["93.184.216.34"],
    "llm.example.com": ["93.184.216.34"],
  };
  const app = egressGuard({
    projectId: P,
    // The owner lists everything, and it still opens neither the endpoint nor a provider.
    allow: ["models.lan", "models.lan:11434", "api.together.xyz", "*.together.xyz", "llm.example.com:8443"],
    refuseHosts: ["api.together.xyz", "llm.example.com:8443"],
    resolve: async (h) => (answers[h] ?? []).map(fam),
    transport: async (req) => {
      sent.push(req);
      return reply(200);
    },
  });
  const callers: [string, EgressCaller][] = [
    ["app code: a webhook, a form's delivery, a scheduled task", APP_CALLER],
    ["an agent's tool", { actor: { type: "agent", id: "agent:site", runId: "run-1" } as never, granted: ["net.fetch", "secrets.use"] }],
    ["an outside agent", { actor: { type: "external-agent", id: "peer" } as never, granted: ["net.fetch"] }],
    ["a linked app", { actor: { type: "app", id: "linked-app" } as never, granted: ["net.fetch"] }],
    ["a user", { actor: { type: "user", id: "owner" } as never, granted: ["net.fetch"] }],
  ];
  for (const [who, caller] of callers) {
    const f = app.fetchFor(caller);
    const post = (url: string) => f({ url, method: "POST", body: "{}" });
    await rejects(post(URL_IP), "invalid_request", /Only https/);
    await rejects(post("https://10.0.0.5:11434/v1/chat/completions"), "destination_not_allowed", /IP address/);
    // decide() refuses outside callers before any lookup; for the rest, the private address is refused.
    const e = await post("https://models.lan:11434/v1/chat/completions").catch((x: unknown) => x);
    assert.ok(e instanceof EgressError && (e.code === "address_blocked" || e.code === "denied"), `${who}: ${String(e)}`);
    await rejects(post("https://api.together.xyz/v1/chat/completions"), "destination_not_allowed", /ModelGateway/);
    await rejects(post("https://llm.example.com:8443/v1/chat/completions"), "destination_not_allowed", /ModelGateway/);
    assert.equal(sent.length, 0, who);
  }
  // A webhook (a form's delivery, the digest) pointed at the endpoint or a provider is refused the same way.
  for (const url of [URL_IP, "https://models.lan:11434/v1/chat/completions", "https://api.together.xyz/v1/chat/completions"]) {
    const deliver = webhook(url);
    await assert.rejects(
      deliver({
        fetch: app.fetchFor(APP_CALLER),
        idempotencyKey: "k1",
        job: { kind: "lead", payload: {} },
        record: null,
        signal: new AbortController().signal,
      } as never),
      EgressError,
    );
  }
  assert.equal(sent.length, 0, "nothing reached the endpoint or a provider");
  // The provider guard for a configured host reaches that host only, and only at a public address.
  const provider = providerEgress({
    projectId: P,
    hosts: ["api.together.xyz"],
    resolve: async (h) => (answers[h] ?? ["93.184.216.34"]).map(fam),
    transport: async (req) => {
      sent.push(req);
      return reply(200);
    },
  });
  const g = provider.fetchFor({ actor: { type: "system", id: "system:model-gateway" } as never, granted: [] });
  await g({ url: "https://api.together.xyz/v1/chat/completions", method: "POST", body: "{}" });
  assert.equal(sent.length, 1);
  await rejects(g({ url: "https://api.anthropic.com/v1/messages", method: "POST", body: "{}" }), "destination_not_allowed");
  await rejects(g({ url: "https://llm.example.com:8443/v1", method: "POST", body: "{}" }), "destination_not_allowed");
  await rejects(g({ url: URL_IP, method: "POST", body: "{}" }), "invalid_request", /Only https/);
  await rejects(g({ url: "https://api.together.xyz/v1/chat/completions", method: "POST", body: "{}", redirects: 1 }), "invalid_request");
  answers["api.together.xyz"] = ["10.0.0.5"];
  await rejects(g({ url: "https://api.together.xyz/v1/chat/completions", method: "POST", body: "{}" }), "address_blocked");
  assert.equal(sent.length, 1);
});

await test("app secrets: none may name a model key's variable or cover a configured provider's host", async () => {
  const problems = secretProblems(
    {
      reuse: { env: "TOGETHER_KEY", hosts: ["api.crm.example"] },
      cover: { env: "CRM_A", hosts: ["*.together.xyz"] },
      exact: { env: "CRM_B", hosts: ["llm.example.com"] },
      fine: { env: "CRM_C", hosts: ["api.crm.example"] },
    },
    ["api.crm.example", "*.together.xyz", "llm.example.com"],
    { hosts: ["api.together.xyz", "llm.example.com:8443"], keyEnvs: ["TOGETHER_KEY"] },
  ).join(" ");
  assert.match(problems, /Secret "reuse": TOGETHER_KEY holds a model key/);
  assert.match(problems, /Secret "cover": "\*\.together\.xyz" covers a model provider/);
  assert.match(problems, /Secret "exact": "llm\.example\.com" covers a model provider/);
  assert.ok(!problems.includes('"fine"'), problems);
});

console.log(`\n${passed} local model endpoint tests passed`);
