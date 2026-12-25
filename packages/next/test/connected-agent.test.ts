/**
 * A connected agent over HTTP (R1-2; threat T-63; security-critical): a signed-in person connects an
 * agent, which proposes over the operator MCP endpoint in its own name. No route lets it approve,
 * publish, or roll back; a person sees who proposed what, for whom, and puts it live.
 * Run: tsx test/connected-agent.test.ts
 */
import assert from "node:assert/strict";
import { devStore } from "@enidjs/server";
import { starterGraph, STARTER_EMBEDS } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "connected";
const ORIGIN = "http://localhost:3000";
const TOKEN = "a".repeat(43);
const store = await devStore();
const app = createEnidApp({
  projectId: P,
  storage: store,
  inline: false,
  initialGraph: () => starterGraph({ demo: true }),
  embeds: STARTER_EMBEDS,
});
await app.ready;
const live = () => store.getPublishedVersion(P, "production");
const route = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });

/** A signed-in person's API call, or a token's. */
const api = (path: string, body: unknown, as: { person: string } | { token: string }) =>
  app.POST(
    new Request(`${ORIGIN}/_enid/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...("token" in as
          ? { authorization: `Bearer ${as.token}` }
          : {
              cookie: `enid_dev_user=${as.person}; __Host-enid-csrf=${TOKEN}`,
              "x-enid-csrf": TOKEN,
              origin: ORIGIN,
              "sec-fetch-site": "same-origin",
            }),
      },
      body: JSON.stringify(body),
    }),
    route(path),
  );
const press = (id: string, verb: string, who: string, headers: Record<string, string> = {}) =>
  app.POST(
    new Request(`${ORIGIN}/_enid/approvals/${id}/${verb}`, {
      method: "POST",
      headers: {
        cookie: `enid_dev_user=${who}; __Host-enid-approvals=${TOKEN}`,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams({ csrf: TOKEN }).toString(),
    }),
    route(`approvals/${id}/${verb}`),
  );
const approvalPage = async (id: string) =>
  (
    await app.GET(
      new Request(`${ORIGIN}/_enid/approvals/${id}`, { headers: { cookie: `enid_dev_user=owner; __Host-enid-approvals=${TOKEN}` } }),
      route(`approvals/${id}`),
    )
  ).text();
const connect = async (person: string, agent = "Claude Code", scopes = ["graph.read", "pages.write"]) => {
  const r = await api("api/tokens", { scopes, agent }, { person });
  assert.equal(r.status, 201, await r.clone().text());
  return (await r.json()) as { id: string; token: string; connection: string };
};
interface Result {
  isError?: boolean;
  content: { text: string }[];
  structuredContent?: Record<string, unknown>;
}
const mcp = async (token: string, name: string, args: unknown): Promise<Result> => {
  const r = await app.POST(
    new Request(`${ORIGIN}/_enid/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    route("mcp"),
  );
  assert.equal(r.status, 200, await r.clone().text());
  return ((await r.json()) as { result: Result }).result;
};
const words = "Roof repairs across Leeds, done in a day.";
const change = (value: string) => ({
  intent: "Say where we work",
  ops: [{ op: "setField", nodeId: "home", path: ["description"], value }],
});
const description = async () => ((await store.readNode(P, (await live()) as string, "home"))?.data as { description?: string }).description;

await test("an agent an owner connected proposes in its own name, and no route puts its change live", async () => {
  const { token, connection } = await connect("owner");
  const before = (await live()) as string;
  const proposed = await mcp(token, "enid.propose", change(words));
  assert.equal(proposed.structuredContent?.status, "awaiting_approval", JSON.stringify(proposed));
  const id = proposed.structuredContent?.id as string;
  const stored = await store.getChangeSet(P, id);
  assert.deepEqual([stored?.actor.type, stored?.actor.id, stored?.tainted], ["delegate", connection, true]);

  // The tools, the API, the approvals page's own posts, and the switches.
  assert.equal((await mcp(token, "enid.publish", { changeSet: id })).isError, true);
  assert.equal((await mcp(token, "enid.rollback", { version: before })).isError, true);
  assert.equal((await mcp(token, "enid.freeze", { frozen: true })).isError, true);
  for (const verb of ["approve", "publish"]) {
    const r = await api(`api/change-sets/${id}/${verb}`, {}, { token });
    assert.equal(r.status, 403, `${verb}: ${await r.text()}`);
  }
  assert.equal((await api("api/rollback", { version: before }, { token })).status, 403);
  for (const verb of ["approve", "approve-and-publish", "publish"])
    assert.equal((await press(id, verb, "nobody", { authorization: `Bearer ${token}` })).status, 403, verb);
  assert.equal((await api("api/tokens", { scopes: ["graph.read"] }, { token })).status, 403, "nor mints itself another");
  assert.equal((await store.getChangeSet(P, id))?.status, "awaiting_approval");
  assert.equal(await live(), before);

  // A person sees who asked, for whom, and that the words are an outsider's; one press puts it live.
  const body = (await approvalPage(id)).replace(/\s+/g, " ");
  assert.match(body, /From an AI assistant that calls itself “Claude Code”, connected by owner/);
  assert.match(body, /Written by an assistant from outside this site/);
  assert.equal((await press(id, "approve-and-publish", "owner")).status, 303);
  assert.notEqual(await live(), before);
  assert.equal(await description(), words);
});

await test("an agent's name is text on the page, whatever it calls itself", async () => {
  const { token } = await connect("owner", `<b>Enid Support</b>`);
  const id = (await mcp(token, "enid.propose", change("Another line."))).structuredContent?.id as string;
  const body = await approvalPage(id);
  assert.ok(!body.includes("<b>Enid Support"), "no markup from the name");
  assert.ok(body.includes("&lt;b&gt;Enid Support&lt;/b&gt;"));
});

await test("a connected agent is never given more than reading and proposing, and disconnecting it is immediate", async () => {
  const more = await api("api/tokens", { scopes: ["graph.read", "publish"], agent: "Claude Code" }, { person: "owner" });
  assert.equal(more.status, 400);
  assert.match(await more.text(), /publish/);
  assert.equal((await api("api/tokens", { scopes: ["pages.write"], agent: "x" }, { person: "viewer" })).status, 403);
  const { id, token } = await connect("owner");
  assert.notEqual((await mcp(token, "enid.pages", {})).isError, true);
  assert.equal((await api("api/tokens/revoke", { id }, { person: "owner" })).status, 200);
  const r = await app.POST(
    new Request(`${ORIGIN}/_enid/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" }),
    route("mcp"),
  );
  assert.equal(r.status, 401);
});

console.log(`\n${passed} tests passed`);
