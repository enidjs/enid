/**
 * Tests for the security-critical reference logic in contracts.ts.
 * Run: npx tsx src/contracts.test.ts
 */
import assert from "node:assert/strict";
import {
  CAPABILITIES,
  Actor,
  AgentManifest,
  AuditEvent,
  ChangeSet,
  MAX_OUTPUT_TOKENS,
  ModelTurn,
  Operation,
  ToolSpec,
  classify,
  conflicts,
  decide,
  TAINT_REVOKED,
  changeClass,
  type Capability,
  type Classification,
  type NodeType,
  type Role,
} from "./contracts";
import { backendClassification } from "./backend-operations";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const types: Record<string, NodeType> = { home: "page", contact: "form", theme: "theme", "policy.main": "policy", pricing: "collection" };
const typeOf = (id: string) => types[id];

/* ---------------- schema strictness ---------------- */

test("operation with an unknown key is rejected", () => {
  const r = Operation.safeParse({ op: "setProp", nodeId: "home", instanceId: "hero", prop: "headline", value: "x", extra: 1 });
  assert.equal(r.success, false);
});

test("unknown operation is rejected", () => {
  assert.equal(Operation.safeParse({ op: "exec", nodeId: "home", code: "rm -rf" }).success, false);
});

test("change set cannot carry its own risk class", () => {
  const r = ChangeSet.safeParse({
    id: "cs1",
    projectId: "p1",
    baseVersion: "v1",
    actor: { type: "agent", id: "core.seo" },
    intent: "x",
    ops: [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "headline", value: "x" }],
    status: "proposed",
    createdAt: "2026-11-21T00:00:00Z",
    riskClass: "content",
  });
  assert.equal(r.success, false);
});

test("ids reject path traversal and spaces", () => {
  assert.equal(Actor.safeParse({ type: "user", id: "../etc" }).success, false);
  assert.equal(Actor.safeParse({ type: "user", id: "a b" }).success, false);
  assert.equal(Actor.safeParse({ type: "user", id: "<script>" }).success, false);
  assert.equal(Actor.safeParse({ type: "user", id: "user_1" }).success, true);
});

test("agent manifest requires limits and an egress list", () => {
  const base = {
    id: "core.seo",
    version: "1.0.0",
    description: "SEO",
    triggers: [{ type: "schedule", cron: "0 6 * * *" }],
    capabilities: ["graph.read", "pages.write"],
    autonomy: { start: "L1", max: "L3" },
  };
  assert.equal(AgentManifest.safeParse(base).success, false);
  assert.equal(
    AgentManifest.safeParse({ ...base, limits: { maxTurns: 10, maxToolCalls: 50, maxSeconds: 300, maxConcurrency: 1 }, egress: [] })
      .success,
    true,
  );
});

/* ---------------- classification ---------------- */

test("prop edit on a page is rung 0 content", () => {
  const c = classify([{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "headline", value: "Hi" }], typeOf);
  assert.deepEqual([c.rung, c.riskClass, c.destructive, c.routing], [0, "content", false, false]);
});

test("adding a section is rung 1 structure", () => {
  const c = classify(
    [
      {
        op: "addInstance",
        nodeId: "home",
        parentId: null,
        slot: "main",
        index: 2,
        instance: { id: "svc", component: "marketing.services@1", props: {} },
      },
    ],
    typeOf,
  );
  assert.deepEqual([c.rung, c.riskClass], [1, "structure"]);
});

test("creating a page is routing", () => {
  const c = classify([{ op: "createNode", nodeId: "about", type: "page", data: {} }], typeOf);
  assert.deepEqual([c.rung, c.routing], [1, true]);
});

test("form change is rung 3 data; theme is rung 2", () => {
  assert.equal(classify([{ op: "setField", nodeId: "contact", path: ["fields", 0, "label"], value: "Name" }], typeOf).rung, 3);
  assert.equal(classify([{ op: "setField", nodeId: "theme", path: ["colors", "brand"], value: "#000" }], typeOf).rung, 2);
});

test("touching a policy node is always security class", () => {
  const c = classify([{ op: "setField", nodeId: "policy.main", path: ["autonomy"], value: "L3" }], typeOf);
  assert.equal(c.riskClass, "security");
});

test("highest rung and risk win in a mixed change set; delete is destructive", () => {
  const c = classify(
    [
      { op: "setProp", nodeId: "home", instanceId: "hero", prop: "headline", value: "Hi" },
      { op: "createNode", nodeId: "cmp.table", type: "component", data: {} },
      { op: "deleteNode", nodeId: "pricing" },
    ],
    typeOf,
  );
  assert.deepEqual([c.rung, c.riskClass, c.destructive], [5, "logic", true]);
});

test("a module is rung 6 code", () => {
  const c = classify([{ op: "createNode", nodeId: "mod.quote", type: "module", data: {} }], typeOf);
  assert.deepEqual([c.rung, c.riskClass], [6, "code"]);
});

test("operation on an unknown node throws with a fix instruction", () => {
  assert.throws(() => classify([{ op: "deleteNode", nodeId: "ghost" }], typeOf), /Create it first/);
});

/* ---------------- conflicts ---------------- */

test("edits to different instances do not conflict", () => {
  assert.equal(conflicts(["home#hero"], ["home#footer"]), false);
});
test("edits to the same instance conflict", () => {
  assert.equal(conflicts(["home#hero"], ["home#hero"]), true);
});
test("deleting a page conflicts with any edit inside it, in both directions", () => {
  assert.equal(conflicts(["home"], ["home#hero"]), true);
  assert.equal(conflicts(["home#hero"], ["home"]), true);
});
test("different nodes never conflict", () => {
  assert.equal(conflicts(["home", "home#hero"], ["about", "contact#field:fields.0"]), false);
});

// Field keys come from classify(), so these tests follow the real key format.
const fieldKeys = (nodeId: string, path: (string | number)[]) =>
  classify([{ op: "setField", nodeId, path, value: 1 }], () => "page").touched;
test("a field conflicts with the fields inside it, in both directions", () => {
  assert.equal(conflicts(fieldKeys("home", ["seo"]), fieldKeys("home", ["seo", "title"])), true);
  assert.equal(conflicts(fieldKeys("home", ["seo", "title"]), fieldKeys("home", ["seo"])), true);
  assert.equal(conflicts(fieldKeys("contact", ["fields"]), fieldKeys("contact", ["fields", 0, "label"])), true);
});
test("replacing a node's whole data conflicts with every edit in that node", () => {
  const whole = fieldKeys("home", []);
  assert.equal(conflicts(whole, fieldKeys("home", ["title"])), true);
  assert.equal(conflicts(fieldKeys("home", ["title"]), whole), true);
  assert.equal(conflicts(whole, ["home#hero"]), true);
  assert.equal(conflicts(["home#children:root:main"], whole), true);
  assert.equal(conflicts(whole, fieldKeys("about", ["title"])), false);
});
test("sibling fields do not conflict, even when one name starts with the other", () => {
  assert.equal(conflicts(fieldKeys("home", ["seo", "title"]), fieldKeys("home", ["seo", "description"])), false);
  assert.equal(conflicts(fieldKeys("home", ["seo"]), fieldKeys("home", ["seoTitle"])), false);
  assert.equal(conflicts(fieldKeys("home", ["seo", "t"]), fieldKeys("home", ["seo", "title"])), false);
  assert.equal(conflicts(fieldKeys("contact", ["fields", 1]), fieldKeys("contact", ["fields", 10])), false);
  assert.equal(conflicts(fieldKeys("home", ["seo"]), fieldKeys("about", ["seo", "title"])), false);
});
test("field keys and instance keys in one node stay apart", () => {
  assert.equal(conflicts(fieldKeys("home", ["title"]), ["home#hero", "home#children:root:main"]), false);
});

/* ---------------- policy ---------------- */

const content: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const structure: Classification = { rung: 1, riskClass: "structure", destructive: false, routing: false, touched: [] };
const newPage: Classification = { rung: 1, riskClass: "structure", destructive: false, routing: true, touched: [] };
const data: Classification = { rung: 3, riskClass: "data", destructive: false, routing: false, touched: [] };
const code: Classification = { rung: 6, riskClass: "code", destructive: false, routing: false, touched: [] };
const security: Classification = { rung: 4, riskClass: "security", destructive: false, routing: false, touched: [] };
const destructive: Classification = { ...content, destructive: true };

const agent = { type: "agent" as const, id: "core.site-manager", runId: "run-1" };
const agentCaps: Capability[] = ["graph.read", "pages.write", "publish"];
const pub = (classification: Classification, autonomy: "L0" | "L1" | "L2" | "L3", extra: object = {}) =>
  decide({ actor: agent, granted: agentCaps, capability: "publish", classification, autonomy, budgetRemainingUsd: 1, ...extra }).decision;

test("deny by default: capability not granted", () => {
  assert.equal(decide({ actor: agent, granted: ["graph.read"], capability: "publish", classification: content }).decision, "deny");
});

test("new site (L1): agent publish always needs approval", () => {
  assert.equal(pub(content, "L1"), "require_approval");
});
test("L0 agents cannot publish", () => {
  assert.equal(pub(content, "L0"), "deny");
});
test("L2 auto-publishes only low-risk rung 0, as classify() computes it", () => {
  assert.equal(pub({ ...content, lowRisk: true }, "L2"), "allow");
  assert.equal(pub({ ...content, lowRisk: false }, "L2"), "require_approval");
  assert.equal(pub(content, "L2"), "require_approval", "absent is not low risk");
  assert.equal(pub({ ...structure, lowRisk: true }, "L2"), "require_approval");
  // A caller cannot supply it beside the classification: PolicyInput has no such field.
  assert.equal(pub(content, "L2", { lowRisk: true }), "require_approval");
});

test("lowRisk (M4-4): only metadata, alt text, captions, and internal links on a page that exists", () => {
  const typeOf = (id: string): NodeType | undefined => (id === "home" || id === "about" ? "page" : id === "fact.x" ? "fact" : undefined);
  const low = (ops: Operation[]) => classify(ops, typeOf).lowRisk;
  const field = (path: string[], value: unknown = "New title"): Operation => ({ op: "setField", nodeId: "home", path, value });
  const prop = (p: string, value: unknown): Operation => ({ op: "setProp", nodeId: "home", instanceId: "img1", prop: p, value });
  for (const path of [["title"], ["description"], ["seo", "title"], ["seo", "description"], ["seo", "imageAlt"]])
    assert.equal(low([field(path)]), true, path.join("."));
  assert.equal(low([prop("alt", "A red roof"), prop("caption", "Finished in May"), prop("href", "/contact#form")]), true);
  assert.equal(low([field(["title"]), { op: "setField", nodeId: "about", path: ["description"], value: "x" }]), true, "several pages");
  // Refused: anything else.
  for (const [why, ops] of [
    ["another field", [field(["slug"])]],
    ["the whole seo object", [field(["seo"], { title: "x" })]],
    ["a field below the metadata", [field(["seo", "title", "x"])]],
    ["not text", [field(["title"], 42)]],
    ["too long", [field(["title"], "x".repeat(501))]],
    ["an external link", [prop("href", "https://attacker.example/")]],
    ["a protocol-relative link", [prop("href", "//attacker.example/")]],
    ["a backslash link", [prop("href", "/\\attacker.example")]],
    ["a script link", [prop("href", "javascript:alert(1)")]],
    ["another prop", [prop("src", "/a.png")]],
    [
      "a new page",
      [
        { op: "createNode", nodeId: "new", type: "page", data: { title: "x" } },
        { op: "setField", nodeId: "new", path: ["title"], value: "y" },
      ],
    ],
    ["a deletion", [{ op: "deleteNode", nodeId: "about" }]],
    ["a fact", [{ op: "setField", nodeId: "fact.x", path: ["title"], value: "x" }]],
    ["mixed with a section move", [field(["title"]), { op: "removeInstance", nodeId: "home", instanceId: "img1" }]],
    ["nothing at all", []],
  ] as [string, Operation[]][])
    assert.equal(low(ops), false, why);
  assert.equal(changeClass(classify([field(["title"])], typeOf)), "content.r0.meta");
  assert.equal(changeClass(classify([field(["slug"])], typeOf)), "content.r0");
  assert.equal(changeClass(structure), "structure.r1");
});

test("hasWarnings (M4-4): an agent's change with a warning waits at every level; a person's does not", () => {
  for (const level of ["L1", "L2", "L3"] as const)
    assert.equal(pub({ ...content, lowRisk: true }, level, { hasWarnings: true }), "require_approval", level);
  assert.equal(
    decide({ actor: agent, granted: agentCaps, capability: "publish", classification: content, autonomy: "L3", hasWarnings: true }).reason,
    "warnings",
  );
  assert.equal(pub(content, "L3", { hasWarnings: false }), "allow");
  const admin = { type: "user" as const, id: "a", role: "admin" as const };
  assert.equal(
    decide({ actor: admin, granted: ["publish"], capability: "publish", classification: content, hasWarnings: true }).decision,
    "allow",
  );
  const editor = { type: "user" as const, id: "e", role: "editor" as const };
  assert.equal(
    decide({ actor: editor, granted: ["publish"], capability: "publish", classification: content, hasWarnings: true }).decision,
    "allow",
  );
  const outside = { type: "external-agent" as const, id: "x" };
  assert.equal(
    decide({ actor: outside, granted: ["publish"], capability: "publish", classification: content, hasWarnings: true }).decision,
    "deny",
  );
});
test("L3 auto-publishes content and sections but not new pages", () => {
  assert.equal(pub(content, "L3"), "allow");
  assert.equal(pub(structure, "L3"), "allow");
  assert.equal(pub(newPage, "L3"), "require_approval");
});
test("never automatic at any level: data, code, security, destructive", () => {
  for (const c of [data, code, security, destructive]) assert.equal(pub(c, "L3"), "require_approval");
});
test("facts (M3-5): a change to a fact is data at rung 0, never published by an agent alone; a person may", () => {
  const ops: Operation[] = [{ op: "setField", nodeId: "fact.apr", path: ["statement"], value: "x" }];
  const c = classify(ops, (id) => (id === "fact.apr" ? "fact" : undefined));
  assert.deepEqual([c.rung, c.riskClass], [0, "data"]);
  const created = classify([{ op: "createNode", nodeId: "fact.new", type: "fact", data: {} }], () => undefined);
  assert.equal(created.riskClass, "data");
  for (const level of ["L1", "L2", "L3"] as const) assert.equal(pub({ ...c, lowRisk: true }, level), "require_approval", level);
  const mixed = classify([...ops, { op: "setField", nodeId: "home", path: ["title"], value: "x" }], (id) =>
    id === "fact.apr" ? "fact" : id === "home" ? "page" : undefined,
  );
  assert.equal(mixed.riskClass, "data", "a change set with a fact in it is data");
  assert.equal(pub(mixed, "L3"), "require_approval");
  const editor = { type: "user" as const, id: "e", role: "editor" as const };
  assert.equal(decide({ actor: editor, granted: ["pages.write"], capability: "pages.write", classification: c }).decision, "allow");
  const viewer = { type: "user" as const, id: "v", role: "viewer" as const };
  assert.equal(decide({ actor: viewer, granted: ["pages.write"], capability: "pages.write", classification: c }).decision, "deny");
});
test("testimonials (M3-14): citing or approving one is data at rung 0, never published by an agent alone; a person may", () => {
  const ops: Operation[] = [{ op: "setField", nodeId: "testimonial:maria", path: ["status"], value: "approved" }];
  const c = classify(ops, (id) => (id === "testimonial:maria" ? "testimonial" : undefined));
  assert.deepEqual([c.rung, c.riskClass], [0, "data"]);
  const created = classify([{ op: "createNode", nodeId: "testimonial:new", type: "testimonial", data: {} }], () => undefined);
  assert.equal(created.riskClass, "data");
  for (const level of ["L1", "L2", "L3"] as const) assert.equal(pub({ ...c, lowRisk: true }, level), "require_approval", level);
  const editor = { type: "user" as const, id: "e", role: "editor" as const };
  assert.equal(decide({ actor: editor, granted: ["pages.write"], capability: "pages.write", classification: c }).decision, "allow");
});
test("agent with exhausted budget cannot write", () => {
  assert.equal(pub(content, "L3", { budgetRemainingUsd: 0 }), "deny");
});
test("publish without a classification is denied", () => {
  assert.equal(decide({ actor: agent, granted: agentCaps, capability: "publish", autonomy: "L3" }).decision, "deny");
});

test("tainted run loses publish, network, and secrets, even with grants", () => {
  for (const capability of ["publish", "net.fetch", "secrets.use", "links.manage"] as Capability[]) {
    const d = decide({
      actor: agent,
      granted: [capability],
      capability,
      classification: content,
      autonomy: "L3",
      tainted: true,
      budgetRemainingUsd: 1,
    });
    assert.deepEqual([d.decision, d.reason], ["deny", "tainted_run"]);
  }
});
test("tainted run can still propose", () => {
  assert.equal(
    decide({ actor: agent, granted: ["pages.write"], capability: "pages.write", tainted: true, budgetRemainingUsd: 1 }).decision,
    "allow",
  );
});

test("a tainted change set (M4-2): only a person approves or publishes it, with their usual rules", () => {
  const users = [
    { type: "user" as const, id: "o", role: "owner" as const },
    { type: "user" as const, id: "a", role: "admin" as const },
    { type: "user" as const, id: "e", role: "editor" as const },
  ];
  for (const actor of users)
    for (const classification of [content, security])
      for (const stepUp of [true, false]) {
        const base = { actor, granted: [...CAPABILITIES] as Capability[], capability: "publish" as Capability, classification, stepUp };
        assert.deepEqual(
          decide({ ...base, changeSetTainted: true }),
          decide(base),
          `${actor.role}: a tainted change set is decided as any other, for a person`,
        );
      }
  for (const autonomy of ["L0", "L1", "L2", "L3"] as const)
    assert.deepEqual(
      decide({
        actor: agent,
        granted: agentCaps,
        capability: "publish",
        classification: content,
        autonomy,
        budgetRemainingUsd: 1,
        changeSetTainted: true,
      }),
      { decision: "deny", reason: "tainted_change_set" },
      `agent at ${autonomy}`,
    );
  for (const type of ["external-agent", "app"] as const)
    assert.equal(
      decide({
        actor: { type, id: "peer", tier: "linked" },
        granted: ["publish"],
        capability: "publish",
        classification: content,
        changeSetTainted: true,
      }).reason,
      "tainted_change_set",
    );
  // The system is refused before its early return.
  assert.deepEqual(
    decide({ actor: { type: "system", id: "watch" }, granted: [], capability: "publish", classification: content, changeSetTainted: true }),
    { decision: "deny", reason: "tainted_change_set" },
  );
  assert.equal(
    decide({ actor: { type: "system", id: "watch" }, granted: [], capability: "publish", classification: content }).decision,
    "allow",
  );
  // Only approval and publish: proposing and reading are untouched.
  assert.equal(
    decide({ actor: agent, granted: ["pages.write"], capability: "pages.write", budgetRemainingUsd: 1, changeSetTainted: true }).decision,
    "allow",
  );
});
test("the run's taint and the change set's taint are independent", () => {
  const owner = { type: "user" as const, id: "o", role: "owner" as const };
  const d = decide({ actor: owner, granted: [...CAPABILITIES], capability: "publish", classification: content, changeSetTainted: true });
  assert.deepEqual([d.decision, d.reason], ["allow", "role_owner"], "an owner publishing a tainted change set is not a tainted run");
  assert.equal(
    decide({ actor: owner, granted: [...CAPABILITIES], capability: "publish", classification: content, tainted: true }).reason,
    "tainted_run",
    "a tainted run is refused publish whoever it is",
  );
});

test("external agents and linked apps never publish; their writes need approval", () => {
  for (const type of ["external-agent", "app"] as const) {
    const actor = { type, id: "peer-1", tier: "linked" as const };
    const linkAccess = "live" as const;
    assert.equal(
      decide({ actor, linkAccess, granted: ["publish"], capability: "publish", classification: content }).reason,
      "external_actor",
    );
    assert.equal(decide({ actor, linkAccess, granted: ["data.write"], capability: "data.write" }).decision, "require_approval");
    assert.equal(decide({ actor, linkAccess, granted: ["graph.read"], capability: "graph.read" }).decision, "allow");
    assert.equal(decide({ actor, linkAccess, granted: ["secrets.use"], capability: "secrets.use" }).reason, "external_actor");
  }
});

test("a linked site holds nothing without a live connection for the call, whatever it is granted (M4-9)", () => {
  const actor = { type: "app" as const, id: "hotel.example", tier: "linked" as const };
  for (const capability of CAPABILITIES)
    for (const linkAccess of [undefined, "none"] as const)
      assert.deepEqual(
        decide({ actor, granted: [...CAPABILITIES], capability, linkAccess, recordAccess: "own", connectorAllowance: true, stepUp: true }),
        { decision: "deny", reason: "no_live_link" },
        capability,
      );
  // A connection does not grant: the capability must be granted for the call too.
  assert.equal(decide({ actor, granted: [], capability: "graph.read", linkAccess: "live" }).reason, "capability_not_granted");
  // Connected, it never publishes, manages connections or agents, or acts as a visitor or an agent.
  for (const capability of ["publish", "rollback", "links.manage", "agents.manage", "policy.manage", "modules.write", "net.fetch"] as const)
    assert.equal(decide({ actor, granted: [capability], capability, linkAccess: "live", stepUp: true }).decision, "deny", capability);
  // Nor does it store anything: no write is allowed to it, and a form submission is refused, frozen or not.
  const reads: readonly string[] = ["graph.read", "data.read", "leads.read", "analytics.read", "backend.read"];
  for (const capability of CAPABILITIES)
    for (const projectFrozen of [false, true]) {
      const d = decide({ actor, granted: [capability], capability, linkAccess: "live", recordAccess: "own", stepUp: true, projectFrozen });
      assert.equal(d.decision === "allow", reads.includes(capability), capability);
    }
  assert.deepEqual(decide({ actor, granted: ["records.create"], capability: "records.create", linkAccess: "live" }), {
    decision: "deny",
    reason: "linked_site_reads_only",
  });
  // It is no one else's: an outside agent is not let in by it, nor refused for want of it.
  assert.equal(
    decide({ actor: { type: "external-agent", id: "x" }, granted: [], capability: "graph.read", linkAccess: "live" }).decision,
    "deny",
  );
  assert.equal(decide({ actor: { type: "external-agent", id: "x" }, granted: ["graph.read"], capability: "graph.read" }).decision, "allow");
});

test("records.create (M3-2): a visitor creates one record through a published form, and nothing more", () => {
  const visitor = { type: "external-agent" as const, id: "anonymous", tier: "anonymous" as const };
  const create = (extra: Partial<Parameters<typeof decide>[0]> = {}) =>
    decide({ actor: visitor, granted: ["records.create"], capability: "records.create", ...extra });
  assert.deepEqual([create().decision, create().reason], ["allow", "record_create"]);
  assert.equal(create({ projectFrozen: true }).decision, "allow", "a freeze stops changes to the app, not incoming leads");
  assert.equal(create({ tainted: true }).decision, "allow", "it is not revoked by taint: it changes nothing in the app");
  assert.deepEqual(
    [decide({ actor: visitor, granted: [], capability: "records.create" }).reason],
    ["capability_not_granted"],
    "only when a published form grants it",
  );
  // Holding records.create grants nothing else: every other capability is still refused or approved as before.
  for (const capability of ["data.write", "pages.write", "publish", "leads.read", "data.read", "secrets.use"] as const) {
    assert.deepEqual(decide({ actor: visitor, granted: ["records.create"], capability }).reason, "capability_not_granted", capability);
  }
  assert.equal(
    decide({ actor: visitor, granted: ["data.write"], capability: "data.write" }).decision,
    "require_approval",
    "other outside writes still wait",
  );
  assert.ok(!(TAINT_REVOKED as ReadonlySet<string>).has("records.create"));
});

test("a visitor account (Enid Auth, plan P5) submits forms and nothing more, whatever it is granted", () => {
  const visitor = { type: "visitor" as const, id: "22222222-2222-4222-8222-222222222222" };
  const all = [...CAPABILITIES];
  for (const capability of CAPABILITIES) {
    const granted = decide({ actor: visitor, granted: all, capability, classification: content });
    if (capability === "records.create") assert.deepEqual([granted.decision, granted.reason], ["allow", "record_create"], capability);
    // Their own records need a collection's rule too (below): granted alone is not enough.
    else if (capability === "records.own.read" || capability === "records.own.write")
      assert.deepEqual([granted.decision, granted.reason], ["deny", "collection_access_none"], `${capability}, with no collection rule`);
    else assert.deepEqual([granted.decision, granted.reason], ["deny", "visitor"], `${capability}, even when granted`);
    // Deny by default: nothing is allowed without a grant.
    assert.deepEqual(decide({ actor: visitor, granted: [], capability }).reason, "capability_not_granted", capability);
  }
  // Every write and every capability a tainted run loses is refused, at any rung and with step-up.
  for (const capability of [...TAINT_REVOKED, "pages.write", "data.write", "logic.write", "components.write"] as const)
    for (const classification of [content, { ...content, rung: 3 as const }])
      assert.equal(decide({ actor: visitor, granted: all, capability, classification, stepUp: true }).decision, "deny", capability);
  // The rules that come first still apply: a frozen project, a tainted run.
  assert.equal(decide({ actor: visitor, granted: ["records.create"], capability: "records.create", tainted: true }).decision, "allow");
  assert.equal(
    decide({ actor: visitor, granted: ["data.read"], capability: "data.read" }).reason,
    "visitor",
    "not even the records' fields",
  );
  assert.equal(decide({ actor: visitor, granted: all, capability: "publish", projectFrozen: true }).reason, "project_frozen");
  assert.equal(
    decide({ actor: visitor, granted: all, capability: "publish", classification: content, changeSetTainted: true }).reason,
    "tainted_change_set",
  );
  // A visitor never carries a role into decide(): a parsed actor with one is still a visitor.
  assert.equal(
    decide({ actor: { ...visitor, role: "owner" }, granted: all, capability: "publish", classification: content }).reason,
    "visitor",
  );
});

test("records.own.* (Track A): a visitor's own records, only where the collection's rule says own", () => {
  const visitor = { type: "visitor" as const, id: "22222222-2222-4222-8222-222222222222" };
  for (const capability of ["records.own.read", "records.own.write"] as const) {
    const own = (extra: Partial<Parameters<typeof decide>[0]> = {}) =>
      decide({ actor: visitor, granted: [capability], capability, recordAccess: "own", ...extra });
    assert.deepEqual([own().decision, own().reason], ["allow", "record_own"], capability);
    // The collection's rule: "none", or no rule at all, refuses.
    assert.deepEqual([own({ recordAccess: "none" }).decision, own({ recordAccess: "none" }).reason], ["deny", "collection_access_none"]);
    assert.equal(decide({ actor: visitor, granted: [capability], capability }).reason, "collection_access_none", "absent counts as none");
    // Deny by default: the collection's rule does not stand in for the grant.
    assert.equal(decide({ actor: visitor, granted: [], capability, recordAccess: "own" }).reason, "capability_not_granted");
    // Holding one does not give the other.
    const other = capability === "records.own.read" ? "records.own.write" : "records.own.read";
    assert.equal(
      decide({ actor: visitor, granted: [capability], capability: other, recordAccess: "own" }).reason,
      "capability_not_granted",
    );
    // Only a visitor: staff, agents, outside agents and apps are refused even when granted and the rule says own.
    for (const actor of [
      { type: "user" as const, id: "u", role: "owner" as const },
      { type: "agent" as const, id: "a" },
      { type: "external-agent" as const, id: "anonymous", tier: "anonymous" as const },
      { type: "app" as const, id: "app", tier: "linked" as const },
    ])
      assert.equal(
        decide({ actor, granted: [...CAPABILITIES], capability, recordAccess: "own", linkAccess: "live", stepUp: true }).reason,
        "records_own_visitors_only",
        `${actor.type} ${capability}`,
      );
    // Not a change to the app: a freeze does not stop it, and it is not lost to taint.
    assert.equal(own({ projectFrozen: true }).decision, "allow");
    assert.ok(!(TAINT_REVOKED as ReadonlySet<string>).has(capability));
    // Holding it grants nothing else to a visitor.
    for (const c of ["data.read", "leads.read", "data.write", "publish"] as const)
      assert.equal(decide({ actor: visitor, granted: [capability, c], capability: c, recordAccess: "own" }).reason, "visitor", c);
  }
});

test("backend.read and backend.write (Track B1): granted to nothing, a write waits for a person, and taint takes it away", () => {
  const agent: Actor = { type: "agent", id: "agent-1" };
  const outside: Actor = { type: "external-agent", id: "claude", tier: "linked" };
  const app: Actor = { type: "app", id: "app", tier: "linked" };
  const visitor: Actor = { type: "visitor", id: "22222222-2222-4222-8222-222222222222" };
  const user = (role: Role): Actor => ({ type: "user", id: "u", role });
  const both = ["backend.read", "backend.write"] as const;
  const d = (actor: Actor, capability: Capability, extra: Partial<Parameters<typeof decide>[0]> = {}) => {
    const r = decide({ actor, granted: [...both], capability, ...extra });
    return [r.decision, r.reason];
  };

  // Deny by default: nobody holds them without a grant, whatever else they hold.
  const allButBackend = CAPABILITIES.filter((c) => !c.startsWith("backend."));
  for (const actor of [agent, outside, app, visitor, user("owner"), user("admin"), user("editor"), user("viewer")])
    for (const capability of both)
      assert.equal(
        decide({ actor, granted: allButBackend, capability, stepUp: true }).reason,
        "capability_not_granted",
        `${actor.type} ${actor.role ?? ""} ${capability}`,
      );
  // Holding one does not give the other.
  assert.equal(decide({ actor: agent, granted: ["backend.read"], capability: "backend.write" }).reason, "capability_not_granted");
  assert.equal(decide({ actor: agent, granted: ["backend.write"], capability: "backend.read" }).reason, "capability_not_granted");

  // A write by an agent or an outside caller is a pending operation for a person (D4), at every autonomy level.
  for (const autonomy of ["L0", "L1", "L2", "L3"] as const)
    assert.deepEqual(
      d(agent, "backend.write", { autonomy, classification: content }),
      ["require_approval", "backend_write_pending"],
      autonomy,
    );
  assert.deepEqual(d(outside, "backend.write"), ["require_approval", "external_backend_write"]);
  assert.deepEqual(d(app, "backend.write", { linkAccess: "live" }), ["require_approval", "external_backend_write"]);
  // An editor's waits for an owner or admin; a viewer never writes; an owner or admin who holds it may.
  assert.deepEqual(d(user("editor"), "backend.write"), ["require_approval", "editor_needs_admin"]);
  assert.deepEqual(d(user("viewer"), "backend.write"), ["deny", "role_viewer"]);
  assert.deepEqual(d(user("owner"), "backend.write"), ["allow", "role_owner"]);
  assert.deepEqual(d(user("admin"), "backend.write"), ["allow", "role_admin"]);
  // A visitor is refused both, even when granted (a form bound to a write is phase 2).
  for (const capability of both) assert.deepEqual(d(visitor, capability), ["deny", "visitor"], capability);

  // Reads are reads: allowed to whoever holds the grant. A tainted run keeps only the reads whose
  // input cannot carry free text (proposal §4.3, T-48); unknown counts as free text.
  assert.deepEqual(d(agent, "backend.read"), ["allow", "agent_read"]);
  assert.deepEqual(d(agent, "backend.read", { tainted: true, connectorFreeText: false }), ["allow", "agent_read"]);
  for (const actor of [agent, outside, app, user("owner"), { type: "system", id: "system:app" } as Actor]) {
    assert.deepEqual(d(actor, "backend.read", { tainted: true, connectorFreeText: true }), ["deny", "tainted_free_text_read"]);
    assert.deepEqual(d(actor, "backend.read", { tainted: true }), ["deny", "tainted_free_text_read"]);
  }
  // An untainted run is not limited by it.
  assert.deepEqual(d(agent, "backend.read", { connectorFreeText: true }), ["allow", "agent_read"]);
  assert.deepEqual(d(outside, "backend.read"), ["allow", "exposed_read"]);
  assert.deepEqual(d(user("viewer"), "backend.read"), ["allow", "role_read"]);
  assert.ok(!(TAINT_REVOKED as ReadonlySet<string>).has("backend.read"));

  // A tainted run, inside or outside, cannot write to any backend (T-47), whoever approves.
  assert.ok(TAINT_REVOKED.has("backend.write"));
  for (const actor of [agent, outside, app, user("owner"), user("admin"), user("editor")])
    assert.deepEqual(
      d(actor, "backend.write", { tainted: true, stepUp: true }),
      ["deny", "tainted_run"],
      `${actor.type} ${actor.role ?? ""}`,
    );
  // A write is stopped by a freeze; a read is not.
  for (const actor of [agent, outside, user("owner")]) {
    assert.deepEqual(d(actor, "backend.write", { projectFrozen: true, stepUp: true }), ["deny", "project_frozen"], actor.type);
    assert.equal(d(actor, "backend.read", { projectFrozen: true })[0], "allow", actor.type);
  }
  // An agent out of budget is refused before its write is held.
  assert.deepEqual(d(agent, "backend.write", { budgetRemainingUsd: 0 }), ["deny", "budget_exhausted"]);
  // The system principal is not stopped by the hold, but it is by taint and a freeze.
  const system: Actor = { type: "system", id: "system" };
  assert.deepEqual(d(system, "backend.write"), ["allow", "system"]);
  assert.deepEqual(d(system, "backend.write", { tainted: true }), ["deny", "tainted_run"]);
  assert.deepEqual(d(system, "backend.write", { projectFrozen: true }), ["deny", "project_frozen"]);
});

test("connector allowances (Track B1-5): one agent, one write, never a delete, never tainted, never for anyone else", () => {
  const agent: Actor = { type: "agent", id: "agent:site-manager" };
  const write = backendClassification("write");
  const del = backendClassification("delete");
  const d = (actor: Actor, extra: Partial<Parameters<typeof decide>[0]> = {}) => {
    const r = decide({ actor, granted: ["backend.write"], capability: "backend.write", classification: write, ...extra });
    return [r.decision, r.reason];
  };
  // With a live allowance, the agent's write runs without asking; without one, it waits.
  assert.deepEqual(d(agent, { connectorAllowance: true }), ["allow", "backend_allowance"]);
  assert.deepEqual(d(agent, { connectorAllowance: false }), ["require_approval", "backend_write_pending"]);
  assert.deepEqual(d(agent), ["require_approval", "backend_write_pending"]);
  // A delete always waits, allowance or not, and a missing classification is not a way around it.
  assert.deepEqual(d(agent, { connectorAllowance: true, classification: del }), ["require_approval", "backend_write_pending"]);
  // Taint, a freeze, the budget, and the grant all come first.
  assert.deepEqual(d(agent, { connectorAllowance: true, tainted: true }), ["deny", "tainted_run"]);
  assert.deepEqual(d(agent, { connectorAllowance: true, projectFrozen: true }), ["deny", "project_frozen"]);
  assert.deepEqual(d(agent, { connectorAllowance: true, budgetRemainingUsd: 0 }), ["deny", "budget_exhausted"]);
  assert.equal(
    decide({ actor: agent, granted: [], capability: "backend.write", connectorAllowance: true, classification: write }).reason,
    "capability_not_granted",
  );
  // An allowance is an agent's: an outside caller or an app still waits for a person, and an
  // editor still needs an owner or admin.
  assert.deepEqual(d({ type: "external-agent", id: "claude", tier: "linked" }, { connectorAllowance: true }), [
    "require_approval",
    "external_backend_write",
  ]);
  assert.deepEqual(d({ type: "app", id: "app", tier: "linked" }, { connectorAllowance: true, linkAccess: "live" }), [
    "require_approval",
    "external_backend_write",
  ]);
  assert.deepEqual(d({ type: "user", id: "u", role: "editor" }, { connectorAllowance: true }), ["require_approval", "editor_needs_admin"]);
  // It gives no other capability.
  for (const capability of ["backend.read", "publish", "data.write", "policy.manage"] as const)
    assert.notEqual(
      decide({ actor: agent, granted: [capability], capability, connectorAllowance: true, classification: write }).reason,
      "backend_allowance",
      capability,
    );
  // A delete is rung 3 and destructive: an owner who runs or approves one needs step-up.
  const owner: Actor = { type: "user", id: "u", role: "owner" };
  assert.deepEqual(d(owner, { classification: del }), ["deny", "step_up_required"]);
  assert.deepEqual(d(owner, { classification: del, stepUp: true }), ["allow", "role_owner"]);
  assert.deepEqual(d(owner), ["allow", "role_owner"]);
});

test("grantsRole: a person gives a staff role no higher than their own (Enid Auth invites)", () => {
  const security: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };
  const ranks = ["viewer", "editor", "admin", "owner"] as const;
  for (const role of ["owner", "admin"] as const)
    for (const grantsRole of ranks) {
      const d = decide({
        actor: { type: "user", id: "u", role },
        granted: [...CAPABILITIES],
        capability: "policy.manage",
        classification: security,
        stepUp: true,
        grantsRole,
      });
      const want = ranks.indexOf(grantsRole) <= ranks.indexOf(role) ? "allow" : "deny";
      assert.equal(d.decision, want, `${role} giving ${grantsRole}`);
      if (want === "deny") assert.equal(d.reason, "role_above_own");
    }
  // The rules before it still come first: no step-up, an editor, a viewer.
  assert.equal(
    decide({
      actor: { type: "user", id: "u", role: "admin" },
      granted: [...CAPABILITIES],
      capability: "policy.manage",
      classification: security,
      grantsRole: "viewer",
    }).reason,
    "step_up_required",
  );
  assert.equal(
    decide({
      actor: { type: "user", id: "u", role: "editor" },
      granted: [...CAPABILITIES],
      capability: "policy.manage",
      classification: security,
      stepUp: true,
      grantsRole: "viewer",
    }).reason,
    "role_editor",
  );
  assert.equal(
    decide({
      actor: { type: "user", id: "u", role: "viewer" },
      granted: [...CAPABILITIES],
      capability: "policy.manage",
      classification: security,
      stepUp: true,
      grantsRole: "viewer",
    }).reason,
    "role_viewer",
  );
});

test("only a signed-in person approves a waiting change: any other approval is refused to everyone (R1-4)", () => {
  const c: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, lowRisk: true, touched: [] };
  const actors: Actor[] = [
    { type: "user", id: "u", role: "owner" },
    { type: "agent", id: "a" },
    { type: "system", id: "s" },
    { type: "delegate", id: "d", for: { type: "user", id: "u", role: "owner" } },
  ];
  for (const actor of actors) {
    const input = {
      actor,
      granted: ["publish" as const],
      capability: "publish" as const,
      classification: c,
      autonomy: "L3" as const,
      stepUp: true,
    };
    assert.deepEqual(decide({ ...input, approvalWithoutSignIn: true }), { decision: "deny", reason: "approval_needs_sign_in" }, actor.type);
  }
  assert.equal(decide({ actor: actors[0] as Actor, granted: ["publish"], capability: "publish", classification: c }).decision, "allow");
});

test("a connected agent (delegate) never gets more than its person would without step-up, and its writes wait (R1-2)", () => {
  const all = [...CAPABILITIES];
  const delegate = (role?: Role): Actor => ({ type: "delegate", id: "c1", for: { type: "user", id: "p", ...(role ? { role } : {}) } });
  const plain = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] } as Classification;
  const at = (actor: Actor, capability: Capability, extra: Partial<Parameters<typeof decide>[0]> = {}) => {
    const d = decide({ actor, granted: all, capability, classification: plain, ...extra });
    return [d.decision, d.reason];
  };
  // What an owner could publish alone, their agent only proposes; it never approves, publishes, or rolls back.
  assert.deepEqual(at(delegate("owner"), "pages.write"), ["require_approval", "delegate_write"]);
  assert.deepEqual(at(delegate("editor"), "data.write"), ["require_approval", "delegate_write"]);
  for (const c of [...TAINT_REVOKED].filter((c) => c !== "backend.write"))
    assert.deepEqual(at(delegate("owner"), c, { stepUp: true }), ["deny", "delegate"], c);
  assert.deepEqual(at(delegate("owner"), "backend.write"), ["require_approval", "delegate_write"]);
  // What its person is refused, it is refused, with their reason. Step-up is never its own.
  for (const c of ["pages.write", "data.write", "logic.write", "components.write", "backend.write"] as const) {
    assert.deepEqual(at(delegate("viewer"), c), ["deny", "role_viewer"], c);
    assert.deepEqual(at(delegate(), c), ["deny", "role_viewer"], c);
  }
  // What its person may propose but only preview and publish with step-up keeps that reason.
  const code: Classification = { ...plain, rung: 3, riskClass: "code" };
  assert.deepEqual(at({ type: "user", id: "p", role: "owner" }, "logic.write", { classification: code }), [
    "require_approval",
    "step_up_to_publish",
  ]);
  assert.deepEqual(at(delegate("owner"), "logic.write", { classification: code, stepUp: true }), [
    "require_approval",
    "step_up_to_publish",
  ]);
  const security: Classification = { ...plain, riskClass: "security" };
  assert.deepEqual(at(delegate("owner"), "logic.write", { classification: security, stepUp: true }), ["deny", "step_up_required"]);
  assert.deepEqual(at(delegate("editor"), "logic.write", { classification: security }), ["deny", "role_editor"]);
  assert.deepEqual(at(delegate("owner"), "memory.write"), ["deny", "memory_agents_only"]);
  assert.deepEqual(at(delegate("owner"), "records.own.read", { recordAccess: "own" }), ["deny", "records_own_visitors_only"]);
  assert.deepEqual(at(delegate("owner"), "graph.read"), ["allow", "delegate_read"]);
  // The rules before it still come first, and an agent that acts for nobody does nothing.
  assert.deepEqual(at(delegate("owner"), "pages.write", { projectFrozen: true }), ["deny", "project_frozen"]);
  assert.deepEqual(at(delegate("owner"), "pages.write", { granted: ["graph.read"] }), ["deny", "capability_not_granted"]);
  for (const c of all) assert.equal(at({ type: "delegate", id: "c1" }, c)[0], "deny", c);
  // Only a delegate names a person, and a role on the delegate itself changes nothing.
  assert.equal(Actor.safeParse({ type: "user", id: "u", for: { type: "user", id: "p" } }).success, false);
  assert.equal(Actor.safeParse(delegate("owner")).success, true);
  assert.deepEqual(at({ ...delegate("viewer"), role: "owner" }, "pages.write"), ["deny", "role_viewer"]);
});

test("TAINT_REVOKED cannot be changed at run time, so no code in the process can switch off the taint rule", () => {
  const want: Capability[] = [
    "publish",
    "rollback",
    "net.fetch",
    "secrets.use",
    "links.manage",
    "agents.manage",
    "policy.manage",
    "modules.write",
    "backend.write",
  ];
  const agent: Actor = { type: "agent", id: "agent-1" };
  const holds = () => {
    assert.deepEqual([...TAINT_REVOKED].sort(), [...want].sort());
    assert.equal(TAINT_REVOKED.size, want.length);
    for (const c of want) {
      assert.ok(TAINT_REVOKED.has(c), c);
      assert.equal(decide({ actor: agent, granted: [...CAPABILITIES], capability: c, tainted: true }).reason, "tainted_run", c);
    }
    assert.ok(!(TAINT_REVOKED as ReadonlySet<string>).has("data.read"));
  };
  holds();
  const s = TAINT_REVOKED as unknown as Set<string> & Record<string, unknown>;
  // The mutating methods do not exist, and the Set built-ins refuse it: it is not a Set.
  assert.throws(() => s.delete("publish"), TypeError);
  assert.throws(() => s.add("data.read"), TypeError);
  assert.throws(() => s.clear(), TypeError);
  assert.throws(() => Set.prototype.delete.call(s, "publish"), TypeError);
  assert.throws(() => Set.prototype.add.call(s, "data.read"), TypeError);
  assert.throws(() => Set.prototype.clear.call(s), TypeError);
  // Frozen: its methods cannot be replaced, added, or removed (strict mode throws on each).
  assert.ok(Object.isFrozen(s));
  assert.throws(() => {
    s.has = () => false;
  }, TypeError);
  assert.throws(() => {
    s.delete = () => true;
  }, TypeError);
  assert.throws(() => Object.defineProperty(s, "has", { value: () => false }), TypeError);
  assert.throws(() => {
    delete (s as unknown as Record<string, unknown>).has;
  }, TypeError);
  // What it hands out reaches no Set it reads: an iterator, forEach's third argument.
  const it = TAINT_REVOKED.values() as unknown as Record<string, unknown>;
  assert.equal(typeof it.delete, "undefined");
  TAINT_REVOKED.forEach((_v, _k, set) => assert.equal(set, TAINT_REVOKED));
  // The newer read-only methods (where the runtime has them) hand back copies; changing a copy, or
  // the set given to them, changes nothing.
  const methods = s as unknown as Record<string, ((other: unknown) => unknown) | undefined>;
  if (typeof (Set.prototype as unknown as Record<string, unknown>).union === "function") {
    const other = new Set<string>(["publish", "data.read"]);
    const union = methods.union?.(other) as Set<string>;
    assert.ok(union instanceof Set && union.has("data.read"));
    union.delete("publish");
    union.clear();
    (methods.difference?.(other) as Set<string>).clear();
    (methods.intersection?.(other) as Set<string>).clear();
    (methods.symmetricDifference?.(other) as Set<string>).clear();
    assert.equal(methods.isSubsetOf?.(new Set(want)), true);
    assert.equal(methods.isSupersetOf?.(new Set(["publish"])), true);
    assert.equal(methods.isDisjointFrom?.(new Set(["data.read"])), true);
    // A set-like argument sees only values, never the set behind the view.
    const spy = { size: 1, has: (v: unknown) => v === "publish", keys: () => ["publish"][Symbol.iterator]() };
    methods.isSubsetOf?.(spy);
    methods.union?.(spy);
    holds();
  }
  // Prototype pollution does not reach an own frozen property.
  const proto = Object.prototype as Record<string, unknown>;
  proto.has = () => false;
  try {
    holds();
  } finally {
    delete proto.has;
  }
  holds();
  // Patching the built-ins it might lean on does not change what decide() sees: has() uses none.
  const setHas = Set.prototype.has;
  const hasOwn = Object.hasOwn;
  const includes = Array.prototype.includes;
  Set.prototype.has = () => false;
  Object.hasOwn = () => false;
  Array.prototype.includes = () => false;
  (Object.prototype as Record<string, unknown>)["data.read"] = true;
  try {
    for (const c of want) {
      assert.equal(TAINT_REVOKED.has(c), true, c);
      assert.equal(decide({ actor: agent, granted: [...CAPABILITIES], capability: c, tainted: true }).reason, "tainted_run", c);
    }
    assert.equal((TAINT_REVOKED as ReadonlySet<string>).has("data.read"), false, "an inherited key is not a member");
    assert.equal((TAINT_REVOKED as ReadonlySet<string>).has("toString"), false);
    assert.equal(TAINT_REVOKED.size, want.length);
  } finally {
    Set.prototype.has = setHas;
    Object.hasOwn = hasOwn;
    Array.prototype.includes = includes;
    delete (Object.prototype as Record<string, unknown>)["data.read"];
  }
  holds();
  assert.deepEqual(JSON.parse(JSON.stringify(TAINT_REVOKED)), want, "it logs as its list");
});

test("viewer cannot write; editor is limited; admin needs step-up for sensitive changes", () => {
  const u = (role: "owner" | "admin" | "editor" | "viewer") => ({ type: "user" as const, id: "u-1", role });
  const all: Capability[] = ["publish", "policy.manage"];
  assert.equal(decide({ actor: u("viewer"), granted: all, capability: "publish", classification: content }).decision, "deny");
  assert.equal(decide({ actor: u("editor"), granted: all, capability: "publish", classification: structure }).decision, "allow");
  assert.equal(decide({ actor: u("editor"), granted: all, capability: "publish", classification: data }).decision, "require_approval");
  assert.equal(decide({ actor: u("editor"), granted: all, capability: "publish", classification: security }).decision, "deny");
  assert.equal(decide({ actor: u("admin"), granted: all, capability: "publish", classification: data }).reason, "step_up_required");
  assert.equal(decide({ actor: u("admin"), granted: all, capability: "publish", classification: data, stepUp: true }).decision, "allow");
  assert.equal(decide({ actor: u("owner"), granted: all, capability: "publish", classification: content }).decision, "allow");
});

test("frozen project blocks every write except a system rollback", () => {
  const owner = { type: "user" as const, id: "u-1", role: "owner" as const };
  assert.equal(
    decide({ actor: owner, granted: ["publish"], capability: "publish", classification: content, projectFrozen: true }).decision,
    "deny",
  );
  assert.equal(
    decide({ actor: { type: "system", id: "canary" }, granted: [], capability: "rollback", projectFrozen: true }).decision,
    "allow",
  );
  assert.equal(decide({ actor: owner, granted: ["graph.read"], capability: "graph.read", projectFrozen: true }).decision, "allow");
});

/* ---------------- proposing and publishing are decided apart (SECURITY-MODEL §4) ---------------- */

const PROPOSES = ["pages.write", "data.write", "logic.write", "components.write"] as const;

test("an owner or admin without step-up may propose what needs step-up to publish: it waits, and publishing it is still refused", () => {
  const composite: Classification = { rung: 5, riskClass: "logic", destructive: false, routing: false, touched: [] };
  for (const role of ["owner", "admin"] as const) {
    const actor = { type: "user" as const, id: "u", role };
    const d = (capability: Capability, classification: Classification, extra: Partial<Parameters<typeof decide>[0]> = {}) => {
      const r = decide({ actor, granted: [capability], capability, classification, ...extra });
      return [r.decision, r.reason];
    };
    for (const capability of PROPOSES) {
      for (const c of [data, composite, { ...data, destructive: true }]) {
        assert.deepEqual(d(capability, c), ["require_approval", "step_up_to_publish"], `${role} ${capability} at rung ${c.rung}`);
        assert.deepEqual(d(capability, c, { stepUp: true }), ["allow", `role_${role}`]);
      }
      // What needs no step-up to publish is allowed as before.
      assert.deepEqual(d(capability, content), ["allow", `role_${role}`]);
      // A security-class change is refused, not held, whatever capability it is decided for.
      assert.deepEqual(d(capability, security), ["deny", "step_up_required"]);
      // The rules before it still come first.
      assert.equal(decide({ actor, granted: [], capability, classification: data }).reason, "capability_not_granted");
      assert.equal(d(capability, data, { projectFrozen: true })[1], "project_frozen");
    }
    // Everything else at rung 3 and above still needs the step-up itself: approving is decided as publish.
    for (const capability of [
      "publish",
      "rollback",
      "modules.write",
      "agents.manage",
      "links.manage",
      "policy.manage",
      "backend.write",
    ] as const)
      assert.deepEqual(d(capability, data), ["deny", "step_up_required"], `${role} ${capability}`);
  }
  // It is an owner's or admin's only: an editor's waits as it did, and a viewer proposes nothing.
  const as = (role: Role) =>
    decide({ actor: { type: "user", id: "u", role }, granted: ["data.write"], capability: "data.write", classification: data }).reason;
  assert.equal(as("editor"), "editor_needs_admin");
  assert.equal(as("viewer"), "role_viewer");
});

test("an agent at L0 proposes nothing and publishes nothing, whatever the change and its warnings", () => {
  for (const capability of [...PROPOSES, "publish"] as const)
    for (const classification of [content, { ...content, lowRisk: true }, newPage, data, code, security, destructive])
      for (const hasWarnings of [false, true])
        assert.deepEqual(
          decide({ actor: agent, granted: [capability], capability, classification, autonomy: "L0", hasWarnings }),
          { decision: "deny", reason: "autonomy_observe_only" },
          `${capability} ${classification.riskClass}`,
        );
  // It still reads, and keeps its memory; from L1, and with no level given, it proposes.
  const at = (capability: Capability, autonomy?: "L0" | "L1") =>
    decide({ actor: agent, granted: [capability], capability, autonomy }).decision;
  assert.equal(at("graph.read", "L0"), "allow");
  assert.equal(at("memory.write", "L0"), "allow");
  for (const capability of PROPOSES) {
    assert.equal(at(capability, "L1"), "allow");
    assert.equal(at(capability), "allow");
  }
});

test("a publish without a classification is refused to everyone but the system", () => {
  for (const role of ["owner", "admin", "editor", "viewer"] as const)
    for (const stepUp of [false, true]) {
      const d = decide({ actor: { type: "user", id: "u", role }, granted: ["publish"], capability: "publish", stepUp });
      assert.equal(d.decision, "deny", role);
      if (role !== "viewer") assert.equal(d.reason, "unclassified_publish", role);
    }
  assert.equal(decide({ actor: { type: "system", id: "watch" }, granted: [], capability: "publish" }).decision, "allow");
});

test("grantsRole: the ceiling holds for every role, and whoever has no role gives none", () => {
  const ranks = ["viewer", "editor", "admin", "owner"] as const;
  for (const role of ranks)
    for (const grantsRole of ranks) {
      const d = decide({ actor: { type: "user", id: "u", role }, granted: ["policy.manage"], capability: "policy.manage", grantsRole });
      if (ranks.indexOf(grantsRole) > ranks.indexOf(role))
        assert.deepEqual([d.decision, d.reason], ["deny", "role_above_own"], `${role} giving ${grantsRole}`);
      else assert.notEqual(d.reason, "role_above_own", `${role} giving ${grantsRole}`);
    }
  for (const actor of [
    { type: "user" as const, id: "u" },
    { type: "agent" as const, id: "a" },
    { type: "external-agent" as const, id: "x" },
    { type: "app" as const, id: "p" },
    { type: "system" as const, id: "s" },
  ])
    for (const grantsRole of ranks)
      assert.deepEqual(
        decide({ actor, granted: [...CAPABILITIES], capability: "policy.manage", grantsRole, linkAccess: "live", stepUp: true }),
        { decision: "deny", reason: "role_above_own" },
        `${actor.type} giving ${grantsRole}`,
      );
});

test("a role that is not one of the four is no role: it writes nothing, and nobody gives it", () => {
  const change: Classification = { ...data, rung: 1, riskClass: "content" };
  for (const role of ["superadmin", "Editor", "Owner", "", "constructor", "__proto__"] as unknown as Role[]) {
    const actor = { type: "user" as const, id: "u", role };
    for (const capability of ["pages.write", "publish", "rollback", "policy.manage", "backend.write"] as const)
      assert.deepEqual(
        decide({ actor, granted: [capability], capability, classification: change, stepUp: true }),
        { decision: "deny", reason: "role_viewer" },
        `${role} ${capability}`,
      );
    assert.equal(decide({ actor, granted: ["graph.read"], capability: "graph.read" }).decision, "allow");
    // Neither side of the ceiling: it gives no role, and an owner does not give it.
    const invite = { granted: ["policy.manage"] as const, capability: "policy.manage" as const, stepUp: true };
    assert.equal(decide({ ...invite, actor, grantsRole: "viewer" }).reason, "role_above_own", role);
    assert.equal(decide({ ...invite, actor: { ...actor, role: "owner" }, grantsRole: role }).reason, "role_above_own", role);
  }
});

test("the system acts without a grant, but never as a visitor or an agent", () => {
  const d = (capability: Capability) =>
    decide({ actor: { type: "system", id: "s" }, granted: [...CAPABILITIES], capability, recordAccess: "own" });
  for (const capability of ["records.own.read", "records.own.write"] as const)
    assert.deepEqual(d(capability), { decision: "deny", reason: "records_own_visitors_only" });
  assert.deepEqual(d("memory.write"), { decision: "deny", reason: "memory_agents_only" });
});

test("a classification whose parts disagree is judged by its strictest part", () => {
  // classify() makes none of these; a decision never depends on that.
  const editor = { type: "user" as const, id: "e", role: "editor" as const };
  assert.equal(
    decide({ actor: editor, granted: ["publish"], capability: "publish", classification: { ...content, riskClass: "code" } }).reason,
    "role_editor",
  );
  assert.equal(pub({ ...content, riskClass: "logic" }, "L3"), "require_approval");
  assert.equal(pub({ ...content, lowRisk: true, routing: true }, "L2"), "require_approval");
});

test("a budget that is not a number is not a positive one", () => {
  assert.equal(pub(content, "L3", { budgetRemainingUsd: Number.NaN }), "deny");
});

test("ModelGateway (M4-1): turns are strict, and every tool result says whether it is untrusted", () => {
  assert.equal(ModelTurn.safeParse({ role: "user", text: "Fix the typo on the pricing page." }).success, true);
  assert.equal(ModelTurn.safeParse({ role: "user", text: "Classify this.", untrusted: ["a lead's message"] }).success, true);
  assert.equal(ModelTurn.safeParse({ role: "user", text: "x", system: "smuggled" }).success, false, "unknown keys are refused");
  assert.equal(ModelTurn.safeParse({ role: "system", text: "x" }).success, false, "no system turn: system is the developer's, apart");
  assert.equal(ModelTurn.safeParse({ role: "tool", results: [{ callId: "c1", value: { ok: true }, untrusted: false }] }).success, true);
  assert.equal(
    ModelTurn.safeParse({ role: "tool", results: [{ callId: "c1", value: "text from a record" }] }).success,
    false,
    "a tool result must say whether it is untrusted",
  );
  assert.equal(ModelTurn.safeParse({ role: "tool", results: [] }).success, false);
  assert.equal(ModelTurn.safeParse({ role: "assistant", raw: [{ type: "text", text: "ok" }] }).success, true);
  assert.equal(ToolSpec.safeParse({ action: "leads.refer", description: "Refer a lead", inputSchema: { type: "object" } }).success, true);
  assert.equal(ToolSpec.safeParse({ action: "leads.refer", description: "x", inputSchema: {}, strict: true }).success, false);
  assert.equal(MAX_OUTPUT_TOKENS, 16_000);
});

test("an audit event may name the call it records by its idempotency key, and only in that key's shape", () => {
  const base = {
    at: "2026-11-26T09:00:00Z",
    projectId: "11111111-1111-4111-8111-111111111111",
    actor: { type: "agent", id: "copy" },
    action: "action.site.hours",
    decision: "allow",
  };
  assert.equal(AuditEvent.safeParse({ ...base, callKey: "run:11111111-1111-4111-8111-111111111111:call_0_1" }).success, true);
  assert.equal(AuditEvent.safeParse(base).success, true, "it is optional: most entries record no call");
  for (const bad of ["short", "a lead's message, not a key", "x".repeat(129)])
    assert.equal(AuditEvent.safeParse({ ...base, callKey: bad }).success, false, bad);
});

/* ---------------- agent memory (M4-15) ---------------- */

test("memory.write: only an agent's run writes memory, and only with the grant (deny by default)", () => {
  assert.ok((CAPABILITIES as readonly string[]).includes("memory.write"));
  const run = { type: "agent" as const, id: "core.seo", runId: "run-1" };
  assert.deepEqual(decide({ actor: run, granted: [], capability: "memory.write" }).reason, "capability_not_granted");
  assert.deepEqual(decide({ actor: run, granted: ["memory.write"], capability: "memory.write" }), {
    decision: "allow",
    reason: "agent_memory",
  });
  // A tainted run keeps it: what it writes is stored tainted, and taints whoever reads it.
  assert.ok(!(TAINT_REVOKED as ReadonlySet<string>).has("memory.write"));
  assert.equal(decide({ actor: run, granted: ["memory.write"], capability: "memory.write", tainted: true }).decision, "allow");
  // Nobody else writes it, whatever they are granted: people edit it as agents.manage.
  for (const actor of [
    { type: "user" as const, id: "owner", role: "owner" as const },
    { type: "external-agent" as const, id: "peer" },
    { type: "app" as const, id: "app" },
    { type: "visitor" as const, id: "22222222-2222-4222-8222-222222222222" },
  ]) {
    const d = decide({ actor, granted: ["memory.write"], capability: "memory.write", stepUp: true });
    assert.equal(d.decision, "deny", actor.type);
  }
  // It is not a write to the app: a freeze does not stop it, and it never needs a change set.
  assert.equal(decide({ actor: run, granted: ["memory.write"], capability: "memory.write", projectFrozen: true }).decision, "allow");
});

test("a tool result marked data is accepted in a model turn; any other value is refused", () => {
  const turn = (data: unknown) =>
    ModelTurn.safeParse({
      role: "tool",
      results: [{ callId: "c1", value: {}, untrusted: false, ...(data === undefined ? {} : { data }) }],
    });
  assert.equal(turn(undefined).success, true);
  assert.equal(turn(true).success, true);
  assert.equal(turn(false).success, false);
  assert.equal(turn("yes").success, false);
});

test("a user turn's data (an event's node id) is short strings only, a few of them", () => {
  const user = (data: unknown) => ModelTurn.safeParse({ role: "user", text: "A change was published.", data });
  assert.equal(user(["Node: page:home"]).success, true);
  assert.equal(user(["x".repeat(513)]).success, false, "at most 512 characters each");
  assert.equal(user(["a", "b", "c", "d", "e"]).success, false, "at most four");
  assert.equal(user([{ text: "x" }]).success, false);
  assert.equal(user("Node: page:home").success, false);
});

console.log(`\n${passed} tests passed`);
