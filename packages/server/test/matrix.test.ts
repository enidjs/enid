/**
 * Authorization matrix (BUILD_PLAN M1-11, acceptance A1.4; threat T-02): every operation, as
 * every kind of actor, returns what decide() says, and only that.
 * Run: tsx test/matrix.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  CAPABILITIES,
  classify,
  createRegistry,
  decide,
  defineAction,
  type ActorRef,
  type Capability,
  type Classification,
  type Operation,
} from "@enidjs/core";
import {
  actionRunner,
  agentListService,
  budgetService,
  monitorService,
  reportService,
  weeklyReporter,
  changeSetService,
  freezeService,
  graphService,
  memoryIdempotencyStore,
  memorySiteKeys,
  PolicyDeniedError,
  recordsService,
  TokenError,
  uploadService,
  tokenScoped,
  tokenService,
  ownerTokenAuth,
  ROLE_CAPABILITIES,
  siteKeyBroker,
  siteKeyService,
  versionService,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

const P = "site";
const dir = new Directory();
const actors: { ref: ActorRef; ctx: Parameters<Directory["add"]>[1] }[] = [
  { ref: { type: "user", id: "owner" }, ctx: { role: "owner", granted: [...CAPABILITIES], stepUp: true } },
  { ref: { type: "user", id: "admin" }, ctx: { role: "admin", granted: [...CAPABILITIES] } },
  { ref: { type: "user", id: "editor" }, ctx: { role: "editor", granted: ["graph.read", "pages.write", "data.write", "publish"] } },
  { ref: { type: "user", id: "viewer" }, ctx: { role: "viewer", granted: ["graph.read"] } },
  ...(["L0", "L1", "L2", "L3"] as const).map((autonomy) => ({
    ref: { type: "agent" as const, id: `agent.${autonomy.toLowerCase()}` },
    ctx: { granted: ["graph.read", "pages.write", "publish"] as Capability[], autonomy },
  })),
  { ref: { type: "external-agent", id: "visitor" }, ctx: { granted: ["graph.read", "data.write"] } },
  { ref: { type: "app", id: "partner.example" }, ctx: { granted: ["graph.read", "data.write", "publish"], linkAccess: "live" } },
  // M4-9: the same grants with no live connection hold nothing.
  { ref: { type: "app", id: "stranger.example" }, ctx: { granted: ["graph.read", "data.write", "publish"] } },
  { ref: { type: "system", id: "watch" }, ctx: { granted: [] } },
  // A visitor's account (Enid Auth, plan P5), granted everything: decide() still refuses every
  // write and every staff read, on every route.
  { ref: { type: "visitor", id: "member" }, ctx: { granted: [...CAPABILITIES], stepUp: true } },
];
for (const a of actors) dir.add(a.ref, a.ctx);
const unknown: ActorRef = { type: "user", id: "stranger" };

const caps: Capability[] = ["graph.read", "pages.write", "data.write", "publish", "rollback", "policy.manage", "secrets.use"];
const actions = caps.map((c) =>
  defineAction({ id: `probe.${c.replace(".", "-")}`, description: c, input: z.object({}), requires: c, run: () => ({ ok: true }) }),
);
const store = new MemoryStore();
const runner = actionRunner({
  projectId: P,
  actions,
  policy: dir,
  control: store,
  idempotency: memoryIdempotencyStore(),
  audit: async () => undefined,
});

const v0 = store.bootstrap(P);
const versions = versionService({ storage: store, history: store, policy: dir, registry: createRegistry([]) });
// Minting a token delegates a capability: allowed for users whose grants decide() allows now.
const tokens = tokenService({
  tokens: store,
  policy: tokenScoped(dir, store),
  control: store,
  audience: "https://site.example",
  audit: async () => undefined,
});

// The switch flips state, so it gets a store of its own; the other cells must not see its flips.
const switchStore = new MemoryStore();
const freeze = freezeService({ control: switchStore, policy: dir, audit: async () => undefined });
const SECURITY: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };
/** The switch is decided as if unfrozen; unfreezing is a security change (freeze.ts). */
const expectedSwitch = async (ref: ActorRef, unfreeze: boolean) => {
  const ctx = await dir.policyContext(P, ref);
  if (!ctx) return false;
  const classification: Classification = unfreeze ? SECURITY : { ...SECURITY, riskClass: "content" };
  const allowed = decide({ ...ctx, projectFrozen: false, capability: "policy.manage", classification }).decision === "allow";
  if (ref.type === "visitor") {
    assert.equal(allowed, false, "decide() must refuse a visitor the kill switch");
    return false;
  }
  return allowed;
};
/** The site's own keys (M4-8): rotating is a security change; revoking a leaked key is quick, like the switch. */
const expectedKeys = async (ref: ActorRef, action: "rotate" | "revoke", frozen: boolean) => {
  const ctx = await dir.policyContext(P, ref);
  if (!ctx) return false;
  const classification: Classification = action === "rotate" ? SECURITY : { ...SECURITY, riskClass: "content" };
  const allowed = decide({ ...ctx, projectFrozen: frozen, capability: "links.manage", classification }).decision === "allow";
  if (ref.type === "visitor") assert.equal(allowed, false, `decide() must refuse a visitor to ${action} a site key`);
  return allowed;
};
const siteKeysFor = async () => {
  const keys = siteKeyService({
    projectId: P,
    store: memorySiteKeys(),
    broker: () => siteKeyBroker(P, [btoa("k".repeat(32))]),
    control: { isFrozen: async () => false }, // the freeze comes from the policy context here
    policy: dir,
    audit: async () => undefined,
  });
  return { keys, active: (await keys.jwks())?.keys[0]?.kid as string };
};
const expected = async (ref: ActorRef, capability: Capability, frozen = false) => {
  const ctx = await dir.policyContext(P, ref);
  const allowed = ctx ? decide({ ...ctx, capability, projectFrozen: frozen }).decision === "allow" : false;
  // The visitor row's oracle is fixed, not decide(): granted everything with step-up, it is
  // refused on every route here (plan P5, T-41), so a change to decide() cannot move both sides.
  if (ref.type === "visitor") {
    assert.equal(allowed, false, `decide() must refuse a visitor ${capability}`);
    return false;
  }
  return allowed;
};

// The operator API (M2-1): reading the graph and change sets, preview, and publishing as the caller.
// One approved change set per cell, proposed by the system, so each cell decides for its caller.
const changes = changeSetService({ storage: store, changeSets: store, control: store, policy: dir, registry: createRegistry([]) });
const graph = graphService({ storage: store, policy: dir, control: store });
const systemRef: ActorRef = { type: "system", id: "watch" };
const seed = await changes.propose(
  {
    projectId: P,
    intent: "seed",
    ops: [{ op: "createNode", nodeId: "f", type: "fact", data: { key: "f", statement: "v0", status: "draft" } }],
  },
  systemRef,
);
assert.equal((await changes.publish(P, seed.id, "production")).status, "published");
// A draft fact: since M3-5 a fact is data, so the cells also cover an agent never publishing one alone.
const editOps = (n: number): Operation[] => [{ op: "setField", nodeId: "f", path: ["statement"], value: `v${n}` }];
const editClass = classify(editOps(1), () => "fact");
const pending = new Map<string, string>();
let n = 0;
for (const frozen of [false, true]) {
  for (const ref of [...actors.map((a) => a.ref), unknown]) {
    const r = await changes.propose({ projectId: P, intent: "cell", ops: editOps(++n) }, systemRef);
    assert.equal(r.status, "approved");
    pending.set(`${frozen}:${ref.type}:${ref.id}`, r.id);
  }
}
const decides = async (ref: ActorRef, capability: Capability, frozen: boolean) => {
  const ctx = await dir.policyContext(P, ref);
  return ctx ? decide({ ...ctx, capability, classification: editClass, projectFrozen: frozen }).decision : "deny";
};
const refused = (p: Promise<unknown>) =>
  p.then(
    () => true,
    (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
  );

// Uploads (M3-6) and records (M3-3): decided like everything else, by decide(), every time.
const CONTENT: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const decidesAs = async (ref: ActorRef, capability: Capability, frozen: boolean) => {
  const ctx = await dir.policyContext(P, ref);
  return ctx ? decide({ ...ctx, capability, classification: CONTENT, projectFrozen: frozen }).decision : "deny";
};
const uploads = uploadService({ blobs: store, policy: dir, control: store, audit: async () => undefined });
const records = recordsService({ records: store, outbox: store, policy: dir, audit: async () => undefined });
const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) =>
  c.charCodeAt(0),
);
// Budgets and runs (M3-10): reading needs analytics.read; setting a limit and deciding a run are
// policy.manage on a security-class decision, and only a person may do either.
const SPENDING: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };
const spends = async (ref: ActorRef, frozen: boolean) => {
  const ctx = await dir.policyContext(P, ref);
  return (
    ctx !== null &&
    ctx.actor.type === "user" &&
    decide({ ...ctx, capability: "policy.manage", classification: SPENDING, projectFrozen: frozen }).decision === "allow"
  );
};
const budgets = budgetService({ budgets: store, runs: store, policy: dir, audit: async () => undefined });
// The monitor (M3-11): reading needs analytics.read; running it now needs data.write.
const emptyRun = async () => ({ id: "r", source: "monitor" as const, at: "", version: null, passed: 0, failed: 0, results: [] });
// The weekly report (M3-12): every read needs analytics.read.
const reporting = reportService({
  reporter: weeklyReporter({ projectId: P, sources: store, store, changeSets: store, now: () => new Date("2026-11-24T00:00:00Z") }),
  store,
  policy: dir,
});
const monitoring = monitorService({
  monitor: { run: emptyRun },
  seo: { run: emptyRun },
  runs: store,
  metrics: store,
  policy: dir,
  audit: async () => undefined,
});
// The installed agents (GET /_enid/api/agents): reading needs graph.read.
const agentList = agentListService({
  storage: store,
  manifests: new Map(),
  modelConfigured: false,
  agentSwitch: { agentsStopped: async () => false },
  control: store,
  policy: dir,
});
const notFound = (p: Promise<unknown>) =>
  p.then(
    () => true,
    (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
  );

let cells = 0;
let keyN = 0;
for (const frozen of [false, true]) {
  dir.frozen = frozen;
  for (const ref of [...actors.map((a) => a.ref), unknown]) {
    for (const [i, cap] of caps.entries()) {
      const r = await runner.call(actions[i]?.id ?? "", {}, ref, `matrix-key-${String(keyN++).padStart(6, "0")}`);
      // M4-9: a linked site calls an action only through the connection service, which verified it; its name alone never does.
      const may = ref.type === "app" ? false : await expected(ref, cap, frozen);
      assert.equal(r.ok, may, `${ref.type}:${ref.id} calling an action that needs ${cap} (frozen: ${frozen})`);
      cells++;
    }
    const history = await versions.history(P, ref).then(
      () => true,
      (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
    );
    assert.equal(history, await expected(ref, "graph.read", frozen), `${ref.type}:${ref.id} reading history (frozen: ${frozen})`);
    const rollback = await versions.rollback(P, "production", v0, ref).then(
      () => true,
      (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
    );
    assert.equal(rollback, await expected(ref, "rollback", frozen), `${ref.type}:${ref.id} rolling back (frozen: ${frozen})`);
    const check = await versions.check(P, { env: "production" }, ref).then(
      () => true,
      (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
    );
    assert.equal(check, await expected(ref, "graph.read", frozen), `${ref.type}:${ref.id} checking a version (frozen: ${frozen})`);
    for (const unfreeze of [false, true]) {
      await switchStore.setFrozen(P, unfreeze);
      const flipped = await freeze.set(P, !unfreeze, ref).then(
        () => true,
        (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
      );
      assert.equal(
        flipped,
        await expectedSwitch(ref, unfreeze),
        `${ref.type}:${ref.id} ${unfreeze ? "unfreezing" : "freezing"} (frozen: ${frozen})`,
      );
    }
    const own = await siteKeysFor();
    assert.equal(
      await refused(own.keys.list(ref)),
      await expected(ref, "graph.read", frozen),
      `${ref.type}:${ref.id} listing the site's keys`,
    );
    for (const action of ["rotate", "revoke"] as const)
      assert.equal(
        await refused(action === "rotate" ? own.keys.rotate(ref) : own.keys.revoke(ref, own.active)),
        await expectedKeys(ref, action, frozen),
        `${ref.type}:${ref.id} trying to ${action} a site key (frozen: ${frozen})`,
      );
    for (const scope of ["graph.read", "pages.write"] as const) {
      const minted = await tokens.mint(P, ref, { scopes: [scope] }).then(
        () => true,
        (e) => (e instanceof PolicyDeniedError || e instanceof TokenError ? false : Promise.reject(e)),
      );
      const may = ref.type === "user" && (await expected(ref, scope, frozen));
      assert.equal(minted, may, `${ref.type}:${ref.id} minting a ${scope} token (frozen: ${frozen})`);
    }
    const csId = pending.get(`${frozen}:${ref.type}:${ref.id}`) as string;
    assert.equal(await refused(graph.nodes(P, ref)), await expected(ref, "graph.read", frozen), `${ref.type}:${ref.id} reading the graph`);
    assert.equal(
      await refused(changes.get(P, csId, ref)),
      await expected(ref, "graph.read", frozen),
      `${ref.type}:${ref.id} reading a change set`,
    );
    assert.equal(
      await refused(changes.preview(P, csId, ref)),
      (await decides(ref, "pages.write", frozen)) !== "deny",
      `${ref.type}:${ref.id} previewing a change set (frozen: ${frozen})`,
    );
    assert.equal(
      await refused(changes.publishAs(P, csId, "production", ref)),
      (await decides(ref, "publish", frozen)) === "allow",
      `${ref.type}:${ref.id} publishing a change set (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(uploads.upload(P, ref, png)),
      // An upload holds nothing for a person to approve, so a caller whose write would wait stores nothing.
      (await decidesAs(ref, "pages.write", frozen)) === "allow",
      `${ref.type}:${ref.id} uploading a file (frozen: ${frozen})`,
    );
    const reads = async (cap: Capability) => (await decidesAs(ref, cap, frozen)) === "allow";
    assert.equal(
      await notFound(records.list(P, ref, { collection: "leads" })),
      (await reads("leads.read")) || (await reads("data.read")),
      `${ref.type}:${ref.id} listing records (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(records.jobs(P, ref, {})),
      await reads("leads.read"),
      `${ref.type}:${ref.id} listing outbox jobs (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(records.retry(P, "00000000-0000-4000-8000-000000000000", ref)),
      await reads("data.write"),
      `${ref.type}:${ref.id} retrying a delivery (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(budgets.status(P, ref)),
      await reads("analytics.read"),
      `${ref.type}:${ref.id} reading budgets (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(budgets.runs(P, ref)),
      await reads("analytics.read"),
      `${ref.type}:${ref.id} listing runs (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(budgets.setLimit(P, ref, { scope: "project", period: "day", limitUsd: 1 })),
      await spends(ref, frozen),
      `${ref.type}:${ref.id} setting a budget limit (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(budgets.decideRun(P, ref, "00000000-0000-4000-8000-000000000000", "approved")),
      await spends(ref, frozen),
      `${ref.type}:${ref.id} approving a run (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(agentList.list(P, ref)),
      await reads("graph.read"),
      `${ref.type}:${ref.id} listing the installed agents (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(monitoring.list(P, ref)),
      await reads("analytics.read"),
      `${ref.type}:${ref.id} reading monitor runs (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(monitoring.metrics(P, ref)),
      await reads("analytics.read"),
      `${ref.type}:${ref.id} reading action metrics (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(monitoring.formsDryRun(P, ref)),
      await reads("analytics.read"),
      `${ref.type}:${ref.id} dry-running the forms (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(monitoring.runNow(P, ref)),
      await reads("data.write"),
      `${ref.type}:${ref.id} running the monitor (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(reporting.list(P, ref)),
      await reads("analytics.read"),
      `${ref.type}:${ref.id} listing weekly reports (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(reporting.get(P, ref, "2026-11-16")),
      await reads("analytics.read"),
      `${ref.type}:${ref.id} reading a weekly report (frozen: ${frozen})`,
    );
    assert.equal(
      await notFound(reporting.preview(P, ref, "2026-11-16")),
      await reads("analytics.read"),
      `${ref.type}:${ref.id} previewing a weekly report (frozen: ${frozen})`,
    );
    cells += 25;
  }
}
// A visitor's own records (T-44): no staff role holds records.own.*, so no operator token can carry them.
for (const role of ["owner", "admin", "editor", "viewer"] as const)
  for (const capability of ["records.own.read", "records.own.write"] as const)
    assert.ok(!ROLE_CAPABILITIES[role].includes(capability), `${role} holds ${capability}`);
// The token-only owner sign-in (M3-14): only the owner principal gets grants, and exactly the owner role's.
{
  const owner = ownerTokenAuth();
  const content: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
  for (const ref of [...actors.map((a) => a.ref), unknown]) {
    const ctx = await owner.policyContext(P, ref, content);
    const isOwner = ref.type === "user" && ref.id === "owner";
    assert.deepEqual(ctx?.granted ?? null, isOwner ? [...ROLE_CAPABILITIES.owner] : null, `ownerTokenAuth for ${ref.type}:${ref.id}`);
    for (const capability of CAPABILITIES) {
      const d = ctx ? decide({ ...ctx, capability, classification: content }).decision : "deny";
      assert.equal(
        d === "allow",
        isOwner && ROLE_CAPABILITIES.owner.includes(capability),
        `${ref.type}:${ref.id} ${capability} through ownerTokenAuth`,
      );
      cells++;
    }
  }
}
// M4-2: tainted change sets. Every actor kind, approving one and publishing one on request.
{
  dir.frozen = false; // the service reads the freeze from the store, which is not frozen
  // A page to edit: a content change, so an L3 agent would publish it on its own were it not tainted.
  const current = (await store.getPublishedVersion(P, "production")) as string;
  if (!(await store.readNode(P, current, "pg"))) {
    const page = await changes.propose(
      { projectId: P, intent: "a page", ops: [{ op: "createNode", nodeId: "pg", type: "page", data: { title: "P" } }] },
      systemRef,
    );
    assert.equal((await changes.publish(P, page.id, "production")).status, "published");
  }
  const pageOps = (k: number): Operation[] => [{ op: "setField", nodeId: "pg", path: ["title"], value: `p${k}` }];
  const pageClass = classify(pageOps(1), () => "page");
  const l3 = await dir.policyContext(P, { type: "agent", id: "agent.l3" });
  assert.ok(l3);
  assert.equal(
    decide({ ...l3, capability: "publish", classification: pageClass }).decision,
    "allow",
    "untainted, an L3 agent publishes this change itself: so its tainted cells test the tainted rule",
  );
  // Each cell starts from what is live now, so an earlier cell's publish is not a conflict.
  const taintedSet = async (status: "awaiting_approval") =>
    store.createChangeSet({
      projectId: P,
      baseVersion: (await store.getPublishedVersion(P, "production")) as string,
      actor: { type: "agent", id: "agent.l3" },
      intent: "tainted cell",
      ops: pageOps(++n),
      status,
      classification: {
        rung: pageClass.rung,
        riskClass: pageClass.riskClass,
        destructive: pageClass.destructive,
        touched: pageClass.touched,
      },
      findings: [],
      tainted: true,
    });
  for (const ref of [...actors.map((a) => a.ref), unknown]) {
    const ctx = await dir.policyContext(P, ref);
    const allowed = ctx
      ? decide({ ...ctx, capability: "publish", classification: pageClass, changeSetTainted: true }).decision === "allow"
      : false;
    if (ref.type !== "user") assert.equal(allowed, false, `${ref.type}:${ref.id} may never approve or publish a tainted change set`);
    const approved = await refused(changes.approve(P, await taintedSet("awaiting_approval"), ref));
    assert.equal(approved, allowed, `approve a tainted change set as ${ref.type}:${ref.id}`);
    // As in use: a person (the owner) approved it, so publish decides for them; publishAs decides for ref.
    const id = await taintedSet("awaiting_approval");
    const ownerApproval = await changes.approve(P, id, { type: "user", id: "owner" });
    assert.equal(ownerApproval.status, "approved");
    const published = await changes.publishAs(P, id, "production", ref).then(
      (r) => r.status === "published",
      (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
    );
    // A person allowed to publish it publishes it; the run that made it is not who publishes.
    assert.equal(published, allowed, `publish a tainted change set as ${ref.type}:${ref.id}`);
    cells += 2;
  }
}
// M4-4: warnings. A change that adds a warning (a leftover TODO) never publishes on an agent's own
// authority, at any level; a person's, or the platform's own (system), is decided as if it had none.
{
  dir.frozen = false;
  const warned: Operation[] = [{ op: "setField", nodeId: "pg", path: ["title"], value: "TODO: a title" }];
  const plain: Operation[] = [{ op: "setField", nodeId: "pg", path: ["title"], value: "A plain title" }];
  const pageClass = classify(plain, () => "page");
  const l3 = await dir.policyContext(P, { type: "agent", id: "agent.l3" });
  assert.ok(l3);
  const control = await changes.propose({ projectId: P, intent: "no warning", ops: plain }, { type: "agent", id: "agent.l3" });
  assert.equal(
    control.status,
    "approved",
    "without a warning, an L3 agent publishes this change itself: so its warning cells test the rule",
  );
  for (const ref of [...actors.map((a) => a.ref), unknown]) {
    const ctx = await dir.policyContext(P, ref);
    const r = await changes.propose({ projectId: P, intent: "warned", ops: warned }, ref).then(
      (x) => x,
      (e) => (e instanceof PolicyDeniedError ? null : Promise.reject(e)),
    );
    const withoutWarnings = ctx ? decide({ ...ctx, capability: "publish", classification: pageClass }).decision : "deny";
    if (ref.type === "user" || ref.type === "system") {
      if (r) assert.equal(r.status === "approved", withoutWarnings === "allow", `a warning does not hold ${ref.id}'s change`);
    } else if (r) {
      assert.notEqual(r.status, "approved", `${ref.type}:${ref.id}'s change with a warning waits for a person`);
      assert.ok(
        r.findings.some((f) => f.code === "artifact.text"),
        "and carries the warning",
      );
    }
    // A cell counts only where the rule can bite: an actor who would publish it without the warning.
    if (withoutWarnings === "allow") cells++;
  }
}
// R0-4: proposing and publishing are separate rows, from a table written by hand, not from decide().
// For each caller and class of change: what proposing gives, then whether that caller may preview
// the change and approve it while it waits, and publish it once someone who may has approved it.
{
  dir.frozen = false;
  dir.add({ type: "user", id: "stale" }, { role: "owner", granted: [...ROLE_CAPABILITIES.owner] }); // an owner whose sign-in is old
  dir.add({ type: "agent", id: "agent.data.l0" }, { granted: ["pages.write", "data.write", "publish"], autonomy: "L0" });
  dir.add({ type: "agent", id: "agent.data.l3" }, { granted: ["pages.write", "data.write", "publish"], autonomy: "L3" });
  dir.add({ type: "agent", id: "agent.none" }, { granted: ["pages.write", "data.write", "publish"] });
  const scoped = tokenScoped(dir, store);
  const svc = changeSetService({ storage: store, changeSets: store, control: store, policy: scoped, registry: createRegistry([]) });
  const minted = await tokenService({
    tokens: store,
    policy: scoped,
    control: store,
    audience: "https://site.example",
    audit: async () => undefined,
  }).mint(P, { type: "user", id: "owner" }, { scopes: ["graph.read", "pages.write", "data.write", "publish", "agents.manage"] });
  const ownerToken: ActorRef = { type: "user", id: "owner", token: minted.info.id };
  const u = (id: string): ActorRef => ({ type: "user", id });
  const a = (id: string): ActorRef => ({ type: "agent", id });

  const fields = { name: { type: "text", label: "Name" } };
  const changesOf: Record<string, (k: number) => Operation[]> = {
    content: (k) => [{ op: "setField", nodeId: "pg", path: ["title"], value: `t${k}` }],
    data: (k) => [{ op: "createNode", nodeId: `c${k}`, type: "collection", data: { name: `c${k}`, fields } }],
    mixed: (k) => [
      { op: "createNode", nodeId: `c${k}`, type: "collection", data: { name: `c${k}`, fields } },
      { op: "createNode", nodeId: `agent:a${k}`, type: "agent", data: { agent: "seo@1.0.0", grants: ["graph.read"], autonomy: "L1" } },
    ],
  };
  type Row = [propose: string, preview: "yes" | "no", approve: "yes" | "no", publish: "yes" | "no"];
  const wait = (reason: string): string => `awaiting_approval:${reason}`;
  const table: [who: string, ref: ActorRef, rows: Record<"content" | "data" | "mixed", Row>][] = [
    [
      "an owner who signed in recently",
      u("owner"),
      {
        content: ["approved:role_owner", "yes", "yes", "yes"],
        data: ["approved:role_owner", "yes", "yes", "yes"],
        mixed: ["approved:role_owner", "yes", "yes", "yes"],
      },
    ],
    [
      "an owner whose sign-in is old",
      u("stale"),
      {
        content: ["approved:role_owner", "yes", "yes", "yes"],
        data: [wait("step_up_to_publish"), "no", "no", "no"],
        mixed: ["denied:step_up_required", "no", "no", "no"],
      },
    ],
    [
      "the owner's token",
      ownerToken,
      {
        content: ["approved:role_owner", "yes", "no", "yes"],
        data: [wait("step_up_to_publish"), "no", "no", "no"],
        mixed: ["denied:step_up_required", "no", "no", "no"],
      },
    ],
    [
      "an editor",
      u("editor"),
      {
        content: ["approved:role_editor", "yes", "yes", "yes"],
        data: [wait("editor_needs_admin"), "yes", "no", "no"],
        mixed: ["denied:role_editor", "no", "no", "no"],
      },
    ],
    [
      "a viewer",
      u("viewer"),
      {
        content: ["denied:capability_not_granted", "no", "no", "no"],
        data: ["denied:capability_not_granted", "no", "no", "no"],
        mixed: ["denied:capability_not_granted", "no", "no", "no"],
      },
    ],
    [
      "an agent at L0",
      a("agent.data.l0"),
      {
        content: ["denied:autonomy_observe_only", "no", "no", "no"],
        data: ["denied:autonomy_observe_only", "no", "no", "no"],
        mixed: ["denied:autonomy_observe_only", "no", "no", "no"],
      },
    ],
    [
      "an agent with no level",
      a("agent.none"),
      {
        content: [wait("autonomy_propose"), "yes", "no", "no"],
        data: [wait("never_automatic"), "yes", "no", "no"],
        mixed: ["denied:capability_not_granted", "no", "no", "no"],
      },
    ],
    [
      "an agent at L3",
      a("agent.data.l3"),
      {
        content: ["approved:autonomy_content", "yes", "no", "yes"],
        data: [wait("never_automatic"), "yes", "no", "no"],
        mixed: ["denied:capability_not_granted", "no", "no", "no"],
      },
    ],
  ];
  await assert.rejects(
    svc.propose({ projectId: P, intent: "x", ops: (changesOf.content as (k: number) => Operation[])(0) }, a("agent.data.l0")),
    /only reads and reports.*An owner can raise its level/s,
    "the refusal says what to change",
  );
  const live = () => store.getPublishedVersion(P, "production");
  const may = (p: Promise<unknown>) => refused(p).then((ok) => (ok ? "yes" : "no"));
  let k = 0;
  /** A change of this class as if an editor had proposed it: waiting, whoever could approve it. */
  const waiting = async (kind: string) => {
    const ops = (changesOf[kind] as (k: number) => Operation[])(++k);
    const c = classify(ops, (id) => (id === "pg" ? "page" : undefined));
    return store.createChangeSet({
      projectId: P,
      baseVersion: (await live()) as string,
      actor: u("editor"),
      intent: kind,
      ops,
      status: "awaiting_approval",
      classification: { rung: c.rung, riskClass: c.riskClass, destructive: c.destructive, touched: c.touched },
      findings: [],
      tainted: false,
    });
  };
  for (const [who, ref, rows] of table)
    for (const [kind, [propose, preview, approve, publish]] of Object.entries(rows)) {
      const before = await live();
      const got = await svc.propose({ projectId: P, intent: kind, ops: (changesOf[kind] as (k: number) => Operation[])(++k) }, ref).then(
        (r) => `${r.status}:${r.reason}`,
        (e) => (e instanceof PolicyDeniedError ? `denied:${e.reason}` : Promise.reject(e)),
      );
      assert.equal(got, propose, `${who} proposing ${kind}`);
      assert.equal(await may(svc.preview(P, await waiting(kind), ref)), preview, `${who} previewing ${kind}`);
      assert.equal(await may(svc.approve(P, await waiting(kind), ref)), approve, `${who} approving ${kind}`);
      const id = await waiting(kind);
      assert.equal(await live(), before, `${who}: proposing, previewing, and approving ${kind} publishes nothing`);
      assert.deepEqual(await svc.approve(P, id, u("owner")), { status: "approved" });
      assert.equal(await may(svc.publishAs(P, id, "production", ref)), publish, `${who} publishing ${kind}`);
      assert.equal((await live()) !== before, publish === "yes", `${who}: the live version moves only if they may publish ${kind}`);
      cells += 4;
    }
}
console.log(`ok  A1.4 ${cells} cells: every operation, for every actor, frozen and not, matches decide()`);
console.log(`\n1 tests passed`);
