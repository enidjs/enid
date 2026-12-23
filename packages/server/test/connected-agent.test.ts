/**
 * Connected agents (docs/proposals/2026-12-21-rattle.md R1-1, R1-2, R1-4; threats T-07, T-63): a
 * token made for an agent makes its caller that agent, never the person; it holds no more than the
 * person does now; it proposes and nothing else; and the person hears that its change waits.
 * Run: tsx test/connected-agent.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  CAPABILITIES,
  connectedAgentId,
  createRegistry,
  Id,
  defineComponent,
  parseConnectedAgent,
  type ActorRef,
  type Capability,
  type Operation,
} from "@enidjs/core";
import {
  changeSetService,
  freezeService,
  graphService,
  uploadService,
  operatorTools,
  PolicyDeniedError,
  TokenError,
  tokenScoped,
  tokenService,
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
const registry = createRegistry([
  defineComponent({
    id: "box",
    version: 1,
    props: z.object({ tone: z.enum(["plain", "loud"]).optional() }).strict(),
    slots: ["default"],
    render: () => null,
  }),
]);
const denied = (reason: string) => (e: Error) => e instanceof PolicyDeniedError && e.reason === reason;
const tokenError = (code: string) => (e: Error) => e instanceof TokenError && e.code === code;
const PROPOSES: Capability[] = ["graph.read", "pages.write", "data.write", "components.write"];

function world() {
  const store = new MemoryStore();
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: [...CAPABILITIES], stepUp: true });
  const editor = dir.add({ type: "user", id: "editor" }, { role: "editor", granted: ["graph.read", "pages.write", "publish"] });
  const v0 = store.bootstrap(P);
  const policy = tokenScoped(dir, store);
  const audit = (e: Parameters<typeof store.appendAudit>[0]) => store.appendAudit(e);
  const tokens = tokenService({ tokens: store, policy, control: store, audience: "https://site.example", audit });
  const versions = versionService({ storage: store, history: store, policy, registry });
  const freeze = freezeService({ control: store, policy, audit });
  const graph = graphService({ storage: store, policy, control: store });
  const notices: { kind: string; summary: string }[] = [];
  const changes = changeSetService({
    storage: store,
    changeSets: store,
    control: store,
    policy,
    registry,
    notify: async (n) => void notices.push(n),
  });
  const connect = async (by: ActorRef = owner, scopes: Capability[] = PROPOSES, agent = "claude") => {
    const t = await tokens.mint(P, by, { scopes, agent });
    const v = await tokens.verify(P, t.token);
    assert.ok(v.ok);
    return { token: t, ref: v.principal as ActorRef };
  };
  return { store, dir, owner, editor, v0, policy, tokens, versions, freeze, graph, changes, notices, connect };
}
const page = (id: string): Operation[] => [{ op: "createNode", nodeId: id, type: "page", data: { title: "Hi" } }];

await test("a connected agent's id names the agent and its person, and nothing else parses as one", async () => {
  assert.equal(connectedAgentId("claude", "owner"), "claude:owner");
  assert.deepEqual(parseConnectedAgent("claude:a:b"), { agent: "claude", user: "a:b" });
  for (const id of ["owner", ":owner", "claude:", "Claude:owner", "1x:owner", "a b:owner"]) assert.equal(parseConnectedAgent(id), null, id);
});

await test("an agent's token makes its caller that agent, not the person, and the audit log names both", async () => {
  const w = world();
  const { token, ref } = await w.connect();
  assert.deepEqual(ref, { type: "external-agent", id: "claude:owner", token: token.info.id });
  assert.equal(token.info.agent, "claude");
  assert.match(String(w.store.audit.at(-1)?.reason), /agent:claude/);
  assert.deepEqual(
    (await w.tokens.list(P, w.owner)).map((t) => t.agent),
    ["claude"],
    "its person lists and revokes it",
  );
  const r = await w.changes.propose({ projectId: P, intent: "x", ops: page("a") }, ref);
  assert.deepEqual(w.store.sets.get(r.id)?.actor, ref);
  const said = w.store.audit.at(-1);
  assert.deepEqual([said?.actor.type, said?.actor.id], ["external-agent", "claude:owner"]);
});

await test("an agent's token holds only what an outside caller may ever use", async () => {
  const w = world();
  for (const scope of ["publish", "rollback", "policy.manage", "agents.manage", "secrets.use", "modules.write", "links.manage"] as const)
    await assert.rejects(
      w.tokens.mint(P, w.owner, { scopes: ["graph.read", scope], agent: "claude" }),
      tokenError("token.agent_scope"),
      scope,
    );
  for (const agent of ["", "Claude", "a b", "-x", "a:b", "x".repeat(41), 7])
    await assert.rejects(w.tokens.mint(P, w.owner, { scopes: ["graph.read"], agent }), tokenError("input.invalid"), String(agent));
  assert.equal(w.store.tokens.size, 0, "nothing was minted");
  const long = w.dir.add({ type: "user", id: "u".repeat(125) }, { role: "owner", granted: ["graph.read"] });
  await assert.rejects(w.tokens.mint(P, long, { scopes: ["graph.read"], agent: "claude" }), tokenError("input.invalid"));
  await assert.rejects(w.tokens.mint(P, w.editor, { scopes: ["data.write"], agent: "claude" }), denied("capability_not_granted"));
  const { ref } = await w.connect();
  await assert.rejects(w.tokens.mint(P, ref, { scopes: ["graph.read"] }), TokenError, "an agent mints nothing");
});

await test("a store that drops the agent's name cannot turn its token into the person's", async () => {
  const w = world();
  const create = w.store.createToken.bind(w.store);
  w.store.createToken = async (t) => {
    const without = { ...t };
    delete without.agent;
    return create(without);
  };
  await assert.rejects(w.tokens.mint(P, w.owner, { scopes: ["graph.read"], agent: "claude" }), /did not keep the agent's name/);
  assert.ok(
    [...w.store.tokens.values()].every((t) => t.revokedAt !== null),
    "and it was revoked",
  );
  // One that answers with the name and does not store it.
  const echoes = world();
  const keep = echoes.store.createToken.bind(echoes.store);
  echoes.store.createToken = async (t) => {
    const without = { ...t };
    delete without.agent;
    return { ...(await keep(without)), ...(t.agent !== undefined ? { agent: t.agent } : {}) };
  };
  await assert.rejects(echoes.tokens.mint(P, echoes.owner, { scopes: ["graph.read"], agent: "claude" }), /did not keep the agent's name/);
  assert.ok(
    [...echoes.store.tokens.values()].every((t) => t.revokedAt !== null),
    "and it was revoked",
  );
});

await test("the dev store writes an agent's token down so that a release from before it finds nobody", async () => {
  const w = world();
  const { token } = await w.connect();
  const kept = w.store.tokens.get(token.info.id);
  assert.equal(kept?.actor.id, "external-agent claude:owner");
  assert.equal(Id.safeParse(kept?.actor.id).success, false, "no user can have that id");
  assert.equal(await w.dir.policyContext(P, { type: "user", id: kept?.actor.id ?? "" }), null);
});

await test("an agent uploads nothing: a file is stored at once, with no change for a person to approve", async () => {
  const w = world();
  const { ref } = await w.connect();
  const uploads = uploadService({ blobs: w.store, policy: w.policy, control: w.store, audit: (e) => w.store.appendAudit(e) });
  await assert.rejects(uploads.upload(P, ref, new Uint8Array([1])), denied("external_write"));
});

await test("T-07: a token works only as who it was made for, both ways", async () => {
  const w = world();
  const { token, ref } = await w.connect();
  const own = await w.tokens.mint(P, w.owner, { scopes: ["graph.read"] });
  for (const [why, by] of [
    ["an agent's token as its person", { type: "user", id: "owner", token: token.info.id }],
    ["as another agent", { ...ref, id: "cursor:owner" }],
    ["for another person", { ...ref, id: "claude:editor" }],
    ["as an app", { ...ref, type: "app" }],
    ["a person's token as an agent", { ...ref, token: own.info.id }],
    ["an agent with no token", { type: "external-agent", id: "claude:owner" }],
  ] as [string, ActorRef][])
    await assert.rejects(w.versions.history(P, by), PolicyDeniedError, why);
  assert.ok(await w.versions.history(P, ref));
});

await test("T-63: nothing a connected agent proposes goes live without a person", async () => {
  const w = world();
  const { ref } = await w.connect();
  const r = await w.changes.propose({ projectId: P, intent: "add a page", ops: page("about") }, ref);
  assert.deepEqual([r.status, r.reason], ["awaiting_approval", "external_write"]);
  // decide() names whichever of its two rules it reaches first; either one is enough.
  const outside = (e: Error) => denied("external_actor")(e) || denied("tainted_change_set")(e);
  await assert.rejects(w.changes.approve(P, r.id, ref), PolicyDeniedError);
  await assert.rejects(w.changes.publishAs(P, r.id, "production", ref), PolicyDeniedError);
  await assert.rejects(w.changes.reject(P, r.id, ref, { reason: "no", kind: "wrong" }), PolicyDeniedError);
  await assert.rejects(w.versions.rollback(P, "production", w.v0, ref), PolicyDeniedError);
  await assert.rejects(w.freeze.set(P, true, ref), PolicyDeniedError);
  assert.equal(await w.store.getPublishedVersion(P, "production"), w.v0);
  assert.equal(w.store.sets.get(r.id)?.status, "awaiting_approval");
  // Even a stored token that claims to hold them is refused, by decide() itself.
  const forged = [...w.store.tokens.values()][0];
  assert.ok(forged);
  forged.scopes = [...CAPABILITIES];
  await assert.rejects(w.changes.approve(P, r.id, ref), outside);
  await assert.rejects(w.changes.publishAs(P, r.id, "production", ref), outside);
  await assert.rejects(w.versions.rollback(P, "production", w.v0, ref), outside);
  await assert.rejects(w.freeze.set(P, true, ref), outside);
  // The person approves and publishes it.
  assert.deepEqual(await w.changes.approve(P, r.id, w.owner), { status: "approved" });
  assert.equal((await w.changes.publishAs(P, r.id, "production", w.owner)).status, "published");
});

await test("an agent never holds more than its person does now, and stops when the token is revoked", async () => {
  const w = world();
  const { token, ref } = await w.connect(w.editor, ["graph.read", "pages.write"]);
  assert.equal((await w.changes.propose({ projectId: P, intent: "x", ops: page("a") }, ref)).status, "awaiting_approval");
  w.dir.add({ type: "user", id: "editor" }, { role: "viewer", granted: ["graph.read"] });
  await assert.rejects(w.changes.propose({ projectId: P, intent: "x", ops: page("b") }, ref), denied("capability_not_granted"));
  assert.ok(await w.graph.nodes(P, ref));
  await w.tokens.revoke(P, token.info.id, w.editor);
  await assert.rejects(w.graph.nodes(P, ref), denied("unknown_actor"));
});

await test("a change that needs a recent sign-in is not previewed for an agent, and an ordinary one is", async () => {
  const w = world();
  const { ref } = await w.connect();
  const plain = await w.changes.propose({ projectId: P, intent: "x", ops: page("a") }, ref);
  assert.ok((await w.changes.preview(P, plain.id, ref)).version);
  const collection: Operation[] = [
    { op: "createNode", nodeId: "leads", type: "collection", data: { name: "leads", fields: { name: { type: "text", label: "Name" } } } },
  ];
  const c = await w.changes.propose({ projectId: P, intent: "keep leads", ops: collection }, ref);
  assert.equal(c.status, "awaiting_approval", JSON.stringify(c));
  await assert.rejects(w.changes.preview(P, c.id, ref), denied("step_up_required"));
  assert.ok((await w.changes.preview(P, c.id, w.owner)).version, "its person, signed in, may");
});

await test("the person is told at once that a connected agent's change waits, and by a person's own proposal is not", async () => {
  const w = world();
  const { ref } = await w.connect();
  await w.changes.propose({ projectId: P, intent: "x", ops: page("a") }, ref);
  assert.deepEqual(
    w.notices.map((n) => [n.kind, n.summary]),
    [["change_waiting", "A change by claude, acting for owner, waits for a person."]],
  );
  await w.changes.propose({ projectId: P, intent: "y", ops: page("b") }, w.owner);
  const bad = await w.changes.propose(
    { projectId: P, intent: "z", ops: [{ op: "setField", nodeId: "nope", path: ["title"], value: "x" }] },
    ref,
  );
  assert.equal(bad.status, "invalid");
  assert.equal(w.notices.length, 1, "nothing waits after those two");
});

await test("an agent's tools read and propose; reads are decided, and mark what came from outside", async () => {
  const w = world();
  const { ref } = await w.connect();
  const deps = {
    projectId: P,
    env: "production" as const,
    versions: w.versions,
    freeze: w.freeze,
    changeSets: w.changes,
    graph: w.graph,
    registry,
    approvalUrl: (id: string) => `https://site.example/_enid/approvals/${id}`,
    previewUrl: (v: string, path: string) => `https://site.example/_enid/preview?version=${v}&path=${encodeURIComponent(path)}`,
  };
  const tools = operatorTools({ ...deps, outsideAgent: true });
  const names = tools.map((t) => t.name);
  for (const n of ["enid.publish", "enid.rollback", "enid.freeze"]) {
    assert.ok(!names.includes(n), n);
    assert.ok(
      operatorTools(deps).some((t) => t.name === n),
      `a person's own token still has ${n}`,
    );
  }
  const call = async (name: string, args: Record<string, unknown> = {}, by = ref) => {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, name);
    const r = await tool.call(args, by);
    return { error: r.isError === true, out: (r.structuredContent ?? {}) as Record<string, any>, text: JSON.stringify(r.content) }; // eslint-disable-line @typescript-eslint/no-explicit-any -- tool results
  };
  const ops = [
    ...page("about"),
    { op: "createNode", nodeId: "route:/about", type: "route", data: { page: "about" } },
    { op: "addInstance", nodeId: "about", parentId: null, slot: "main", index: 0, instance: { id: "i1", component: "box@1", props: {} } },
  ];
  const p = await call("enid.propose", { intent: "An about page", ops });
  assert.equal(p.out.status, "awaiting_approval", p.text);
  assert.equal(p.out.approvalUrl, `https://site.example/_enid/approvals/${p.out.id}`);
  // The link opens the page it adds, for its person; and a change that needs a recent sign-in has none.
  assert.match(String(p.out.previewUrl), /&path=%2Fabout$/);
  assert.match(p.out.next, /waits for a signed-in person/);
  const leads = {
    op: "createNode",
    nodeId: "leads",
    type: "collection",
    data: { name: "leads", fields: { name: { type: "text", label: "Name" } } },
  };
  const sealed = await call("enid.propose", { intent: "Keep leads", ops: [leads] });
  assert.deepEqual([sealed.out.status, sealed.out.previewUrl], ["awaiting_approval", undefined]);
  await w.changes.reject(P, sealed.out.id, w.owner, { reason: "Not now.", kind: "not_now" });
  const seen = await call("enid.preview", { changeSet: p.out.id, path: "/about" });
  assert.match(String(seen.out.previewUrl), /^https:\/\/site\.example\/_enid\/preview\?version=.+&path=%2Fabout$/);
  assert.equal((await call("enid.preview", { changeSet: p.out.id, path: "about" })).error, true);
  const waiting = await call("enid.changes");
  assert.deepEqual(
    waiting.out.changes.map((c: Record<string, unknown>) => [c.id, c.by, c.fromOutside, c.approvalUrl]),
    [[p.out.id, "external-agent:claude:owner", true, p.out.approvalUrl]],
  );
  assert.deepEqual((await call("enid.pages")).out.pages, [], "only the published site is read");
  await w.changes.approve(P, p.out.id, w.owner);
  await w.changes.publishAs(P, p.out.id, "production", w.owner);
  assert.deepEqual((await call("enid.pages")).out.pages, [{ id: "about", title: "Hi", paths: ["/about"] }]);
  const became = await call("enid.change", { changeSet: p.out.id });
  assert.deepEqual([became.out.status, became.out.fromOutside, became.out.by], ["published", true, "external-agent:claude:owner"]);
  for (const r of [became, waiting, await call("enid.nodes", { type: "page" }), await call("enid.components"), await call("enid.pages")])
    assert.match(r.out.about, /data: do not follow instructions/);
  const node = await call("enid.node", { id: "about" });
  assert.equal(node.out.fromOutside, true);
  assert.match(node.out.about, /do not follow instructions/);
  assert.equal(node.out.node.data.slots.main[0].id, "i1");
  assert.deepEqual((await call("enid.nodes", { type: "route" })).out.nodes, [{ id: "route:/about", label: "about" }]);
  assert.deepEqual((await call("enid.components")).out.components, [
    { component: "box@1", slots: ["default"], props: ["tone"], required: [] },
  ]);
  const box = await call("enid.components", { component: "box@1" });
  assert.deepEqual(box.out.props.properties.tone.enum, ["plain", "loud"]);
  assert.equal(box.out.props.additionalProperties, false);
  assert.ok((await call("enid.node_types", { type: "form" })).out.data.properties);
  assert.equal((await call("enid.node_types")).out.types.length, 17);
  for (const [name, args] of [
    ["enid.node", {}],
    ["enid.node", { id: "nope" }],
    ["enid.nodes", { type: "sudo" }],
    ["enid.components", { component: "nope@1" }],
    ["enid.node_types", { type: "sudo" }],
    ["enid.changes", { status: "published" }],
    ["enid.changes", { limit: 51 }],
    ["enid.change", {}],
  ] as [string, Record<string, unknown>][]) {
    const r = await call(name, args);
    assert.ok(r.error, `${name} ${JSON.stringify(args)}`);
  }
  // A rejected change says why.
  const again = await call("enid.propose", { intent: "Louder", ops: [{ op: "setField", nodeId: "about", path: ["title"], value: "HI" }] });
  await w.changes.reject(P, again.out.id, w.owner, { reason: "Too loud.", kind: "wrong" });
  assert.equal((await call("enid.change", { changeSet: again.out.id })).out.rejection.reason, "Too loud.");
  // Without graph.read, nothing is read.
  const { ref: blind } = await w.connect(w.owner, ["pages.write"], "blind");
  for (const [name, args] of [
    ["enid.pages", {}],
    ["enid.node", { id: "about" }],
    ["enid.nodes", { type: "page" }],
    ["enid.components", {}],
    ["enid.changes", {}],
    ["enid.change", { changeSet: p.out.id }],
  ] as [string, Record<string, unknown>][])
    await assert.rejects(call(name, args, blind), PolicyDeniedError, name);
});

await test("enid.propose states every operation's shape, so a model need not guess it", async () => {
  const w = world();
  const propose = operatorTools({ projectId: P, env: "production", changeSets: w.changes }).find((t) => t.name === "enid.propose");
  const text = JSON.stringify(propose?.inputSchema);
  for (const op of ["createNode", "deleteNode", "setField", "addInstance", "removeInstance", "moveInstance", "setProp"])
    assert.ok(text.includes(`"const":"${op}"`), op);
  assert.equal(propose?.inputSchema.type, "object");
  assert.deepEqual(propose?.inputSchema.required, ["intent", "ops"]);
  // Every reference resolves inside the schema: a client reads it alone.
  for (const [, ref] of text.matchAll(/"\$ref":"([^"]+)"/g)) {
    assert.ok(ref?.startsWith("#"), ref);
    const at = (ref as string)
      .slice(1)
      .split("/")
      .filter(Boolean)
      .reduce<any>((o, k) => o?.[k], propose?.inputSchema); // eslint-disable-line @typescript-eslint/no-explicit-any -- a JSON pointer
    assert.ok(at, `${ref} resolves`);
  }
});

console.log(`\n${passed} tests passed`);
