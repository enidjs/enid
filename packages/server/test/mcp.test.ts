/**
 * The MCP endpoints' protocol handling, both eras (BUILD_PLAN M2-4; threat T-07; acceptance A2.4).
 * Run: tsx test/mcp.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineAction } from "@enidjs/core";
import {
  actionRunner,
  freezeService,
  mcpServer,
  memoryIdempotencyStore,
  operatorTools,
  PolicyDeniedError,
  publicTools,
  versionService,
  type ChangeSetService,
  type McpTool,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const URL_ = "https://site.example/_enid/mcp";
const MODERN = "2026-07-28";
const caller = { type: "user" as const, id: "owner" };
const echo: McpTool = {
  name: "echo",
  description: "Echo",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
  call: async (args) => ({ content: [{ type: "text", text: String(args.text) }] }),
};
const boom: McpTool = {
  name: "boom",
  description: "Throws",
  inputSchema: { type: "object" },
  call: () => Promise.reject(new Error("secret detail")),
};
const server = mcpServer({ name: "test", version: "1.0.0", cacheScope: "private", tools: [echo, boom] });

const meta = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} };
/** A modern request with matching headers, unless overridden. */
const modern = (method: string, params: Record<string, unknown> = {}, headers: Record<string, string | null> = {}) => {
  const h = new Headers({ "content-type": "application/json", "mcp-protocol-version": MODERN, "mcp-method": method });
  if (method === "tools/call") h.set("mcp-name", String(params.name));
  for (const [k, v] of Object.entries(headers)) {
    if (v === null) h.delete(k);
    else h.set(k, v);
  }
  return new Request(URL_, {
    method: "POST",
    headers: h,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { _meta: meta, ...params } }),
  });
};
const legacy = (
  method: string,
  params?: Record<string, unknown>,
  headers: Record<string, string> = { "mcp-protocol-version": "2025-11-25" },
) =>
  new Request(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: "a", method, ...(params ? { params } : {}) }),
  });
const send = async (r: Request) => {
  const res = await server.handle(r, caller);
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON-RPC bodies
};

await test("2026-07-28: server/discover, tools/list, and tools/call with resultType, caching hints, and serverInfo", async () => {
  const d = await send(modern("server/discover"));
  assert.equal(d.status, 200);
  assert.deepEqual(d.body?.result.supportedVersions, ["2026-07-28", "2025-11-25", "2025-06-18"]);
  assert.deepEqual(
    [d.body?.result.resultType, d.body?.result.capabilities, d.body?.result.cacheScope],
    ["complete", { tools: {} }, "private"],
  );
  assert.ok(d.body?.result.ttlMs >= 0);
  assert.deepEqual(d.body?.result._meta["io.modelcontextprotocol/serverInfo"], { name: "test", version: "1.0.0" });
  const l = await send(modern("tools/list"));
  assert.deepEqual(
    l.body?.result.tools.map((t: { name: string }) => t.name),
    ["echo", "boom"],
  );
  assert.equal(l.body?.result.resultType, "complete");
  const c = await send(modern("tools/call", { name: "echo", arguments: { text: "hi" } }));
  assert.deepEqual(
    [c.status, c.body?.id, c.body?.result.content, c.body?.result.resultType],
    [200, 1, [{ type: "text", text: "hi" }], "complete"],
  );
});

await test("2026-07-28: headers must be present and match the body; versions and _meta are checked", async () => {
  const code = async (r: Request) => {
    const s = await send(r);
    return [s.status, s.body?.error?.code];
  };
  assert.deepEqual(await code(modern("tools/list", {}, { "mcp-method": null })), [400, -32020]);
  assert.deepEqual(await code(modern("tools/list", {}, { "mcp-method": "tools/call" })), [400, -32020]);
  assert.deepEqual(await code(modern("tools/call", { name: "echo" }, { "mcp-name": "boom" })), [400, -32020]);
  assert.deepEqual(await code(modern("tools/call", { name: "echo" }, { "mcp-name": null })), [400, -32020]);
  const b64 = `=?base64?${btoa("echo")}?=`;
  assert.deepEqual(
    await code(modern("tools/call", { name: "echo", arguments: { text: "x" } }, { "mcp-name": b64 })),
    [200, undefined],
    "base64 Mcp-Name",
  );
  assert.deepEqual(
    await code(
      modern(
        "tools/list",
        { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2099-01-01" } },
        { "mcp-protocol-version": "2099-01-01" },
      ),
    ),
    [400, -32022],
  );
  const unsupported = await send(
    modern(
      "tools/list",
      { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2099-01-01" } },
      { "mcp-protocol-version": "2099-01-01" },
    ),
  );
  assert.deepEqual(unsupported.body?.error.data, { supported: ["2026-07-28", "2025-11-25", "2025-06-18"], requested: "2099-01-01" });
  assert.deepEqual(
    await code(modern("tools/list", { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2025-11-25" } })),
    [400, -32020],
    "header and _meta disagree",
  );
  assert.deepEqual(
    await code(modern("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN } })),
    [400, -32602],
    "clientCapabilities is required",
  );
  assert.deepEqual(await code(modern("resources/list")), [404, -32601]);
  assert.deepEqual(await code(modern("ping")), [404, -32601], "ping was removed in 2026-07-28");
});

await test("2025-11-25: initialize, initialized, ping, tools/list, and tools/call, with no sessions", async () => {
  const init = await server.handle(
    legacy("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } }, {}),
    caller,
  );
  assert.equal(init.headers.get("mcp-session-id"), null, "no session is minted");
  const body = (await init.json()) as { result: Record<string, unknown> };
  assert.deepEqual(body.result, {
    protocolVersion: "2025-11-25",
    capabilities: { tools: {} },
    serverInfo: { name: "test", version: "1.0.0" },
  });
  const older = await send(
    legacy("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "c", version: "1" } }, {}),
  );
  assert.equal(older.body?.result.protocolVersion, "2025-11-25", "an unknown version gets the latest legacy one");
  const notified = await server.handle(
    new Request(URL_, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }),
    caller,
  );
  assert.deepEqual([notified.status, await notified.text()], [202, ""]);
  assert.deepEqual((await send(legacy("ping"))).body?.result, {});
  const list = await send(legacy("tools/list"));
  assert.deepEqual([list.body?.result.tools.length, list.body?.result.resultType], [2, undefined], "legacy results keep the legacy shape");
  const call = await send(legacy("tools/call", { name: "echo", arguments: { text: "yo" } }));
  assert.deepEqual(call.body?.result, { content: [{ type: "text", text: "yo" }] });
  assert.equal((await send(legacy("tools/list", undefined, { "mcp-protocol-version": "1999-01-01" }))).status, 400);
});

await test("protocol and tool errors: unknown tool, bad arguments, failures that leak nothing, malformed messages", async () => {
  const unknown = await send(modern("tools/call", { name: "nope" }));
  assert.deepEqual([unknown.body?.error.code, unknown.body?.error.message], [-32602, "Unknown tool: nope"]);
  assert.equal((await send(modern("tools/call", { name: "echo", arguments: [1] }))).body?.error.code, -32602);
  const failed = await send(modern("tools/call", { name: "boom" }));
  assert.equal(failed.body?.error.code, -32603);
  assert.doesNotMatch(JSON.stringify(failed.body), /secret detail/);
  const raw = (body: string, headers: Record<string, string> = { "content-type": "application/json" }, method = "POST") =>
    server.handle(new Request(URL_, { method, headers, ...(method === "POST" ? { body } : {}) }), caller);
  assert.equal((await raw("{")).status, 400);
  assert.equal((await raw("[]")).status, 400, "no batches");
  assert.equal((await raw(JSON.stringify({ jsonrpc: "1.0", id: 1, method: "x" }))).status, 400);
  assert.equal((await raw(JSON.stringify({ jsonrpc: "2.0", id: null, method: "x" }))).status, 400);
  assert.equal((await raw("{}", { "content-type": "text/plain" })).status, 415);
  assert.equal((await raw("x".repeat(300_000))).status, 413);
  assert.equal((await raw("", {}, "GET")).status, 405);
  assert.equal((await raw("", {}, "DELETE")).status, 405);
  const rebinding = await server.handle(
    new Request(URL_, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: "{}" }),
    caller,
  );
  assert.equal(rebinding.status, 403, "Origin is checked (DNS rebinding)");
  assert.throws(() => mcpServer({ name: "x", version: "1", cacheScope: "public", tools: [{ ...echo, name: "bad name" }] }), /invalid/);
  assert.throws(() => mcpServer({ name: "x", version: "1", cacheScope: "public", tools: [echo, echo] }), /share a name/);
});

// T-25: every action is enumerated with its exposure tier (anonymous, identified, private); the public list holds exactly the anonymous ones.
await test("A2.4, T-25: the public tool list holds only anonymous actions; operator tools exist only on the operator list", async () => {
  const store = new MemoryStore();
  const dir = new Directory();
  store.bootstrap("site");
  const action = (id: string, expose?: "anonymous" | "identified") =>
    defineAction({
      id,
      description: id,
      input: z.object({ x: z.string().optional() }),
      requires: "graph.read",
      ...(expose
        ? {
            expose,
            dataClasses: ["public"] as const,
            output: z.object({ ok: z.boolean() }).strict(),
            objectives: { p95Ms: 200, errorRate: 0.01 },
          }
        : {}),
      run: () => ({ ok: true }),
    });
  const runner = actionRunner({
    projectId: "site",
    actions: [
      action("site.echo", "anonymous"),
      action("site.secret"),
      action("site.partner", "identified"),
      action("site.shy", "anonymous"),
    ],
    policy: dir,
    control: store,
    idempotency: memoryIdempotencyStore(),
    audit: async () => undefined,
  });
  const exposure = (id: string) => (id === "site.echo" ? "anonymous" : undefined); // the router does not expose site.shy
  const pub = publicTools(runner, exposure).map((t) => t.name);
  assert.deepEqual(pub, ["action.site.echo"], "only actions anonymous in both the definition and the router");
  const versions = versionService({ storage: store, history: store, policy: dir, registry: createRegistry([]) });
  const freeze = freezeService({ control: store, policy: dir, audit: async () => undefined });
  const op = operatorTools({ projectId: "site", env: "production", versions, freeze, runner }).map((t) => t.name);
  assert.deepEqual(op, [
    "enid.history",
    "enid.check",
    "enid.rollback",
    "enid.freeze_status",
    "enid.freeze",
    "action.site.echo",
    "action.site.partner",
    "action.site.secret",
    "action.site.shy",
  ]);
  assert.ok(pub.every((n) => !n.startsWith("enid.")));
  const tool = publicTools(runner, exposure)[0];
  assert.deepEqual(tool?.inputSchema, { type: "object", properties: { x: { type: "string" } }, additionalProperties: false });
});

await test("enid.propose and a publish refused for a recent sign-in answer with the link where a person decides", async () => {
  let proposed: unknown = { id: "cs1", status: "awaiting_approval", reason: "step_up_required", findings: [] };
  let published: () => Promise<unknown> = () => Promise.reject(new PolicyDeniedError("step_up_required"));
  const changeSets = {
    propose: () => Promise.resolve(proposed),
    publishAs: () => published(),
  } as unknown as ChangeSetService;
  const approvalUrl = (id: string) => `https://site.example/_enid/approvals/${id}`;
  const tools = (known: boolean) => operatorTools({ projectId: "site", env: "production", changeSets, ...(known ? { approvalUrl } : {}) });
  const call = async (name: string, args: Record<string, unknown>, known = true) => {
    const tool = tools(known).find((t) => t.name === name);
    assert.ok(tool);
    return tool.call(args, caller);
  };
  const p = await call("enid.propose", { intent: "x", ops: [{}] });
  assert.equal((p.structuredContent as { approvalUrl?: string }).approvalUrl, approvalUrl("cs1"));
  assert.ok(
    !("approvalUrl" in ((await call("enid.propose", { intent: "x", ops: [{}] }, false)).structuredContent as object)),
    "no address known",
  );
  proposed = { id: "cs2", status: "invalid", findings: [] };
  assert.ok(
    !("approvalUrl" in ((await call("enid.propose", { intent: "x", ops: [{}] })).structuredContent as object)),
    "nothing to approve",
  );

  const refused = await call("enid.publish", { changeSet: "cs1" });
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.content), /step_up_required.*https:\/\/site\.example\/_enid\/approvals\/cs1/);
  await assert.rejects(call("enid.publish", { changeSet: "cs1" }, false), PolicyDeniedError);
  published = () => Promise.reject(new PolicyDeniedError("project_frozen"));
  await assert.rejects(call("enid.publish", { changeSet: "cs1" }), PolicyDeniedError, "another refusal is not one a sign-in mends");
  published = () => Promise.resolve({ status: "awaiting_approval", reason: "step_up_required" });
  assert.equal(
    ((await call("enid.publish", { changeSet: "cs1" })).structuredContent as { approvalUrl?: string }).approvalUrl,
    approvalUrl("cs1"),
  );
});

console.log(`\n${passed} tests passed`);
