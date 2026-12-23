/**
 * An outside agent changes a site it has never seen, with nothing but the endpoint's address and
 * its token (docs/proposals/2026-12-21-rattle.md R1-1's acceptance test), and only a person makes it
 * live (R1-2, T-63). Over HTTP, as any MCP client does it: Claude, ChatGPT, Cursor.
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
const CSRF = "c".repeat(43);
const store = await devStore();
const app = createEnidApp({
  projectId: P,
  storage: store,
  inline: false,
  initialGraph: () => starterGraph({ demo: true }),
  embeds: STARTER_EMBEDS,
});
await app.ready;

const at = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });
const person = (who: string) => ({
  cookie: `enid_dev_user=${who}; __Host-enid-csrf=${CSRF}; __Host-enid-approvals=${CSRF}`,
  origin: ORIGIN,
});
const post = (path: string, headers: Record<string, string>, body: unknown) =>
  app.POST(
    new Request(`${ORIGIN}/_enid/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    at(path),
  );
const mint = (body: unknown, who = "owner") =>
  post("api/tokens", { ...person(who), "x-enid-csrf": CSRF, "sec-fetch-site": "same-origin" }, body);

const made = await mint({ scopes: ["graph.read", "pages.write", "data.write", "components.write"], label: "Claude", agent: "claude" });
assert.equal(made.status, 201, await made.clone().text());
const { token } = (await made.json()) as { token: string };
const bearer = { authorization: `Bearer ${token}` };

let n = 0;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON-RPC results
async function rpc(method: string, params: Record<string, unknown> = {}): Promise<any> {
  const r = await post(
    "mcp",
    { ...bearer, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    { jsonrpc: "2.0", id: ++n, method, params },
  );
  const body = (await r.json()) as { result?: unknown; error?: unknown };
  assert.ok(body.result, JSON.stringify(body));
  return body.result;
}
const tool = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await rpc("tools/call", { name, arguments: args });
  assert.ok(!r.isError, JSON.stringify(r.content));
  return r.structuredContent;
};
const live = () => store.getPublishedVersion(P, "production");
let proposed = { id: "", approvalUrl: "" };

await test("it is told how to work, and is not offered what only a person does", async () => {
  const hello = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "any", version: "1" } });
  assert.match(hello.instructions, /enid\.pages.*enid\.propose/);
  assert.match(hello.instructions, /every change waits for a signed-in person/);
  const names = (await rpc("tools/list")).tools.map((t: { name: string }) => t.name);
  for (const want of [
    "enid.pages",
    "enid.node",
    "enid.nodes",
    "enid.components",
    "enid.node_types",
    "enid.changes",
    "enid.change",
    "enid.propose",
    "enid.preview",
  ])
    assert.ok(names.includes(want), want);
  for (const never of ["enid.publish", "enid.rollback", "enid.freeze"]) assert.ok(!names.includes(never), never);
});

await test("with only the endpoint, it adds a section to a page it has never seen", async () => {
  // Everything it sends comes from what the tools said.
  const { pages } = await tool("enid.pages");
  const home = pages.find((p: { paths: string[] }) => p.paths.includes("/"));
  const { node, version } = await tool("enid.node", { id: home.id });
  const main = node.data.slots.main as { id: string; component: string }[];
  const { components } = await tool("enid.components");
  const ref = (id: string) => components.find((c: { component: string }) => c.component.startsWith(`${id}@`)).component as string;
  const text = await tool("enid.components", { component: ref("text") });
  assert.ok(text.props.properties.text && text.props.properties.as.enum.includes("h2"), JSON.stringify(text.props));
  const before = await live();
  const r = await tool("enid.propose", {
    intent: "Say on the home page that we work weekends.",
    base: version,
    ops: [
      {
        op: "addInstance",
        nodeId: home.id,
        parentId: null,
        slot: "main",
        index: main.length,
        instance: {
          id: "weekends",
          component: ref("box"),
          props: { as: "section" },
          slots: { children: [{ id: "weekends-title", component: ref("text"), props: { text: "We work weekends", as: "h2" } }] },
        },
      },
    ],
  });
  assert.equal(r.status, "awaiting_approval", JSON.stringify(r));
  assert.match(r.approvalUrl, /^http:\/\/localhost:\d+\/_enid\/approvals\//);
  assert.match(r.previewUrl, /^http:\/\/localhost:\d+\/_enid\/preview\?version=.+&path=%2F$/);
  proposed = r;
  assert.equal(await live(), before, "nothing is live yet");
  const preview = await tool("enid.preview", { changeSet: r.id });
  assert.match(preview.previewUrl, /^http:\/\/localhost:\d+\/_enid\/preview\?version=/);
  assert.equal(await live(), before);
});

await test("it cannot make the change live, over MCP or the API", async () => {
  const before = await live();
  const said = await post(
    "mcp",
    { ...bearer, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    {
      jsonrpc: "2.0",
      id: ++n,
      method: "tools/call",
      params: { name: "enid.publish", arguments: { changeSet: proposed.id } },
    },
  );
  assert.ok(((await said.json()) as { error?: unknown }).error, "no such tool for an agent");
  for (const verb of ["approve", "publish", "reject"]) {
    const r = await post(`api/change-sets/${proposed.id}/${verb}`, bearer, verb === "reject" ? { reason: "no", kind: "wrong" } : {});
    assert.equal(r.status, 403, `${verb}: ${await r.clone().text()}`);
  }
  for (const [path, body] of [
    ["api/tokens", { scopes: ["graph.read"] }],
    ["api/freeze", {}],
    ["api/rollback", { version: before }],
  ] as const) {
    const r = await post(path, bearer, body);
    assert.ok(r.status === 403 || r.status === 400, `${path}: ${r.status} ${await r.clone().text()}`);
  }
  assert.equal((await store.getChangeSet(P, proposed.id))?.status, "awaiting_approval");
  assert.equal(await live(), before);
});

await test("the approvals page names the agent and who connected it, and the person publishes it", async () => {
  const page = await app.GET(
    new Request(`${ORIGIN}/_enid/approvals/${proposed.id}`, { headers: person("owner") }),
    at(`approvals/${proposed.id}`),
  );
  const said = (await page.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(said, /proposed by claude ?, an agent connected by owner/);
  assert.match(said, /Only a person may approve it/);
  assert.ok(!said.includes("with an operator token"));
  const r = await app.POST(
    new Request(`${ORIGIN}/_enid/approvals/${proposed.id}/approve-and-publish`, {
      method: "POST",
      headers: { ...person("owner"), "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: CSRF }).toString(),
    }),
    at(`approvals/${proposed.id}/approve-and-publish`),
  );
  assert.equal(r.headers.get("location"), "/_enid/approvals?done=published", await r.clone().text());
  assert.equal((await tool("enid.change", { changeSet: proposed.id })).status, "published");
  assert.match(JSON.stringify(await store.readNode(P, (await live()) as string, "home")), /We work weekends/);
});

await test("the agent's token cannot be minted with a person's powers", async () => {
  const r = await mint({ scopes: ["graph.read", "publish"], agent: "claude" });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /a person publishes/);
});

console.log(`\n${passed} tests passed`);
process.exit(0);
