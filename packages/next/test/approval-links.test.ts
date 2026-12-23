/**
 * The two links a proposal answers with (R1-4; decision D10; threat T-63; security-critical): where a
 * signed-in person approves the change, and where they see the site with it applied. No token of any
 * kind approves, and neither link works for one.
 * Run: tsx test/approval-links.test.ts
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

const P = "links";
const ORIGIN = "http://localhost:3000";
const SITE = `http://localhost:${process.env.PORT ?? "3000"}`;
const CSRF = "a".repeat(43);
const ROLES = { olive: "owner", ed: "editor", vera: "viewer" } as const;
/** Who has signed in recently. */
const fresh = new Set<string>();
const store = await devStore();
const app = createEnidApp({
  projectId: P,
  storage: store,
  inline: false,
  initialGraph: () => starterGraph({ demo: true }),
  embeds: STARTER_EMBEDS,
  auth: {
    authenticate: async (r) => {
      const who = /(?:^|; )me=(\w+)/.exec(r.headers.get("cookie") ?? "")?.[1] as keyof typeof ROLES | undefined;
      return who && ROLES[who] ? { actor: { type: "user", id: who, role: ROLES[who] } } : null;
    },
    stepUpUrl: (r) => {
      const u = new URL((r as Request).url);
      return `/sign-in?next=${encodeURIComponent(u.pathname + u.search)}`;
    },
    policyContext: async (_p, a) => {
      const role = ROLES[a.id as keyof typeof ROLES];
      if (a.type !== "user" || !role) return null;
      const reads = ["graph.read"] as const;
      const writes = ["graph.read", "pages.write", "data.write", "publish"] as const;
      return { actor: { type: "user", id: a.id, role }, granted: role === "viewer" ? [...reads] : [...writes], stepUp: fresh.has(a.id) };
    },
  },
});
await app.ready;
const live = async () => (await store.getPublishedVersion(P, "production")) as string;
const route = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });

type Caller = { person: string } | { token: string };
const api = (path: string, body: unknown, as: Caller) =>
  app.POST(
    new Request(`${ORIGIN}/_enid/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...("token" in as
          ? { authorization: `Bearer ${as.token}` }
          : { cookie: `me=${as.person}; __Host-enid-csrf=${CSRF}`, "x-enid-csrf": CSRF, origin: ORIGIN, "sec-fetch-site": "same-origin" }),
      },
      body: JSON.stringify(body),
    }),
    route(path),
  );
/** Opens a link as a chat app's tap does: a plain GET, from another site. */
const open = (path: string, headers: Record<string, string> = {}) => {
  const url = new URL(path, ORIGIN);
  const request = new Request(url, { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", ...headers } });
  return app.GET(request, route(url.pathname.slice("/_enid/".length)));
};
const as = (who: string) => ({ cookie: `me=${who}` });
const mint = async (person: string, input: object) => {
  const r = await api("api/tokens", input, { person });
  assert.equal(r.status, 201, await r.clone().text());
  return ((await r.json()) as { token: string }).token;
};
const versions = async () => (await store.listVersions(P, 200)).length;

interface Proposed {
  id: string;
  status: string;
  approvalUrl?: string;
  previewUrl?: string;
}
const propose = async (ops: unknown[], by: Caller): Promise<Proposed> => {
  const r = await api("api/change-sets", { intent: "A change", ops }, by);
  assert.equal(r.status, 201, await r.clone().text());
  return (await r.json()) as Proposed;
};
const guide = (value: string) => [{ op: "setProp", nodeId: "guide", instanceId: "guide-h", prop: "text", value }];
const calculator = [{ op: "setField", nodeId: "tool:water-heater", path: ["title"], value: "What a new heater costs" }];
const agent = await mint("olive", { scopes: ["graph.read", "pages.write", "data.write"], agent: "Claude Code" });

await test("a proposal answers with both links, absolute, over the API and over MCP", async () => {
  const viaApi = await propose(guide("Over the API"), { token: agent });
  assert.deepEqual(
    [viaApi.status, viaApi.approvalUrl, viaApi.previewUrl],
    ["awaiting_approval", `${SITE}/_enid/approvals/${viaApi.id}`, `${SITE}/_enid/approvals/${viaApi.id}/preview`],
  );
  const mcp = async (name: string, args: unknown) => {
    const r = await app.POST(
      new Request(`${ORIGIN}/_enid/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
          // The address is the site's own, never the one a request names.
          host: "evil.example",
          "x-forwarded-host": "evil.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      route("mcp"),
    );
    return ((await r.json()) as { result: { structuredContent: Record<string, unknown> } }).result.structuredContent;
  };
  const viaMcp = await mcp("enid.propose", { intent: "Over MCP", ops: guide("Over MCP") });
  assert.equal(viaMcp.approvalUrl, `${SITE}/_enid/approvals/${String(viaMcp.id)}`);
  assert.equal(viaMcp.previewUrl, `${SITE}/_enid/approvals/${String(viaMcp.id)}/preview`);
  const previewed = await mcp("enid.preview", { changeSet: viaMcp.id });
  assert.equal(previewed.previewUrl, viaMcp.previewUrl);
  assert.match(String(previewed.path), /&path=%2Fguides%2Fchoosing-a-water-heater$/, "at the page it changes");
});

await test("the preview link opens the page the change touches, makes one version however often it is opened, and publishes nothing", async () => {
  const { id, previewUrl } = await propose(guide("Seen first"), { token: agent });
  const [before, count] = [await live(), await versions()];
  const first = await open(previewUrl as string, as("ed"));
  assert.equal(first.status, 303, await first.clone().text());
  const to = new URL(first.headers.get("location") as string, ORIGIN);
  assert.deepEqual([to.pathname, to.searchParams.get("path")], ["/_enid/preview", "/guides/choosing-a-water-heater"]);
  const again = await open(previewUrl as string, as("olive"));
  assert.equal(again.headers.get("location"), first.headers.get("location"), "the same version");
  assert.equal(await versions(), count + 1);
  assert.equal(await live(), before);
  assert.equal((await store.getChangeSet(P, id))?.status, "awaiting_approval");
  const opened = store.audit.filter((e) => e.action === "change.preview" && e.changeSetId === id);
  assert.deepEqual(opened.map((e) => e.actor.id), ["ed", "olive"], "each opening is in the audit log"); // prettier-ignore
});

await test("the preview link is for a signed-in person who may preview: anyone else gets no version", async () => {
  const { id } = await propose(guide("Not for all"), { token: agent });
  const path = `/_enid/approvals/${id}/preview`;
  const count = await versions();
  const out = await open(path);
  assert.deepEqual([out.status, out.headers.get("location")], [303, `/sign-in?next=${encodeURIComponent(path)}`], "sign in, and back");
  for (const token of [agent, await mint("olive", { scopes: ["graph.read", "pages.write", "publish"] })])
    assert.equal((await open(path, { authorization: `Bearer ${token}` })).status, 403, "never a token");
  assert.equal((await open(path, { ...as("olive"), authorization: "Bearer x" })).status, 403);
  assert.equal((await open(path, as("vera"))).status, 403, "a viewer");
  assert.equal((await open("/_enid/approvals/nothing-here/preview", as("olive"))).status, 404);
  assert.equal(await versions(), count);
  await store.transitionChangeSet(P, id, ["awaiting_approval"], "rejected", {});
  const closed = await open(path, as("olive"));
  assert.deepEqual([closed.status, /is rejected; only an open change set/.test(await closed.text())], [409, true]);
});

await test("a change that needs a recent sign-in sends the person to it once, and back to the preview", async () => {
  const { id } = await propose(calculator, { token: agent });
  const path = `/_enid/approvals/${id}/preview`;
  const count = await versions();
  const sent = await open(path, as("olive"));
  assert.deepEqual([sent.status, sent.headers.get("location")], [303, `/sign-in?next=${encodeURIComponent(`${path}?again=1`)}`]);
  assert.equal((await open(`${path}?again=1`, as("olive"))).status, 403, "a sign-in that was not recent enough does not loop");
  assert.equal(await versions(), count, "no version before it");
  fresh.add("olive");
  assert.match((await open(`${path}?again=1`, as("olive"))).headers.get("location") ?? "", /^\/_enid\/preview\?version=/);
  fresh.clear();
});

await test("no kind of token approves: each is refused with the link, and the change still waits (D10)", async () => {
  // A connected agent meets an earlier rule: a change from outside the site is never an agent's to approve.
  const tokens: Record<string, [token: string, reason: string]> = {
    "an owner's token with every scope": [
      await mint("olive", { scopes: ["graph.read", "pages.write", "data.write", "publish"] }),
      "approval_needs_sign_in",
    ],
    "an editor's token": [await mint("ed", { scopes: ["graph.read", "pages.write", "publish"] }), "approval_needs_sign_in"],
    "a connected agent's token": [agent, "tainted_change_set"],
  };
  for (const [who, [token, reason]] of Object.entries(tokens)) {
    const { id, approvalUrl } = await propose(guide(`For ${who}`), { token: agent });
    const r = await api(`api/change-sets/${id}/approve`, {}, { token });
    const body = (await r.json()) as { reason: string; approvalUrl?: string };
    assert.deepEqual([r.status, body.reason, body.approvalUrl], [403, reason, approvalUrl], who);
    assert.equal((await store.getChangeSet(P, id))?.status, "awaiting_approval", who);
    // The same call from a signed-in person goes through.
    const person = await api(`api/change-sets/${id}/approve`, {}, { person: "ed" });
    assert.deepEqual([person.status, await person.json()], [200, { status: "approved" }]);
  }
});

console.log(`\n${passed} tests passed`);
