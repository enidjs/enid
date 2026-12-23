/**
 * Operator tokens (BUILD_PLAN M2-4; threat T-07; acceptance A2.4).
 * Run: tsx test/tokens.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineAction, defineComponent, type ActorRef } from "@enidjs/core";
import {
  actionRunner,
  changeSetService,
  freezeService,
  memoryIdempotencyStore,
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
const SITE = "https://site.example";
const registry = createRegistry([defineComponent({ id: "core.box", version: 1, props: z.object({}), render: () => null })]);
const denied = (reason: string) => (e: Error) => e instanceof PolicyDeniedError && e.reason === reason;
const tokenError = (code: string) => (e: Error) => e instanceof TokenError && e.code === code;

function world() {
  const store = new MemoryStore();
  const dir = new Directory();
  const all = ["graph.read", "pages.write", "publish", "rollback", "policy.manage"] as const;
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: [...all], stepUp: true });
  const admin = dir.add({ type: "user", id: "admin" }, { role: "admin", granted: [...all], stepUp: true });
  const viewer = dir.add({ type: "user", id: "viewer" }, { role: "viewer", granted: ["graph.read"] });
  const v0 = store.bootstrap(P);
  const policy = tokenScoped(dir, store);
  const tokens = tokenService({ tokens: store, policy, control: store, audience: SITE, audit: (e) => store.appendAudit(e) });
  const versions = versionService({ storage: store, history: store, policy, registry });
  const freeze = freezeService({ control: store, policy, audit: (e) => store.appendAudit(e) });
  const changes = changeSetService({ storage: store, changeSets: store, control: store, policy, registry });
  return { store, dir, owner, admin, viewer, v0, policy, tokens, versions, freeze, changes };
}
const via = (t: { info: { id: string; actor: { id: string } } }): ActorRef => ({ type: "user", id: t.info.actor.id, token: t.info.id });

await test("a signed-in user mints a token once: shown once, stored by hash, scoped, audited", async () => {
  const w = world();
  const t = await w.tokens.mint(P, w.owner, { scopes: ["graph.read", "pages.write", "graph.read"], label: "laptop" });
  assert.match(t.token, /^enid_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(t.info.scopes, ["graph.read", "pages.write"], "duplicates collapse");
  assert.deepEqual([t.info.projectId, t.info.audience, t.info.label, t.info.revokedAt], [P, SITE, "laptop", null]);
  assert.equal(Date.parse(t.info.expiresAt) - Date.parse(t.info.createdAt), 3_600_000, "one hour by default");
  const stored = [...w.store.tokens.values()][0];
  assert.ok(stored && stored.hash !== t.token && /^[0-9a-f]{64}$/.test(stored.hash), "only the hash is kept");
  assert.ok(!JSON.stringify(t.info).includes(stored.hash));
  assert.deepEqual([w.store.audit.at(-1)?.action, w.store.audit.at(-1)?.decision], ["token.mint", "allow"]);
  assert.deepEqual(
    (await w.tokens.list(P, w.owner)).map((x) => x.id),
    [t.info.id],
  );
});

await test("scopes are what decide() lets the user do now; tokens cannot mint tokens; input is strict", async () => {
  const w = world();
  await assert.rejects(w.tokens.mint(P, w.viewer, { scopes: ["graph.read", "pages.write"] }), denied("capability_not_granted"));
  assert.deepEqual([w.store.audit.at(-1)?.action, w.store.audit.at(-1)?.decision], ["token.mint", "deny"]);
  assert.equal(w.store.tokens.size, 0, "nothing was minted");
  const t = await w.tokens.mint(P, w.owner, { scopes: ["graph.read"] });
  await assert.rejects(w.tokens.mint(P, via(t), { scopes: ["graph.read"] }), tokenError("token.from_token"));
  for (const bad of [
    { scopes: [] },
    { scopes: ["sudo"] },
    { scopes: ["graph.read"], ttlSeconds: 86_401 },
    { scopes: ["graph.read"], ttlSeconds: 30 },
    { scopes: ["graph.read"], audience: "https://evil.example" },
    { scopes: ["graph.read"], label: "a\nb" },
    null,
  ]) {
    await assert.rejects(w.tokens.mint(P, w.owner, bad), tokenError("input.invalid"), JSON.stringify(bad));
  }
  await assert.rejects(w.tokens.mint(P, { type: "agent", id: "a" }, { scopes: ["graph.read"] }), tokenError("token.not_user"));
  w.store.frozen.add(P);
  await assert.rejects(
    w.tokens.mint(P, w.owner, { scopes: ["pages.write"] }),
    denied("project_frozen"),
    "no new write tokens while frozen",
  );
  assert.ok(await w.tokens.mint(P, w.owner, { scopes: ["graph.read"] }));
});

await test("A2.4: a token works only for its own project and deployment, and only while live", async () => {
  const w = world();
  const t = await w.tokens.mint(P, w.owner, { scopes: ["graph.read"], ttlSeconds: 120 });
  const good = await w.tokens.verify(P, t.token);
  assert.ok(good.ok);
  assert.deepEqual(good.ok && good.principal, { type: "user", id: "owner", token: t.info.id });
  const why = async (project: string, token: string, svc = w.tokens) => {
    const r = await svc.verify(project, token);
    return r.ok ? "ok" : r.description;
  };
  assert.match(await why("other-site", t.token), /another project/);
  const elsewhere = tokenService({
    tokens: w.store,
    policy: w.policy,
    control: w.store,
    audience: "https://other.example",
    audit: async () => undefined,
  });
  assert.match(await why(P, t.token, elsewhere), /another deployment/);
  assert.match(await why(P, "enid_" + "A".repeat(43)), /not recognized/);
  assert.match(await why(P, "not-a-token"), /malformed/);
  assert.match(await why(P, `${t.token}x`), /malformed/);
  w.store.clock = () => new Date(Date.now() + 121_000);
  assert.match(await why(P, t.token), /expired/);
  w.store.clock = () => new Date();
  await w.tokens.revoke(P, t.info.id, w.owner);
  assert.match(await why(P, t.token), /revoked/);
});

await test("a token narrows its user's current grants to its scopes, with no step-up, re-checked every decision", async () => {
  const w = world();
  const read = via(await w.tokens.mint(P, w.owner, { scopes: ["graph.read"] }));
  assert.equal((await w.versions.history(P, read)).length, 1);
  await assert.rejects(
    w.versions.rollback(P, "production", w.v0, read),
    denied("capability_not_granted"),
    "the owner may roll back; the token may not",
  );
  const manage = via(await w.tokens.mint(P, w.owner, { scopes: ["policy.manage"] }));
  assert.deepEqual(await w.freeze.set(P, true, manage), { frozen: true, changed: true }, "freezing needs no step-up");
  await assert.rejects(w.freeze.set(P, false, manage), denied("step_up_required"), "a token is never a fresh sign-in");
  await w.freeze.set(P, false, w.owner);
  // The user's grants shrink: the token shrinks with them.
  w.dir.add({ type: "user", id: "owner" }, { role: "owner", granted: [], stepUp: true });
  await assert.rejects(w.versions.history(P, read), denied("capability_not_granted"));
});

await test("R0-4: an owner's token proposes a collection; it waits, and only a recent sign-in approves and publishes it", async () => {
  const w = world();
  const grants = ["graph.read", "pages.write", "data.write", "publish", "agents.manage"] as const;
  w.dir.add({ type: "user", id: "owner" }, { role: "owner", granted: [...grants], stepUp: true });
  const stale = w.dir.add({ type: "user", id: "stale" }, { role: "admin", granted: [...grants] });
  const editor = w.dir.add({ type: "user", id: "editor" }, { role: "editor", granted: ["graph.read", "data.write", "publish"] });
  const token = via(await w.tokens.mint(P, w.owner, { scopes: [...grants] }));
  const live = () => w.store.getPublishedVersion(P, "production");
  const collection = {
    op: "createNode" as const,
    nodeId: "leads",
    type: "collection" as const,
    data: { name: "leads", fields: { name: { type: "text", label: "Name" } } },
  };

  // Through the operator MCP, as a coding agent holding the token proposes it.
  const tools = operatorTools({ projectId: P, env: "production", changeSets: w.changes });
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await tools.find((t) => t.name === name)?.call(args, token);
    return r?.structuredContent as Record<string, unknown>;
  };
  const r = await call("enid.propose", { intent: "Keep leads", ops: [collection] });
  assert.deepEqual([r.status, r.reason], ["awaiting_approval", "step_up_to_publish"]);
  const id = String(r.id);
  const commits = w.store.commits;
  assert.deepEqual([w.store.audit.at(-1)?.action, w.store.audit.at(-1)?.decision], ["change.propose", "require_approval"]);
  assert.deepEqual(w.store.sets.get(id)?.actor, token, "it is stored as the token's");

  await assert.rejects(
    w.changes.approve(P, id, token),
    /Only a signed-in person approves.*never an operator token.*\/_enid\/approvals/s,
    "the refusal says what to do",
  );

  // Nothing with less than a recent sign-in takes it further, by any path.
  for (const [who, ref] of [
    ["the token", token],
    ["an admin whose sign-in is old", stale],
  ] as const) {
    await assert.rejects(w.changes.preview(P, id, ref), denied("step_up_required"), `${who} previewing`);
    const refusal = ref.token ? "approval_needs_sign_in" : "step_up_required";
    await assert.rejects(w.changes.approve(P, id, ref), denied(refusal), `${who} approving`);
    await assert.rejects(w.changes.publishAs(P, id, "production", ref), denied("step_up_required"), `${who} publishing`);
    await assert.rejects(w.changes.reject(P, id, ref, { reason: "no", kind: "not_now" }), denied("step_up_required"), `${who} rejecting`);
    assert.equal((await w.changes.mayDecide(P, ref, (await w.changes.list(P, ref)).items)).size, 0, `${who} is offered no decision`);
  }
  await assert.rejects(w.changes.approve(P, id, editor), denied("editor_needs_admin"));
  await assert.rejects(call("enid.preview", { changeSet: id }), denied("step_up_required"));
  await assert.rejects(call("enid.publish", { changeSet: id }), denied("step_up_required"));
  await assert.rejects(w.changes.publish(P, id, "production"), /only an approved change set can be published/);
  assert.equal(await live(), w.v0, "nothing was published");
  assert.equal(w.store.commits, commits, "and no version was made of it");
  assert.deepEqual(
    w.store.audit.filter((e) => e.action === "change.preview").map((e) => [e.decision, e.reason]),
    Array(3).fill(["deny", "step_up_required"]),
  );

  // A recent sign-in approves it; the token still cannot publish it, and the owner can.
  assert.deepEqual(await w.changes.approve(P, id, w.owner), { status: "approved" });
  await assert.rejects(w.changes.publishAs(P, id, "production", token), denied("step_up_required"));
  assert.equal(await live(), w.v0);
  assert.equal((await w.changes.publishAs(P, id, "production", w.owner)).status, "published");

  // A change that also installs an agent is a security change: refused, and nothing is stored.
  const stored = w.store.sets.size;
  const agent = { agent: "seo@1.0.0", grants: ["graph.read"], autonomy: "L1" };
  const mixed = [
    { ...collection, nodeId: "more", data: { ...collection.data, name: "more" } },
    { op: "createNode" as const, nodeId: "agent:seo", type: "agent" as const, data: agent },
  ];
  await assert.rejects(w.changes.propose({ projectId: P, intent: "mixed", ops: mixed }, token), denied("step_up_required"));
  assert.equal(w.store.sets.size, stored);
});

await test("a change set proposed through a token stops when the token is revoked", async () => {
  const w = world();
  const t = await w.tokens.mint(P, w.owner, { scopes: ["pages.write", "publish"] });
  const ops = [{ op: "createNode" as const, nodeId: "home", type: "page" as const, data: { title: "Hi" } }];
  const r = await w.changes.propose({ projectId: P, intent: "via token", ops }, via(t));
  assert.equal(r.status, "approved");
  assert.deepEqual(w.store.sets.get(r.id)?.actor, via(t), "the change set records the token");
  await w.tokens.revoke(P, t.info.id, w.owner);
  assert.deepEqual(await w.changes.publish(P, r.id, "production"), { status: "awaiting_approval", reason: "unknown_actor" });
  assert.equal(await w.store.getPublishedVersion(P, "production"), w.v0);
});

await test("services refuse token callers unless their policy is token-scoped (fail closed)", async () => {
  const w = world();
  const t = via(await w.tokens.mint(P, w.owner, { scopes: ["graph.read", "policy.manage"] }));
  const unscoped = versionService({ storage: w.store, history: w.store, policy: w.dir, registry });
  await assert.rejects(unscoped.history(P, t), denied("unknown_actor"));
  const unscopedFreeze = freezeService({ control: w.store, policy: w.dir, audit: async () => undefined });
  await assert.rejects(unscopedFreeze.set(P, true, t), denied("unknown_actor"));
  const action = defineAction({
    id: "site.read",
    description: "read",
    input: z.object({}),
    requires: "graph.read",
    run: ({ ctx }) => ({ principal: ctx.principal }),
  });
  const runner = actionRunner({
    projectId: P,
    actions: [action],
    policy: w.dir,
    control: w.store,
    idempotency: memoryIdempotencyStore(),
    audit: async () => undefined,
  });
  assert.equal((await runner.call("site.read", {}, t, "tokens-key-000001")).ok, false);
  const scopedRunner = actionRunner({
    projectId: P,
    actions: [action],
    policy: w.policy,
    control: w.store,
    idempotency: memoryIdempotencyStore(),
    audit: async () => undefined,
  });
  const ran = await scopedRunner.call("site.read", {}, t, "tokens-key-000002");
  assert.deepEqual(ran.ok && ran.output, { principal: t }, "actions see the token in ctx.principal, to pass to services");
});

await test("a user revokes their own tokens; others need policy.manage; every attempt is audited", async () => {
  const w = world();
  const t = await w.tokens.mint(P, w.owner, { scopes: ["graph.read"] });
  await assert.rejects(w.tokens.revoke(P, t.info.id, w.viewer), denied("capability_not_granted"));
  assert.deepEqual([w.store.audit.at(-1)?.action, w.store.audit.at(-1)?.decision], ["token.revoke", "deny"]);
  assert.deepEqual(await w.tokens.revoke(P, t.info.id, w.admin), { revoked: true });
  assert.deepEqual(await w.tokens.revoke(P, t.info.id, w.owner), { revoked: false }, "already revoked");
  await assert.rejects(w.tokens.revoke(P, "nope", w.owner), tokenError("token.missing"));
  await assert.rejects(w.tokens.revoke("other-site", t.info.id, w.owner), tokenError("token.missing"));
});

await test("R1-4, D10: no token approves a waiting change, whoever's it is and whatever it may do; its signed-in person does", async () => {
  const w = world();
  const op = { op: "createNode" as const, nodeId: "about", type: "page" as const, data: { title: "About us" } };
  const waits = async () => (await w.changes.propose({ projectId: P, intent: "About us", ops: [op], hold: true }, w.owner)).id;
  const kinds: [string, ActorRef][] = [];
  for (const who of [w.owner, w.admin]) {
    kinds.push([`${who.id}'s token`, via(await w.tokens.mint(P, who, { scopes: ["graph.read", "pages.write", "publish"] }))]);
    const { token } = await w.tokens.mint(P, who, { scopes: ["graph.read", "pages.write"], agent: "Claude Code" });
    const v = await w.tokens.verify(P, token);
    assert.ok(v.ok && v.principal.type === "delegate");
    kinds.push([`${who.id}'s connected agent`, v.principal]);
  }
  for (const [who, ref] of kinds) {
    const id = await waits();
    await assert.rejects(w.changes.approve(P, id, ref), denied("approval_needs_sign_in"), who);
    assert.equal((await w.store.getChangeSet(P, id))?.status, "awaiting_approval", who);
    assert.deepEqual([w.store.audit.at(-1)?.action, w.store.audit.at(-1)?.reason], ["change.approve", "approval_needs_sign_in"]);
    assert.equal((await w.changes.mayDecide(P, ref, (await w.changes.list(P, ref)).items)).size, 0, `${who} is offered no approval`);
    assert.deepEqual(await w.changes.approve(P, id, w.owner), { status: "approved" }, "a signed-in person approves it");
  }
  // Nor does the system, which holds every other right.
  const id = await waits();
  await assert.rejects(w.changes.approve(P, id, { type: "system", id: "publisher" }), PolicyDeniedError);
  // What a person approved, their token may still publish.
  await w.changes.approve(P, id, w.owner);
  const [, token] = kinds[0] as [string, ActorRef];
  assert.equal((await w.changes.publishAs(P, id, "production", token)).status, "published");
});

console.log(`\n${passed} tests passed`);
