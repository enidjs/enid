/**
 * A site's models in createEnidApp (the AI options design §1, A1 and A4): enid/models.ts maps each
 * tier to a model; the owner's own key is a reference, read only by the gateway's broker and sent
 * only to its provider; the one declared local endpoint is reached by the gateway alone, over
 * Node's real transport, and never by app code. Security-critical: never weaken a case here.
 * Run: tsx test/models-wiring.test.ts
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AuditEvent, ModelRun } from "@enidjs/core";
import { resolveModels } from "@enidjs/agents";
import { devStore, type PinnedRequest, type ResolvedAddress, type TransportResponse } from "@enidjs/server";
import { createEnidApp } from "../src/app";
import * as publicApi from "../src/index";
import { buildModelGateway, type ModelWiring } from "../src/models";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const KEY = "together-not-a-real-key-for-tests";
const LOCAL_KEY = "box-not-a-real-key-for-tests";
const completion = (text: string) =>
  JSON.stringify({
    id: "c1",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });

function run() {
  const reserved: number[] = [];
  const settled: number[] = [];
  const r: ModelRun = {
    runId: "run-1",
    budget: {
      reserve: async (usd) => {
        reserved.push(usd);
        return { id: `r${reserved.length}`, usd };
      },
      settle: async (_r, usd) => void settled.push(usd),
      chargeModel: async () => {},
    },
    taint: async () => {},
  };
  return { run: r, reserved, settled };
}
const ask = (tier: 3 | 4, r = run()) => ({
  tier,
  system: "You write short answers.",
  turns: [{ role: "user" as const, text: "Hi." }],
  maxOutputTokens: 100,
  run: r.run,
});

await test("createEnidApp refuses a bad models file with what to change, and app secrets that reach for a model key", async () => {
  const make = (extra: Record<string, unknown>) => () =>
    createEnidApp({ projectId: "m", storage: () => devStore(), inline: false, ...(extra as object) });
  const price = { input: 1, output: 1 };
  const cases: [unknown, RegExp][] = [
    [{ models: {}, tiers: { 3: "a", 4: "a" }, extra: 1 }, /unknown keys are refused/],
    [{ models: { a: { provider: "nope", model: "m" } }, tiers: { 3: "a", 4: "a" } }, /no provider "nope"/],
    [
      { providers: { builtin: { api: "anthropic", key: { env: "X_KEY" } } }, models: {}, tiers: { 3: "a", 4: "a" } },
      /"builtin" is Enid's own/,
    ],
    [
      {
        providers: { p: { api: "openai", url: "http://api.together.xyz/v1" } },
        models: { a: { provider: "p", model: "m", price } },
        tiers: { 3: "a", 4: "a" },
      },
      /over https/,
    ],
    [
      {
        providers: { p: { api: "openai", url: "https://10.0.0.5/v1" } },
        models: { a: { provider: "p", model: "m", price } },
        tiers: { 3: "a", 4: "a" },
      },
      /add local: true/,
    ],
    [
      {
        providers: { p: { api: "openai", url: "https://api.together.xyz/v1" } },
        models: { a: { provider: "p", model: "m" } },
        tiers: { 3: "a", 4: "a" },
      },
      /give its price/,
    ],
    [
      { providers: { p: { api: "openai", url: "http://169.254.169.254/v1", local: true } }, models: {}, tiers: { 3: "a", 4: "a" } },
      /cannot be a local model endpoint/,
    ],
    [
      { providers: { p: { api: "openai", url: "http://8.8.8.8/v1", local: true } }, models: {}, tiers: { 3: "a", 4: "a" } },
      /public address/,
    ],
    [
      {
        providers: {
          p: { api: "openai", url: "http://10.0.0.5/v1", local: true },
          q: { api: "openai", url: "http://10.0.0.6/v1", local: true },
        },
        models: {},
        tiers: { 3: "a", 4: "a" },
      },
      /only one provider may be local/,
    ],
    [
      { providers: { p: { api: "anthropic", key: { env: "NEXT_PUBLIC_KEY" } } }, models: {}, tiers: { 3: "a", 4: "a" } },
      /sent to browsers/,
    ],
    [{ providers: { p: { api: "anthropic", key: { env: "ENID_OTHER_KEY" } } }, models: {}, tiers: { 3: "a", 4: "a" } }, /framework's own/],
    [{ models: { a: { provider: "builtin", model: "claude-unknown", price } }, tiers: { 3: "a", 4: "b" } }, /no model "b"/],
    [{ models: { a: { provider: "builtin", model: "m", price: { input: -1, output: 1 } } }, tiers: { 3: "a", 4: "a" } }, /price/],
    [
      { models: { a: { provider: "builtin", model: "m", price: { input: 0, output: 0 } } }, tiers: { 3: "a", 4: "a" } },
      /Only a local model is free/,
    ],
    [
      { providers: { p: { api: "anthropic", key: { env: "DATABASE_URL" } } }, models: {}, tiers: { 3: "a", 4: "a" } },
      /ending in _KEY or _TOKEN/,
    ],
    [
      {
        providers: { p: { api: "openai", url: "https://api.together.xyz/v1", key: { env: "ENID_TICK_SECRET" } } },
        models: {},
        tiers: { 3: "a", 4: "a" },
      },
      /framework's own|_KEY or _TOKEN/,
    ],
  ];
  for (const [models, why] of cases)
    assert.throws(make({ models }), (e: Error) => e.message.startsWith("createEnidApp models:") && why.test(e.message), String(why));
  const models = {
    providers: { together: { api: "openai", url: "https://api.together.xyz/v1", key: { env: "TOGETHER_KEY" } } },
    models: { llama: { provider: "together", model: "meta-llama/Llama-3.3-70B", price: { input: 0.9, output: 0.9 } } },
    tiers: { 3: "llama", 4: "llama" },
  } as const;
  assert.throws(
    make({ models, egress: { allow: ["api.crm.example"] }, secrets: { crm: { env: "TOGETHER_KEY", hosts: ["api.crm.example"] } } }),
    /TOGETHER_KEY holds a model key/,
  );
  assert.throws(
    make({ models, egress: { allow: ["api.together.xyz"] }, secrets: { crm: { env: "CRM_KEY", hosts: ["api.together.xyz"] } } }),
    /covers a model provider/,
  );
  assert.ok(!("buildModelGateway" in publicApi) && !("nodeLocalTransport" in publicApi) && !("providerTransport" in publicApi));
  assert.ok("defineModels" in publicApi && "modelsProblems" in publicApi);
});

await test("the app's own guard refuses a configured provider and the local endpoint, even when the owner allowlists them", async () => {
  const errors: string[] = [];
  let now = Date.UTC(2026, 11, 3, 10, 0, 30);
  const app = createEnidApp({
    projectId: "guard",
    storage: await devStore(),
    inline: false,
    clock: () => new Date(now),
    models: {
      providers: {
        together: { api: "openai", url: "https://api.together.xyz/v1", key: { env: "TOGETHER_KEY" } },
        box: { api: "openai", url: "http://10.0.0.5:11434/v1", local: true },
      },
      models: {
        llama: { provider: "together", model: "meta-llama/Llama-3.3-70B", price: { input: 0.9, output: 0.9 } },
        qwen: { provider: "box", model: "qwen3:8b" },
      },
      tiers: { 3: "qwen", 4: "llama" },
    },
    egress: { allow: ["api.together.xyz", "*.together.xyz"] },
    schedules: {
      "site.probe": {
        cron: "* * * * *",
        run: async (ctx) => {
          for (const url of [
            "https://api.together.xyz/v1/chat/completions",
            "http://10.0.0.5:11434/v1/chat/completions",
            "https://10.0.0.5:11434/v1/chat/completions",
          ])
            await ctx.fetch({ url, method: "POST", body: "{}" }).then(
              () => errors.push(`reached ${url}`),
              (e: Error) => errors.push(`${(e as { code?: string }).code}: ${e.message}`),
            );
        },
      },
    },
  });
  await app.ready;
  now += 60_000;
  await app.tick();
  assert.equal(errors.length, 3, errors.join("\n"));
  assert.match(errors[0] as string, /^destination_not_allowed: .*ModelGateway/);
  assert.match(errors[1] as string, /^invalid_request: Only https/);
  assert.match(errors[2] as string, /^destination_not_allowed: .*IP address/);
});

await test("bring your own key: sent as a Bearer header to its provider only, never in an error, and a missing one fails the call, refunded", async () => {
  const sent: PinnedRequest[] = [];
  const audit: AuditEvent[] = [];
  let env: Record<string, string | undefined> = { TOGETHER_KEY: KEY };
  let respond: (r: PinnedRequest) => TransportResponse = () => ({
    status: 200,
    headers: [],
    body: new TextEncoder().encode(completion("Hello.")),
  });
  const models = resolveModels({
    providers: { together: { api: "openai", url: "https://api.together.xyz/v1", key: { env: "TOGETHER_KEY" } } },
    models: { llama: { provider: "together", model: "meta-llama/Llama-3.3-70B", price: { input: 0.9, output: 0.9 } } },
    tiers: { 3: "llama", 4: "llama" },
  });
  const wiring: ModelWiring = {
    projectId: "byok",
    env: () => env,
    resolve: async (): Promise<ResolvedAddress[]> => [{ address: "93.184.216.34", family: 4 }],
    transport: async (req) => {
      sent.push(req);
      return respond(req);
    },
    audit: async (e) => void audit.push(e),
    models,
  };
  const gw = buildModelGateway(wiring);
  assert.ok(gw);
  const r = await gw.complete(ask(3));
  assert.equal(r.text, "Hello.");
  const s = sent[0] as PinnedRequest;
  assert.deepEqual([s.host, s.port, s.method, s.path], ["api.together.xyz", 443, "POST", "/v1/chat/completions"]);
  assert.equal(s.headers.authorization, `Bearer ${KEY}`);
  assert.equal(JSON.parse(new TextDecoder().decode(s.body as Uint8Array)).model, "meta-llama/Llama-3.3-70B");
  // The provider echoes the key in an error: the caller never sees it.
  respond = () => ({ status: 401, headers: [], body: new TextEncoder().encode(JSON.stringify({ error: { message: `bad key ${KEY}` } })) });
  const failed = await gw.complete(ask(4)).catch((e: Error) => e);
  assert.ok(failed instanceof Error);
  assert.ok(!failed.message.includes(KEY) && !String(failed.stack).includes(KEY), failed.message);
  assert.ok(!JSON.stringify(audit).includes(KEY), "never in the audit");
  // No key set: the call fails before anything is sent, says which variable, and is refunded.
  env = {};
  const before = sent.length;
  const r3 = run();
  const missing = await gw.complete(ask(3, r3)).catch((e: Error) => e);
  assert.ok(missing instanceof Error && /TOGETHER_KEY/.test(missing.message), String(missing));
  assert.equal(sent.length, before, "nothing sent");
  assert.deepEqual(r3.settled, [0], "the reservation is refunded");
});

await test("the local endpoint: Node's transport posts to exactly the declared URL with its key, and never follows a redirect", async () => {
  const seen: { method?: string; url?: string; auth?: string; body: string }[] = [];
  let mode: "ok" | "redirect" = "ok";
  const server: Server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      if (mode === "redirect") {
        res.writeHead(307, { location: "/admin/secrets" }).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(completion(`Local reply ${LOCAL_KEY}.`));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  try {
    const models = resolveModels({
      providers: { box: { api: "openai", url: `http://127.0.0.1:${port}/v1`, local: true, key: { env: "BOX_KEY" } } },
      models: { qwen: { provider: "box", model: "qwen3:8b" } },
      tiers: { 3: "qwen", 4: "qwen" },
    });
    const gw = buildModelGateway({
      projectId: "local",
      env: () => ({ BOX_KEY: LOCAL_KEY }),
      resolve: async () => assert.fail("an IP address is never looked up"),
      transport: async () => assert.fail("the local endpoint never goes through the app's https transport"),
      models,
    });
    assert.ok(gw);
    const r1 = run();
    const r = await gw.complete(ask(3, r1));
    assert.equal(r.text, "Local reply [secret:model-box].", "the key is redacted where it comes back");
    assert.deepEqual(r1.reserved, [0], "a local model costs nothing, and is still reserved for");
    assert.equal(seen.length, 1);
    assert.deepEqual([seen[0]?.method, seen[0]?.url, seen[0]?.auth], ["POST", "/v1/chat/completions", `Bearer ${LOCAL_KEY}`]);
    assert.equal(JSON.parse(seen[0]?.body ?? "{}").model, "qwen3:8b");
    mode = "redirect";
    await assert.rejects(gw.complete(ask(4)));
    assert.equal(seen.length, 2, "the redirect was not followed");
    assert.ok(seen.every((s) => s.url === "/v1/chat/completions"));
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()));
  }
});

console.log(`\n${passed} models wiring tests passed`);
