/**
 * Actions open to anyone, on whole apps (T-25): what the agent card and the public MCP endpoint list
 * is what a caller with no sign-in may call, with the default sign-ins (devAuth, Enid Auth) and with
 * a host's own, and nothing else is listed or callable. Calls are limited per address.
 * Security-critical. Run: tsx test/anonymous-actions.test.ts
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineAction, type ActionDef, type Actor, type Capability, type DataClass, type Exposure } from "@enidjs/core";
import { memoryIdentityStore } from "@enidjs/auth";
import { devStore } from "@enidjs/server";
import { createEnidApp, type EnidAppOptions } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
type AnyAction = ActionDef<any, any>;
/** What each action that ran was told of its caller. */
const ran: { id: string; actor: Actor; tainted: boolean; sites: boolean }[] = [];
const action = (id: string, expose: Exposure, requires: Capability, dataClasses?: DataClass[]): AnyAction =>
  defineAction({
    id,
    description: `Test action ${id}`,
    input: z.object({ day: z.string().max(20).optional() }).strict(),
    output: z.object({ open: z.string() }).strict(),
    objectives: { p95Ms: 500, errorRate: 0.01 },
    requires,
    expose,
    ...(dataClasses ? { dataClasses } : {}),
    run: ({ ctx }) => {
      ran.push({ id, actor: ctx.actor, tainted: ctx.tainted ?? false, sites: ctx.sites !== undefined });
      return { open: "9-5" };
    },
  });
const ACTIONS = [
  action("site.hours", "anonymous", "graph.read", ["public"]),
  action("site.menu", "anonymous", "data.read", ["business"]),
  action("site.notes", "private", "graph.read", ["public"]),
  action("site.partner", "identified", "graph.read", ["public"]),
  action("site.linked", "linked", "graph.read", ["public"]),
];
const OPEN = ["action.site.hours", "action.site.menu"];
const conventions = (actions: AnyAction[]) => ({
  components: [],
  actions,
  agents: [],
  provides: { components: [], actions: actions.map((a) => a.id), agents: [] },
});

const DEV = "http://localhost:3000";
const PROD = "https://site.example";
const PROD_ENV = { NODE_ENV: "production", ENID_OWNER_SECRET: "o".repeat(40), ENID_RESOURCE: PROD, ENID_TRUSTED_PROXIES: "1" };

async function site(origin: string, options: EnidAppOptions = {}) {
  const saved = { ...process.env };
  const store = await devStore({ nodeEnv: "test" });
  if (origin === PROD) Object.assign(process.env, PROD_ENV);
  let app: ReturnType<typeof createEnidApp>;
  try {
    app = createEnidApp({
      projectId: "p",
      storage: origin === PROD ? Object.assign(store, { identity: () => memoryIdentityStore() }) : store,
      conventions: conventions(ACTIONS),
      inline: false,
      ...options,
    });
    await app.ready;
  } finally {
    process.env = saved;
  }
  const at = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.POST(
      new Request(`${origin}/_enid/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-forwarded-for": "203.0.113.1",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      at(path),
    );
  const rpc = (method: string, params: unknown = {}, headers = {}) =>
    post("mcp/public", { jsonrpc: "2.0", id: 1, method, params }, headers);
  return {
    post,
    rpc,
    call: (id: string, headers: Record<string, string> = {}) =>
      post(`api/actions/${id}`, { input: {} }, { "idempotency-key": randomUUID(), ...headers }),
    tool: async (id: string) =>
      (await (await rpc("tools/call", { name: `action.${id}`, arguments: {} })).json()) as {
        result?: { isError?: boolean; structuredContent?: unknown };
        error?: { code: number };
      },
    card: async () => {
      const r = await app.GET(new Request(`${origin}/_enid/agent-card.json`), at("agent-card.json"));
      return ((await r.json()) as { skills: { id: string }[] }).skills.map((s) => s.id).filter((id) => id !== "ask");
    },
    tools: async () =>
      ((await (await rpc("tools/list")).json()) as { result: { tools: { name: string }[] } }).result.tools
        .map((t) => t.name)
        .filter((name) => name !== "ask"),
  };
}

const host = (granted: Capability[] | null, actor?: Actor): NonNullable<EnidAppOptions["auth"]> => ({
  authenticate: async () => (actor ? { actor } : null),
  policyContext: async (_project, who) => (granted ? { actor: { type: who.type, id: who.id }, granted } : null),
});

for (const [name, origin, options] of [
  ["devAuth", DEV, {}],
  ["Enid Auth", PROD, {}],
  ["a host's sign-in that knows no outside agent", DEV, { auth: host(null) }],
  ["a host's sign-in that grants every caller everything", DEV, { auth: host(["graph.read", "data.read", "leads.read", "data.write"]) }],
] as const)
  await test(`T-25: with ${name}, what is listed for anyone is what anyone may call`, async () => {
    const s = await site(origin, options);
    assert.deepEqual((await s.card()).sort(), OPEN, "the agent card");
    assert.deepEqual((await s.tools()).sort(), OPEN, "the public MCP list");
    for (const listed of OPEN) {
      const id = listed.replace("action.", "");
      ran.length = 0;
      const http = await s.call(id);
      assert.equal(http.status, 200, `${id} over HTTP`);
      assert.deepEqual(await http.json(), { output: { open: "9-5" } });
      const mcp = await s.tool(id);
      assert.ok(mcp.result && !mcp.result.isError, `${id} over MCP: ${JSON.stringify(mcp)}`);
      const told = { id, actor: { type: "external-agent", id: "anonymous", tier: "anonymous" }, tainted: true, sites: false };
      assert.deepEqual(ran, [told, told], "as anyone, with untrusted input, and nothing to ask connected sites with");
    }
    ran.length = 0;
    for (const id of ["site.notes", "site.partner", "site.linked"]) {
      assert.equal((await s.call(id)).status, 401, `${id} over HTTP`);
      assert.equal((await s.tool(id)).error?.code, -32602, `${id} over MCP`);
    }
    assert.deepEqual(ran, [], "nothing else ran");
  });

await test("a customer who signed in may call what anyone may, as anyone, and nothing more", async () => {
  const s = await site(DEV, { auth: host([], { type: "visitor", id: "v1" }) });
  ran.length = 0;
  assert.equal((await s.call("site.hours")).status, 200);
  assert.deepEqual(
    ran.map((r) => r.actor.id),
    ["anonymous"],
  );
  assert.equal((await s.call("site.notes")).status, 403);
  assert.equal(ran.length, 1);
});

await test("a sign-in that does not hold is refused, never taken for anyone", async () => {
  const s = await site(DEV);
  assert.equal((await s.call("site.hours", { authorization: "Bearer nope" })).status, 401);
});

await test("the app does not start with an action open to anyone that writes, is about people, or does not say", async () => {
  for (const [bad, why] of [
    [action("a.x", "anonymous", "graph.read"), /must say what data it handles/],
    [action("a.x", "anonymous", "graph.read", ["public", "personal"]), /handles personal data/],
    [action("a.x", "anonymous", "leads.read", ["personal"]), /may only read/],
    [action("a.x", "anonymous", "data.write", ["public"]), /may only read: require "graph\.read" or "data\.read", not "data\.write"/],
    [action("a.x", "anonymous", "records.create", ["business"]), /or a form to take in details/],
  ] as const)
    await assert.rejects(site(DEV, { conventions: conventions([bad]) }), why);
});

await test("T-24: 60 calls a minute per address, HTTP and MCP together, with the front door on or off; signed-in staff are not counted", async () => {
  for (const frontDoor of [true, false]) {
    const s = await site(DEV, { frontDoor, clientAddress: (r) => r.headers.get("x-forwarded-for") ?? "none" });
    for (let i = 0; i < 30; i++) {
      assert.equal((await s.call("site.hours")).status, 200);
      assert.equal((await s.rpc("tools/list")).status, 200);
    }
    ran.length = 0;
    const over = await s.call("site.hours");
    assert.equal(over.status, 429);
    assert.ok(Number(over.headers.get("retry-after")) >= 1);
    assert.equal((await s.rpc("tools/list")).status, 429);
    assert.deepEqual(ran, [], "a limited call does not run");
    assert.equal((await s.call("site.hours", { "x-forwarded-for": "203.0.113.2" })).status, 200, "another address goes on");
    const csrf = "c".repeat(43);
    const staff = await s.call("site.hours", {
      cookie: `enid_dev_user=owner; __Host-enid-csrf=${csrf}`,
      "x-enid-csrf": csrf,
      origin: DEV,
      "sec-fetch-site": "same-origin",
    });
    assert.equal(staff.status, 200, `a person who signed in is not limited with strangers: ${await staff.text()}`);
    assert.deepEqual(
      ran.map((r) => r.actor.id),
      ["anonymous", "owner"],
    );
  }
});

console.log(`\n${passed} tests passed`);
