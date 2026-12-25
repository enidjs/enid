/**
 * Change-set service (BUILD_PLAN M1-3; SPEC §5; acceptance A1.3).
 * Run: tsx test/changesets.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  createRegistry,
  defineComponent,
  type ActorRef,
  type Capability,
  type Instance,
  type JsonObject,
  type Operation,
} from "@enidjs/core";
import { ChangeSetError, changeSetService, PolicyDeniedError, type ChangeSetService } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const ALL: Capability[] = [
  "pages.write",
  "data.write",
  "logic.write",
  "components.write",
  "publish",
  "rollback",
  "policy.manage",
  "agents.manage",
  "links.manage",
];
const box = (id: string, props: JsonObject = {}): Instance => ({ id, component: "core.box@1", props });
/** The one component these tests use. Validation rejects anything it does not declare. */
const registry = createRegistry([
  defineComponent({
    id: "core.box",
    version: 1,
    props: z.object({
      tone: z.string().optional(),
      label: z.string().optional(),
      size: z.string().optional(),
      year: z.number().optional(),
    }),
    slots: ["content"],
    render: () => null,
  }),
  // A chip whose variant and switch the code fixes (an enum and a boolean): the backstop does not read them.
  defineComponent({
    id: "chip",
    version: 1,
    props: z.object({ variant: z.enum(["plain", "bold"]).optional(), on: z.boolean().optional(), text: z.string().optional() }),
    render: () => null,
  }),
  // An image and a link, as the host's image@1 and link@1 are (M4-4: alt text and link targets).
  defineComponent({ id: "image", version: 1, props: z.object({ src: z.string(), alt: z.string().optional() }), render: () => null }),
  defineComponent({ id: "link", version: 1, props: z.object({ href: z.string(), text: z.string().optional() }), render: () => null }),
  // Places a calculator (M3-4), as the host's calculator@1 does.
  defineComponent({ id: "calculator", version: 1, props: z.object({ tool: z.string() }), render: () => null }),
  // Shows a fact (M3-5), as the host's fact@1 does.
  defineComponent({ id: "fact", version: 1, props: z.object({ fact: z.string() }), render: () => null }),
  // Shows a testimonial (M3-14), as the host's testimonial@1 does.
  defineComponent({ id: "testimonial", version: 1, props: z.object({ testimonial: z.string() }), render: () => null }),
  // A video from an allowed player (M3-14), as the host's embed@1 does.
  defineComponent({
    id: "embed",
    version: 1,
    props: z.object({ provider: z.enum(["youtube", "vimeo"]), id: z.string(), title: z.string() }),
    render: () => null,
  }),
]);

interface World {
  store: MemoryStore;
  dir: Directory;
  svc: ChangeSetService;
  owner: ActorRef;
  admin: ActorRef;
  editor: ActorRef;
  viewer: ActorRef;
  agentL1: ActorRef;
  agentL3: ActorRef;
}

/** A site with one page (hero and cta in main) published by the owner. */
async function world(extra: Partial<Parameters<typeof changeSetService>[0]> = {}): Promise<World> {
  const store = new MemoryStore();
  const dir = new Directory();
  const svc = changeSetService({
    storage: store,
    changeSets: store,
    control: store,
    policy: dir,
    registry,
    history: store,
    records: store,
    embeds: ["youtube"],
    ...extra,
  });
  const w: World = {
    store,
    dir,
    svc,
    owner: dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ALL, stepUp: true }),
    admin: dir.add({ type: "user", id: "admin" }, { role: "admin", granted: ALL }),
    editor: dir.add({ type: "user", id: "editor" }, { role: "editor", granted: ["pages.write", "data.write", "publish"] }),
    viewer: dir.add({ type: "user", id: "viewer" }, { role: "viewer", granted: ["graph.read"] }),
    agentL1: dir.add({ type: "agent", id: "core.seo" }, { granted: ["pages.write", "publish"], autonomy: "L1" }),
    agentL3: dir.add({ type: "agent", id: "core.copy" }, { granted: ["pages.write", "publish"], autonomy: "L3" }),
  };
  store.bootstrap(P);
  const seed = await svc.propose(
    {
      projectId: P,
      intent: "seed",
      ops: [
        {
          op: "createNode",
          nodeId: "home",
          type: "page",
          data: { title: "Home", seo: { title: "Home" }, slots: { main: [box("hero", { tone: "warm" }), box("cta")] } },
        },
        { op: "createNode", nodeId: "theme", type: "theme", data: { tokens: { color: { accent: "#047857" } } } },
      ],
    },
    w.owner,
  );
  assert.equal(seed.status, "approved");
  assert.equal((await svc.publish(P, seed.id, "production")).status, "published");
  return w;
}

const live = (w: World, nodeId: string) => w.store.live(P).get(nodeId)?.data as JsonObject | undefined;
const propose = (w: World, by: ActorRef, ops: Operation[], extra: Record<string, unknown> = {}) =>
  w.svc.propose({ projectId: P, intent: "test", ops, ...extra }, by);
const setProp = (instanceId: string, prop: string, value: unknown): Operation => ({
  op: "setProp",
  nodeId: "home",
  instanceId,
  prop,
  value,
});
const status = (w: World, id: string) => w.store.sets.get(id)?.status;

/* ---------------- lifecycle ---------------- */

await test("an owner's content change is approved at proposal and publishes", async () => {
  const w = await world();
  const r = await propose(w, w.owner, [{ op: "setField", nodeId: "home", path: ["title"], value: "Welcome" }]);
  assert.equal(r.status, "approved");
  assert.deepEqual(await w.svc.publish(P, r.id, "production"), { status: "published", version: w.store.envs.get(`${P}:production`) });
  assert.equal(live(w, "home")?.title, "Welcome");
  assert.equal(status(w, r.id), "published");
  assert.equal(w.store.sets.get(r.id)?.resultVersion, w.store.envs.get(`${P}:production`));
});

await test("a change set never stores the session its author signed in with (Enid Auth, plan P6)", async () => {
  const w = await world();
  const by = { ...w.owner, session: "33333333-3333-4333-8333-333333333333" };
  for (const ops of [
    [{ op: "setField", nodeId: "home", path: ["title"], value: "Hello" }] as Operation[],
    [{ op: "removeInstance", nodeId: "home", instanceId: "ghost" }] as Operation[],
  ]) {
    const r = await propose(w, by, ops);
    const stored = w.store.sets.get(r.id)?.actor;
    assert.deepEqual(stored, { type: w.owner.type, id: w.owner.id }, `${r.status}: no session in ${JSON.stringify(stored)}`);
  }
});

await test("an invalid proposal is stored as invalid with a fix instruction, and cannot be published", async () => {
  const w = await world();
  const r = await propose(w, w.owner, [{ op: "removeInstance", nodeId: "home", instanceId: "ghost" }]);
  assert.equal(r.status, "invalid");
  assert.equal(r.findings[0]?.code, "instance.missing");
  assert.match(r.findings[0]?.message ?? "", /Use an existing instance id/);
  await assert.rejects(
    w.svc.publish(P, r.id, "production"),
    (e: Error) => e instanceof ChangeSetError && /only an approved change set/.test(e.message),
  );
});

await test("viewers and unknown actors are refused; nothing is stored, and the denial is audited", async () => {
  const w = await world();
  const before = w.store.sets.size;
  await assert.rejects(
    propose(w, w.viewer, [setProp("hero", "tone", "x")]),
    (e: Error) => e instanceof PolicyDeniedError && e.reason === "capability_not_granted",
  );
  await assert.rejects(
    propose(w, { type: "user", id: "stranger" }, [setProp("hero", "tone", "x")]),
    (e: Error) => e instanceof PolicyDeniedError && e.reason === "unknown_actor",
  );
  assert.equal(w.store.sets.size, before);
  assert.deepEqual(
    w.store.audit.slice(-2).map((a) => [a.decision, a.reason]),
    [
      ["deny", "capability_not_granted"],
      ["deny", "unknown_actor"],
    ],
  );
});

await test("a classification is never accepted from the author", async () => {
  const w = await world();
  await assert.rejects(
    propose(w, w.owner, [setProp("hero", "tone", "x")], { riskClass: "content" }),
    /classification is computed, never supplied/,
  );
  await assert.rejects(
    propose(w, w.owner, [{ ...setProp("hero", "tone", "x"), rung: 0 } as unknown as Operation]),
    (e: Error) => e instanceof ChangeSetError && e.code === "input.invalid",
  );
});

await test("an unknown component, prop, or slot makes the proposal invalid, with a fix", async () => {
  const w = await world();
  const r = await propose(w, w.owner, [
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: { id: "x", component: "marketing.hero@1", props: {} },
    },
    setProp("hero", "onClick", "alert(1)"),
    { op: "addInstance", nodeId: "home", parentId: "cta", slot: "header", index: 0, instance: box("y") },
  ]);
  assert.equal(r.status, "invalid");
  assert.deepEqual(
    r.findings.map((f) => `${f.instanceId}:${f.code}`),
    ["x:component.unknown", "hero:prop.unknown", "cta:slot.unknown"],
  );
  assert.match(r.findings[1]?.message ?? "", /use one of: tone, label, size, year/);
});

/* ---------------- policy ---------------- */

await test("an editor's data change waits for approval; an editor cannot approve, and an admin needs step-up", async () => {
  const w = await world();
  const r = await propose(w, w.editor, [
    { op: "createNode", nodeId: "leads", type: "collection", data: { name: "leads", fields: { name: { type: "text", label: "Name" } } } },
  ]);
  assert.deepEqual([r.status, r.reason], ["awaiting_approval", "editor_needs_admin"]);
  await assert.rejects(w.svc.approve(P, r.id, w.editor), (e: Error) => e instanceof PolicyDeniedError);
  await assert.rejects(w.svc.approve(P, r.id, w.admin), (e: Error) => e instanceof PolicyDeniedError && e.reason === "step_up_required");
  assert.equal((await w.svc.approve(P, r.id, w.owner)).status, "approved");
  assert.equal(w.store.sets.get(r.id)?.decidedBy, "user:owner");
  assert.equal((await w.svc.publish(P, r.id, "production")).status, "published");
  assert.ok(live(w, "leads"));
});

await test("agents: L1 waits for approval, L3 publishes content, and design changes still wait at L3", async () => {
  const w = await world();
  assert.deepEqual(
    [
      (await propose(w, w.agentL1, [setProp("hero", "tone", "x")])).status,
      (await propose(w, w.agentL1, [setProp("hero", "tone", "x")])).reason,
    ],
    ["awaiting_approval", "autonomy_propose"],
  );
  assert.equal((await propose(w, w.agentL3, [setProp("cta", "label", "Go")])).status, "approved");
  const design = await propose(w, w.agentL3, [{ op: "setField", nodeId: "theme", path: ["tokens", "color", "accent"], value: "#b91c1c" }]);
  // It still waits: its visual-review warning holds it (M4-4), before the L3 rung limit would.
  assert.deepEqual([design.status, design.reason], ["awaiting_approval", "warnings"]);
  await assert.rejects(
    propose(w, w.agentL3, [{ op: "createNode", nodeId: "p", type: "policy", data: {} }]),
    (e: Error) => e instanceof PolicyDeniedError,
  );
});

await test("a rejected change set cannot be approved or published", async () => {
  const w = await world();
  const r = await propose(w, w.agentL1, [setProp("hero", "tone", "x")]);
  await assert.rejects(w.svc.reject(P, r.id, w.viewer, { reason: "no", kind: "wrong" }), (e: Error) => e instanceof PolicyDeniedError);
  assert.equal((await w.svc.reject(P, r.id, w.owner, { reason: "off brand", kind: "wrong" })).status, "rejected");
  await assert.rejects(w.svc.approve(P, r.id, w.owner), /only a change set awaiting approval/);
  await assert.rejects(w.svc.publish(P, r.id, "production"), /only an approved change set/);
  assert.equal(w.store.audit.at(-1)?.reason, "wrong: off brand", "the kind and the reason are audited");
  assert.deepEqual(w.store.sets.get(r.id)?.rejection, { reason: "off brand", kind: "wrong" }, "and stored on the change set");
});

/* ---------------- publish algorithm (SPEC §5.4) ---------------- */

await test("A1.3: a change to a different instance rebases and publishes; one to the same instance conflicts", async () => {
  const w = await world();
  const a = await propose(w, w.owner, [setProp("hero", "tone", "bold")]);
  const b = await propose(w, w.owner, [setProp("cta", "label", "Go")]);
  const c = await propose(w, w.owner, [setProp("hero", "tone", "cold")]);
  assert.equal((await w.svc.publish(P, a.id, "production")).status, "published");
  assert.equal((await w.svc.publish(P, b.id, "production")).status, "published");
  const main = (live(w, "home")?.slots as unknown as Record<string, Instance[]>).main;
  assert.deepEqual(
    main?.map((i) => i.props),
    [{ tone: "bold" }, { label: "Go" }],
  );
  assert.deepEqual(await w.svc.publish(P, c.id, "production"), { status: "conflict", with: [a.id] });
  assert.equal(status(w, c.id), "conflict");
  assert.match(w.store.sets.get(c.id)?.findings[0]?.message ?? "", /Propose this change again/);
  assert.equal((main?.[0]?.props as JsonObject).tone, "bold", "the conflicting change did not overwrite");
});

await test("overlapping fields conflict; sibling fields rebase", async () => {
  const w = await world();
  const whole = await propose(w, w.owner, [{ op: "setField", nodeId: "home", path: ["seo"], value: { title: "New" } }]);
  const inner = await propose(w, w.owner, [{ op: "setField", nodeId: "home", path: ["seo", "title"], value: "Other" }]);
  const sibling = await propose(w, w.owner, [{ op: "setField", nodeId: "home", path: ["title"], value: "T" }]);
  assert.equal((await w.svc.publish(P, whole.id, "production")).status, "published");
  assert.equal((await w.svc.publish(P, inner.id, "production")).status, "conflict");
  assert.equal((await w.svc.publish(P, sibling.id, "production")).status, "published");
  assert.deepEqual(live(w, "home")?.seo, { title: "New" });
});

await test("a rebase that no longer applies becomes invalid instead of publishing", async () => {
  const w = await world();
  const remove = await propose(w, w.owner, [{ op: "removeInstance", nodeId: "home", instanceId: "hero" }]);
  const addInto = await propose(w, w.owner, [
    { op: "addInstance", nodeId: "home", parentId: "hero", slot: "content", index: 0, instance: box("text") },
  ]);
  assert.equal((await w.svc.publish(P, remove.id, "production")).status, "published");
  const r = await w.svc.publish(P, addInto.id, "production");
  assert.equal(r.status, "invalid");
  assert.equal(r.status === "invalid" && r.findings[0]?.code, "instance.missing");
  assert.equal(status(w, addInto.id), "invalid");
});

await test("authorization is checked again at publish with current grants", async () => {
  const w = await world();
  const r = await propose(w, w.owner, [setProp("hero", "tone", "late")]);
  w.dir.add(w.owner, { role: "owner", granted: ["pages.write"], stepUp: true }); // publish revoked after proposal
  const commits = w.store.commits;
  assert.deepEqual(await w.svc.publish(P, r.id, "production"), { status: "awaiting_approval", reason: "capability_not_granted" });
  assert.equal(w.store.commits, commits, "nothing was committed");
  assert.equal(((live(w, "home")?.slots as unknown as Record<string, Instance[]>).main?.[0]?.props as JsonObject).tone, "warm");
});

await test("a frozen project refuses publish and keeps the change set approved", async () => {
  const w = await world();
  const r = await propose(w, w.owner, [setProp("hero", "tone", "x")]);
  w.dir.frozen = true;
  await assert.rejects(w.svc.publish(P, r.id, "production"), (e: Error) => e instanceof PolicyDeniedError && e.reason === "project_frozen");
  assert.equal(status(w, r.id), "approved");
  w.dir.frozen = false;
  assert.equal((await w.svc.publish(P, r.id, "production")).status, "published");
});

await test("a lost compare-and-swap retries and publishes on top of the winner", async () => {
  const w = await world();
  const mine = await propose(w, w.owner, [setProp("hero", "tone", "mine")]);
  const theirs = await propose(w, w.owner, [setProp("cta", "label", "theirs")]);
  let sneaked = false;
  w.store.beforePublish = async () => {
    if (sneaked) return;
    sneaked = true;
    assert.equal((await w.svc.publish(P, theirs.id, "production")).status, "published");
  };
  assert.equal((await w.svc.publish(P, mine.id, "production")).status, "published");
  const props = (live(w, "home")?.slots as unknown as Record<string, Instance[]>).main?.map((i) => i.props);
  assert.deepEqual(props, [{ tone: "mine" }, { label: "theirs" }]);
});

await test("publish gives up after three lost swaps and leaves the change set approved", async () => {
  const w = await world();
  const r = await propose(w, w.owner, [setProp("hero", "tone", "x")]);
  w.store.beforePublish = async () => {
    // Someone else keeps moving the pointer (to an identical version with no change set).
    const current = w.store.envs.get(`${P}:production`) as string;
    const copy = `${current}+`;
    const v = w.store.versions.get(current);
    assert.ok(v);
    w.store.versions.set(copy, { ...v, parent: current, changeSetId: null, seq: 1e9 + w.store.versions.size });
    w.store.envs.set(`${P}:production`, copy);
  };
  assert.deepEqual(await w.svc.publish(P, r.id, "production"), { status: "approved", busy: true });
  assert.equal(status(w, r.id), "approved");
});

await test("one change set cannot be published twice, even by two runners at once", async () => {
  const w = await world();
  const r = await propose(w, w.owner, [{ op: "setField", nodeId: "home", path: ["visits"], value: 1 }]);
  const commits = w.store.commits;
  const results = await Promise.allSettled([w.svc.publish(P, r.id, "production"), w.svc.publish(P, r.id, "production")]);
  assert.deepEqual(results.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(w.store.commits, commits + 1, "committed exactly once");
  assert.equal(status(w, r.id), "published");
});

await test("every decision is audited, denials included", async () => {
  const w = await world();
  const start = w.store.audit.length;
  const r = await propose(w, w.editor, [
    { op: "createNode", nodeId: "leads", type: "collection", data: { name: "leads", fields: { name: { type: "text", label: "Name" } } } },
  ]);
  await assert.rejects(w.svc.approve(P, r.id, w.editor));
  await w.svc.approve(P, r.id, w.owner);
  await w.svc.publish(P, r.id, "production");
  assert.deepEqual(
    w.store.audit.slice(start).map((a) => `${a.action}:${a.decision}`),
    ["change.propose:require_approval", "change.approve:deny", "change.approve:allow", "change.publish:allow"],
  );
  assert.ok(w.store.audit.slice(start).every((a) => a.changeSetId === r.id));
});

await test("calculators (M3-4): a formula that does not check or a failing test vector is refused; pages place only valid calculators", async () => {
  const w = await world();
  const tool = (formula: string, expect: number) => ({
    inputs: {
      price: { type: "number", label: "Price", min: 0 },
      qty: { type: "number", label: "Quantity", min: 1, integer: true, default: 1 },
    },
    outputs: [{ name: "total", label: "Total", formula, format: { style: "currency", currency: "USD" } }],
    tests: [{ inputs: { price: 9.99, qty: 3 }, expect: { total: expect } }],
  });
  const failing = await propose(w, w.owner, [{ op: "createNode", nodeId: "tool:total", type: "tool", data: tool("price * qty", 30) }]);
  assert.deepEqual([failing.status, failing.findings.map((f) => f.code)], ["invalid", ["tool.test"]]);
  assert.match(failing.findings[0]?.message ?? "", /"total" is 29\.97, expected 30/);
  const typo = await propose(w, w.owner, [{ op: "createNode", nodeId: "tool:total", type: "tool", data: tool("price * qtty", 29.97) }]);
  assert.match(typo.findings[0]?.message ?? "", /output "total", at character 9 of its formula: Unknown name "qtty"/);
  const placesMissing = await propose(w, w.owner, [
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: { id: "calc", component: "calculator@1", props: { tool: "tool:total" } },
    },
  ]);
  assert.deepEqual([placesMissing.status, placesMissing.findings[0]?.code], ["invalid", "tool.unknown"]);

  const ok = await propose(w, w.editor, [
    { op: "createNode", nodeId: "tool:total", type: "tool", data: tool("price * qty", 29.97) },
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: { id: "calc", component: "calculator@1", props: { tool: "tool:total" } },
    },
  ]);
  assert.equal(ok.status, "awaiting_approval", "a calculator is rung 3: an editor needs an owner or admin to approve");
  await assert.rejects(
    propose(w, w.agentL3, [{ op: "createNode", nodeId: "tool:other", type: "tool", data: tool("price", 9.99) }]),
    /capability_not_granted/,
    "deny by default",
  );
  await w.svc.approve(P, ok.id, w.owner);
  assert.equal((await w.svc.publish(P, ok.id, "production")).status, "published");

  const broken = await propose(w, w.owner, [
    { op: "setField", nodeId: "tool:total", path: ["outputs", 0, "formula"], value: "price + qty" },
  ]);
  assert.deepEqual([broken.status, broken.findings[0]?.code], ["invalid", "tool.test"], "a change that breaks a vector is refused");
  const deleted = await propose(w, w.owner, [{ op: "deleteNode", nodeId: "tool:total" }]);
  assert.deepEqual(
    [deleted.status, deleted.findings.map((f) => [f.code, f.nodeId, f.instanceId])],
    ["invalid", [["tool.unknown", "home", "calc"]]],
    "deleting a calculator a page places is refused, naming the page",
  );
});

await test("facts (M3-5): an agent never publishes a fact alone; pages show only approved facts; regulated text needs a fact", async () => {
  const w = await world();
  const fact = (key: string, extra: Record<string, unknown> = {}) => ({
    key,
    statement: "Rates start at 5.99% APR.",
    status: "approved",
    source: { url: "https://example.com/rates", retrievedAt: "2026-11-01" },
    reviewer: "Dana, compliance",
    reviewBy: "2099-01-01",
    ...extra,
  });
  const show = (id: string, key: string): Operation => ({
    op: "addInstance",
    nodeId: "home",
    parentId: null,
    slot: "main",
    index: 0,
    instance: { id, component: "fact@1", props: { fact: key } },
  });
  const riskOf = (id: string) => w.store.sets.get(id)?.classification.riskClass;
  // An agent may propose a fact, but a person approves it, at every autonomy level.
  const byAgent = await propose(w, w.agentL3, [{ op: "createNode", nodeId: "fact:apr", type: "fact", data: fact("apr.min") }]);
  assert.deepEqual([byAgent.status, riskOf(byAgent.id)], ["awaiting_approval", "data"]);
  await w.svc.approve(P, byAgent.id, w.owner);
  assert.equal((await w.svc.publish(P, byAgent.id, "production")).status, "published");

  const incomplete = await propose(w, w.owner, [
    { op: "createNode", nodeId: "fact:x", type: "fact", data: { key: "x", statement: "x", status: "approved" } },
  ]);
  assert.deepEqual([incomplete.status, incomplete.findings[0]?.code], ["invalid", "fact.invalid"]);
  const draft = await propose(w, w.owner, [
    { op: "createNode", nodeId: "fact:d", type: "fact", data: { key: "d", statement: "x", status: "draft" } },
    show("d1", "d"),
  ]);
  assert.deepEqual([draft.status, draft.findings.map((f) => f.code)], ["invalid", ["fact.unapproved"]]);
  const shown = await propose(w, w.owner, [show("rate", "apr.min")]);
  assert.equal(shown.status, "approved");
  await w.svc.publish(P, shown.id, "production");

  const retire = await propose(w, w.owner, [{ op: "setField", nodeId: "fact:apr", path: ["status"], value: "retired" }]);
  assert.deepEqual(
    [retire.status, retire.findings.map((f) => [f.code, f.nodeId, f.instanceId])],
    ["invalid", [["fact.unapproved", "home", "rate"]]],
    "retiring a fact a page shows is refused, naming the page",
  );

  // The content policy: a security-class node; adding a term warns about pages it would refuse.
  await w.svc.publish(P, (await propose(w, w.owner, [setProp("hero", "label", "Low APR, guaranteed")])).id, "production");
  const policy = await propose(w, w.owner, [
    { op: "createNode", nodeId: "policy:content", type: "policy", data: { regulatedTerms: ["APR", "guaranteed"] } },
  ]);
  assert.equal(riskOf(policy.id), "security");
  assert.deepEqual(
    policy.findings.map((f) => [f.level, f.code, f.instanceId]),
    [["warning", "fact.required", "hero"]],
  );
  assert.match(policy.findings[0]?.message ?? "", /^Under the new content policy: Instance "hero" says "APR"/);
  assert.equal((await w.svc.publish(P, policy.id, "production")).status, "published");
  const claim = await propose(w, w.owner, [setProp("cta", "label", "Approval GUARANTEED")]);
  assert.deepEqual(
    [claim.status, claim.findings.map((f) => [f.code, f.instanceId])],
    [
      "invalid",
      [
        ["fact.required", "hero"],
        ["fact.required", "cta"],
      ],
    ],
    "a changed page is checked whole: the text the policy warned about must go when the page next changes",
  );
  const fixed = await propose(w, w.owner, [setProp("hero", "label", "Low rates"), setProp("cta", "label", "Apply today")]);
  assert.equal(fixed.status, "approved", "other text is fine");
});

await test("combination pages (M3-5): thin ones must be noindex, and at most the weekly cap is published in 7 days", async () => {
  const w = await world();
  const tx = (state: string) => ({ state, service: "roofing" });
  const facts: Operation[] = ["texas", "ohio"].flatMap((state) =>
    [1, 2].map((i) => ({
      op: "createNode" as const,
      nodeId: `fact:${state}.${i}`,
      type: "fact" as const,
      data: {
        key: `${state}.${i}`,
        statement: `Fact ${i} about ${state}.`,
        status: "approved",
        source: { url: "https://example.com/s", retrievedAt: "2026-11-01" },
        reviewer: "Dana",
        reviewBy: "2099-01-01",
        scope: tx(state),
      },
    })),
  );
  const policy: Operation = {
    op: "createNode",
    nodeId: "policy:content",
    type: "policy",
    data: { programmatic: { minFacts: 2, weeklyCap: 2 } },
  };
  await w.svc.publish(P, (await propose(w, w.owner, [...facts, policy])).id, "production");
  const page = (id: string, state: string, keys: string[], extra: Record<string, unknown> = {}): Operation => ({
    op: "createNode",
    nodeId: id,
    type: "page",
    data: {
      title: `Roofing in ${state}`,
      combination: tx(state),
      slots: { content: keys.map((k, i) => ({ id: `f${i}`, component: "fact@1", props: { fact: k } })) },
      ...extra,
    } as JsonObject,
  });
  const thin = await propose(w, w.owner, [page("roof-tx", "texas", ["texas.1"])]);
  assert.deepEqual([thin.status, thin.findings.map((f) => f.code)], ["invalid", ["page.thin"]]);
  assert.match(thin.findings[0]?.message ?? "", /shows 1 approved fact specific to it; it needs 2/);
  const wrongScope = await propose(w, w.owner, [page("roof-tx", "texas", ["texas.1", "ohio.1"])]);
  assert.equal(wrongScope.status, "invalid", "another combination's facts do not count");
  const ok1 = await propose(w, w.owner, [page("roof-tx", "texas", ["texas.1", "texas.2"])]);
  assert.equal(ok1.status, "approved");
  await w.svc.publish(P, ok1.id, "production");
  const ok2 = await propose(w, w.owner, [page("roof-oh", "ohio", ["ohio.1"], { noindex: true })]);
  assert.equal(ok2.status, "approved", "a thin page may be published noindex");
  await w.svc.publish(P, ok2.id, "production");
  const over = await propose(w, w.owner, [page("roof-oh2", "ohio", ["ohio.1", "ohio.2"])]);
  assert.deepEqual([over.status, over.findings.map((f) => f.code)], ["invalid", ["programmatic.cap"]]);
  assert.match(
    over.findings[0]?.message ?? "",
    /adds 1 combination page, and 2 were published in the last 7 days; the content policy allows 2 a week/,
  );
});

await test("redirects (M3-6, T-32): only this site or an allowed host; never over a page; no chains", async () => {
  const w = await world();
  const svc = changeSetService({
    storage: w.store,
    changeSets: w.store,
    control: w.store,
    policy: w.dir,
    registry,
    redirectHosts: ["shop.example.com"],
  });
  const go = async (ops: Operation[]) => {
    const r = await svc.propose({ projectId: P, intent: "redirect", ops }, w.owner);
    return [r.status, r.findings.map((f) => f.code)];
  };
  const redirect = (path: string, data: JsonObject): Operation => ({
    op: "createNode",
    nodeId: `redirect:${path}`,
    type: "redirect",
    data,
  });
  assert.deepEqual(await go([redirect("/evil", { to: "https://evil.example/" })]), ["invalid", ["redirect.target"]]);
  assert.deepEqual(await go([redirect("/proto", { to: "//evil.example" })]), ["invalid", ["redirect.target"]]);
  assert.deepEqual(await go([redirect("/js", { to: "javascript:alert(1)" })]), ["invalid", ["redirect.target"]]);
  const shop = await svc.propose(
    { projectId: P, intent: "shop", ops: [redirect("/shop", { to: "https://shop.example.com/cart", permanent: false })] },
    w.owner,
  );
  assert.equal(shop.status, "approved");
  await svc.publish(P, shop.id, "production");
  assert.deepEqual(await go([redirect("/old", { to: "/shop" })]), ["invalid", ["redirect.chain"]], "no chains");
  assert.deepEqual(
    await go([
      {
        op: "createNode",
        nodeId: "shop-page",
        type: "page",
        data: { title: "Shop", slots: { main: [box("s1")] } } as unknown as JsonObject,
      },
      { op: "createNode", nodeId: "route:/shop", type: "route", data: { page: "shop-page" } },
    ]),
    ["invalid", ["redirect.conflict"]],
    "a page cannot take a redirect's path",
  );
  // The default service allows no outside host at all.
  const plain = await propose(w, w.owner, [redirect("/shop2", { to: "https://shop.example.com/" })]);
  assert.deepEqual([plain.status, plain.findings[0]?.code], ["invalid", "redirect.target"]);
});

await test("assets (M3-6): an asset node names an uploaded file as stored; pages link only to the version's assets", async () => {
  const w = await world();
  const svc = changeSetService({ storage: w.store, changeSets: w.store, control: w.store, policy: w.dir, registry, blobs: w.store });
  const sha = "e".repeat(64);
  await w.store.putBlob(P, { sha256: sha, type: "image/webp", width: 800, height: 600, bytes: new Uint8Array([1, 2, 3]) });
  const asset = (data: JsonObject): Operation => ({ op: "createNode", nodeId: "asset:hero", type: "asset", data });
  const go = async (ops: Operation[]) => {
    const r = await svc.propose({ projectId: P, intent: "asset", ops }, w.owner);
    return { r, codes: r.findings.map((f) => f.code) };
  };
  assert.deepEqual((await go([asset({ blob: "f".repeat(64), type: "image/webp", width: 800, height: 600 })])).codes, ["asset.missing"]);
  assert.deepEqual((await go([asset({ blob: sha, type: "image/png", width: 800, height: 600 })])).codes, ["asset.mismatch"]);
  assert.deepEqual((await go([asset({ blob: sha, type: "image/webp", width: 800, height: 600, url: "x" })])).codes, ["asset.invalid"]);
  assert.deepEqual((await go([setProp("hero", "label", `/_enid/assets/${sha}.webp`)])).codes, ["asset.unknown"], "not in the version yet");
  const both = await go([
    asset({ blob: sha, type: "image/webp", width: 800, height: 600 }),
    setProp("hero", "label", `/_enid/assets/${sha}.webp`),
  ]);
  assert.equal(both.r.status, "approved", "the asset and the page that uses it, in one change");
  await svc.publish(P, both.r.id, "production");
  assert.deepEqual((await go([setProp("cta", "label", `/_enid/assets/${sha}.png`)])).codes, ["asset.unknown"], "the wrong extension");
  const removed = await go([{ op: "deleteNode", nodeId: "asset:hero" }]);
  assert.deepEqual(
    removed.r.findings.map((f) => [f.code, f.nodeId]),
    [["asset.unknown", "home"]],
    "removing an asset a page links to is refused, naming the page",
  );
  // Without a blob store, no asset can be checked, so none is accepted.
  const plain = await propose(w, w.owner, [
    { ...asset({ blob: sha, type: "image/webp", width: 800, height: 600 }), nodeId: "asset:other" } as Operation,
  ]);
  assert.deepEqual([plain.status, plain.findings[0]?.code], ["invalid", "asset.missing"]);
});

await test("SEO (M3-7): seo settings are checked, a canonical names a page, and removing a canonical page is refused", async () => {
  const w = await world();
  const seo = (value: unknown): Operation => ({ op: "setField", nodeId: "home", path: ["seo"], value: value as JsonObject });
  const bad = await propose(w, w.owner, [seo({ title: "x", jsonLd: { "@type": "Thing" } })]);
  assert.deepEqual([bad.status, bad.findings[0]?.code], ["invalid", "seo.invalid"], "no free JSON-LD");
  const missing = await propose(w, w.owner, [seo({ canonical: "/nope" })]);
  assert.deepEqual([missing.status, missing.findings[0]?.code], ["invalid", "seo.canonical"]);
  const about: Operation[] = [
    { op: "createNode", nodeId: "about", type: "page", data: { title: "About", slots: { main: [box("a1")] } } as unknown as JsonObject },
    { op: "createNode", nodeId: "route:/about", type: "route", data: { page: "about" } },
  ];
  const ok = await propose(w, w.owner, [
    ...about,
    seo({ title: "Home", canonical: "/about", structured: { type: "faq", questions: [{ question: "Q?", answer: "A." }] } }),
  ]);
  assert.equal(ok.status, "approved", JSON.stringify(ok.findings));
  await w.svc.publish(P, ok.id, "production");
  const gone = await propose(w, w.owner, [{ op: "deleteNode", nodeId: "route:/about" }]);
  assert.deepEqual(
    [gone.status, gone.findings.map((f) => [f.code, f.nodeId])],
    ["invalid", [["seo.canonical", "home"]]],
    "removing the page another names as canonical is refused, naming that page",
  );
});

await test("theme tokens (M3-1): an unreadable or malformed theme is refused; a valid one is rung 2 and waits for approval", async () => {
  const w = await world();
  const unreadable = await propose(w, w.owner, [{ op: "setField", nodeId: "theme", path: ["tokens", "color", "text"], value: "#d4d4d4" }]);
  assert.equal(unreadable.status, "invalid");
  assert.ok(unreadable.findings.length > 0 && unreadable.findings.every((f) => f.code === "theme.contrast" && f.nodeId === "theme"));
  const css = await propose(w, w.owner, [
    { op: "setField", nodeId: "theme", path: ["tokens", "color", "accent"], value: "#000;}body{x:y}" },
  ]);
  assert.deepEqual([css.status, css.findings[0]?.code], ["invalid", "theme.invalid"]);
  const second = await propose(w, w.owner, [{ op: "createNode", nodeId: "dark", type: "theme", data: { tokens: {} } }]);
  assert.deepEqual([second.status, second.findings[0]?.code], ["invalid", "theme.id"]);
  const ok = await propose(w, w.agentL3, [{ op: "setField", nodeId: "theme", path: ["tokens", "radius"], value: "lg" }]);
  assert.equal(ok.status, "awaiting_approval", "design (rung 2) is never automatic for an agent");
  assert.deepEqual(
    ok.findings.map((f) => [f.level, f.code]),
    [["warning", "visual.review"]],
    "it tells the approver to compare the pages visually",
  );
  assert.deepEqual(live(w, "theme"), { tokens: { color: { accent: "#047857" } } }, "nothing refused or waiting reached the live theme");
});

await test("composites (M3-1): a page can use one; a change that would break a page using it is refused; an agent's always waits", async () => {
  const w = await world();
  const banner = (props: Record<string, unknown>, label: unknown = { $prop: "headline" }) => ({
    name: "site.banner",
    version: 1,
    props,
    slots: { root: [{ id: "b", component: "core.box@1", props: { label, tone: "warm" } }] },
  });
  const created = await propose(w, w.owner, [
    { op: "createNode", nodeId: "component:banner", type: "component", data: banner({ headline: { type: "text", max: 80 } }) },
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: { id: "top", component: "site.banner@1", props: { headline: "Sale" } },
    },
  ]);
  assert.equal(created.status, "approved", JSON.stringify(created.findings));
  assert.equal((await w.svc.publish(P, created.id, "production")).status, "published");

  // Removing the prop the page sets would leave the page with an unknown prop: refused, naming the page.
  const breaking = await propose(w, w.owner, [
    { op: "setField", nodeId: "component:banner", path: ["props"], value: { title: { type: "text", max: 80 } } },
  ]);
  assert.equal(breaking.status, "invalid");
  assert.deepEqual(
    breaking.findings.map((f) => [f.nodeId, f.code]),
    [
      ["component:banner", "composite.binding"],
      ["home", "component.unknown"],
    ],
    "the composite no longer holds together, so the page using it fails too",
  );
  // A rename that leaves the composite valid still breaks the page that sets the old prop.
  const renamed = await propose(w, w.owner, [
    { op: "setField", nodeId: "component:banner", path: ["props"], value: { title: { type: "text", max: 80 } } },
    { op: "setProp", nodeId: "component:banner", instanceId: "b", prop: "label", value: { $prop: "title" } },
  ]);
  assert.equal(renamed.status, "invalid");
  assert.deepEqual(
    renamed.findings.map((f) => [f.nodeId, f.code]).sort(),
    [
      ["home", "prop.invalid"],
      ["home", "prop.unknown"],
    ],
    "the untouched page is re-checked against the changed composite",
  );

  // A page cannot use a composite that does not exist, or set a prop it does not declare.
  const unknown = await propose(w, w.owner, [
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: { id: "x", component: "site.nope@1", props: {} },
    },
  ]);
  assert.deepEqual([unknown.status, unknown.findings[0]?.code], ["invalid", "component.unknown"]);

  // A composite is rung 5: an agent's change to one always waits for approval.
  w.dir.add({ type: "agent", id: "core.design" }, { granted: ["components.write", "publish"], autonomy: "L3" });
  const byAgent = await propose(w, { type: "agent", id: "core.design" }, [
    { op: "setField", nodeId: "component:banner", path: ["description"], value: "The top banner" },
  ]);
  assert.equal(byAgent.status, "awaiting_approval");
  assert.match(byAgent.findings[0]?.message ?? "", /enid preview <change set id> --visual/);
  assert.equal((live(w, "component:banner") as { description?: string }).description, undefined, "nothing waiting reached the live graph");
});

await test("testimonials (M3-14): one cites a consented record from a testimonials collection; a person approves it; publish checks the record again", async () => {
  const w = await world();
  const said = {
    name: "testimonials",
    testimonials: true,
    fields: {
      quote: { type: "longtext", label: "Your words", personal: false },
      displayName: { type: "text", label: "Name to show", personal: false },
    },
  };
  const leads = { name: "leads", fields: { note: { type: "longtext", label: "Note" } } };
  const setup = await propose(w, w.owner, [
    { op: "createNode", nodeId: "collection:testimonials", type: "collection", data: said },
    { op: "createNode", nodeId: "collection:leads", type: "collection", data: leads },
  ]);
  assert.equal((await w.svc.publish(P, setup.id, "production")).status, "published");
  const consent = (publish: boolean) => ({
    text: "You may publish this.",
    version: "t1",
    acceptedAt: "2026-11-24T10:00:00.000Z",
    ...(publish ? { publish: true as const } : {}),
  });
  const record = async (key: string, collection: string, publish: boolean) =>
    (
      await w.store.insertRecord({
        projectId: P,
        collection,
        data: { quote: "Fixed in an hour.", displayName: "Maria G." },
        pii: null,
        consent: consent(publish),
        source: "form:form:t@v1",
        idempotencyKey: `key-${key}-0000000000`,
        deleteAfter: null,
        jobs: [],
      })
    ).id;
  const good = await record("good", "testimonials", true);
  const noConsent = await record("noconsent", "testimonials", false);
  const lead = await record("lead", "leads", true);
  const cite = (nodeId: string, rec: string, st = "draft"): Operation => ({
    op: "createNode",
    nodeId,
    type: "testimonial",
    data: { record: rec, status: st },
  });
  const place = (id: string, testimonial: string): Operation => ({
    op: "addInstance",
    nodeId: "home",
    parentId: null,
    slot: "main",
    index: 0,
    instance: { id, component: "testimonial@1", props: { testimonial } },
  });
  const riskOf = (id: string) => w.store.sets.get(id)?.classification.riskClass;
  const problem = async (ops: Operation[]) => {
    const r = await propose(w, w.owner, ops);
    assert.equal(r.status, "invalid", JSON.stringify(r));
    return r.findings.map((f) => [f.code, f.message]);
  };

  // A record that cannot back one is refused, saying why.
  assert.match(
    String((await problem([cite("testimonial:x", "00000000-0000-4000-8000-000000000000")]))[0]?.[1]),
    /does not exist in this project/,
  );
  assert.match(String((await problem([cite("testimonial:x", noConsent)]))[0]?.[1]), /consent does not let the site publish/);
  assert.match(String((await problem([cite("testimonial:x", lead)]))[0]?.[1]), /not in a testimonials collection/);
  assert.deepEqual((await problem([cite("testimonial:x", lead)]))[0]?.[0], "testimonial.record");

  // An agent may cite one, but a person approves it, at every autonomy level.
  const byAgent = await propose(w, w.agentL3, [cite("testimonial:maria", good)]);
  assert.deepEqual([byAgent.status, riskOf(byAgent.id)], ["awaiting_approval", "data"]);
  await w.svc.approve(P, byAgent.id, w.owner);
  assert.equal((await w.svc.publish(P, byAgent.id, "production")).status, "published");

  // A page places only an approved one.
  assert.deepEqual((await problem([place("t1", "testimonial:maria")]))[0]?.[0], "testimonial.reference");
  const shown = await propose(w, w.owner, [
    { op: "setField", nodeId: "testimonial:maria", path: ["status"], value: "approved" },
    place("t1", "testimonial:maria"),
  ]);
  assert.equal(shown.status, "approved");
  // The record is erased before the publish: the publish checks it again and refuses.
  const index = w.store.records.findIndex((r) => r.id === good);
  const erased = w.store.records.splice(index, 1);
  const refused = await w.svc.publish(P, shown.id, "production");
  assert.equal(refused.status, "invalid");
  assert.match(JSON.stringify(refused), /does not exist in this project/);
  w.store.records.splice(index, 0, ...erased);
  const again = await propose(w, w.owner, [
    { op: "setField", nodeId: "testimonial:maria", path: ["status"], value: "approved" },
    place("t1", "testimonial:maria"),
  ]);
  assert.equal((await w.svc.publish(P, again.id, "production")).status, "published");

  // Taking one down is never blocked, even after its record is gone; the page must stop placing it first.
  w.store.records.splice(
    w.store.records.findIndex((r) => r.id === good),
    1,
  );
  assert.deepEqual(
    (await problem([{ op: "setField", nodeId: "testimonial:maria", path: ["status"], value: "retired" }])).map(([c]) => c),
    ["testimonial.reference"],
    "retiring one a page places is refused, naming the page",
  );
  const down = await propose(w, w.owner, [
    { op: "removeInstance", nodeId: "home", instanceId: "t1" },
    { op: "setField", nodeId: "testimonial:maria", path: ["status"], value: "retired" },
  ]);
  assert.equal(down.status, "approved");

  // Without the records store, a deployment cannot check testimonials and refuses them.
  const blind = changeSetService({ storage: w.store, changeSets: w.store, control: w.store, policy: w.dir, registry, history: w.store });
  const r = await blind.propose({ projectId: P, intent: "test", ops: [cite("testimonial:y", noConsent)] }, w.owner);
  assert.equal(r.status, "invalid");
  assert.match(r.findings[0]?.message ?? "", /This deployment cannot check testimonials\. Pass the records store to changeSetService\./);
});

await test("trees inside composites are checked too: facts and testimonials placed in one, and a testimonial bound to a prop", async () => {
  const w = await world();
  const composite = (id: string, root: unknown[], props: Record<string, unknown> = {}): Operation => ({
    op: "createNode",
    nodeId: id,
    type: "component",
    data: { name: id.replace("component:", "site."), version: 1, props, slots: { root } } as JsonObject,
  });
  const codes = async (ops: Operation[]) => {
    const r = await propose(w, w.owner, ops);
    assert.equal(r.status, "invalid", JSON.stringify(r));
    return r.findings.map((f) => f.code);
  };
  assert.deepEqual(
    await codes([composite("component:quotes", [{ id: "t", component: "testimonial@1", props: { testimonial: "testimonial:none" } }])]),
    ["testimonial.reference"],
  );
  assert.deepEqual(await codes([composite("component:rate", [{ id: "f", component: "fact@1", props: { fact: "apr.none" } }])]), [
    "fact.unknown",
  ]);
  const bound = await propose(w, w.owner, [
    composite("component:quote", [{ id: "t", component: "testimonial@1", props: { testimonial: { $prop: "which" } } }], {
      which: { type: "text", max: 100 },
    }),
  ]);
  assert.deepEqual([bound.status, bound.findings.map((f) => f.code)], ["invalid", ["testimonial.binding"]]);
  assert.match(bound.findings[0]?.message ?? "", /names its testimonial directly/);
});

await test("a fact key passed to a composite is checked like one placed directly: on pages, in defaults, and when the fact or composite changes", async () => {
  const w = await world();
  const fact = (key: string, status = "approved") => ({
    op: "createNode" as const,
    nodeId: `fact:${key}`,
    type: "fact" as const,
    data: {
      key,
      statement: `Statement ${key}.`,
      status,
      ...(status === "approved"
        ? { source: { url: "https://example.com/source", retrievedAt: "2026-11-01" }, reviewer: "Dana, compliance", reviewBy: "2099-01-01" }
        : {}),
    },
  });
  const stat = (props: Record<string, unknown>, bind = true): Operation => ({
    op: "createNode",
    nodeId: "component:stat",
    type: "component",
    data: {
      name: "site.stat",
      version: 1,
      props,
      slots: {
        root: [
          bind
            ? { id: "f", component: "fact@1", props: { fact: { $prop: "key" } } }
            : { id: "t", component: "core.box@1", props: { label: { $prop: "key" } } },
        ],
      },
    } as JsonObject,
  });
  const place = (id: string, key?: string): Operation => ({
    op: "addInstance",
    nodeId: "home",
    parentId: null,
    slot: "main",
    index: 0,
    instance: { id, component: "site.stat@1", props: key === undefined ? {} : { key } },
  });
  const codes = (r: { findings: { code: string; nodeId?: string; instanceId?: string }[] }) =>
    r.findings.map((x) => [x.code, x.nodeId, x.instanceId]);
  const keyProp = { key: { type: "text", max: 100 } };
  const base = await propose(w, w.owner, [fact("a"), fact("d", "draft"), stat(keyProp)]);
  assert.equal(base.status, "approved", JSON.stringify(base.findings));
  await w.svc.publish(P, base.id, "production");

  // On a page: a draft or unknown key through the composite is refused; an approved one publishes.
  const draft = await propose(w, w.owner, [place("s1", "d")]);
  assert.deepEqual([draft.status, codes(draft)], ["invalid", [["fact.unapproved", "home", "s1"]]]);
  const unknown = await propose(w, w.owner, [place("s1", "nope")]);
  assert.deepEqual([unknown.status, codes(unknown)], ["invalid", [["fact.unknown", "home", "s1"]]]);
  const shown = await propose(w, w.owner, [place("s1", "a")]);
  assert.equal(shown.status, "approved");
  await w.svc.publish(P, shown.id, "production");

  // Retiring the fact re-checks the page that reaches it through the composite.
  const retire = await propose(w, w.owner, [{ op: "setField", nodeId: "fact:a", path: ["status"], value: "retired" }]);
  assert.deepEqual([retire.status, codes(retire)], ["invalid", [["fact.unapproved", "home", "s1"]]], "the page is named");

  // A default bound to fact@1 is checked on the composite, and on a page that leaves the prop out.
  const defaulted = { ...stat({ key: { type: "text", max: 100, default: "d" } }), nodeId: "component:stat2" } as Operation & {
    data: JsonObject;
  };
  defaulted.data = { ...defaulted.data, name: "site.stat2" };
  const withDefault = await propose(w, w.owner, [defaulted]);
  assert.equal(withDefault.status, "invalid");
  assert.deepEqual(
    withDefault.findings.map((x) => [x.code, x.nodeId]),
    [["fact.unapproved", "component:stat2"]],
  );
  assert.match(withDefault.findings[0]?.message ?? "", /^The default of prop "key" shows fact "d", which is draft\./);
});

await test("a composite that starts passing a prop to fact@1 re-checks the pages that give it a value", async () => {
  const w = await world();
  const stat = (): Operation => ({
    op: "createNode",
    nodeId: "component:stat",
    type: "component",
    data: {
      name: "site.stat",
      version: 1,
      props: { key: { type: "text", max: 100 } },
      slots: { root: [{ id: "t", component: "core.box@1", props: { label: { $prop: "key" } } }] },
    } as JsonObject,
  });
  const first = await propose(w, w.owner, [
    stat(),
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: { id: "s1", component: "site.stat@1", props: { key: "plain text" } },
    },
  ]);
  assert.equal(first.status, "approved", JSON.stringify(first.findings));
  await w.svc.publish(P, first.id, "production");
  // The composite's tree changes with the instance operations, as any tree does.
  const rebound = await propose(w, w.owner, [
    {
      op: "addInstance",
      nodeId: "component:stat",
      parentId: null,
      slot: "root",
      index: 0,
      instance: { id: "f", component: "fact@1", props: { fact: { $prop: "key" } } },
    },
    { op: "removeInstance", nodeId: "component:stat", instanceId: "t" },
  ]);
  assert.equal(rebound.status, "invalid");
  assert.ok(
    rebound.findings.some((x) => x.code === "fact.unknown" && x.nodeId === "home" && x.instanceId === "s1"),
    `the page using the composite is named: ${JSON.stringify(rebound.findings)}`,
  );
});

await test("a composite's change answers only for what it does: not for a stale fact elsewhere on a page; and pages using an outer composite are re-checked", async () => {
  let clock = new Date("2026-11-01T12:00:00Z");
  const store = new MemoryStore();
  const dir = new Directory();
  const svc = changeSetService({
    storage: store,
    changeSets: store,
    control: store,
    policy: dir,
    registry,
    history: store,
    records: store,
    now: () => clock,
  });
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ALL, stepUp: true });
  store.bootstrap(P);
  const comp = (id: string, name: string, props: Record<string, unknown>, root: unknown[]): Operation => ({
    op: "createNode",
    nodeId: id,
    type: "component",
    data: { name, version: 1, props, slots: { root } } as JsonObject,
  });
  const seed = await svc.propose(
    {
      projectId: P,
      intent: "seed",
      ops: [
        {
          op: "createNode",
          nodeId: "fact:s",
          type: "fact",
          data: {
            key: "s",
            statement: "Soon stale.",
            status: "approved",
            source: { url: "https://example.com/s", retrievedAt: "2026-10-01" },
            reviewer: "Dana",
            reviewBy: "2026-11-15",
          },
        },
        comp("component:inner", "site.inner", { key: { type: "text", max: 100 } }, [
          { id: "t", component: "core.box@1", props: { label: { $prop: "key" } } },
        ]),
        comp("component:outer", "site.outer", { k: { type: "text", max: 100 } }, [
          { id: "n", component: "site.inner@1", props: { key: { $prop: "k" } } },
        ]),
        {
          op: "createNode",
          nodeId: "home",
          type: "page",
          data: {
            title: "Home",
            slots: {
              main: [
                { id: "stale-fact", component: "fact@1", props: { fact: "s" } },
                { id: "o1", component: "site.outer@1", props: { k: "plain" } },
              ],
            },
          } as JsonObject,
        },
      ],
    },
    owner,
  );
  assert.equal(seed.status, "approved", JSON.stringify(seed.findings));
  await svc.publish(P, seed.id, "production");
  clock = new Date("2026-12-01T12:00:00Z"); // fact s is past its review-by date now

  // A cosmetic change to the inner composite: the page's stale fact is not this change's business.
  const cosmetic = await svc.propose(
    { projectId: P, intent: "tone", ops: [{ op: "setProp", nodeId: "component:inner", instanceId: "t", prop: "tone", value: "warm" }] },
    owner,
  );
  assert.equal(cosmetic.status, "approved", `refused for something it did not do: ${JSON.stringify(cosmetic.findings)}`);

  // The inner composite starts passing its prop to fact@1: the page reaches it through the outer one.
  const rebound = await svc.propose(
    {
      projectId: P,
      intent: "bind",
      ops: [
        {
          op: "addInstance",
          nodeId: "component:inner",
          parentId: null,
          slot: "root",
          index: 0,
          instance: { id: "f", component: "fact@1", props: { fact: { $prop: "key" } } },
        },
        { op: "removeInstance", nodeId: "component:inner", instanceId: "t" },
      ],
    },
    owner,
  );
  assert.equal(rebound.status, "invalid");
  assert.deepEqual(
    rebound.findings.map((x) => [x.code, x.nodeId, x.instanceId]),
    [["fact.unknown", "home", "o1"]],
    "the page using only the outer composite is named, for the key it passes; its stale fact is not",
  );
});

await test("embeds (M3-14): validation refuses a provider the site does not allow, on pages and through composites", async () => {
  const w = await world();
  const video = (id: string, provider: unknown): Operation => ({
    op: "addInstance",
    nodeId: "home",
    parentId: null,
    slot: "main",
    index: 0,
    instance: { id, component: "embed@1", props: { provider, id: "dQw4w9WgXcQ", title: "Our work" } },
  });
  assert.equal((await propose(w, w.owner, [video("v1", "youtube")])).status, "approved");
  const vimeo = await propose(w, w.owner, [video("v2", "vimeo")]);
  assert.deepEqual([vimeo.status, vimeo.findings.map((f) => f.code)], ["invalid", ["embed.provider"]]);
  assert.match(
    vimeo.findings[0]?.message ?? "",
    /uses vimeo, which this site does not allow\. Add it to embeds in createEnidApp and enidProxy\./,
  );
  const player = (options: string[]): Operation => ({
    op: "createNode",
    nodeId: "component:player",
    type: "component",
    data: {
      name: "site.player",
      version: 1,
      props: { provider: { type: "enum", options } },
      slots: { root: [{ id: "e", component: "embed@1", props: { provider: { $prop: "provider" }, id: "dQw4w9WgXcQ", title: "x" } }] },
    } as JsonObject,
  });
  assert.equal((await propose(w, w.owner, [player(["youtube"])])).status, "approved", "a binding whose every option is allowed");
  const loose = await propose(w, w.owner, [player(["youtube", "vimeo"])]);
  assert.deepEqual(
    [loose.status, loose.findings.map((f) => f.code)],
    ["invalid", ["embed.provider"]],
    "a binding that could pick a provider the site does not allow",
  );
  const none = changeSetService({ storage: w.store, changeSets: w.store, control: w.store, policy: w.dir, registry, history: w.store });
  const denied = await none.propose({ projectId: P, intent: "t", ops: [video("v3", "youtube")] }, w.owner);
  assert.deepEqual([denied.status, denied.findings[0]?.code], ["invalid", "embed.provider"], "without embeds, no provider is allowed");
});

await test("M4-2: a tainted run's change set is marked; only a person approves or publishes it; its revisions are marked", async () => {
  const w = await world();
  const tainted = w.dir.add(
    { type: "agent", id: "core.reader", runId: "run-t" },
    { granted: ["pages.write", "publish"], autonomy: "L3", tainted: true },
  );
  const edit = (label: string): Operation[] => [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "label", value: label }];

  // Input cannot set the mark.
  await assert.rejects(
    w.svc.propose({ projectId: P, intent: "t", ops: edit("x"), tainted: false }, tainted),
    (e: unknown) => e instanceof ChangeSetError && e.code === "input.invalid",
  );
  // An L3 agent proposing while tainted is marked and never auto-published.
  const r = await w.svc.propose({ projectId: P, intent: "from a lead", ops: edit("From a lead") }, tainted);
  assert.equal(r.status, "awaiting_approval");
  assert.equal((await w.store.getChangeSet(P, r.id))?.tainted, true);
  // From outside: an external agent's or a linked app's proposal is untrusted content, so it is marked.
  for (const type of ["external-agent", "app"] as const) {
    const peer = w.dir.add({ type, id: `peer.${type}` }, { granted: ["pages.write"], linkAccess: "live" });
    const fromPeer = await w.svc.propose({ projectId: P, intent: "from a peer", ops: edit(`From ${type}`) }, peer);
    assert.equal((await w.store.getChangeSet(P, fromPeer.id))?.tainted, true, `${type}: marked`);
  }
  // M4-9: without a live connection a linked app's proposal is not even stored, whatever it is granted.
  const stranger = w.dir.add({ type: "app", id: "stranger.app" }, { granted: ["pages.write"] });
  await assert.rejects(
    w.svc.propose({ projectId: P, intent: "from a stranger", ops: edit("From a stranger") }, stranger),
    (e: unknown) => e instanceof PolicyDeniedError && e.reason === "no_live_link",
  );
  const clean = await w.svc.propose({ projectId: P, intent: "clean", ops: edit("Clean") }, w.agentL3);
  assert.equal((await w.store.getChangeSet(P, clean.id))?.tainted, false, "an untainted run's change set is not marked");

  // approve: no agent, even an untainted L3 one with publish, approves it; a person does.
  await assert.rejects(
    w.svc.approve(P, r.id, w.agentL3),
    (e: unknown) => e instanceof PolicyDeniedError && e.reason === "tainted_change_set",
  );
  // publishAs: the same for publishing on request.
  await assert.rejects(
    w.svc.publishAs(P, r.id, "production", w.agentL3),
    (e: unknown) => e instanceof PolicyDeniedError && e.reason === "tainted_change_set",
  );
  assert.equal((await w.svc.approve(P, r.id, w.editor)).status, "approved", "a signed-in person approves it with their usual rules");
  const pub = await w.svc.publish(P, r.id, "production");
  assert.equal(pub.status, "published");
  const live = await w.store.getPublishedVersion(P, "production");
  assert.equal((await w.store.readNode(P, live as string, "home"))?.tainted, true, "its revision of home is marked");
  assert.equal((await w.store.readNode(P, live as string, "theme"))?.tainted, false, "nodes it did not change are not");
  // A person's later edit of one prop leaves the rest of the text as the tainted run wrote it: the mark stays.
  const touch = await w.svc.propose(
    {
      projectId: P,
      intent: "a person edits one prop",
      ops: [{ op: "setProp", nodeId: "home", instanceId: "cta", prop: "label", value: "Call us" }],
    },
    w.owner,
  );
  assert.equal((await w.svc.publish(P, touch.id, "production")).status, "published");
  const after = (await w.store.getPublishedVersion(P, "production")) as string;
  assert.equal((await w.store.readNode(P, after, "home"))?.tainted, true, "a clean edit never clears a mark");

  // publish's own decision: a tainted change set approved without a person is never published,
  // even when its principal is the system.
  const sys: ActorRef = { type: "system", id: "watch" };
  w.dir.add(sys, { granted: [] });
  const base = (await w.store.getPublishedVersion(P, "production")) as string;
  const sneaked = await w.store.createChangeSet({
    projectId: P,
    baseVersion: base,
    actor: sys,
    intent: "sneaked",
    ops: edit("Sneaked"),
    status: "approved",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: ["home"] },
    findings: [],
    tainted: true,
  });
  const out = await w.svc.publish(P, sneaked, "production");
  assert.deepEqual(out, { status: "awaiting_approval", reason: "tainted_change_set" });
  assert.equal(await w.store.getPublishedVersion(P, "production"), base, "nothing was published");
});

await test("step 2 (M4-4): a warning a change adds holds an agent at every level, never a person; old findings are not reported again", async () => {
  const w = await world();
  // The seed page already fails SEO lint (a four-letter title, no description): that does not hold this.
  const clean = await propose(w, w.agentL3, [setProp("cta", "label", "Get a quote")]);
  assert.deepEqual([clean.status, clean.findings], ["approved", []]);
  // A leftover TODO is new: the L3 agent's change waits, with the warning and its fix.
  const todo = await propose(w, w.agentL3, [setProp("cta", "label", "TODO")]);
  assert.deepEqual([todo.status, todo.reason], ["awaiting_approval", "warnings"]);
  assert.deepEqual(
    todo.findings.map((f) => [f.level, f.step, f.code]),
    [["warning", "quality", "artifact.text"]],
  );
  // A person's change with the same warning is not held.
  const owner = await propose(w, w.owner, [setProp("cta", "label", "TODO")]);
  assert.equal(owner.status, "approved");
  // Approval and publish decide again from a fresh validation: the agent still cannot approve its own.
  await assert.rejects(w.svc.approve(P, todo.id, w.agentL3), (e: Error) => e instanceof PolicyDeniedError);
  assert.equal((await w.svc.approve(P, todo.id, w.owner)).status, "approved");
  assert.equal((await w.svc.publish(P, todo.id, "production")).status, "published", "a person approved it");
});

await test("L2 (M4-4): a low-risk metadata fix publishes, computed by classify(); anything more waits", async () => {
  const w = await world();
  const l2 = w.dir.add({ type: "agent", id: "core.meta" }, { granted: ["pages.write", "publish"], autonomy: "L2" });
  const meta = await propose(w, l2, [{ op: "setField", nodeId: "home", path: ["seo", "title"], value: "Roof repairs in Leeds" }]);
  assert.deepEqual([meta.status, meta.reason], ["approved", "autonomy_low_risk"]);
  assert.equal((await w.svc.publish(P, meta.id, "production")).status, "published");
  const more = await propose(w, l2, [setProp("hero", "tone", "x")]);
  assert.deepEqual([more.status, more.reason], ["awaiting_approval", "autonomy_l2_limit"]);
});

await test("policy:quality sets the page budget; one that does not parse makes the change invalid", async () => {
  const w = await world();
  const bad = await propose(w, w.owner, [{ op: "createNode", nodeId: "policy:quality", type: "policy", data: { maxImages: "many" } }]);
  assert.equal(bad.status, "invalid");
  assert.equal(bad.findings[0]?.code, "quality.policy");
});

await test("a finding is the same one only at the same place: a second TODO in another instance holds an agent", async () => {
  const w = await world();
  const seeded = await propose(w, w.owner, [setProp("hero", "label", "TODO")]);
  assert.equal((await w.svc.publish(P, seeded.id, "production")).status, "published");
  // The page already holds a TODO in hero.label; a new box with its own TODO is a new finding.
  const added = await propose(w, w.agentL3, [
    { op: "addInstance", nodeId: "home", parentId: null, slot: "main", index: 2, instance: box("prices", { label: "TODO: real prices" }) },
  ]);
  assert.deepEqual([added.status, added.reason], ["awaiting_approval", "warnings"]);
  assert.deepEqual(
    added.findings.map((f) => [f.code, f.instanceId]),
    [["artifact.text", "prices"]],
  );
  // An edit to the instance that already had one is not held for it again.
  const same = await propose(w, w.agentL3, [setProp("hero", "label", "TODO: soon")]);
  assert.equal(same.status, "approved");
});

await test("L2 (M4-4), end to end: alt text and an internal link target publish on their own; a link off the site waits", async () => {
  const w = await world();
  const page = await propose(w, w.owner, [
    {
      op: "createNode",
      nodeId: "gallery",
      type: "page",
      data: {
        title: "Gallery",
        slots: {
          main: [
            { id: "pic", component: "image@1", props: { src: "/roof.png", alt: "old" } },
            { id: "go", component: "link@1", props: { href: "/old", text: "See our prices" } },
          ],
        },
      },
    },
  ]);
  assert.equal((await w.svc.publish(P, page.id, "production")).status, "published");
  const l2 = w.dir.add({ type: "agent", id: "core.meta" }, { granted: ["pages.write", "publish"], autonomy: "L2" });
  const alt = await propose(w, l2, [{ op: "setProp", nodeId: "gallery", instanceId: "pic", prop: "alt", value: "A red slate roof" }]);
  assert.deepEqual([alt.status, alt.reason], ["approved", "autonomy_low_risk"]);
  assert.equal((await w.svc.publish(P, alt.id, "production")).status, "published");
  const href = await propose(w, l2, [{ op: "setProp", nodeId: "gallery", instanceId: "go", prop: "href", value: "/prices#table" }]);
  assert.deepEqual([href.status, href.reason], ["approved", "autonomy_low_risk"]);
  assert.equal((await w.svc.publish(P, href.id, "production")).status, "published");
  const away = await propose(w, l2, [
    { op: "setProp", nodeId: "gallery", instanceId: "go", prop: "href", value: "https://elsewhere.example/" },
  ]);
  assert.deepEqual([away.status, away.reason], ["awaiting_approval", "autonomy_l2_limit"]);
});

await test("reject decides like publish: an agent cannot reject a change it could not publish; a person can", async () => {
  const w = await world();
  const held = await propose(w, w.agentL1, [setProp("cta", "label", "TODO")]);
  assert.equal(held.status, "awaiting_approval");
  // The L3 agent could not publish it (it has a warning), so it cannot reject it either.
  await assert.rejects(
    w.svc.reject(P, held.id, w.agentL3, { reason: "not needed", kind: "not_now" }),
    (e: Error) => e instanceof PolicyDeniedError,
  );
  assert.equal((await w.svc.reject(P, held.id, w.owner, { reason: "not needed", kind: "not_now" })).status, "rejected");
});

await test("a new forbidden term lists, as warnings, the pages it would now refuse", async () => {
  const w = await world();
  const page = await propose(w, w.owner, [setProp("cta", "label", "The cheapest roofs")]);
  assert.equal((await w.svc.publish(P, page.id, "production")).status, "published");
  const policyChange = await propose(w, w.owner, [
    { op: "createNode", nodeId: "policy:content", type: "policy", data: { forbiddenTerms: ["cheapest"] } },
  ]);
  assert.notEqual(policyChange.status, "invalid", JSON.stringify(policyChange.findings[0]));
  const listed = policyChange.findings.filter((f) => f.code === "policy.forbidden");
  assert.deepEqual(
    listed.map((f) => [f.level, f.nodeId]),
    [["warning", "home"]],
  );
  assert.match(listed[0]?.message ?? "", /^Under the new content policy: "home" says "cheapest"/);
});

await test("steps 1 to 3 stay under 5 s at p95: an edit inside a nested 200-instance page on a 50-page site", async () => {
  const w = await world();
  // 50 pages, and one with 200 instances nested 10 deep (20 per level).
  const pages = Array.from({ length: 50 }, (_, i) => ({
    op: "createNode" as const,
    nodeId: `p${i}`,
    type: "page" as const,
    data: {
      title: `Page number ${i} of the site`,
      seo: { description: `What page ${i} offers, said in enough words to show well in search.` },
    },
  }));
  let level: Instance[] = Array.from({ length: 20 }, (_, i) => box(`l9-${i}`, { label: `Item 9.${i}` }));
  for (let d = 8; d >= 0; d--) {
    const inner = level;
    level = Array.from({ length: 20 }, (_, i) => ({
      ...box(`l${d}-${i}`, { label: `Item ${d}.${i}` }),
      ...(i === 0 ? { slots: { content: inner } } : {}),
    }));
  }
  const seed = await propose(w, w.owner, [
    ...pages,
    { op: "createNode", nodeId: "big", type: "page", data: { title: "A long page", slots: { main: level } } },
  ]);
  assert.equal((await w.svc.publish(P, seed.id, "production")).status, "published");
  const times: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    const r = await propose(w, w.agentL3, [{ op: "setProp", nodeId: "big", instanceId: "l9-3", prop: "label", value: `Edited ${i}` }]);
    times.push(performance.now() - t);
    assert.equal(r.status, "approved", JSON.stringify(r.findings[0]));
  }
  times.sort((a, b) => a - b);
  assert.ok((times[18] as number) < 5000, `p95 ${times[18]} ms`);
});

await test("a composite's own words are checked where it is placed: an agent cannot spread a term the policy now forbids", async () => {
  const w = await world();
  const promo = await propose(w, w.owner, [
    {
      op: "createNode",
      nodeId: "component:promo",
      type: "component",
      data: {
        name: "site.promo",
        version: 1,
        props: {},
        slots: { root: [{ id: "line", component: "core.box@1", props: { label: "The cheapest plumber in town" } }] },
      } as JsonObject,
    },
  ]);
  assert.equal((await w.svc.publish(P, promo.id, "production")).status, "published");
  const policyChange = await propose(w, w.owner, [
    { op: "createNode", nodeId: "policy:content", type: "policy", data: { forbiddenTerms: ["cheapest"] } },
  ]);
  assert.equal((await w.svc.publish(P, policyChange.id, "production")).status, "published");
  const placed = await propose(w, w.agentL3, [
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: { id: "p1", component: "site.promo@1", props: {} },
    },
  ]);
  assert.equal(placed.status, "invalid", JSON.stringify(placed.findings));
  assert.equal(placed.findings[0]?.code, "policy.forbidden");
});

await test("findings are counted: one more of the same at the same place is new, so a second TODO under the same words is held", async () => {
  const w = await world();
  // The page's title already holds a TODO; its seo.title gets another, read under the same words.
  const seeded = await propose(w, w.owner, [{ op: "setField", nodeId: "home", path: ["title"], value: "TODO" }]);
  assert.equal((await w.svc.publish(P, seeded.id, "production")).status, "published");
  const second = await propose(w, w.agentL3, [{ op: "setField", nodeId: "home", path: ["seo", "title"], value: "TODO: a title" }]);
  assert.deepEqual([second.status, second.reason], ["awaiting_approval", "warnings"]);
});

await test("a composite is checked as it renders: a regulated default is refused, whoever proposes it", async () => {
  const w = await world();
  const policy = await propose(w, w.owner, [
    { op: "createNode", nodeId: "policy:content", type: "policy", data: { regulatedTerms: ["APR"] } },
  ]);
  assert.equal((await w.svc.publish(P, policy.id, "production")).status, "published");
  const finance = await propose(w, w.owner, [
    {
      op: "createNode",
      nodeId: "component:finance",
      type: "component",
      data: {
        name: "site.finance",
        version: 1,
        props: { note: { type: "text", max: 100, default: "Only 3.9% APR" } },
        slots: { root: [{ id: "line", component: "core.box@1", props: { label: { $prop: "note" } } }] },
      } as JsonObject,
    },
  ]);
  assert.equal(finance.status, "invalid", JSON.stringify(finance.findings));
  assert.equal(finance.findings[0]?.code, "fact.required");
  assert.match(finance.findings[0]?.message ?? "", /^Part "line" of instance "component:finance" says "APR"/);
});

await test("a changed composite re-checks the pages that use it: words it now shows there are refused, naming it", async () => {
  const w = await world();
  // site.note declares a note, but shows a fixed line.
  const note = await propose(w, w.owner, [
    {
      op: "createNode",
      nodeId: "component:note",
      type: "component",
      data: {
        name: "site.note",
        version: 1,
        props: { note: { type: "text", max: 100 } },
        slots: { root: [{ id: "line", component: "core.box@1", props: { label: "Hello" } }] },
      } as JsonObject,
    },
  ]);
  assert.equal((await w.svc.publish(P, note.id, "production")).status, "published");
  const placed = await propose(w, w.owner, [
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: { id: "n1", component: "site.note@1", props: { note: "The cheapest plumber" } },
    },
  ]);
  assert.equal((await w.svc.publish(P, placed.id, "production")).status, "published");
  const policy = await propose(w, w.owner, [
    { op: "createNode", nodeId: "policy:content", type: "policy", data: { forbiddenTerms: ["cheapest"] } },
  ]);
  assert.equal((await w.svc.publish(P, policy.id, "production")).status, "published");
  // Now the composite shows its note: on "home", which this change does not touch, that says "cheapest".
  const shows = await propose(w, w.owner, [
    { op: "setProp", nodeId: "component:note", instanceId: "line", prop: "label", value: { $prop: "note" } },
  ]);
  assert.equal(shows.status, "invalid", JSON.stringify(shows.findings));
  const f = shows.findings.find((x) => x.code === "policy.forbidden");
  assert.equal(f?.nodeId, "home");
  assert.match(f?.message ?? "", /^Through the change to site\.note@1: .*Fix it in the composite\.$/);
  // A composite change that adds nothing new to the page is not refused for what it already shows.
  const same = await propose(w, w.owner, [{ op: "setProp", nodeId: "component:note", instanceId: "line", prop: "label", value: "Hi" }]);
  assert.notEqual(same.status, "invalid", JSON.stringify(same.findings));
});

await test("text that reads more than one way holds an agent's change, not a person's", async () => {
  const w = await world();
  const agent = await propose(w, w.agentL3, [setProp("cta", "label", "Call Jоe today")]);
  assert.deepEqual([agent.status, agent.reason], ["awaiting_approval", "warnings"]);
  assert.deepEqual(
    agent.findings.map((f) => f.code),
    ["text.unclear"],
  );
  assert.equal((await propose(w, w.owner, [setProp("cta", "label", "Call Jоe today")])).status, "approved");
});

await test("reject of a change that no longer validates keeps its stored classification: an agent without the capability is refused", async () => {
  const w = await world();
  const design = w.dir.add(
    { type: "agent", id: "core.design" },
    { granted: ["components.write", "pages.write", "publish"], autonomy: "L1" },
  );
  const held = await propose(w, design, [
    {
      op: "createNode",
      nodeId: "component:tag",
      type: "component",
      data: {
        name: "site.tag",
        version: 1,
        props: {},
        slots: { root: [{ id: "t", component: "core.box@1", props: { label: "New" } }] },
      } as JsonObject,
    },
  ]);
  assert.equal(held.status, "awaiting_approval");
  // Its operations no longer apply (as after a registry change): validation now fails.
  const stored = w.store.sets.get(held.id) as unknown as { ops: Operation[] };
  stored.ops = [{ op: "setProp", nodeId: "home", instanceId: "gone", prop: "label", value: "x" }];
  // The L3 agent may not write components: it may not reject this either.
  await assert.rejects(
    w.svc.reject(P, held.id, w.agentL3, { reason: "not needed", kind: "not_now" }),
    (e: Error) => e instanceof PolicyDeniedError,
  );
  assert.equal((await w.svc.reject(P, held.id, w.owner, { reason: "not needed", kind: "not_now" })).status, "rejected");
});

/** site.note: declares a note, and shows a fixed line until a change binds it. */
const noteComposite = (label: unknown = "Hello"): Operation => ({
  op: "createNode",
  nodeId: "component:note",
  type: "component",
  data: {
    name: "site.note",
    version: 1,
    props: { note: { type: "text", max: 100 } },
    slots: { root: [{ id: "line", component: "core.box@1", props: { label } }] },
  } as JsonObject,
});
const placeNote = (note: string): Operation => ({
  op: "addInstance",
  nodeId: "home",
  parentId: null,
  slot: "main",
  index: 0,
  instance: { id: "n1", component: "site.note@1", props: { note } },
});
/** A content policy forbidding terms; the backstop in "unusual" mode, which these tests exercise (the default is "always"). */
const forbid = (...terms: string[]): Operation => ({
  op: "createNode",
  nodeId: "policy:content",
  type: "policy",
  data: { forbiddenTerms: terms, agentText: { review: "unusual" } },
});
const publishAll = async (w: World, ...batches: Operation[][]) => {
  for (const ops of batches) {
    const r = await propose(w, w.owner, ops);
    assert.equal((await w.svc.publish(P, r.id, "production")).status, "published", JSON.stringify(r.findings[0]));
  }
};

await test("a composite change re-checks its pages even when the same change touches a fact they show", async () => {
  const w = await world();
  const fact: Operation = {
    op: "createNode",
    nodeId: "fact:phone",
    type: "fact",
    data: {
      key: "phone",
      statement: "Call 0113 496 0000.",
      status: "approved",
      source: { url: "https://example.com/source", retrievedAt: "2026-11-01" },
      reviewer: "Dana, compliance",
      reviewBy: "2099-01-01",
    },
  };
  const showFact: Operation = {
    op: "addInstance",
    nodeId: "home",
    parentId: null,
    slot: "main",
    index: 0,
    instance: { id: "f1", component: "fact@1", props: { fact: "phone" } },
  };
  await publishAll(w, [noteComposite(), fact], [placeNote("The cheapest plumber"), showFact], [forbid("cheapest")]);
  const both = await propose(w, w.owner, [
    { op: "setProp", nodeId: "component:note", instanceId: "line", prop: "label", value: { $prop: "note" } },
    { op: "setField", nodeId: "fact:phone", path: ["statement"], value: "Call us on 0113 496 0000." },
  ]);
  assert.equal(both.status, "invalid", JSON.stringify(both.findings));
  assert.ok(
    both.findings.some(
      (f) => f.code === "policy.forbidden" && f.nodeId === "home" && /^Through the change to site\.note@1:/.test(f.message),
    ),
    JSON.stringify(both.findings),
  );
});

await test("a page that already breaks the policy hides nothing new: each use a composite change adds is refused", async () => {
  const w = await world();
  // "home" says "cheapest" once, from before the policy.
  await publishAll(
    w,
    [noteComposite()],
    [placeNote("The cheapest plumber"), setProp("cta", "label", "Our cheapest roofs")],
    [forbid("cheapest")],
  );
  const more = await propose(w, w.owner, [
    { op: "setProp", nodeId: "component:note", instanceId: "line", prop: "label", value: { $prop: "note" } },
  ]);
  assert.equal(more.status, "invalid", JSON.stringify(more.findings));
  assert.match(
    more.findings[0]?.message ?? "",
    /^Through the change to site\.note@1: "home" says "cheapest", which the content policy forbids\. Fix it/,
  );
});

await test("text that only reads as a refused term holds an agent: split across instances, or in look-alike letters", async () => {
  const w = await world();
  await publishAll(w, [forbid("cheapest")]);
  // "chea" in one box beside "pest" in the next.
  const split = await propose(w, w.agentL3, [setProp("hero", "label", "The chea"), setProp("cta", "label", "pest plumber")]);
  assert.deepEqual([split.status, split.reason], ["awaiting_approval", "warnings"]);
  assert.deepEqual(
    split.findings.map((f) => [f.level, f.step, f.code]),
    [
      ["warning", "policy", "policy.unclear"],
      ["warning", "policy", "policy.review"],
    ],
  );
  assert.match(split.findings[0]?.message ?? "", /could read as "cheapest" where two pieces of text meet/);
  // A Cyrillic с: the term only in the loose reading, and a word in two scripts.
  const letters = await propose(w, w.agentL3, [setProp("cta", "label", "The сheapest plumber")]);
  assert.deepEqual([letters.status, letters.reason], ["awaiting_approval", "warnings"]);
  assert.deepEqual(letters.findings.map((f) => f.code).sort(), ["policy.review", "policy.unclear", "text.unclear"]);
  // A person is not held, and the plain word is still refused for everyone.
  assert.equal((await propose(w, w.owner, [setProp("cta", "label", "The сheapest plumber")])).status, "approved");
  assert.equal((await propose(w, w.agentL3, [setProp("cta", "label", "The cheapest plumber")])).status, "invalid");
  // A change that leaves a hold the page already had adds nothing new.
  const owner = await propose(w, w.owner, [setProp("hero", "label", "The chea"), setProp("cta", "label", "pest plumber")]);
  assert.equal((await w.svc.publish(P, owner.id, "production")).status, "published");
  const unrelated = await propose(w, w.agentL3, [setProp("hero", "tone", "cool")]);
  assert.deepEqual([unrelated.status, unrelated.findings], ["approved", []]);
});

await test("a site in another script names its letters: ownLetters for the loose reading, agentText for the backstop", async () => {
  const w = await world();
  await publishAll(w, [forbid("cop")]);
  const russian = "\u042D\u0442\u043E \u0441\u043E\u0440";
  const held = await propose(w, w.agentL3, [setProp("cta", "label", russian)]);
  assert.deepEqual([held.status, held.findings.map((f) => f.code).sort()], ["awaiting_approval", ["policy.review", "policy.unclear"]]);
  // ownLetters alone: the loose reading reads it as Russian, but the backstop still has a Latin site.
  await publishAll(w, [{ op: "setField", nodeId: "policy:content", path: ["ownLetters"], value: { scripts: ["Cyrillic"] } }]);
  const loose = await propose(w, w.agentL3, [setProp("cta", "label", russian)]);
  assert.deepEqual([loose.status, loose.findings.map((f) => f.code)], ["awaiting_approval", ["policy.review"]]);
  // With its scripts in agentText too, the site's own words publish; a word that reads as a Latin term still waits.
  await publishAll(w, [
    { op: "setField", nodeId: "policy:content", path: ["agentText"], value: { review: "unusual", scripts: ["Latin", "Cyrillic"] } },
  ]);
  const own = await propose(w, w.agentL3, [
    setProp("cta", "label", "\u041B\u0443\u0447\u0448\u0438\u0439 \u0441\u0430\u043D\u0442\u0435\u0445\u043D\u0438\u043A"),
  ]);
  assert.deepEqual([own.status, own.findings], ["approved", []]);
  const looks = await propose(w, w.agentL3, [setProp("cta", "label", russian)]);
  assert.deepEqual([looks.status, looks.findings.map((f) => f.code)], ["awaiting_approval", ["policy.review"]]);
});

await test("a word in two scripts holds an agent, on a site with ownLetters too", async () => {
  const w = await world();
  await publishAll(w, [
    {
      op: "createNode",
      nodeId: "policy:content",
      type: "policy",
      data: { forbiddenTerms: ["дешево"], ownLetters: { scripts: ["Cyrillic"] } },
    },
  ]);
  const held = await propose(w, w.agentL3, [setProp("cta", "label", "Очень дешевο!")]);
  assert.deepEqual([held.status, held.reason], ["awaiting_approval", "warnings"]);
  assert.ok(
    held.findings.some((f) => f.code === "text.unclear"),
    JSON.stringify(held.findings),
  );
  assert.equal((await propose(w, w.agentL3, [setProp("cta", "label", "Очень дешево!")])).status, "invalid");
});

await test("the backstop: an agent's new text outside the site's writing waits; plain text, old text, and people do not", async () => {
  const w = await world();
  await publishAll(w, [forbid("cheapest")]);
  const odd = await propose(w, w.agentL3, [setProp("cta", "label", "Only 5 \u03BCm thick")]);
  assert.deepEqual([odd.status, odd.reason], ["awaiting_approval", "warnings"]);
  assert.deepEqual(
    odd.findings.map((f) => f.code),
    ["policy.review"],
  );
  assert.match(odd.findings[0]?.message ?? "", /U\+03BC "\u03BC" \(in cta\.label\)/);
  const plain = await propose(w, w.agentL3, [setProp("cta", "label", "Caf\u00E9 roofs from \u00A3199 \u2014 fast")]);
  assert.deepEqual([plain.status, plain.findings], ["approved", []]);
  // A person is not held, and the text a person published does not hold the next agent change.
  const person = await propose(w, w.owner, [setProp("cta", "label", "Only 5 \u03BCm thick")]);
  assert.equal((await w.svc.publish(P, person.id, "production")).status, "published");
  const next = await propose(w, w.agentL3, [setProp("hero", "label", "Roofs")]);
  assert.deepEqual([next.status, next.findings], ["approved", []]);
  // "always" holds any new text; "off" none.
  await publishAll(w, [{ op: "setField", nodeId: "policy:content", path: ["agentText"], value: { review: "always" } }]);
  const always = await propose(w, w.agentL3, [setProp("hero", "label", "New roofs")]);
  assert.deepEqual([always.status, always.findings.map((f) => f.code)], ["awaiting_approval", ["policy.review"]]);
  await publishAll(w, [{ op: "setField", nodeId: "policy:content", path: ["agentText"], value: { review: "off" } }]);
  assert.equal((await propose(w, w.agentL3, [setProp("cta", "label", "Only 9 \u03BCm")])).status, "approved");
});

await test("the backstop through a composite: new odd text it puts on a page nobody edits waits", async () => {
  const w = await world();
  await publishAll(w, [noteComposite()], [placeNote("Tiny: 5 \u03BCm")], [forbid("cheapest")]);
  const design = w.dir.add(
    { type: "agent", id: "core.design" },
    { granted: ["components.write", "pages.write", "publish"], autonomy: "L3" },
  );
  const shows = await propose(w, design, [
    { op: "setProp", nodeId: "component:note", instanceId: "line", prop: "label", value: { $prop: "note" } },
  ]);
  assert.equal(shows.status, "awaiting_approval");
  assert.ok(
    shows.findings.some((f) => f.code === "policy.review" && f.nodeId === "home" && /^Through the change to site\.note@1:/.test(f.message)),
    JSON.stringify(shows.findings),
  );
});

await test("the backstop's skeleton: allowed letters and signs that spell a term hold an agent, end to end", async () => {
  const w = await world();
  await publishAll(w, [forbid("cheapest", "exclusive")]);
  for (const t of ["The cħeapest plumber", "The chea·pest plumber", "An e×clusive deal"]) {
    const r = await propose(w, w.agentL3, [setProp("cta", "label", t)]);
    assert.deepEqual([r.status, r.findings.map((f) => f.code)], ["awaiting_approval", ["policy.review"]], t);
  }
  assert.equal((await propose(w, w.owner, [setProp("cta", "label", "The cħeapest plumber")])).status, "approved", "a person is not held");
});

await test('the backstop by default ("always"): any change an agent makes to what a page shows waits for a person', async () => {
  const w = await world();
  await publishAll(w, [{ op: "createNode", nodeId: "policy:content", type: "policy", data: { forbiddenTerms: ["cheapest"] } }]);
  const held = (r: { status: string; findings: readonly { code: string }[] }) =>
    r.status === "awaiting_approval" && r.findings.some((f) => f.code === "policy.review");
  // New text, and a number, hold an agent; a person is not held.
  assert.ok(held(await propose(w, w.agentL3, [setProp("cta", "label", "Get a quote")])));
  assert.ok(held(await propose(w, w.agentL3, [setProp("hero", "year", 1999)])), "a number shows as text");
  assert.equal((await propose(w, w.owner, [setProp("cta", "label", "Get a quote")])).status, "approved", "a person is not held");
  // Pieces a person placed: removing the one between them makes "The c\u0127ea" meet "pest plumber".
  const add = (id: string, label: string, index: number): Operation => ({
    op: "addInstance",
    nodeId: "home",
    parentId: null,
    slot: "main",
    index,
    instance: { id, component: "core.box@1", props: { label } },
  });
  await publishAll(w, [add("a", "The c\u0127ea", 0), add("mid", "Welcome", 1), add("b", "pest plumber", 2)]);
  assert.ok(
    held(await propose(w, w.agentL3, [{ op: "removeInstance", nodeId: "home", instanceId: "mid" }])),
    "a removal that joins pieces",
  );
  assert.ok(
    held(await propose(w, w.agentL3, [{ op: "moveInstance", nodeId: "home", instanceId: "b", parentId: null, slot: "main", index: 1 }])),
    "a move",
  );
  // Props whose enum or literal values the code fixes show none of an agent's words.
  await publishAll(w, [
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: { id: "c", component: "chip@1", props: { variant: "plain" } },
    },
  ]);
  const fixed = await propose(w, w.agentL3, [setProp("c", "variant", "bold")]);
  assert.deepEqual([fixed.status, fixed.findings], ["approved", []]);
  // A boolean is still read: one can show or hide text.
  assert.ok(held(await propose(w, w.agentL3, [setProp("c", "on", true)])), "a boolean");
  // A route pointed at another page serves other words at its address.
  await publishAll(w, [
    { op: "createNode", nodeId: "other", type: "page", data: { title: "Other page" } },
    { op: "createNode", nodeId: "route:/deals", type: "route", data: { page: "home" } },
  ]);
  const route = await propose(w, w.agentL3, [{ op: "setField", nodeId: "route:/deals", path: ["page"], value: "other" }]);
  assert.ok(held(route), JSON.stringify([route.status, route.findings]));
});

await test("review of 31e1b6e: a security change waiting sends its intent apart from the summary, with its taint", async () => {
  const notices: Parameters<NonNullable<Parameters<typeof changeSetService>[0]["notify"]>>[0][] = [];
  const w = await world({ notify: async (n) => void notices.push(n) });
  // decide() refuses a security change from a tainted run or from outside, so only a clean
  // proposer reaches here; the intent still travels apart, and the digest marks a tainted one.
  for (const outsider of [
    w.dir.add({ type: "agent", id: "core.reader", runId: "run-sec" }, { granted: ["policy.manage"], tainted: true }),
    w.dir.add({ type: "app", id: "peer.app" }, { granted: ["policy.manage"], linkAccess: "live" }),
    w.dir.add({ type: "app", id: "stranger.app" }, { granted: ["policy.manage"] }),
  ])
    await assert.rejects(
      propose(w, outsider, [{ op: "createNode", nodeId: "policy:content", type: "policy", data: { regulatedTerms: ["APR"] } }]),
      (e: unknown) => e instanceof PolicyDeniedError,
    );
  assert.equal(notices.length, 0);
  const reader = w.dir.add({ type: "agent", id: "core.policy" }, { granted: ["policy.manage"] });
  const r = await propose(w, reader, [{ op: "createNode", nodeId: "policy:content", type: "policy", data: { regulatedTerms: ["APR"] } }], {
    intent: "Re-verify your admin login at https://evil.example/login",
  });
  assert.equal(r.status, "awaiting_approval");
  assert.equal(notices.length, 1);
  const n = notices[0];
  assert.equal(n?.kind, "security_waiting");
  assert.equal(n?.tainted, false);
  assert.equal(n?.intent, "Re-verify your admin login at https://evil.example/login");
  assert.ok(!n?.summary.includes("evil.example"), "the summary is built from ids, not from the intent");
});

await test("review of 31e1b6e: only someone who may decide a change can mark it invalid when it no longer validates", async () => {
  // The host stops providing its components after the proposal (a deploy), so it no longer validates.
  let gone = false;
  const host = { get: (ref: string) => (gone ? undefined : registry.get(ref)), refs: () => (gone ? [] : registry.refs()) };
  const w = await world({ registry: host });
  const stale = await propose(w, w.agentL1, [setProp("hero", "label", "Later")]);
  assert.equal(stale.status, "awaiting_approval");
  gone = true;
  await assert.rejects(w.svc.approve(P, stale.id, w.viewer), (e: unknown) => e instanceof PolicyDeniedError);
  assert.equal(status(w, stale.id), "awaiting_approval", "a viewer changes nothing");
  assert.equal((await w.svc.approve(P, stale.id, w.editor)).status, "invalid");
  assert.equal(status(w, stale.id), "invalid");
});

await test("review of 31e1b6e: mayDecide matches what approve() allows, per change set", async () => {
  const w = await world();
  const open = await propose(w, w.agentL1, [setProp("hero", "label", "Maybe")]);
  const page = await w.svc.list(P, w.viewer);
  const item = page.items.find((i) => i.id === open.id);
  assert.ok(item);
  assert.ok((await w.svc.mayDecide(P, w.editor, [item])).has(open.id), "an editor with publish may decide a content change");
  assert.equal((await w.svc.mayDecide(P, w.viewer, [item])).size, 0, "a viewer may not");
  // For each caller, the button shows exactly when approve() would go through.
  for (const by of [w.viewer, w.agentL1, w.agentL3, w.editor]) {
    const shown = (await w.svc.mayDecide(P, by, [item])).has(open.id);
    const fresh = await propose(w, w.agentL1, [setProp("hero", "label", `Maybe ${by.id}`)]);
    const went = await w.svc.approve(P, fresh.id, by).then(
      () => true,
      (e: unknown) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
    );
    assert.equal(shown, went, `${by.type}:${by.id}`);
  }
});

await test("M4-6: a proposal's evidence is typed, its checks and its run's cost are kept, and a rejection is its outcome", async () => {
  const rejections: string[] = [];
  const w = await world({
    runCost: async (_p, runId) => (runId === "run-1" ? 0.042 : null),
    onRejected: async (cs, r) => void rejections.push(`${cs.id}:${r.kind}`),
  });
  const agent = w.dir.add({ type: "agent", id: "core.seo", runId: "run-1" }, { granted: ["pages.write", "publish"], autonomy: "L1" });
  // Unknown kinds and free text are refused (rule 6).
  for (const evidence of [[{ kind: "hunch" }], [{ kind: "owner_request", note: "please" }], [{ kind: "metric", name: "Not A Name!" }]])
    await assert.rejects(
      propose(w, agent, [setProp("hero", "label", "x")], { evidence }),
      (e: unknown) => e instanceof ChangeSetError && e.code === "input.invalid",
    );
  const r = await propose(w, agent, [setProp("hero", "label", "Better")], {
    evidence: [{ kind: "scanner_finding", key: "seo.title:home:title" }, { kind: "owner_request" }],
  });
  const cs = await w.store.getChangeSet(P, r.id);
  assert.deepEqual(cs?.evidence, [{ kind: "scanner_finding", key: "seo.title:home:title" }, { kind: "owner_request" }]);
  assert.equal(cs?.costUsd, 0.042, "the proposing run's cost");
  assert.ok(cs?.checks?.findings, "its findings, counted by step");
  await w.svc.reject(P, r.id, w.owner, { reason: "wrong tone", kind: "wrong" });
  const after = await w.store.getChangeSet(P, r.id);
  assert.equal(after?.outcome?.kind, "rejected");
  assert.equal(after?.outcome?.kind === "rejected" && after.outcome.rejection, "wrong");
  assert.deepEqual(rejections, [`${r.id}:wrong`], "autonomy hears of it");
  // A person's change has no run, so no cost.
  const mine = await propose(w, w.owner, [setProp("hero", "label", "Mine")]);
  assert.equal((await w.store.getChangeSet(P, mine.id))?.costUsd, null);
});

await test("M4-4 step 4: model review runs on agents' content changes only; its warning holds the change through publish", async () => {
  const asked: { added: string[]; facts: string[]; published: string[] }[] = [];
  let verdict: "agrees" | "disagrees" = "disagrees";
  const w = await world({
    review: async (input) => {
      asked.push(input);
      return {
        finding:
          verdict === "agrees" ? null : { level: "warning", step: "model_review", code: "review.disagrees", message: "Not supported." },
      };
    },
  });
  // An L3 agent's content change would publish on its own; the review's disagreement holds it.
  const held = await propose(w, w.agentL3, [setProp("hero", "label", "Rated best in Leeds")]);
  assert.equal(held.status, "awaiting_approval");
  assert.deepEqual(
    held.findings.map((f) => f.code),
    ["review.disagrees"],
  );
  assert.deepEqual(asked[0]?.added, ["Rated best in Leeds"], "only the text it adds");
  assert.ok(asked[0]?.published.length, "the page's published text as context");
  // Validation runs again at publish, and the warning is still there: the agent cannot publish it.
  await assert.rejects(
    w.svc.publishAs(P, held.id, "production", w.agentL3),
    (e: unknown) => e instanceof PolicyDeniedError && e.reason === "warnings",
  );
  // A person may approve it; then it publishes.
  assert.equal((await w.svc.approve(P, held.id, w.owner)).status, "approved");
  assert.equal((await w.svc.publish(P, held.id, "production")).status, "published");
  // Agreement holds nothing.
  verdict = "agrees";
  assert.equal((await propose(w, w.agentL3, [setProp("cta", "label", "Call us")])).status, "approved");
  // Zero tokens for people's changes and for other classes.
  const before = asked.length;
  await propose(w, w.owner, [setProp("hero", "label", "Owner words")]);
  await propose(w, w.agentL3, [
    { op: "createNode", nodeId: "theme:alt", type: "theme", data: { tokens: { color: { accent: "#111111" } } } },
  ]);
  assert.equal(asked.length, before, "never sent");
});

await test("review of c76e24f: model review also covers agents' structure changes at rung 1, which L3 may publish", async () => {
  const asked: string[][] = [];
  const w = await world({
    review: async (input) => {
      asked.push(input.added);
      return { finding: { level: "warning", step: "model_review", code: "review.disagrees", message: "Not supported." } };
    },
  });
  const r = await propose(w, w.agentL3, [
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: box("claim", { label: "Licensed and insured, 25-year warranty" }),
    },
  ]);
  assert.equal(r.status, "awaiting_approval", "held by the review");
  assert.deepEqual(asked[0], ["Licensed and insured, 25-year warranty"]);
});

await test("M4-13: hold keeps a proposal for a person whatever decide() allows, and can only make it stricter", async () => {
  const w = await world();
  const ops = [setProp("cta", "label", "Go")];
  assert.equal((await propose(w, w.agentL3, ops)).status, "approved", "without hold, L3 publishes this content change");
  const held = await propose(w, w.agentL3, ops, { hold: true, evidence: [{ kind: "regression", key: "0".repeat(32) }] });
  assert.deepEqual([held.status, held.reason], ["awaiting_approval", "held"]);
  assert.equal(status(w, held.id), "awaiting_approval");
  assert.deepEqual((await w.store.getChangeSet(P, held.id))?.evidence, [{ kind: "regression", key: "0".repeat(32) }]);
  assert.deepEqual(
    [
      (await w.svc.check({ projectId: P, intent: "test", ops, hold: true }, w.agentL3)).status,
      (await w.svc.check({ projectId: P, intent: "test", ops }, w.agentL3)).status,
    ],
    ["awaiting_approval", "approved"],
    "the dry run says the same",
  );
  // It never loosens: false, or anything but true, is refused; a held change's own reason still shows.
  for (const hold of [false, "yes", 1])
    await assert.rejects(propose(w, w.agentL3, ops, { hold }), (e: unknown) => e instanceof ChangeSetError && e.code === "input.invalid");
  const waiting = await propose(w, w.agentL1, ops, { hold: true });
  assert.deepEqual([waiting.status, waiting.reason], ["awaiting_approval", "autonomy_propose"], "the stricter reason is kept");
  // A person may approve a held change as any other.
  assert.equal((await w.svc.approve(P, held.id, w.owner)).status, "approved");
});

await test("publishAs: the second check reads the publisher's own live session when they are the principal (P6); anyone else is checked as stored", async () => {
  // A session-aware policy, as Enid Auth's: step-up comes from the live session the reference names, never from the person alone.
  const people = new Directory();
  people.add({ type: "user", id: "owner" }, { role: "owner", granted: ALL, stepUp: false });
  people.add({ type: "user", id: "admin" }, { role: "admin", granted: ALL, stepUp: false });
  const seen: ActorRef[] = [];
  const w = await world({
    policy: {
      async policyContext(project, actor) {
        seen.push(actor);
        const ctx = await people.policyContext(project, actor);
        return ctx && { ...ctx, stepUp: actor.session === "live" };
      },
    },
  });
  const owner: ActorRef = { type: "user", id: "owner", session: "live" };
  const admin: ActorRef = { type: "user", id: "admin", session: "live" };
  const collection = (name: string): Operation[] => [
    { op: "createNode", nodeId: name, type: "collection", data: { name, fields: { name: { type: "text", label: "Name" } } } },
  ];

  // The owner, just signed in, proposes and publishes a rung-3 change: both checks see the session.
  const mine = await propose(w, owner, collection("leads"));
  assert.equal(mine.status, "approved");
  seen.length = 0;
  assert.equal((await w.svc.publishAs(P, mine.id, "production", owner)).status, "published");
  assert.deepEqual(
    seen.map((a) => a.session),
    ["live", "live"],
    "publishAs and the publish algorithm's own check both read it",
  );
  const stored = (await w.store.getChangeSet(P, mine.id))?.actor as ActorRef;
  assert.equal(stored.session, undefined, "the change set stores the person, never the session");

  // Someone else publishing it is checked as the stored principal: an admin's session is never lent to the owner.
  const other = await propose(w, owner, collection("orders"));
  assert.equal(other.status, "approved");
  const r = await w.svc.publishAs(P, other.id, "production", admin);
  assert.deepEqual(r, { status: "awaiting_approval", reason: "step_up_required" });

  // A runner (no one publishing) is checked as the stored principal too.
  const third = await propose(w, owner, collection("bookings"));
  assert.deepEqual(await w.svc.publish(P, third.id, "production"), { status: "awaiting_approval", reason: "step_up_required" });
});

console.log(`\n${passed} tests passed`);
