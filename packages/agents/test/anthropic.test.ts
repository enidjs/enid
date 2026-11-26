/**
 * The Anthropic adapter (BUILD_PLAN M4-1): the request it sends (one fixed endpoint, only the
 * headers the API needs, the key from the broker, effort per tier, no retries, no caching, no
 * fallback), what it ignores from the environment, and how it reads answers and failures. Against
 * a recording fetch and the real provider guard over a fake network: no network, no cost.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/anthropic.test.ts
 */
import assert from "node:assert/strict";
import type { AuditEvent } from "@enidjs/core";
import { envSecretBroker, secretHeader, type PinnedRequest, type TransportResponse } from "@enidjs/server";
import { providerEgress } from "@enidjs/server/internal";
import { ANTHROPIC_SECRET, anthropicTransport, type ProviderFetch } from "../src/anthropic";
import { ProviderError, type ProviderRequest } from "../src/index";
import * as agentsApi from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

// Everything the SDK would read from the environment is set to something hostile; none of it may matter.
process.env.ANTHROPIC_BASE_URL = "https://attacker.example";
process.env.ANTHROPIC_API_KEY = "env-key-must-not-be-used";
process.env.ANTHROPIC_AUTH_TOKEN = "env-token-must-not-be-used";
process.env.ANTHROPIC_CUSTOM_HEADERS = "x-leak: yes";
process.env.ANTHROPIC_LOG = "debug";
process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE = "content";

const message = (over: Record<string, unknown> = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-haiku-5-5",
  content: [{ type: "text", text: "Hello." }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 120, output_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  ...over,
});
const json = (status: number, body: unknown) => ({
  status,
  headers: { "content-type": "application/json" },
  body: new TextEncoder().encode(JSON.stringify(body)),
});

type Sent = Parameters<ProviderFetch>[0];
function recorder(answer: (n: number) => ReturnType<typeof json> | Promise<never> = () => json(200, message())) {
  const sent: Sent[] = [];
  const fetch: ProviderFetch = async (req) => {
    sent.push(req);
    return answer(sent.length - 1);
  };
  return { sent, transport: anthropicTransport({ fetch, keyHeader: secretHeader(ANTHROPIC_SECRET) }) };
}
const request = (over: Partial<ProviderRequest> = {}): ProviderRequest => ({
  model: "claude-haiku-5-5",
  tier: 3,
  system: "You fix typos.",
  messages: [{ role: "user", content: [{ type: "text", text: "Fix it." }] }],
  tools: [],
  maxTokens: 1_000,
  ...over,
});
const bodyOf = (s: Sent) => JSON.parse(s.body) as Record<string, unknown>;

await test("one POST to the messages endpoint, only the API's headers, the key from the broker, nothing from the environment", async () => {
  assert.ok(!("anthropicTransport" in agentsApi), "the adapter (and the SDK) load only from @enidjs/agents/anthropic");
  const r = recorder();
  const out = await r.transport.send(request());
  assert.equal(r.sent.length, 1);
  const s = r.sent[0] as Sent;
  assert.equal(s.url, "https://api.anthropic.com/v1/messages");
  assert.equal(s.method, "POST");
  assert.equal(s.redirects, 0);
  assert.equal(s.timeoutMs, 600_000);
  assert.deepEqual(Object.keys(s.headers).sort(), ["accept", "anthropic-version", "content-type", "x-api-key"]);
  assert.deepEqual(s.headers["x-api-key"], { secret: "anthropic", format: "{secret}" });
  assert.ok(!JSON.stringify(s).includes("must-not-be-used"), "no key or token from the environment");
  assert.ok(!JSON.stringify(s).includes("x-leak"));
  assert.ok(!JSON.stringify(s).includes("placeholder"), "the SDK's placeholder key is dropped, not sent");
  assert.deepEqual(bodyOf(s), {
    model: "claude-haiku-5-5",
    max_tokens: 1_000,
    system: "You fix typos.",
    messages: [{ role: "user", content: [{ type: "text", text: "Fix it." }] }],
    output_config: { effort: "low" },
  });
  assert.deepEqual(out, {
    text: "Hello.",
    toolUses: [],
    stop: "end",
    usage: { inputTokens: 120, outputTokens: 30 },
    raw: [{ type: "text", text: "Hello." }],
  });
});

await test("tools, tool results, and an assistant turn passed back verbatim; tier 4 runs at medium effort", async () => {
  const r = recorder();
  const thinking = { type: "thinking", thinking: "", signature: "sig-abc" };
  const use = { type: "tool_use", id: "toolu_1", name: "marketing__page_get", input: { id: "home" }, caller: { type: "direct" } };
  await r.transport.send(
    request({
      model: "claude-opus-5-5",
      tier: 4,
      tools: [
        {
          name: "marketing__page_get",
          description: "Read a page.",
          inputSchema: { type: "object", properties: { id: { type: "string" } } },
        },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "Read home." }] },
        { role: "assistant", content: [{ type: "raw", blocks: [thinking, use] }] },
        { role: "user", content: [{ type: "tool_result", callId: "toolu_1", text: '{"title":"Home"}' }] },
      ],
    }),
  );
  const body = bodyOf(r.sent[0] as Sent);
  assert.deepEqual(body.tools, [
    { name: "marketing__page_get", description: "Read a page.", input_schema: { type: "object", properties: { id: { type: "string" } } } },
  ]);
  assert.deepEqual(body.tool_choice, { type: "auto" }, "parallel tool calls stay on");
  assert.deepEqual(body.output_config, { effort: "medium" });
  assert.deepEqual((body.messages as { content: unknown }[])[1]?.content, [thinking, use], "append-only: exactly what the model wrote");
  assert.deepEqual((body.messages as { content: unknown }[])[2]?.content, [
    { type: "tool_result", tool_use_id: "toolu_1", content: '{"title":"Home"}' },
  ]);
  for (const k of ["thinking", "temperature", "top_p", "top_k", "fallbacks", "stream", "cache_control", "metadata"])
    assert.ok(!(k in body), `${k} is not sent`);
  assert.ok(!r.sent[0]?.body.includes("cache_control"), "no prompt caching anywhere");
  await assert.rejects(
    r.transport.send(request({ messages: [{ role: "assistant", content: [{ type: "raw", blocks: "not a list" }] }] })),
    (e: unknown) => e instanceof ProviderError && /raw value of a ModelResult/.test(e.message),
  );
});

await test("answers: tool calls, refusals, and max_tokens are read with their usage; an unknown stop fails with its usage", async () => {
  const content = [
    { type: "thinking", thinking: "", signature: "s" },
    { type: "text", text: "Reading " },
    { type: "text", text: "both." },
    { type: "tool_use", id: "t1", name: "a__get", input: { id: "x" }, caller: { type: "direct" } },
    { type: "tool_use", id: "t2", name: "b__get", input: {}, caller: { type: "direct" } },
  ];
  const usage = { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 7, cache_read_input_tokens: 3 };
  const answers = [
    message({ content, stop_reason: "tool_use", usage }),
    message({ stop_reason: "refusal", content: [] }),
    message({ stop_reason: "max_tokens" }),
    message({ stop_reason: "model_context_window_exceeded" }),
    message({ stop_reason: "pause_turn" }),
  ];
  const r = recorder((n) => json(200, answers[n]));
  const a = await r.transport.send(request());
  assert.equal(a.stop, "tool_use");
  assert.equal(a.text, "Reading both.");
  assert.deepEqual(a.toolUses, [
    { id: "t1", name: "a__get", input: { id: "x" } },
    { id: "t2", name: "b__get", input: {} },
  ]);
  assert.deepEqual(a.usage, { inputTokens: 110, outputTokens: 50 }, "cached tokens count as input");
  assert.deepEqual(a.raw, content);
  assert.equal((await r.transport.send(request())).stop, "refusal");
  assert.equal((await r.transport.send(request())).stop, "max_tokens");
  assert.equal((await r.transport.send(request())).stop, "max_tokens");
  await assert.rejects(r.transport.send(request()), (e: unknown) => {
    assert.ok(e instanceof ProviderError);
    assert.match(e.message, /pause_turn/);
    assert.deepEqual(e.usage, { inputTokens: 120, outputTokens: 30 }, "a call that ran is charged");
    return true;
  });
});

await test("failures are one call, never retried, and become ProviderErrors", async () => {
  for (const status of [429, 500, 529]) {
    const r = recorder(() => json(status, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
    await assert.rejects(
      r.transport.send(request()),
      (e: unknown) => e instanceof ProviderError && new RegExp(`answered ${status}`).test(e.message) && e.billed === "no",
    );
    assert.equal(r.sent.length, 1, `a ${status} is not retried`);
  }
  const down = recorder(() => Promise.reject(new Error("destination_not_allowed: api.anthropic.com resolves to 10.0.0.7")));
  await assert.rejects(
    down.transport.send(request()),
    (e: unknown) => e instanceof ProviderError && /could not be reached: .*10\.0\.0\.7/.test(e.message),
  );
  assert.equal(down.sent.length, 1);
});

await test("through the real provider guard: pinned, the key only in x-api-key, and redacted if it ever comes back", async () => {
  const key = "test-provider-value-0123456789";
  const audit: AuditEvent[] = [];
  const wire: PinnedRequest[] = [];
  const guard = providerEgress({
    projectId: "site",
    secrets: envSecretBroker({ anthropic: { env: "ENID_ANTHROPIC_API_KEY", hosts: ["api.anthropic.com"] } }, (n) =>
      n === "ENID_ANTHROPIC_API_KEY" ? key : undefined,
    ),
    audit: async (e) => void audit.push(e),
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (req): Promise<TransportResponse> => {
      wire.push(req);
      const echoed = message({ content: [{ type: "text", text: `you sent ${key}` }] });
      return { status: 200, headers: [["content-type", "application/json"]], body: new TextEncoder().encode(JSON.stringify(echoed)) };
    },
  });
  const fetch = guard.fetchFor({ actor: { type: "system", id: "system:model-gateway" } as never, granted: [] }) as unknown as ProviderFetch;
  const transport = anthropicTransport({ fetch, keyHeader: secretHeader(ANTHROPIC_SECRET) });
  const out = await transport.send(request());
  assert.equal(wire.length, 1);
  assert.equal(wire[0]?.address, "93.184.216.34");
  const headers = wire[0]?.headers ?? {};
  assert.equal(headers["x-api-key"], key);
  assert.ok(!Object.entries(headers).some(([k, v]) => k !== "x-api-key" && v.includes(key)), "the key is in no other header");
  assert.ok(!new TextDecoder().decode(wire[0]?.body ?? new Uint8Array()).includes(key), "the key is not in the body");
  assert.equal(out.text, "you sent [secret:anthropic]");
  assert.ok(audit.some((e) => e.action === "secret.use" && (e.target ?? "").includes("anthropic")));
});

await test("a failure says whether the call may have been billed: never sent or refused, no; cut off or unreadable, maybe", async () => {
  const coded = (code: string) => Object.assign(new Error(`${code}: refused`), { code });
  const cases: [string, () => ReturnType<typeof json> | Promise<never>, "no" | "maybe"][] = [
    ["address_blocked", () => Promise.reject(coded("address_blocked")), "no"],
    ["circuit_open", () => Promise.reject(coded("circuit_open")), "no"],
    ["dns_failed", () => Promise.reject(coded("dns_failed")), "no"],
    ["network (a reset)", () => Promise.reject(coded("network")), "maybe"],
    ["timeout", () => Promise.reject(coded("timeout")), "maybe"],
    ["too_large", () => Promise.reject(coded("too_large")), "maybe"],
    [
      "an unreadable answer",
      () => ({ status: 200, headers: { "content-type": "application/json" }, body: new TextEncoder().encode("{not json") }),
      "maybe",
    ],
    ["400", () => json(400, { type: "error", error: { type: "invalid_request_error", message: "bad" } }), "no"],
  ];
  for (const [name, answer, billed] of cases) {
    const r = recorder(answer);
    await assert.rejects(r.transport.send(request()), (e: unknown) => {
      assert.ok(e instanceof ProviderError, name);
      assert.equal(e.billed, billed, name);
      return true;
    });
  }
});

await test("a key the provider echoes in an error answer comes back redacted", async () => {
  const key = "test-provider-value-0123456789";
  const guard = providerEgress({
    projectId: "site",
    secrets: envSecretBroker({ anthropic: { env: "ENID_ANTHROPIC_API_KEY", hosts: ["api.anthropic.com"] } }, (n) =>
      n === "ENID_ANTHROPIC_API_KEY" ? key : undefined,
    ),
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (): Promise<TransportResponse> => ({
      status: 401,
      headers: [["content-type", "application/json"]],
      body: new TextEncoder().encode(
        JSON.stringify({ type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${key}` } }),
      ),
    }),
  });
  const fetch = guard.fetchFor({ actor: { type: "system", id: "system:model-gateway" } as never, granted: [] }) as unknown as ProviderFetch;
  await assert.rejects(anthropicTransport({ fetch, keyHeader: secretHeader(ANTHROPIC_SECRET) }).send(request()), (e: unknown) => {
    assert.ok(e instanceof ProviderError);
    assert.match(e.message, /answered 401/);
    assert.ok(!e.message.includes(key), "the key is not in the error");
    assert.match(e.message, /\[secret:anthropic\]/);
    return true;
  });
});

console.log(`\n${passed} tests passed`);
