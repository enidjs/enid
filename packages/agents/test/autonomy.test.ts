/**
 * Autonomy per change class (BUILD_PLAN M4-6; design E10, E11; security-critical): 20 kept
 * approvals promote one level and 19 do not; promotion never passes the caps; a pinned class never
 * moves; a rollback or a rejection marked wrong demotes to L1, and "not now" changes nothing; only
 * the agent's own clean approvals count; two at once count twice and never lose a promotion.
 * Run: tsx test/autonomy.test.ts
 */
import assert from "node:assert/strict";
import {
  actorKey,
  applyAutonomy,
  levelOf,
  PROMOTE_AFTER,
  type ActorRef,
  type AgentManifest,
  type AuditEvent,
  type AutonomyLevel,
  type ChangeSetRecord,
  type PolicyContext,
  type PolicyContextProvider,
} from "@enidjs/core";
import { devStore } from "@enidjs/server";
import { AutonomyError, classAutonomy, type AgentInstall } from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const AT = "2026-11-30T10:00:00.000Z";
const key = (n: number) => `trigger-key-${String(n).padStart(8, "0")}`;

async function world(caps: { install?: AutonomyLevel; max?: AutonomyLevel } = {}) {
  const store = await devStore();
  const manifest: AgentManifest = {
    id: "copy",
    version: "1.0.0",
    description: "Copy fixes.",
    triggers: [{ type: "manual" }],
    capabilities: ["graph.read", "pages.write"],
    autonomy: { start: "L1", max: caps.max ?? "L3" },
    limits: { maxTurns: 10, maxToolCalls: 20, maxSeconds: 60, maxConcurrency: 1 },
    egress: [],
  };
  let install: AgentInstall = { agent: "copy@1.0.0", grants: ["graph.read", "pages.write"], autonomy: caps.install ?? "L3" };
  const people = new Map<string, PolicyContext>([
    ["user:owner", { actor: { type: "user", id: "owner", role: "owner" }, granted: ["agents.manage", "graph.read"], stepUp: true }],
    ["user:editor", { actor: { type: "user", id: "editor", role: "editor" }, granted: ["pages.write", "graph.read"] }],
  ]);
  const policy: PolicyContextProvider = { policyContext: async (_p, a) => people.get(actorKey(a)) ?? null };
  const audit: AuditEvent[] = [];
  const svc = classAutonomy({
    store,
    runs: store,
    installs: { install: async (_p, node) => (node === "agent:copy" ? { install, manifest } : null) },
    policy,
    audit: async (e) => void audit.push(e),
    now: () => new Date(AT),
  });
  const run = (await store.createRun(P, { agentNode: "agent:copy", trigger: {}, idempotencyKey: key(1) })).id;
  let n = 0;
  /** An agent change set as the store keeps one: approved by a person, clean, in content.r1. */
  const change = (extra: Partial<ChangeSetRecord> = {}): ChangeSetRecord => ({
    id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    projectId: P,
    baseVersion: "v",
    actor: { type: "agent", id: "copy", runId: run },
    intent: "Tighten the hero",
    ops: [],
    status: "published",
    classification: { rung: 1, riskClass: "content", destructive: false, touched: ["home"] },
    findings: [],
    resultVersion: "v2",
    decidedBy: "user:owner",
    createdAt: AT,
    tainted: false,
    rejection: null,
    evidence: [],
    checks: null,
    costUsd: null,
    outcome: { kind: "kept", at: AT },
    ...extra,
  });
  const row = (cls = "content.r1") => store.getClassAutonomy(P, "agent:copy", cls);
  const level = async (cls = "content.r1") => (await row(cls))?.level ?? "L1";
  return {
    store,
    svc,
    audit,
    run,
    change,
    row,
    level,
    owner: { type: "user", id: "owner" } as ActorRef,
    editor: { type: "user", id: "editor" } as ActorRef,
    manifest,
    setInstall: (i: Partial<AgentInstall>) => void (install = { ...install, ...i }),
    keep: async (times: number, extra: Partial<ChangeSetRecord> = {}) => {
      for (let i = 0; i < times; i++) await svc.kept(P, change(extra));
    },
  };
}

await test("20 kept approvals in a row promote the class one level, and 19 do not; the streak restarts", async () => {
  const w = await world();
  await w.keep(PROMOTE_AFTER - 1);
  assert.equal(await w.level(), "L1");
  assert.equal((await w.row())?.cleanStreak, 19);
  await w.keep(1);
  assert.equal(await w.level(), "L2");
  const r = await w.row();
  assert.equal(r?.cleanStreak, 0);
  assert.deepEqual(r?.lastChange, { from: "L1", to: "L2", why: "promoted", at: AT });
  assert.ok(
    w.audit.some((e) => e.action === "autonomy.level" && e.reason === "promoted: L1 to L2"),
    "every move is audited",
  );
  assert.equal(await w.level("content.r0.meta"), "L1", "another class keeps its own level");
});

await test("promotion never passes the install's level or the manifest's max", async () => {
  const w = await world({ install: "L2" });
  await w.keep(PROMOTE_AFTER * 3);
  assert.equal(await w.level(), "L2", "capped at the install's level");
  assert.equal((await w.row())?.cleanStreak, PROMOTE_AFTER, "the streak waits at 20");
  w.setInstall({ autonomy: "L3" });
  await w.keep(1);
  assert.equal(await w.level(), "L3", "a raised cap promotes on the next kept approval");
  await w.keep(PROMOTE_AFTER * 2);
  assert.equal(await w.level(), "L3", "never past L3");
  const capped = await world({ max: "L1" });
  await capped.keep(PROMOTE_AFTER * 2);
  assert.equal(await capped.level(), "L1", "capped at the manifest's max");
});

await test("a pinned class never moves: not by approvals, not by demotion", async () => {
  const w = await world();
  await w.svc.pin(P, "agent:copy", "content.r1", "L2", w.owner);
  await w.keep(PROMOTE_AFTER * 2);
  assert.equal(await w.level(), "L2");
  await w.svc.demote(P, w.change(), "rolled_back");
  assert.equal(await w.level(), "L2");
  await w.svc.pin(P, "agent:copy", "content.r1", null, w.owner);
  await w.svc.demote(P, w.change(), "rejected_wrong");
  assert.equal(await w.level(), "L1", "unpinned, it moves again");
});

await test("pinning needs agents.manage, decided by decide(); a bad class or level is refused", async () => {
  const w = await world();
  const deniedPin = (e: unknown) => e instanceof AutonomyError && e.code === "autonomy.denied";
  await assert.rejects(w.svc.pin(P, "agent:copy", "content.r1", "L3", w.editor), deniedPin);
  await assert.rejects(w.svc.pin(P, "agent:copy", "content.r1", "L3", { type: "agent", id: "copy" }), deniedPin);
  assert.ok(w.audit.some((e) => e.action === "autonomy.pin" && e.decision === "deny"));
  for (const [node, cls, lvl] of [
    ["copy", "content.r1", "L1"],
    ["agent:copy", "content.r9", "L1"],
    ["agent:copy", "content.r1", "L4"],
  ] as const)
    await assert.rejects(
      w.svc.pin(P, node, cls, lvl as AutonomyLevel, w.owner),
      (e: unknown) => e instanceof AutonomyError && e.code === "autonomy.input",
    );
  assert.equal(await w.level(), "L1");
});

await test("a rollback or a rejection marked wrong demotes to L1 and restarts the streak; an L0 class stays L0", async () => {
  for (const why of ["rolled_back", "rejected_wrong"] as const) {
    const w = await world();
    await w.keep(PROMOTE_AFTER * 2);
    assert.equal(await w.level(), "L3");
    await w.keep(5);
    await w.svc.demote(P, w.change(), why);
    const r = await w.row();
    assert.deepEqual([r?.level, r?.cleanStreak, r?.lastChange?.why], ["L1", 0, why], why);
  }
  const at0 = applyAutonomy(
    {
      agentNode: "agent:x",
      changeClass: "content.r1",
      level: "L0",
      cleanStreak: 3,
      pinned: false,
      updatedAt: AT,
      lastChange: null,
      moves: [],
    },
    "agent:x",
    "content.r1",
    { kind: "demote", start: "L1", why: "rolled_back" },
    AT,
  );
  assert.equal(at0.level, "L0", "demotion never raises a class");
});

await test("only the agent's own clean, person-approved changes count", async () => {
  const w = await world();
  await w.keep(PROMOTE_AFTER, { tainted: true });
  await w.keep(PROMOTE_AFTER, { findings: [{ level: "warning", step: "quality", code: "artifact.text", message: "TODO" }] });
  await w.keep(PROMOTE_AFTER, { decidedBy: null });
  await w.keep(PROMOTE_AFTER, { decidedBy: "agent:copy" });
  await w.keep(PROMOTE_AFTER, { actor: { type: "agent", id: "seo", runId: w.run } });
  await w.keep(PROMOTE_AFTER, { actor: { type: "user", id: "owner" } });
  assert.equal(await w.row(), null, "none of them counted");
  assert.equal(await w.level(), "L1");
});

await test("a rejection marked not now changes nothing (only wrong demotes)", async () => {
  // The app's onRejected hook demotes only on "wrong"; the service has no "not now" event at all.
  const w = await world();
  await w.keep(PROMOTE_AFTER);
  const onRejected = async (cs: ChangeSetRecord, kind: "wrong" | "not_now") =>
    kind === "wrong" ? w.svc.demote(P, cs, "rejected_wrong") : null;
  await onRejected(w.change(), "not_now");
  assert.equal(await w.level(), "L2");
  await onRejected(w.change(), "wrong");
  assert.equal(await w.level(), "L1");
});

await test("two kept approvals at once count twice and never lose a promotion", async () => {
  const w = await world();
  await w.keep(PROMOTE_AFTER - 1);
  await Promise.all([w.svc.kept(P, w.change()), w.svc.kept(P, w.change())]);
  const r = await w.row();
  assert.deepEqual([r?.level, r?.cleanStreak], ["L2", 1], "one promoted at 20, the other started the next streak");
});

await test("the digest's autonomy changes: each class's last move since the last digest", async () => {
  const w = await world();
  await w.keep(PROMOTE_AFTER);
  assert.deepEqual(await w.svc.changesSince(P, null), [
    { agent: "agent:copy", changeClass: "content.r1", from: "L1", to: "L2", why: "promoted", at: AT },
  ]);
  assert.deepEqual(await w.svc.changesSince(P, AT), [], "nothing after the last digest");
});

await test("review of 2c939d3: an operator token's approval, or a change no longer live and kept, never counts", async () => {
  const w = await world();
  await w.keep(PROMOTE_AFTER, { decidedBy: "user:owner#tok-1" });
  await w.keep(PROMOTE_AFTER, { status: "rolled_back", outcome: { kind: "rolled_back", at: AT, breach: null } });
  await w.keep(PROMOTE_AFTER, { outcome: { kind: "superseded", at: AT, by: null } });
  await w.keep(PROMOTE_AFTER, { outcome: null });
  assert.equal(await w.row(), null);
});

await test("review of 2c939d3: the digest lists every move of the day, not only the last", async () => {
  const w = await world();
  await w.keep(PROMOTE_AFTER);
  await w.svc.demote(P, w.change(), "rejected_wrong");
  assert.deepEqual(
    (await w.svc.changesSince(P, null)).map((m) => [m.from, m.to, m.why]),
    [
      ["L1", "L2", "promoted"],
      ["L2", "L1", "rejected_wrong"],
    ],
  );
});

await test("R2-1: a class that never moved is at the start of the version installed now; one that moved or was pinned is where the row says", () => {
  const kept = applyAutonomy(null, "agent:copy", "content.r0.meta", { kind: "kept", start: "L1", cap: "L1" }, AT);
  assert.deepEqual([kept.level, kept.cleanStreak, kept.lastChange], ["L1", 1, null], "one kept change, and no move");
  assert.equal(levelOf(null, "L2"), "L2");
  assert.equal(levelOf(kept, "L2"), "L2", "the owner installed a version that starts higher");
  // A rollback from there is a move: recorded, and it holds whatever the version starts at.
  const fell = applyAutonomy(kept, "agent:copy", "content.r0.meta", { kind: "demote", start: "L2", why: "rolled_back" }, AT);
  assert.deepEqual([fell.level, fell.lastChange?.from, fell.lastChange?.to], ["L1", "L2", "L1"]);
  assert.equal(levelOf(fell, "L2"), "L1");
  const pinned = applyAutonomy(kept, "agent:copy", "content.r0.meta", { kind: "pin", start: "L2", level: "L1" }, AT);
  assert.equal(levelOf(pinned, "L2"), "L1", "an owner's pin holds");
});

await test("R2-1: the list says the level in force: the installed version's start for a class that never moved", async () => {
  const w = await world();
  const listed = async () => (await w.svc.list(P, w.owner)).map((r) => [r.changeClass, r.level]);
  await w.keep(1);
  assert.deepEqual(await listed(), [["content.r1", "L1"]]);
  w.manifest.autonomy = { start: "L2", max: "L3" };
  assert.deepEqual(await listed(), [["content.r1", "L2"]], "the owner installed a version that starts higher");
  await w.svc.demote(P, w.change(), "rolled_back");
  assert.deepEqual(await listed(), [["content.r1", "L1"]], "it moved, so the row says");
});

console.log(`\n${passed} tests passed`);
