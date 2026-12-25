/**
 * Connected agents (R1-2; threat T-63): an outside agent is its own actor, acting for one person;
 * everything it proposes waits for a person, and every audit entry says who it acted for.
 * Run: tsx test/connected-agents.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  CAPABILITIES,
  CONNECTION_CAPABILITIES,
  createRegistry,
  defineComponent,
  type ActorRef,
  type Classification,
  type Operation,
  type Role,
} from "@enidjs/core";
import {
  changeSetService,
  freezeService,
  graphService,
  mcpServer,
  operatorTools,
  PolicyDeniedError,
  TokenError,
  tokenScoped,
  tokenService,
  uploadService,
  versionService,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const SITE = "https://site.example";
const registry = createRegistry([defineComponent({ id: "core.box", version: 1, props: z.object({}), render: () => null })]);
const denied = (reason?: string) => (e: Error) => e instanceof PolicyDeniedError && (reason === undefined || e.reason === reason);
const tokenError = (code: string) => (e: Error) => e instanceof TokenError && e.code === code;
const page = (id: string): Operation[] => [{ op: "createNode", nodeId: id, type: "page", data: { title: id } }];

function world() {
  const store = new MemoryStore();
  const dir = new Directory();
  const person = (id: string, role: Role) => dir.add({ type: "user", id }, { role, granted: [...CAPABILITIES], stepUp: true });
  const owner = person("owner", "owner");
  const editor = person("editor", "editor");
  const viewer = person("viewer", "viewer");
  store.bootstrap(P);
  const policy = tokenScoped(dir, store);
  const audit = (e: Parameters<typeof store.appendAudit>[0]) => store.appendAudit(e);
  const tokens = tokenService({ tokens: store, policy, control: store, audience: SITE, audit });
  const versions = versionService({ storage: store, history: store, policy, registry });
  const freeze = freezeService({ control: store, policy, audit });
  const changes = changeSetService({ storage: store, changeSets: store, control: store, policy, registry, blobs: store });
  const graph = graphService({ storage: store, policy, control: store });
  const connect = async (by: ActorRef, scopes: string[] = ["graph.read", "pages.write"], agent = "Claude Code") => {
    const { token, info } = await tokens.mint(P, by, { scopes, agent });
    const v = await tokens.verify(P, token);
    assert.ok(v.ok && v.connection);
    return { ref: v.principal, connection: v.connection, info, token };
  };
  return { store, dir, owner, editor, viewer, policy, tokens, versions, freeze, changes, graph, connect };
}

const CONTENT: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

await test("a connected agent is its own actor, never the person who connected it", async () => {
  const w = world();
  const a = await w.connect(w.owner);
  assert.equal(a.ref.type, "delegate");
  assert.equal(a.ref.id, a.connection.id);
  assert.deepEqual([a.connection.name, a.connection.person], ["Claude Code", { type: "user", id: "owner" }]);
  const ctx = await w.policy.policyContext(P, a.ref, CONTENT);
  assert.deepEqual(ctx?.actor, { type: "delegate", id: a.connection.id, for: { type: "user", id: "owner", role: "owner" } });
  assert.deepEqual([ctx?.granted, ctx?.stepUp], [["graph.read", "pages.write"], false], "the person's step-up is not the agent's");
  // Its token, presented as the person, is nobody; so is the agent without its token, or with another's.
  assert.equal(await w.policy.policyContext(P, { type: "user", id: "owner", token: a.info.id }, CONTENT), null);
  assert.equal(await w.policy.policyContext(P, { type: "delegate", id: a.connection.id }, CONTENT), null);
  const other = await w.connect(w.owner);
  assert.equal(await w.policy.policyContext(P, { type: "delegate", id: a.connection.id, token: other.info.id }, CONTENT), null);
  const plain = await w.tokens.mint(P, w.owner, { scopes: ["graph.read"] });
  assert.equal(await w.policy.policyContext(P, { type: "delegate", id: a.connection.id, token: plain.info.id }, CONTENT), null);
});

await test("a person signed out everywhere while they add an agent adds none, wherever the two meet; afterwards they can", async () => {
  for (const step of ["signInEnds", "createConnection"] as const) {
    const w = world();
    const kept = w.store[step].bind(w.store) as (...a: unknown[]) => Promise<unknown>;
    Object.assign(w.store, {
      [step]: async (...a: unknown[]) => {
        const before = step === "signInEnds" ? await kept(...a) : undefined;
        await w.store.endAgentsOf(P, "owner");
        return step === "signInEnds" ? before : kept(...a);
      },
    });
    await assert.rejects(w.connect(w.owner), tokenError("token.signed_out"));
    assert.equal(w.store.connections.size, 0, step);
    assert.equal(w.store.audit.at(-1)?.reason, "signed_out_everywhere");
    Object.assign(w.store, { [step]: kept });
    await w.connect(w.owner);
    assert.equal((await w.store.listConnections(P, "owner")).length, 1);
  }
});

await test("nothing it proposes goes live without a person, even for an owner who could publish it alone", async () => {
  const w = world();
  const a = await w.connect(w.owner);
  const before = await w.store.getPublishedVersion(P, "production");
  const cs = await w.changes.propose({ projectId: P, intent: "Add a page", ops: page("about") }, a.ref);
  assert.equal(cs.status, "awaiting_approval");
  const stored = await w.store.getChangeSet(P, cs.id);
  assert.deepEqual([stored?.actor.type, stored?.actor.id, stored?.tainted], ["delegate", a.connection.id, true]);
  await assert.rejects(w.changes.approve(P, cs.id, a.ref), denied());
  await assert.rejects(w.changes.publishAs(P, cs.id, "production", a.ref));
  // Nor by another agent of the same person.
  const b = await w.connect(w.owner, ["graph.read", "pages.write"], "Another agent");
  await assert.rejects(w.changes.approve(P, cs.id, b.ref), denied());
  assert.equal((await w.store.getChangeSet(P, cs.id))?.status, "awaiting_approval");
  assert.equal(await w.store.getPublishedVersion(P, "production"), before, "nothing went live");
  // A person approves it, and then it does not publish itself either.
  await w.changes.approve(P, cs.id, w.owner);
  await assert.rejects(w.changes.publishAs(P, cs.id, "production", a.ref));
  assert.equal(await w.store.getPublishedVersion(P, "production"), before);
  await w.changes.publishAs(P, cs.id, "production", w.owner);
  assert.notEqual(await w.store.getPublishedVersion(P, "production"), before);
  await assert.rejects(w.versions.rollback(P, "production", before as string, a.ref), denied());
  await assert.rejects(w.freeze.set(P, true, a.ref), denied());
});

await test("it stores no file: nothing about an upload would wait for a person; its person may upload", async () => {
  const w = world();
  const a = await w.connect(w.owner);
  const seen: string[] = [];
  const uploads = uploadService({
    blobs: w.store,
    policy: w.policy,
    control: w.store,
    audit: async (e) => void seen.push(`${e.actor.type} ${e.action} ${e.decision}`),
  });
  const png = Uint8Array.from(
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
  );
  await assert.rejects(uploads.upload(P, a.ref, png), denied("upload_needs_person"));
  const mine = await uploads.upload(P, w.owner, png);
  assert.deepEqual(seen, ["delegate asset.upload deny", "user asset.upload allow"]);
  // What a person uploaded, an agent may put on a page, and that waits like everything else.
  const cs = await w.changes.propose({ projectId: P, intent: "Use the picture", ops: [mine.asset as Operation] }, a.ref);
  assert.equal(cs.status, "awaiting_approval");
});

await test("it previews no change its person could not preview without a recent sign-in", async () => {
  const w = world();
  const a = await w.connect(w.owner, ["graph.read", "pages.write", "data.write"]);
  const collection: Operation = {
    op: "createNode",
    nodeId: "leads",
    type: "collection",
    data: { name: "leads", fields: { name: { type: "text", label: "Name" } } },
  };
  const big = await w.changes.propose({ projectId: P, intent: "Keep leads", ops: [collection] }, a.ref);
  assert.deepEqual([big.status, big.reason], ["awaiting_approval", "step_up_to_publish"]);
  await assert.rejects(w.changes.preview(P, big.id, a.ref), denied("step_up_required"));
  const small = await w.changes.propose({ projectId: P, intent: "Add a page", ops: page("about") }, a.ref);
  assert.ok((await w.changes.preview(P, small.id, a.ref)).version);
});

await test("an agent's token has a form that a release from before connections refuses", async () => {
  const w = world();
  const { token, info } = await w.connect(w.owner);
  assert.doesNotMatch(token, /^enid_[A-Za-z0-9_-]{43}$/);
  assert.match(token, /^enid_agent_[A-Za-z0-9_-]{43}$/);
  assert.ok(info.connection);
  // A row that names a connection under an ordinary token's form is nobody's.
  const presented = "enid_" + "B".repeat(43);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(presented));
  await w.store.createToken({
    projectId: P,
    actor: { type: "user", id: "owner" },
    scopes: ["graph.read"],
    audience: info.audience,
    label: "",
    ttlSeconds: 60,
    hash: Buffer.from(digest).toString("hex"),
    connection: info.connection,
  });
  const v = await w.tokens.verify(P, presented);
  assert.ok(!v.ok && /not recognized/.test(v.description));
});

await test("over MCP: every platform tool that would change what is live is refused to it", async () => {
  const w = world();
  const a = await w.connect(w.owner);
  const tools = operatorTools({
    projectId: P,
    env: "production",
    versions: w.versions,
    freeze: w.freeze,
    changeSets: w.changes,
    graph: w.graph,
    registry,
  });
  const mcp = mcpServer({ name: "t", version: "1", cacheScope: "private", tools });
  const call = async (name: string, args: unknown) => {
    const res = await mcp.handle(
      new Request("https://site.example/_enid/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      a.ref,
    );
    const body = (await res.json()) as { result: { isError?: boolean; structuredContent?: Record<string, unknown> } };
    return { failed: body.result.isError === true, out: body.result.structuredContent ?? {} };
  };
  const live = await w.store.getPublishedVersion(P, "production");
  assert.equal((await call("enid.pages", {})).failed, false, "it reads");
  const proposed = await call("enid.propose", { intent: "Add a page", ops: page("about") });
  assert.deepEqual([proposed.failed, proposed.out.status], [false, "awaiting_approval"]);
  const id = proposed.out.id as string;
  for (const [name, args] of [
    ["enid.publish", { changeSet: id }],
    ["enid.rollback", { version: live }],
    ["enid.freeze", { frozen: true }],
  ] as const) {
    assert.ok(
      tools.some((t) => t.name === name),
      name,
    );
    assert.equal((await call(name, args)).failed, true, name);
  }
  assert.equal(await w.store.getPublishedVersion(P, "production"), live);
  assert.equal(await w.store.isFrozen(P), false);
});

await test("every audit entry of an agent names the person it acted for, whatever the caller wrote", async () => {
  const w = world();
  const a = await w.connect(w.editor);
  await w.changes.propose({ projectId: P, intent: "Add a page", ops: page("about") }, a.ref);
  const its = w.store.audit.filter((e) => e.actor.type === "delegate");
  assert.ok(its.length > 0);
  for (const e of its) assert.deepEqual([e.actor.id, e.actor.for?.id], [a.connection.id, "editor"], e.action);
  assert.ok(w.store.audit.some((e) => e.action === "agent.connect" && e.actor.id === "editor" && e.target === a.connection.id));
  const event = { at: new Date().toISOString(), projectId: P, action: "x", decision: "deny" as const };
  await w.store.appendAudit({ ...event, actor: { type: "delegate", id: a.connection.id, for: { type: "user", id: "owner" } } });
  assert.equal(w.store.audit.at(-1)?.actor.for?.id, "editor", "the connection says who, not the caller");
  await assert.rejects(w.store.appendAudit({ ...event, actor: { type: "delegate", id: "nobody" } }), /no agent connection/);
});

await test("it holds no more than its person does now: a viewer's agent only reads, and a lost grant or role is lost at once", async () => {
  const w = world();
  // The host grants a viewer everything here; the role still refuses the write, for the agent too.
  await assert.rejects(w.tokens.mint(P, w.viewer, { scopes: ["graph.read", "pages.write"], agent: "Claude Code" }), denied("role_viewer"));
  const a = await w.connect(w.editor);
  const propose = () => w.changes.propose({ projectId: P, intent: "Add a page", ops: page("about") }, a.ref);
  await propose();
  w.dir.add({ type: "user", id: "editor" }, { role: "viewer", granted: [...CAPABILITIES] });
  await assert.rejects(propose(), denied("role_viewer"));
  await w.graph.nodes(P, a.ref, {});
  w.dir.people.delete("user:editor");
  await assert.rejects(w.graph.nodes(P, a.ref, {}), denied("unknown_actor"));
});

await test("it cannot be given what a connected agent never holds", async () => {
  const w = world();
  for (const scope of CAPABILITIES.filter((c) => !(CONNECTION_CAPABILITIES as readonly string[]).includes(c)))
    await assert.rejects(
      w.tokens.mint(P, w.owner, { scopes: ["graph.read", scope], agent: "Claude Code" }),
      tokenError("token.agent_scope"),
      scope,
    );
  assert.equal(w.store.connections.size, 0, "nothing was connected");
  // Stored some other way, it is still not granted.
  const c = await w.store.createConnection({
    projectId: P,
    person: { type: "user", id: "owner" },
    name: "x",
    scopes: ["graph.read", "publish"],
    ttlSeconds: 600,
    ends: 0,
  });
  assert.ok(c);
  const t = await w.store.createToken({
    projectId: P,
    actor: { type: "user", id: "owner" },
    scopes: ["graph.read", "publish"],
    audience: SITE,
    label: "",
    ttlSeconds: 600,
    hash: "a".repeat(64),
    connection: c.id,
  });
  assert.deepEqual((await w.policy.policyContext(P, { type: "delegate", id: c.id, token: t.id }, CONTENT))?.granted, ["graph.read"]);
});

await test("disconnecting stops the agent at once, and it cannot mint, list, or disconnect others", async () => {
  const w = world();
  const a = await w.connect(w.owner);
  const b = await w.connect(w.owner);
  await assert.rejects(w.tokens.mint(P, a.ref, { scopes: ["graph.read"] }), tokenError("token.from_token"));
  assert.deepEqual(await w.tokens.list(P, a.ref), []);
  await assert.rejects(w.tokens.revoke(P, b.info.id, a.ref), denied());
  await assert.rejects(w.tokens.revoke(P, a.info.id, w.viewer), denied("role_viewer"));
  assert.deepEqual(await w.tokens.revoke(P, a.info.id, w.owner), { revoked: true });
  assert.ok((await w.store.getConnection(P, a.connection.id))?.revokedAt);
  assert.equal((await w.tokens.verify(P, a.token)).ok, false);
  await assert.rejects(w.graph.nodes(P, a.ref, {}), denied("unknown_actor"));
  // Ending the connection is enough: a token of it that is still live opens nothing.
  await w.store.revokeConnection(P, b.connection.id);
  const v = await w.tokens.verify(P, b.token);
  assert.ok(!v.ok && /disconnected/.test(v.description));
  await assert.rejects(w.graph.nodes(P, b.ref, {}), denied("unknown_actor"));
  await w.graph.nodes(P, w.owner, {});
});

await test("an agent's name is plain text: nothing that hides or reorders what a person reads", async () => {
  const w = world();
  for (const agent of ["", "   ", "a\nb", "a\u202eb", "a\u200bb", "\u3164", "x".repeat(81)])
    await assert.rejects(w.tokens.mint(P, w.owner, { scopes: ["graph.read"], agent }), tokenError("input.invalid"), JSON.stringify(agent));
  const a = await w.connect(w.owner, ["graph.read"], "  Zoë's agent (日本)  ");
  assert.equal(a.connection.name, "Zoë's agent (日本)");
  assert.deepEqual(await w.tokens.agent(P, w.viewer, a.connection.id), {
    name: "Zoë's agent (日本)",
    person: { type: "user", id: "owner" },
  });
  assert.equal(await w.tokens.agent(P, w.viewer, "nope"), null);
});

await test("a provider that knows nothing of tokens refuses a connected agent", async () => {
  const w = world();
  const a = await w.connect(w.owner);
  w.dir.add({ type: "delegate", id: a.connection.id }, { granted: [...CAPABILITIES] });
  const plain = graphService({ storage: w.store, policy: w.dir, control: w.store });
  await assert.rejects(plain.nodes(P, a.ref, {}), denied("unknown_actor"));
  await assert.rejects(plain.nodes(P, { type: "delegate", id: a.connection.id }, {}), denied("unknown_actor"));
});

await test("a snapshot of the dev store keeps connections", async () => {
  const w = world();
  const a = await w.connect(w.owner);
  const again = new MemoryStore();
  again.restore(w.store.snapshot());
  assert.deepEqual(await again.getConnection(P, a.connection.id), a.connection);
});

console.log(`\n${passed} tests passed`);
