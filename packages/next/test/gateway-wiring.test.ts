/**
 * The ModelGateway in createEnidApp (BUILD_PLAN M4-1): built only when ENID_ANTHROPIC_API_KEY is
 * set, never handed to app code, and never in the way. With the provider failing every call, the
 * health check, the ask (HTTP and public MCP), the front-door files, and the tick still answer,
 * and none of them makes a model call (T-24: the front door spends no tokens, under a burst too).
 * Pages and form submissions need a Next request; the e2e suites run them with a key set.
 * Run: tsx test/gateway-wiring.test.ts
 */
import assert from "node:assert/strict";
import { downTransport } from "@enidjs/agents";
import { devStore } from "@enidjs/server";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";
import * as publicApi from "../src/index";
import { modelGatewayOf } from "../src/models";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const setEnv = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars))
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
};
const withEnv = async <T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> => {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  setEnv(vars);
  try {
    return await fn();
  } finally {
    setEnv(before);
  }
};
const at = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });

await test("the gateway is built only with a key, is never handed to app code, and refuses a key that is not one", async () => {
  await withEnv({ ENID_ANTHROPIC_API_KEY: undefined }, async () => {
    const app = createEnidApp({ projectId: "nokey", storage: await devStore(), inline: false });
    assert.equal(modelGatewayOf(app), null, "no key, no models");
  });
  await withEnv({ ENID_ANTHROPIC_API_KEY: "sk-ant-test-0123456789abcdef" }, async () => {
    const app = createEnidApp({ projectId: "key", storage: await devStore(), inline: false });
    const gateway = modelGatewayOf(app);
    assert.ok(gateway, "a key builds the gateway (and makes no call)");
    const reachable = (v: unknown, seen = new Set<unknown>()): boolean => {
      if (v === gateway) return true;
      if (!v || (typeof v !== "object" && typeof v !== "function") || seen.has(v)) return false;
      seen.add(v);
      return Object.values(v).some((x) => reachable(x, seen));
    };
    assert.equal(reachable(app), false, "the app object does not carry the gateway");
    assert.ok(!("modelGatewayOf" in publicApi) && !("buildModelGateway" in publicApi), "the package does not export it");
  });
  await withEnv({ ENID_ANTHROPIC_API_KEY: "short" }, async () => {
    assert.throws(
      () => createEnidApp({ projectId: "bad", storage: () => devStore(), inline: false }),
      /ENID_ANTHROPIC_API_KEY is too short/,
    );
  });
  // The app's own secrets cannot hold the key or point at the provider.
  assert.throws(
    () =>
      createEnidApp({
        projectId: "s1",
        storage: () => devStore(),
        egress: { allow: ["api.crm.example"] },
        secrets: { crm: { env: "ENID_ANTHROPIC_API_KEY", hosts: ["api.crm.example"] } },
      }),
    /ENID_ variables are the framework's own/,
  );
  assert.throws(
    () =>
      createEnidApp({
        projectId: "s2",
        storage: () => devStore(),
        egress: { allow: ["*.anthropic.com"] },
        secrets: { llm: { env: "MY_LLM_KEY", hosts: ["api.anthropic.com"] } },
      }),
    /covers a model provider/,
  );
  await withEnv({ NODE_ENV: "production" }, () =>
    assert.throws(
      () => createEnidApp({ projectId: "prod", storage: () => devStore(), auth: {} as never, modelTransport: downTransport() }),
      /modelTransport is for tests/,
    ),
  );
});

await test("with the provider down, the site still answers, and nothing it serves calls a model (outage; T-24)", async () => {
  const down = downTransport();
  let now = Date.parse("2026-11-23T09:00:00Z");
  const app = createEnidApp({
    projectId: "outage",
    storage: await devStore(),
    inline: false,
    clock: () => new Date(now),
    initialGraph: () => starterGraph({ demo: true }),
    embeds: STARTER_EMBEDS,
    modelTransport: down,
  });
  await app.ready;
  assert.ok(modelGatewayOf(app), "the (failing) gateway is wired");

  assert.equal((await app.GET(new Request("http://localhost:3000/_enid/health"), at("health"))).status, 200);
  const llms = await app.GET(new Request("http://localhost:3000/_enid/llms.txt"), at("llms.txt"));
  assert.equal(llms.status, 200);
  assert.match(await llms.text(), /^# /);
  const card = await app.GET(new Request("http://localhost:3000/_enid/agent-card.json"), at("agent-card.json"));
  assert.equal(card.status, 200);

  // A burst of asks, over HTTP and the public MCP.
  const questions = ["Do you do roof repair?", "What are your hours?", "water heater", "How do I get a quote?"];
  let answered = 0;
  for (let i = 0; i < 120; i++) {
    const q = questions[i % questions.length] as string;
    const r = await app.GET(
      new Request(`http://localhost:3000/_enid/ask?q=${encodeURIComponent(q)}`, {
        headers: { "x-forwarded-for": `198.51.100.${i % 200}` },
      }),
      at("ask"),
    );
    assert.ok(r.status === 200 || r.status === 429, `ask answered ${r.status}`);
    if (r.status === 200) answered++;
  }
  assert.ok(answered >= 100, `the asks were answered (${answered} of 120), not only rate-limited`);
  const mcp = await app.POST(
    new Request("http://localhost:3000/_enid/mcp/public", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "ask",
        "x-forwarded-for": "203.0.113.9",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
          name: "ask",
          arguments: { question: "Do you do roof repair?" },
        },
      }),
    }),
    at("mcp/public"),
  );
  assert.equal(mcp.status, 200);
  assert.ok(((await mcp.json()) as { result?: unknown }).result, "the public MCP ask answered");

  // Two simulated hours of ticks: the monitor, the SEO scan, and the outbox all run.
  for (let minute = 0; minute < 120; minute++) {
    now += 60_000;
    await app.tick();
  }
  assert.equal(down.requests.length, 0, "no model call from anything the site serves or runs on its own");
});

console.log(`\n${passed} tests passed`);
