/**
 * PostgreSQL StorageAdapter (BUILD_PLAN M1-2).
 * Needs real PostgreSQL (it runs through withTenant as the application role):
 *   ENID_TEST_DB=postgres tsx test/adapter.test.ts   (see harness.mjs)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { classify, conflicts, encodeCursor, type Instance, type NodeType, type Operation } from "@enidjs/core";
import type { NewJob, OutboxJob } from "@enidjs/core";
import { CommitRefusedError, connectAsApp, migrate, postgresAdapter, RecordStorageError, StorageError, verifyAudit } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
if (db.engine !== "postgres") throw new Error("adapter.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
console.log(`# engine: ${db.label}`);

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const first = async <R>(sql: string, params: unknown[] = []) => {
  const [row] = (await db.query(sql, params)).rows as R[];
  assert.ok(row, `no row from: ${sql}`);
  return row;
};
const count = async (from: string, params: unknown[] = []) =>
  (await first<{ n: number }>(`select count(*)::int as n from ${from}`, params)).n;
await migrate({
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, p: readonly unknown[] = []) => (await db.query(sql, [...p])).rows as R[],
});

const A = (await first<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const B = (await first<{ id: string }>(`insert into orgs (name) values ('Org B') returning id`)).id;
const pA = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-a', 'A') returning id`, [A])).id;
const pB = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-b', 'B') returning id`, [B])).id;

const storage = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 4 });
const store = postgresAdapter(storage, A);
const storeB = postgresAdapter(storage, B);

const types: Record<string, NodeType> = {};
const tokenBase = (projectId: string) => ({
  projectId,
  actor: { type: "user" as const, id: "owner.a" },
  scopes: ["graph.read" as const],
  audience: "https://a.example",
  label: "",
  ttlSeconds: 60,
  hash: "f".repeat(64),
});
/** Records a change set row the way the change-set service (M1-3) will: classification computed from the ops. */
async function propose(base: string, ops: Operation[]): Promise<{ id: string; ops: Operation[]; touched: string[] }> {
  const c = classify(ops, (id) => types[id]);
  for (const op of ops) if (op.op === "createNode") types[op.nodeId] = op.type;
  const row = await storage.withTenant(
    A,
    async (tx) =>
      (
        await tx.query<{ id: string }>(
          `insert into change_sets (org_id, project_id, base_version_id, actor_type, actor_id, intent, ops, rung, risk_class, destructive, touched)
         values ($1, $2, $3, 'user', 'owner.a', 'test change', $4, $5, $6, $7, $8) returning id::text as id`,
          [A, pA, base, JSON.stringify(ops), c.rung, c.riskClass, c.destructive, c.touched],
        )
      ).rows[0],
  );
  assert.ok(row);
  return { id: row.id, ops, touched: c.touched };
}
const commit = (base: string, cs: { id: string; ops: Operation[] }) => store.commit(pA, base, cs.id, cs.ops);
const box = (id: string, props: Record<string, unknown> = {}): Instance => ({ id, component: "core.box@1", props });
const NO_SUCH = "00000000-0000-4000-8000-000000000000";

try {
  /* ---------- bootstrap ---------- */
  const v0 = await store.bootstrap(pA);
  assert.equal(await store.getPublishedVersion(pA, "production"), v0);
  assert.equal(await store.getPublishedVersion(pA, "staging"), v0);
  await assert.rejects(store.bootstrap(pA), (e: Error) => e instanceof StorageError && /runs once/.test(e.message));
  await assert.rejects(store.getPublishedVersion(pA, "preview"), /Use "staging" or "production"/);
  ok("bootstrap creates an empty first version and points staging and production at it, once");

  /* ---------- commit ---------- */
  const cs1 = await propose(v0, [
    {
      op: "createNode",
      nodeId: "home",
      type: "page",
      data: { title: "Home", slots: { main: [box("hero", { tone: "warm" }), box("cta")] } },
    },
    { op: "createNode", nodeId: "theme", type: "theme", data: { accent: "#0a7" } },
  ]);
  const v1 = await commit(v0, cs1);
  assert.deepEqual(await store.readNode(pA, v1, "theme"), { type: "theme", data: { accent: "#0a7" }, tainted: false });
  assert.equal(((await store.readNode(pA, v1, "home"))?.data as { title: string }).title, "Home");
  assert.equal(await store.readNode(pA, v0, "home"), null, "the base version is unchanged");
  assert.equal(await store.readNode(pA, v1, "nope"), null);
  assert.equal(await store.getPublishedVersion(pA, "production"), v0, "commit does not publish");
  ok("commit writes a new version from the base and leaves the base untouched; it does not publish");

  const pages = await store.listNodes(pA, v1, ["page", "component"]);
  assert.deepEqual(
    pages.map((n) => [n.id, n.type, (n.data as { title?: string }).title]),
    [["home", "page", "Home"]],
  );
  assert.deepEqual((await store.listNodes(pA, v1, ["page", "theme"])).map((n) => n.id).sort(), ["home", "theme"]);
  assert.deepEqual(await store.listNodes(pA, v0, ["page"]), [], "the empty first version has no nodes");
  assert.deepEqual(await store.listNodes(pA, v1, []), []);
  await assert.rejects(store.listNodes(pA, randomUUID(), ["page"]), /is not in project/);
  ok("listNodes returns every node of the given types in a version (the drift check's whole-version read)");

  // Migration 0012: a testimonial node (M3-14) is stored like any other; a type NodeType lacks is refused.
  const csT = await propose(v1, [
    { op: "createNode", nodeId: "testimonial:one", type: "testimonial", data: { record: NO_SUCH, status: "draft" } },
  ]);
  const vT = await commit(v1, csT);
  assert.deepEqual(await store.readNode(pA, vT, "testimonial:one"), {
    type: "testimonial",
    data: { record: NO_SUCH, status: "draft" },
    tainted: false,
  });
  await assert.rejects(
    storage.withTenant(A, (tx) =>
      tx.query(`insert into node_revs (org_id, project_id, node_id, type, data) values ($1, $2, 'x', 'bogus', '{}')`, [A, pA]),
    ),
    /node_revs_type_check/,
  );
  ok("a testimonial node is stored and read back; node_revs refuses a type that NodeType does not have");

  const revsBefore = await count(`node_revs where project_id = $1`, [pA]);
  const cs2 = await propose(v1, [{ op: "setField", nodeId: "home", path: ["title"], value: "Welcome" }]);
  const v2 = await commit(v1, cs2);
  assert.equal(await count(`node_revs where project_id = $1`, [pA]), revsBefore + 1);
  const m = await first<{ m1: Record<string, string>; m2: Record<string, string> }>(
    `select (select manifest from versions where id = $1) as m1, (select manifest from versions where id = $2) as m2`,
    [v1, v2],
  );
  assert.equal(m.m2.theme, m.m1.theme, "an unchanged node shares its revision");
  assert.notEqual(m.m2.home, m.m1.home);
  assert.deepEqual(
    await first(`select status, result_version_id, inverse_ops from change_sets where id = $1`, [cs2.id]),
    { status: "proposed", result_version_id: null, inverse_ops: null },
    "publish.test.ts checks what publishing records",
  );
  ok("commit writes a revision only for the changed node, and leaves the change set as it was");

  const csNoop = await propose(v2, [{ op: "setField", nodeId: "home", path: ["title"], value: "Welcome" }]);
  await commit(v2, csNoop);
  assert.equal(
    await count(`node_revs where project_id = $1`, [pA]),
    revsBefore + 1,
    "setting a field to its current value writes no revision",
  );
  const undo = await propose(v2, [{ op: "setField", nodeId: "home", path: ["title"], value: "Home" }]);
  const vUndo = await commit(v2, undo);
  assert.deepEqual(await store.readNode(pA, vUndo, "home"), await store.readNode(pA, v1, "home"));
  ok("an unchanged write adds no revision, and committing the inverse restores the earlier node");

  /* ---------- M4-5 (0019): open change sets list newest first, a page at a time; rejections keep a kind ---------- */
  {
    const open = async (intent: string) =>
      store.createChangeSet({
        projectId: pA,
        baseVersion: vUndo,
        actor: { type: "agent", id: "core.copy" },
        intent,
        ops: [],
        status: "awaiting_approval",
        classification: { rung: 0, riskClass: "content", destructive: false, touched: [] },
        findings: [],
        tainted: false,
      });
    const ids = [await open("first"), await open("second"), await open("third")];
    const page1 = await store.listOpen(pA, { status: "awaiting_approval", limit: 2 });
    assert.deepEqual(
      page1.items.map((c) => c.intent),
      ["third", "second"],
      "newest first",
    );
    assert.ok(page1.next, "a cursor to the next page");
    const page2 = await store.listOpen(pA, { status: "awaiting_approval", limit: 2, cursor: page1.next });
    assert.deepEqual(
      page2.items.map((c) => c.intent),
      ["first"],
    );
    assert.equal(page2.next, null, "no cursor past the end");
    await assert.rejects(store.listOpen(pA, { status: "awaiting_approval", limit: 2, cursor: "not-a-cursor" }), /cursor/);
    // A cursor that decodes but names no real moment is refused as a cursor, never sent to the database.
    for (const at of ["2026-13-45T99:99:99Z", "2026-02-30T00:00:00Z"])
      await assert.rejects(
        store.listOpen(pA, { status: "awaiting_approval", limit: 2, cursor: encodeCursor(at, "00000000-0000-4000-8000-000000000000") }),
        (e: Error) => /cursor/.test(e.message) && !/out of range/.test(e.message),
      );
    assert.ok(
      await store.transitionChangeSet(pA, ids[0] as string, ["awaiting_approval"], "rejected", {
        decidedBy: "user:owner",
        rejection: { reason: "off brand", kind: "wrong" },
      }),
    );
    assert.deepEqual((await store.getChangeSet(pA, ids[0] as string))?.rejection, { reason: "off brand", kind: "wrong" });
    assert.equal((await store.getChangeSet(pA, ids[1] as string))?.rejection, null, "an open change set holds no rejection");
    // The database refuses a rejection on a change set that is not rejected, or half of one.
    await assert.rejects(
      store.transitionChangeSet(pA, ids[1] as string, ["awaiting_approval"], "approved", { rejection: { reason: "x", kind: "not_now" } }),
      /change_sets_rejection_whole/,
    );
    assert.equal(
      (await store.listOpen(pA, { status: "awaiting_approval", limit: 10 })).items.length,
      2,
      "a rejected one is no longer open",
    );
    ok("0019: listOpen pages newest first by a cursor; a rejection's reason and kind are stored only on a rejected change set");
  }
  /* ---------- M4-6 (0020, 0021): watches, autonomy per class, and a change set's history ---------- */
  {
    const agentCs = await store.createChangeSet({
      projectId: pA,
      baseVersion: v1,
      actor: { type: "agent", id: "core.copy" },
      intent: "A meta fix",
      ops: [],
      status: "approved",
      classification: { rung: 0, riskClass: "content", destructive: false, touched: ["home"], lowRisk: true },
      findings: [],
      tainted: false,
      evidence: [{ kind: "scanner_finding", key: "abc123" }, { kind: "owner_request" }],
      checks: { findings: { quality: { errors: 0, warnings: 0 } } },
      costUsd: 0.0123,
    });
    const got = await store.getChangeSet(pA, agentCs);
    assert.equal(got?.classification.lowRisk, true, "low_risk is kept (the change class needs it)");
    assert.deepEqual(got?.evidence, [{ kind: "scanner_finding", key: "abc123" }, { kind: "owner_request" }]);
    assert.equal(got?.costUsd, 0.0123);
    assert.equal(got?.outcome, null);
    assert.ok(
      (await store.listAgentChanges(pA, "2000-01-01T00:00:00Z", 50)).some((c) => c.id === agentCs),
      "listed for the weekly report",
    );
    // An outcome is set once.
    assert.equal(await store.setOutcome(pA, agentCs, { kind: "kept", at: "2026-11-30T10:15:00.000Z" }), true);
    assert.equal(await store.setOutcome(pA, agentCs, { kind: "superseded", at: "2026-11-30T10:16:00.000Z", by: null }), false);
    assert.equal((await store.getChangeSet(pA, agentCs))?.outcome?.kind, "kept");
    await assert.rejects(
      db.query(`update change_sets set outcome = '{"kind":"rejected","at":"x","rejection":"wrong"}' where id = $1`, [agentCs]),
      /an outcome is set once/,
      "the database refuses to replace an outcome",
    );
    // A rejection is set once (the 0019 review).
    const rejected = await store.createChangeSet({
      projectId: pA,
      baseVersion: v1,
      actor: { type: "agent", id: "core.copy" },
      intent: "r",
      ops: [],
      status: "awaiting_approval",
      classification: { rung: 0, riskClass: "content", destructive: false, touched: [] },
      findings: [],
      tainted: false,
    });
    assert.ok(
      await store.transitionChangeSet(pA, rejected, ["awaiting_approval"], "rejected", {
        rejection: { reason: "off brand", kind: "not_now" },
      }),
    );
    await assert.rejects(
      db.query(`update change_sets set rejection_kind = 'wrong' where id = $1`, [rejected]),
      /a rejection is not changed/,
    );

    // Watches: written once, advanced by compare-and-set, closed for good.
    const watch = {
      projectId: pA,
      changeSetId: agentCs,
      env: "production" as const,
      version: v2,
      previousVersion: v1,
      author: { type: "agent" as const, id: "core.copy" },
      autoRollback: true,
      targets: ["render:home"],
      startedAt: "2026-11-30T10:00:00.000Z",
      nextCheckAt: "2026-11-30T10:01:00.000Z",
      baseline: { probes: [], before: { calls: 0, errors: 0 }, atStart: { calls: 0, errors: 0 } },
    };
    const wid = await store.createWatch(watch);
    assert.equal((await store.dueWatches(pA, "2026-11-30T10:00:30.000Z", 10)).length, 0, "not due yet");
    assert.deepEqual(
      (await store.dueWatches(pA, "2026-11-30T10:01:00.000Z", 10)).map((w) => w.id),
      [wid],
    );
    assert.equal((await storeB.dueWatches(pB, "2030-01-01T00:00:00.000Z", 10)).length, 0, "another tenant sees none");
    const step = {
      checksDone: 1,
      nextCheckAt: "2026-11-30T10:05:00.000Z",
      results: [],
      status: "watching" as const,
      breach: null,
      closedAt: null,
    };
    assert.equal(await store.advanceWatch(pA, wid, 0, step), true);
    assert.equal(await store.advanceWatch(pA, wid, 0, step), false, "a second tick on the same check changes nothing");
    await assert.rejects(
      db.query(`update watches set previous_version_id = $2 where id = $1`, [wid, vUndo]),
      /only its checks and its status change/,
      "the rollback target is fixed",
    );
    await assert.rejects(
      store.createWatch({ ...watch, changeSetId: rejected, author: { type: "user", id: "owner" }, autoRollback: true }),
      /watches_people_not_rolled_back/,
      "a person's publish is never rolled back automatically",
    );
    const breach = { kind: "probe" as const, target: "form:x", detail: "fails" };
    assert.equal(
      await store.advanceWatch(pA, wid, 1, {
        ...step,
        nextCheckAt: null,
        status: "rolled_back",
        breach,
        closedAt: "2026-11-30T10:05:00.000Z",
      }),
      true,
    );
    assert.equal((await store.getWatch(pA, wid))?.status, "rolled_back");
    await assert.rejects(
      db.query(`update watches set status = 'kept', breach = null where id = $1`, [wid]),
      /a closed watch does not change/,
    );

    // Autonomy per class: twenty events at once all apply, in order, and the promotion is not lost.
    const at = "2026-11-30T10:00:00.000Z";
    await Promise.all(
      Array.from({ length: 20 }, () =>
        store.stepClassAutonomy(pA, "agent:copy", "content.r0.meta", { kind: "kept", start: "L1", cap: "L3" }, at),
      ),
    );
    const row = await store.getClassAutonomy(pA, "agent:copy", "content.r0.meta");
    assert.deepEqual([row?.level, row?.cleanStreak, row?.lastChange?.why], ["L2", 0, "promoted"]);
    assert.equal(await storeB.getClassAutonomy(pB, "agent:copy", "content.r0.meta"), null, "another tenant sees none");
    await assert.rejects(
      store.stepClassAutonomy(pA, "agent:copy", "content.r9", { kind: "kept", start: "L1", cap: "L3" }, at),
      /change_class/,
      "a class the platform cannot compute is refused",
    );
    assert.deepEqual(
      (await store.getClassAutonomy(pA, "agent:copy", "content.r0.meta"))?.moves.map((m) => [m.from, m.to, m.why]),
      [["L1", "L2", "promoted"]],
      "each move is kept for the digest",
    );
    // A watch names only its own project's change set and versions (composite keys; the 2c939d3 review).
    const pA2 = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-a2', 'A2') returning id`, [A]))
      .id;
    const a2Base = await store.bootstrap(pA2);
    const otherProject = await store.createChangeSet({
      projectId: pA2,
      baseVersion: a2Base,
      actor: { type: "agent", id: "core.copy" },
      intent: "another project's",
      ops: [],
      status: "approved",
      classification: { rung: 0, riskClass: "content", destructive: false, touched: [] },
      findings: [],
      tainted: false,
    });
    await assert.rejects(store.createWatch({ ...watch, changeSetId: otherProject }), /foreign key/, "another project's change set");
    await assert.rejects(
      store.createWatch({ ...watch, changeSetId: rejected, previousVersion: a2Base }),
      /foreign key/,
      "another project's version",
    );
    ok("0020/0021: watches advance by compare-and-set and stay closed; outcomes and rejections are set once; class levels step atomically");
  }

  /* ---------- M4-13 (0023): the API Maintenance agent's cases ---------- */
  {
    const key = (n: number) => n.toString(16).padStart(32, "0");
    const diagnosis = { tier: 1 as const, remedy: { kind: "code" as const, action: "leads.refer" }, summary: "action:leads.refer failed." };
    const base = {
      projectId: pA,
      source: "monitor" as const,
      kind: "action" as const,
      target: "action:leads.refer",
      foundBy: "run-1",
      failingVersion: vUndo,
      goodVersion: v1,
      diagnosis,
      test: { kind: "file" as const, path: "test/regressions/x.test.ts", source: "test()" },
      fix: { files: [{ path: "actions/refer.ts", content: "export {}" }] },
      status: "code_waiting" as const,
      reason: null,
      changeSetId: null,
      runId: "run-7",
      costUsd: 0.0042,
    };
    const id = await store.createMaintenanceCase({ ...base, key: key(1) });
    assert.ok(id);
    assert.equal(await store.createMaintenanceCase({ ...base, key: key(1), target: "action:other" }), null, "one case per key");
    const got = await store.getMaintenanceCase(pA, id);
    assert.deepEqual(
      [got?.status, got?.diagnosis, got?.test, got?.fix, got?.costUsd, got?.decidedBy, got?.pullRequest],
      [base.status, diagnosis, base.test, base.fix, 0.0042, null, null],
    );
    assert.deepEqual([...(await store.maintenanceKeys(pA, [key(1), key(2), "not a key"]))], [key(1)]);
    assert.equal(await storeB.getMaintenanceCase(pA, id), null, "another tenant sees nothing");
    assert.deepEqual([...(await storeB.maintenanceKeys(pA, [key(1)]))], []);
    // A person's decision: code_waiting to approved, then approved to pr_opened; nothing else.
    assert.equal(await store.decideMaintenanceCase(pA, id, { status: "pr_opened", pullRequest: "https://git.example/pr/1" }), false);
    assert.equal(await store.decideMaintenanceCase(pA, id, { status: "approved", decidedBy: "user:owner.a" }), true);
    assert.equal(await store.decideMaintenanceCase(pA, id, { status: "declined", decidedBy: "user:other" }), false, "decided once");
    assert.equal(await store.decideMaintenanceCase(pA, id, { status: "pr_opened", pullRequest: "https://git.example/pr/1" }), true);
    assert.equal(await store.decideMaintenanceCase(pA, id, { status: "pr_opened", pullRequest: "https://git.example/pr/2" }), false);
    const done = await store.getMaintenanceCase(pA, id);
    assert.deepEqual([done?.status, done?.decidedBy, done?.pullRequest], ["pr_opened", "user:owner.a", "https://git.example/pr/1"]);
    // A proposed case names its change set; it never changes.
    const cs = await store.createChangeSet({
      projectId: pA,
      baseVersion: vUndo,
      actor: { type: "agent", id: "enid.api-maintenance" },
      intent: "Restore the redirect",
      ops: [],
      status: "awaiting_approval",
      classification: { rung: 1, riskClass: "structure", destructive: false, touched: ["redirect:/old"] },
      findings: [],
      tainted: false,
      evidence: [{ kind: "regression", key: key(2) }],
    });
    const proposed = await store.createMaintenanceCase({
      ...base,
      key: key(2),
      kind: "page",
      target: "redirect:/old",
      test: { kind: "probe", target: "redirect:/old", failsOn: vUndo, passesOn: v1 },
      fix: null,
      status: "proposed",
      changeSetId: cs,
    });
    assert.ok(proposed);
    assert.deepEqual((await store.listMaintenanceCases(pA, 10)).map((c) => c.id).slice(0, 2), [proposed, id], "newest first");
    assert.equal(await store.decideMaintenanceCase(pA, proposed, { status: "approved", decidedBy: "user:owner.a" }), false);
    // The store refuses a bad case before sending it, in the dev store's words (caseProblems).
    for (const [bad, why] of [
      [{ status: "proposed" }, /names its change set/],
      [{ test: null }, /carries its failing test/],
      [{ reason: "Free text, with spaces" }, /short code/],
      [{ status: "approved" }, /only a person's decision/],
      [{ costUsd: Number.NaN }, /costUsd/],
      [{ costUsd: 1e6 }, /costUsd/],
      [{ fix: { files: [{ path: "a.ts", content: "x".repeat(600_000) }] } }, /KiB/],
      [{ diagnosis: [] }, /JSON object/],
      [{ target: "a\u0000b" }, /NUL/],
    ] as const)
      await assert.rejects(
        store.createMaintenanceCase({ ...base, key: key(3), ...(bad as object) } as never),
        (e: Error) => e instanceof StorageError && why.test(e.message),
      );
    await assert.rejects(store.decideMaintenanceCase(pA, id, { status: "skipped", decidedBy: "agent:x" } as never), /not "skipped"/);
    await assert.rejects(store.decideMaintenanceCase(pA, proposed, { status: "approved", decidedBy: "" }), /who decided/);
    const cheap = await store.createMaintenanceCase({ ...base, key: key(20), costUsd: 4e-7 });
    assert.equal((await store.getMaintenanceCase(pA, cheap as string))?.costUsd, 0, "numeric(12, 6), as the dev store rounds it");
    assert.equal((await store.listMaintenanceCases(pA, Number.NaN)).length > 0, true, "a limit that is no number is the most");

    // The database holds the same, whoever writes: the trigger for any role ...
    await assert.rejects(db.query(`update maintenance_cases set target = 'x' where id = $1`, [id]), /only a person's decision/);
    await assert.rejects(db.query(`update maintenance_cases set status = 'skipped' where id = $1`, [proposed]), /cannot become/);
    await assert.rejects(db.query(`delete from maintenance_cases where id = $1`, [id]), /append-only/);
    const twice = (await store.createMaintenanceCase({ ...base, key: key(21) })) as string;
    assert.ok(await store.decideMaintenanceCase(pA, twice, { status: "approved", decidedBy: "user:owner.a" }));
    await assert.rejects(
      db.query(
        `update maintenance_cases set status = 'pr_opened', pull_request = 'https://x.example', decided_by = 'user:other' where id = $1`,
        [twice],
      ),
      /who decided is set once/,
    );
    // ... and, for the application's role, the grants and the checks, whatever the adapter sends.
    const asApp = (sql: string, params: unknown[]) => storage.withTenant(A, (tx) => tx.query(sql, params));
    const row: Record<string, unknown> = {
      org_id: A,
      project_id: pA,
      source: "monitor",
      kind: "action",
      target: "action:x",
      found_by: "run-1",
      failing_version_id: vUndo,
      good_version_id: v1,
      diagnosis: "{}",
      test: '{"kind":"file"}',
      status: "code_waiting",
    };
    const insert = (extra: Record<string, unknown>) => {
      const r = { ...row, ...extra };
      const cols = Object.keys(r);
      return asApp(
        `insert into maintenance_cases (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
        Object.values(r),
      );
    };
    await assert.rejects(insert({ key: key(8), status: "approved", decided_by: "user:x" }), /permission denied/, "never written decided");
    await assert.rejects(insert({ key: key(9), status: "pr_opened", pull_request: "https://x.example" }), /permission denied/);
    await assert.rejects(insert({ key: key(10), status: "approved" }), /maintenance_cases_decided_shape/);
    await assert.rejects(insert({ key: key(11), status: "proposed" }), /maintenance_cases_proposed_shape/);
    await assert.rejects(insert({ key: key(12), test: null }), /maintenance_cases_code_shape/);
    await assert.rejects(insert({ key: key(13), cost_usd: "NaN" }), /maintenance_cases_cost_usd_check/);
    await assert.rejects(insert({ key: key(14), reason: "Free text" }), /maintenance_cases_reason_check/);
    await assert.rejects(asApp(`update maintenance_cases set target = 'x' where id = $1`, [id]), /permission denied/);
    await assert.rejects(asApp(`delete from maintenance_cases where id = $1`, [id]), /permission denied/);
    // Another tenant: nothing to read or decide, and a key of another's project tells it nothing.
    assert.deepEqual(await storeB.listMaintenanceCases(pA, 10), []);
    assert.equal(await storeB.decideMaintenanceCase(pA, twice, { status: "pr_opened", pullRequest: "https://x.example" }), false);
    await assert.rejects(
      storeB.createMaintenanceCase({ ...base, key: key(1) }),
      /foreign key/,
      "the same answer whether or not the other project has the key",
    );
    await assert.rejects(storeB.createMaintenanceCase({ ...base, key: key(99) }), /foreign key/);
    const pOther = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-a3', 'A3') returning id`, [A]))
      .id;
    const otherBase = await store.bootstrap(pOther);
    await assert.rejects(
      store.createMaintenanceCase({ ...base, key: key(6), goodVersion: otherBase }),
      /foreign key/,
      "another project's version",
    );
    await assert.rejects(
      store.createMaintenanceCase({
        ...base,
        key: key(7),
        projectId: pOther,
        failingVersion: otherBase,
        goodVersion: otherBase,
        test: { kind: "probe", target: "redirect:/old", failsOn: otherBase, passesOn: otherBase },
        status: "proposed",
        changeSetId: cs,
      }),
      /foreign key/,
      "another project's change set",
    );
    // The agent's second trigger: a person's change that broke a probe, closed as breached.
    const personWatch = await store.createWatch({
      projectId: pA,
      changeSetId: cs,
      env: "production",
      version: vUndo,
      previousVersion: v1,
      author: { type: "user", id: "owner.a" },
      autoRollback: false,
      targets: ["redirect:/old"],
      startedAt: "2026-12-01T10:00:00.000Z",
      nextCheckAt: "2026-12-01T10:01:00.000Z",
      baseline: { probes: [], before: { calls: 0, errors: 0 }, atStart: { calls: 0, errors: 0 } },
    });
    const breach = { kind: "probe" as const, target: "redirect:/old", detail: "fails" };
    assert.ok(
      await store.advanceWatch(pA, personWatch, 0, {
        checksDone: 1,
        nextCheckAt: null,
        results: [],
        status: "breached",
        breach,
        closedAt: "2026-12-01T10:01:00.000Z",
      }),
    );
    assert.deepEqual(
      (await store.breachedWatches(pA, "2026-12-01T00:00:00.000Z", 10)).map((w) => [w.id, w.breach?.target]),
      [[personWatch, "redirect:/old"]],
      "a rolled-back watch is not listed",
    );
    assert.deepEqual(await store.breachedWatches(pA, "2026-12-02T00:00:00.000Z", 10), [], "nor one closed before since");
    assert.deepEqual(await storeB.breachedWatches(pA, "2000-01-01T00:00:00.000Z", 10), [], "nor another tenant's");
    ok("0023: maintenance cases are written once per key; only a person's decision on a code case, then its pull request, changes them");
  }

  /* ---------- M4-2 (0016): a tainted change set's revisions are marked ---------- */
  {
    const ops: Operation[] = [{ op: "setField", nodeId: "home", path: ["title"], value: "From a visitor's words" }];
    const taintedCs = await store.createChangeSet({
      projectId: pA,
      baseVersion: vUndo,
      actor: { type: "agent", id: "core.copy" },
      intent: "tainted",
      ops,
      status: "approved",
      classification: { rung: 0, riskClass: "content", destructive: false, touched: ["home"] },
      findings: [],
      tainted: true,
    });
    assert.equal((await store.getChangeSet(pA, taintedCs))?.tainted, true, "the mark is stored and read back");
    const runId = randomUUID();
    const fromRun = await store.createChangeSet({
      projectId: pA,
      baseVersion: vUndo,
      actor: { type: "agent", id: "core.copy", runId },
      intent: "from a run",
      ops: [],
      status: "proposed",
      classification: { rung: 0, riskClass: "content", destructive: false, touched: [] },
      findings: [],
      tainted: false,
    });
    assert.deepEqual(
      (await store.getChangeSet(pA, fromRun))?.actor,
      { type: "agent", id: "core.copy", runId },
      "the run id is kept, so publish decides as the run",
    );
    const vT = await store.commit(pA, vUndo, taintedCs, ops);
    assert.equal((await store.readNode(pA, vT, "home"))?.tainted, true, "the changed node's revision is marked");
    assert.equal((await store.readNode(pA, vT, "theme"))?.tainted, false, "an unchanged node keeps its clean revision");
    assert.equal((await store.readNode(pA, vUndo, "home"))?.tainted, false, "earlier versions are untouched");
    const cleanOps: Operation[] = [{ op: "setField", nodeId: "home", path: ["title"], value: "Rewritten by a person" }];
    const cleanCs = await propose(vT, cleanOps);
    const vC = await commit(vT, cleanCs);
    assert.equal(
      (await store.readNode(pA, vC, "home"))?.tainted,
      true,
      "a clean edit of a tainted node keeps the mark: the rest of its text is still what the tainted run wrote",
    );
    const freshOps: Operation[] = [{ op: "createNode", nodeId: "fresh", type: "page", data: { title: "New" } }];
    const freshCs = await propose(vC, freshOps);
    const vF = await commit(vC, freshCs);
    assert.equal((await store.readNode(pA, vF, "fresh"))?.tainted, false, "a node created by a clean change starts clean");
    ok("0016: a tainted change set is stored marked, and its revisions are marked; a clean edit never clears a mark");
  }

  /* ---------- refused commits write nothing ---------- */
  const versionsBefore = await count(`versions where project_id = $1`, [pA]);
  const revsNow = await count(`node_revs where project_id = $1`, [pA]);
  const csBad = await propose(v2, [{ op: "setField", nodeId: "home", path: ["title"], value: "x" }]);
  await assert.rejects(
    store.commit(pA, v2, csBad.id, [
      { op: "setField", nodeId: "home", path: ["title"], value: "half applied?" },
      { op: "removeInstance", nodeId: "home", instanceId: "ghost" },
    ]),
    (e: Error) => e instanceof CommitRefusedError && e.finding.code === "instance.missing" && /^Operation 2/.test(e.message),
  );
  await assert.rejects(store.commit(pA, v2, NO_SUCH, []), /Record the change set before committing it/);
  await assert.rejects(store.commit(pA, NO_SUCH, csBad.id, []), /is not in project/);
  await assert.rejects(store.commit(pA, v2, "cs-1", []), /changeSetId must be a UUID/);
  assert.equal(await count(`versions where project_id = $1`, [pA]), versionsBefore);
  assert.equal(await count(`node_revs where project_id = $1`, [pA]), revsNow);
  ok("a refused commit returns the engine's finding and writes no revision and no version");

  /* ---------- publish: compare-and-swap ---------- */
  assert.equal(await store.publish(pA, "production", v1, v0), true);
  assert.equal(await store.publish(pA, "production", v2, v0), false, "a stale expected version is refused");
  assert.equal(await store.publish(pA, "production", v2, v1), true);
  assert.equal(await store.getPublishedVersion(pA, "production"), v2);
  assert.equal(await store.getPublishedVersion(pA, "staging"), v0, "environments move independently");
  assert.equal(await store.publish(pA, "production", v1, v2), true, "rollback is the same pointer move");
  assert.equal(await store.publish(pA, "production", v2, v1), true);

  const csX = await propose(v2, [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "tone", value: "bold" }]);
  const csY = await propose(v2, [{ op: "setProp", nodeId: "home", instanceId: "cta", prop: "label", value: "Go" }]);
  const vX = await commit(v2, csX);
  const vY = await commit(v2, csY);
  const race = await Promise.all([store.publish(pA, "production", vX, v2), store.publish(pA, "production", vY, v2)]);
  assert.equal(race.filter(Boolean).length, 1, `exactly one of two racing publishes wins: ${race}`);
  ok("publish is a compare-and-swap: stale expectations lose, rollback is a pointer move, one of two racers wins");

  /* ---------- changeSetsSince feeds conflict detection (A1.3) ---------- */
  const winner = race[0] ? { v: vX, cs: csX } : { v: vY, cs: csY };
  // csNoop, undo, and the race's loser were committed after v2 too, and never went live.
  assert.deepEqual(await store.changeSetsSince(pA, v2, winner.v), [{ id: winner.cs.id, touched: winner.cs.touched }]);
  assert.deepEqual(
    (await store.changeSetsSince(pA, v1, winner.v)).map((s) => s.id),
    [cs2.id, winner.cs.id],
    "oldest first",
  );
  assert.deepEqual(
    (await store.changeSetsSince(pA, winner.v, v1)).map((s) => s.id),
    [cs2.id, winner.cs.id],
    "what a rollback undid counts",
  );
  assert.deepEqual(await store.changeSetsSince(pA, v2, v2), []);
  // The loser of the race rebases; it conflicts with the winner only if they touched the same thing.
  assert.equal(conflicts(csY.touched, csX.touched), false, "edits to different instances do not conflict");
  const csZ = await propose(v2, [{ op: "setProp", nodeId: "home", instanceId: "hero", prop: "tone", value: "cold" }]);
  assert.equal(conflicts(csZ.touched, csX.touched), true, "edits to the same instance conflict");
  await assert.rejects(store.changeSetsSince(pA, NO_SUCH, v2), /is not in project/);
  await assert.rejects(store.changeSetsSince(pA, v2, NO_SUCH), /is not in project/);
  ok("changeSetsSince lists the change sets between two versions, with the keys conflicts() needs, and no previews");

  /* ---------- tenant isolation ---------- */
  assert.equal(await storeB.getPublishedVersion(pA, "production"), null);
  await assert.rejects(storeB.readNode(pA, v2, "home"), /is not in project/);
  await assert.rejects(storeB.commit(pA, v2, csX.id, []), /is not in project/);
  await assert.rejects(storeB.publish(pA, "production", v1, v2), /has no production environment/);
  await assert.rejects(storeB.changeSetsSince(pA, v2, v1), /is not in project/);
  await assert.rejects(storeB.listNodes(pA, v2, ["page"]), /is not in project/);
  await assert.rejects(storeB.isFrozen(pA), /was not found/);
  await assert.rejects(storeB.setFrozen(pA, true), /was not found/);
  assert.equal(await store.isFrozen(pA), false, "another organization cannot freeze this project");
  await assert.rejects(storeB.bootstrap(pA), /was not found/);
  const vB0 = await storeB.bootstrap(pB);
  const current = await store.getPublishedVersion(pA, "production");
  assert.equal(await store.publish(pA, "production", vB0, current), false, "another tenant's version cannot be published here");
  assert.equal(await store.getPublishedVersion(pA, "production"), current);
  ok("another organization's adapter cannot see, commit to, or publish a project it does not own");

  /* ---------- version history ---------- */
  const history = await store.listVersions(pA, 3);
  assert.equal(history.length, 3);
  assert.ok(
    history.every((h, i) => i === 0 || (history[i - 1]?.createdAt ?? "") >= h.createdAt),
    "newest first",
  );
  assert.equal((await store.listVersions(pA, 500)).at(-1)?.id, v0, "the genesis version is the oldest");
  assert.equal((await store.listVersions(pA, 500)).find((h) => h.id === v2)?.intent, "test change");
  assert.deepEqual(await storeB.listVersions(pA, 10), [], "another organization sees no history");
  ok("listVersions returns the project's versions newest first, with intents, for its own organization only");

  /* ---------- freeze switch (M2-5, T-18, I3) ---------- */
  await store.setFrozen(pA, true);
  assert.equal(await store.isFrozen(pA), true);
  const live = await store.getPublishedVersion(pA, "production");
  const other = live === v1 ? v2 : v1;
  assert.equal(await store.publish(pA, "production", other, live), false, "a frozen project refuses publish");
  assert.equal(await store.getPublishedVersion(pA, "production"), live);
  await store.setFrozen(pA, false);
  assert.equal(await store.isFrozen(pA), false);
  assert.equal(await store.publish(pA, "production", other, live), true, "unfrozen, it publishes again");
  assert.equal(await store.publish(pA, "production", live as string, other), true);
  await assert.rejects(store.isFrozen(randomUUID()), /was not found/);
  ok("the freeze switch is stored on the project; while it is on, publish is refused at the database (I3)");

  /* ---------- operator tokens (M2-4, T-07, A2.4) ---------- */
  const hash = (n: number) => n.toString(16).padStart(64, "0");
  const tok = await store.createToken({
    projectId: pA,
    actor: { type: "user", id: "owner.a" },
    scopes: ["graph.read", "pages.write"],
    audience: "https://a.example",
    label: "laptop",
    ttlSeconds: 3600,
    hash: hash(1),
  });
  assert.deepEqual(
    [tok.projectId, tok.actor, tok.scopes, tok.audience, tok.label, tok.revokedAt],
    [pA, { type: "user", id: "owner.a" }, ["graph.read", "pages.write"], "https://a.example", "laptop", null],
  );
  const lifetime = Date.parse(tok.expiresAt) - Date.parse(tok.createdAt);
  assert.ok(Math.abs(lifetime - 3_600_000) < 1000, `expires an hour after creation, on the database clock (${lifetime} ms)`);
  assert.equal((await store.findTokenByHash(hash(1)))?.id, tok.id);
  assert.equal(await store.findTokenByHash(hash(2)), null);
  assert.equal(await store.findTokenByHash("not-a-hash"), null);
  assert.equal((await store.getToken(pA, tok.id))?.id, tok.id);
  assert.equal(await store.getToken(pA, "not-a-uuid"), null);
  assert.deepEqual(
    (await store.listTokens(pA, "owner.a")).map((t) => t.id),
    [tok.id],
  );
  assert.deepEqual(await store.listTokens(pA, "someone.else"), []);
  assert.equal(await count(`operator_tokens where token_hash = $1`, [hash(1)]), 1, "only the hash is stored");
  await assert.rejects(store.createToken({ ...tokenBase(pA), ttlSeconds: 86_401 }), /1 to 86400/);
  await assert.rejects(store.createToken({ ...tokenBase(pA), hash: "x" }), /64 lowercase hex/);
  await assert.rejects(store.createToken({ ...tokenBase(pA), scopes: ["sudo" as never] }), /check constraint|violates/);

  /* a connected agent's token (0029): kept as the agent's, listed for its person, and never a user's row */
  const agentTok = await store.createToken({ ...tokenBase(pA), actor: { type: "user", id: "owner.a" }, agent: "claude", hash: hash(21) });
  assert.deepEqual([agentTok.actor, agentTok.agent], [{ type: "user", id: "owner.a" }, "claude"]);
  assert.deepEqual([(await store.findTokenByHash(hash(21)))?.agent, (await store.getToken(pA, agentTok.id))?.agent], ["claude", "claude"]);
  assert.equal(tok.agent, undefined);
  assert.deepEqual(new Set((await store.listTokens(pA, "owner.a")).map((t) => t.id)), new Set([tok.id, agentTok.id]));
  assert.equal(
    await count(
      `operator_tokens where id = $1 and actor_type = 'external-agent' and actor_id = 'external-agent claude:owner.a' and acts_for = 'owner.a'`,
      [agentTok.id],
    ),
    1,
    "an image before 0029 reads actor_id as a user's, and no user has that id",
  );
  for (const [why, type, id, person] of [
    ["a user's token with a person", "user", "external-agent claude:owner.a", "owner.a"],
    ["an agent's with none", "external-agent", "external-agent claude:owner.a", null],
    ["an agent's for another person", "external-agent", "external-agent claude:owner.a", "owner.b"],
    ["an agent with no name", "external-agent", "external-agent owner.a", "owner.a"],
    ["an agent written as an older image would read a user", "external-agent", "claude:owner.a", "owner.a"],
    ["another kind of actor", "app", "external-agent claude:owner.a", "owner.a"],
  ] as const)
    await assert.rejects(
      db.query(
        `insert into operator_tokens (org_id, project_id, actor_type, actor_id, acts_for, token_hash, scopes, audience, expires_at)
         select org_id, project_id, $2, $3, $4, $5, scopes, audience, now() + interval '1 hour' from operator_tokens where id = $1`,
        [tok.id, type, id, person, hash(22)],
      ),
      /operator_tokens_actor_type_check/,
      why,
    );
  await assert.rejects(db.query(`update operator_tokens set acts_for = null where id = $1`, [agentTok.id]), /only|revo|change/i);
  const csAgent = await store.createChangeSet({
    projectId: pA,
    baseVersion: v2,
    actor: { type: "external-agent", id: "claude:owner.a", token: agentTok.id },
    intent: "through an agent's token",
    ops: [],
    status: "awaiting_approval",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: [] },
    findings: [],
    tainted: true,
  });
  assert.deepEqual((await store.getChangeSet(pA, csAgent))?.actor, { type: "external-agent", id: "claude:owner.a", token: agentTok.id });
  assert.equal(await store.revokeToken(pA, agentTok.id), true);

  /* another organization sees nothing and can revoke nothing */
  assert.equal(await storeB.findTokenByHash(hash(1)), null);
  assert.equal(await storeB.getToken(pA, tok.id), null);
  assert.equal(await storeB.revokeToken(pA, tok.id), false);
  assert.deepEqual(await storeB.listTokens(pA, "owner.a"), []);

  /* a change set proposed through a token keeps it, so publish decides with its scopes */
  const csTok = await store.createChangeSet({
    projectId: pA,
    baseVersion: v2,
    actor: { type: "user", id: "owner.a", token: tok.id },
    intent: "through a token",
    ops: [],
    status: "proposed",
    classification: { rung: 0, riskClass: "content", destructive: false, touched: [] },
    findings: [],
    tainted: false,
  });
  assert.deepEqual((await store.getChangeSet(pA, csTok))?.actor, { type: "user", id: "owner.a", token: tok.id });

  /* revocation happens once; nothing else about a token changes */
  assert.equal(await store.revokeToken(pA, tok.id), true);
  assert.ok((await store.getToken(pA, tok.id))?.revokedAt);
  assert.equal(await store.revokeToken(pA, tok.id), false, "already revoked");
  await assert.rejects(db.query(`update operator_tokens set revoked_at = null where id = $1`, [tok.id]), /already revoked/);
  const liveToken = await store.createToken({ ...tokenBase(pA), hash: hash(3) });
  await assert.rejects(
    db.query(`update operator_tokens set scopes = '{policy.manage}' where id = $1`, [liveToken.id]),
    /only by revocation/,
  );
  await assert.rejects(
    db.query(`update operator_tokens set expires_at = expires_at + interval '1 day' where id = $1`, [liveToken.id]),
    /only by revocation/,
  );
  await assert.rejects(db.query(`delete from operator_tokens where id = $1`, [liveToken.id]), /append-only|not allowed|forbid|cannot/i);
  await assert.rejects(
    db.query(
      `insert into operator_tokens (org_id, project_id, actor_type, actor_id, token_hash, scopes, audience, expires_at)
       values ($1, $2, 'user', 'x', $3, '{graph.read}', 'a', now() + interval '25 hours')`,
      [A, pA, hash(4)],
    ),
    /operator_tokens_lifetime/,
  );
  ok("operator tokens: stored by hash, at most 24 hours on the database clock, per tenant, revoked once and otherwise immutable");

  /* ---------- cost ledger ---------- */
  await store.recordCost({ projectId: pA, scope: "agent:core.seo", kind: "compute_ms", quantity: 250, costUsd: 0.00025 });
  await assert.rejects(store.recordCost({ projectId: pA, scope: "x", kind: "compute_ms", quantity: -1, costUsd: 0 }), /non-negative/);
  assert.deepEqual(
    await first(`select scope, kind, quantity::float as q, cost_usd::float as usd from cost_ledger where project_id = $1`, [pA]),
    { scope: "agent:core.seo", kind: "compute_ms", q: 250, usd: 0.00025 },
  );
  await assert.rejects(db.query(`update cost_ledger set cost_usd = 0`), /append-only/);
  ok("recordCost appends a cost entry for the organization; the ledger stays append-only");

  /* ---------- audit and budgets ---------- */
  await store.appendAudit({ at: "", projectId: pA, actor: { type: "user", id: "owner.a" }, action: "change.publish", decision: "allow" });
  const audit = await storage.withTenant(A, (tx) => verifyAudit(tx));
  assert.equal(audit.ok, true);
  assert.equal(audit.chains[A]?.entries, 1);
  ok("appendAudit writes a verifiable entry for the adapter's organization");

  await db.query(
    `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd) values
       ($1, $2, 'project', 'month', date_trunc('month', now() at time zone 'UTC')::date, 5),
       ($1, $2, 'project', 'day', (now() at time zone 'UTC')::date, 2),
       ($1, $2, 'project', 'day', (now() at time zone 'UTC')::date - 1, 100)`,
    [A, pA],
  );
  const spent = async () =>
    (
      await db.query(
        `select period, spent_usd::float as s from budgets
          where project_id = $1 and ((period = 'day' and period_start = (now() at time zone 'UTC')::date) or period = 'month')
          order by period`,
        [pA],
      )
    ).rows;
  assert.equal(await store.trySpend(pA, "project", 1.5), true);
  assert.equal(await store.trySpend(pA, "project", 1), false, "today's cap of 2 refuses");
  assert.deepEqual(await spent(), [
    { period: "day", s: 1.5 },
    { period: "month", s: 1.5 },
  ]);
  assert.equal(await store.trySpend(pA, "agent:core.seo", 0.01), false, "no budget means no spend");
  await assert.rejects(store.trySpend(pA, "project", -1), /non-negative/);
  assert.equal(await storeB.trySpend(pA, "project", 0.1), false, "another organization cannot spend this project's budget");
  ok("trySpend charges today's and this month's budgets together or not at all; no budget means no spend");

  /* ---------- M3-3: records, the outbox, and drafts ---------- */
  const SEALED = { ciphertext: Buffer.alloc(120, 9).toString("base64"), keyId: "k_0123456789abcdef" };
  const lead = (key: string, jobs: NewJob[] = [{ kind: "notify", payload: { formId: "form:quote", collection: "leads" } }]) => ({
    projectId: pA,
    collection: "leads",
    data: { service: "plumbing", budget: 500 },
    pii: SEALED,
    consent: { text: "You may contact me.", version: "1", acceptedAt: "2026-11-23T12:00:00.000Z" },
    source: "form:form:quote@v1",
    idempotencyKey: key,
    deleteAfter: null,
    jobs,
  });
  const k1 = "lead-key-000000000001";
  const both = await Promise.all([store.insertRecord(lead(k1)), store.insertRecord(lead(k1)), store.insertRecord(lead(k1))]);
  assert.equal(both.filter((r) => r.created).length, 1, "three racing sends of one key store one record");
  assert.equal(new Set(both.map((r) => r.id)).size, 1, "and all of them get its id");
  const rid = both[0]?.id as string;
  assert.equal(await count(`records where idempotency_key = $1`, [k1]), 1);
  assert.equal(await count(`outbox where record_id = $1`, [rid]), 1, "one job, written with the record (I6)");
  const got = await store.getRecord(pA, rid);
  assert.deepEqual(got?.pii, SEALED, "personal fields come back exactly as sealed");
  assert.deepEqual(got?.data, { service: "plumbing", budget: 500 });
  assert.deepEqual(
    (await store.listRecords(pA, { collection: "leads", limit: 10 })).map((r) => r.id),
    [rid],
  );
  assert.equal(await storeB.getRecord(pA, rid), null, "another organization does not see it");
  const said = await store.insertRecord({
    ...lead("lead-key-publish-0000001", []),
    collection: "testimonials",
    consent: { text: "You may publish this.", version: "t1", acceptedAt: "2026-11-23T12:00:00.000Z", publish: true },
  });
  assert.deepEqual(
    (await store.getRecord(pA, said.id))?.consent,
    { text: "You may publish this.", version: "t1", acceptedAt: "2026-11-23T12:00:00.000Z", publish: true },
    "consent to publish (M3-14) is kept with the record",
  );
  await assert.rejects(storeB.insertRecord(lead("lead-key-000000000002")), /not found in this organization/, "nor write to the project");
  await assert.rejects(
    store.insertRecord({ ...lead("lead-key-000000000003"), pii: { ciphertext: "plain text!", keyId: "k_0123456789abcdef" } }),
    RecordStorageError,
  );
  await assert.rejects(
    store.insertRecord(
      lead("lead-key-000000000004", [
        { kind: "notify", payload: {} },
        { kind: "Bad Kind", payload: {} },
      ]),
    ),
    /Job kind/,
  );
  assert.equal(
    await count(`records where idempotency_key in ('lead-key-000000000003','lead-key-000000000004')`),
    0,
    "a refused record stores nothing",
  );
  // A failure after the record's insert rolls the whole transaction back: no record without its jobs.
  await assert.rejects(
    store.insertRecord(lead("lead-key-000000000005", [{ kind: "notify", payload: undefined as never }])),
    /payload|null value|violates/i,
  );
  assert.equal(await count(`records where idempotency_key = 'lead-key-000000000005'`), 0, "the record went with its failed job (I6)");
  ok(
    "a record and its outbox jobs are written in one transaction, once per key, even when sends race (I6, T-14); personal fields stay sealed",
  );

  // Leases: claimed jobs are hidden until the lease runs out; a stale claim cannot finish a job.
  for (let i = 0; i < 6; i++) await store.insertRecord(lead(`lead-key-batch-0000${i}`));
  const claims = await Promise.all([1, 2, 3].map(() => store.claimJobs(pA, { limit: 3, leaseMs: 1000 })));
  const claimed = claims.flat().map((j) => j.id);
  assert.equal(claimed.length, 7, "seven due jobs, each claimed once across three racing workers");
  assert.equal(new Set(claimed).size, 7, "no job is claimed twice (FOR UPDATE SKIP LOCKED)");
  assert.deepEqual(await store.claimJobs(pA, { limit: 10, leaseMs: 1000 }), [], "leased jobs are not due");
  const job = claims.flat()[0] as (typeof claims)[number][number];
  assert.equal(job.attempts, 1);
  await new Promise((r) => setTimeout(r, 1300)); // the worker "dies": its lease runs out
  const again = await store.claimJobs(pA, { limit: 10, leaseMs: 60_000 });
  assert.equal(again.length, 7, "every job of the stopped worker is claimed again");
  const retaken = again.find((j) => j.id === job.id);
  assert.equal(retaken?.attempts, 2);
  assert.equal(await store.completeJob(pA, job.id, 1), false, "the stopped worker's claim is stale");
  assert.equal(await store.completeJob(pA, job.id, 2), true);
  assert.equal(await store.completeJob(pA, job.id, 2), false, "a sent job stays sent");
  const failing = again.find((j) => j.id !== job.id) as OutboxJob;
  assert.equal(
    await store.failJob(pA, failing.id, 2, { dead: false, nextAttemptAt: new Date(Date.now() - 1000), error: "503 from the CRM" }),
    true,
  );
  const retried = (await store.claimJobs(pA, { limit: 10, leaseMs: 60_000 })).find((j) => j.id === failing.id);
  assert.deepEqual([retried?.status, retried?.attempts, retried?.lastError], ["failed", 3, "503 from the CRM"]);
  assert.equal(await store.failJob(pA, failing.id, 3, { dead: true, nextAttemptAt: new Date(), error: "x".repeat(5000) }), true);
  const dead = await store.listJobs(pA, { status: "dead", limit: 10 });
  assert.deepEqual([dead.length, dead[0]?.id, dead[0]?.lastError?.length], [1, failing.id, 2000]);
  assert.deepEqual(await storeB.listJobs(pA, { limit: 10 }), [], "another organization sees no jobs");
  assert.equal(await storeB.retryJob(pA, failing.id), false);
  assert.equal(await store.retryJob(pA, job.id), false, "only a dead job is retried");
  assert.equal(await store.retryJob(pA, failing.id), true);
  const back = (await store.listJobs(pA, { limit: 50 })).find((j) => j.id === failing.id);
  assert.deepEqual([back?.status, back?.attempts], ["pending", 0]);
  await assert.rejects(
    storage.withTenant(A, (tx) => tx.query(`delete from outbox`)),
    /permission denied/,
  );
  ok(
    "outbox jobs are leased once each across racing workers, reclaimed after a stopped worker's lease, retried, dead-lettered, and retried by hand",
  );

  // Drafts: answers only sealed; deleting closes; no delete grant; per tenant.
  const draft = {
    id: "draft-id-0000000000000001",
    projectId: pA,
    formId: "form:quote",
    version: "v1",
    step: "budget",
    history: ["service"],
    answers: {},
    sealed: SEALED,
    errors: { budget: "Enter 0 or more." },
    notice: "saved" as const,
    idempotencyKey: "lead-key-000000000009",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  };
  await store.putDraft(draft);
  assert.deepEqual(await store.getDraft(pA, draft.id), draft, "a draft reads back as it was put");
  await store.putDraft({ ...draft, step: "contact", history: ["service", "budget"] });
  assert.equal((await store.getDraft(pA, draft.id))?.step, "contact", "a save replaces the draft");
  await assert.rejects(store.putDraft({ ...draft, answers: { name: "Ada" } }), /must be sealed/);
  assert.equal(await storeB.getDraft(pA, draft.id), null, "another organization does not see it");
  await assert.rejects(
    storeB.putDraft({ ...draft, projectId: pA, id: "draft-id-0000000000000003" }),
    /not found in this organization/,
    "nor write one",
  );
  await store.deleteDraft(pA, draft.id);
  assert.equal(await store.getDraft(pA, draft.id), null, "a deleted draft is gone");
  const closed = await first<{ state: object; sealed: unknown; closed: boolean }>(
    `select state, sealed, closed_at is not null as closed from form_drafts where id = $1`,
    [draft.id],
  );
  assert.deepEqual(closed, { state: {}, sealed: null, closed: true }, "closing clears what it held");
  await store.putDraft(draft);
  assert.equal(await store.getDraft(pA, draft.id), null, "a closed draft does not come back");
  await assert.rejects(
    storage.withTenant(A, (tx) => tx.query(`delete from form_drafts`)),
    /permission denied/,
  );
  await store.putDraft({ ...draft, id: "draft-id-0000000000000002" });
  await assert.rejects(
    storage.withTenant(A, (tx) => tx.query(`update form_drafts set closed_at = now() where id = $1`, ["draft-id-0000000000000002"])),
    /form_drafts_closed_is_empty/,
    "a closed draft holds nothing",
  );
  ok("form drafts are stored only sealed, per tenant; deleting closes and clears them; the application role cannot delete rows");

  /* ---------- M3-6: uploaded files ---------- */
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 300 }, (_, i) => i % 251)]);
  const sha = "a".repeat(64);
  const blob = { sha256: sha, type: "image/png" as const, width: 10, height: 20, bytes: png };
  assert.deepEqual(await store.putBlob(pA, blob), { created: true });
  assert.deepEqual(await store.putBlob(pA, blob), { created: false }, "stored once");
  const stored = await store.getBlob(pA, sha);
  assert.deepEqual(
    [stored?.type, stored?.width, stored?.height, Buffer.from(stored?.bytes ?? []).equals(Buffer.from(png))],
    ["image/png", 10, 20, true],
  );
  assert.equal(await storeB.getBlob(pA, sha), null, "another organization does not see it");
  await assert.rejects(
    storeB.putBlob(pA, { ...blob, sha256: "b".repeat(64) }),
    /not found in this organization/,
    "nor store into the project",
  );
  await assert.rejects(store.putBlob(pA, { ...blob, sha256: "c".repeat(64), type: "image/svg+xml" as never }), RecordStorageError);
  await assert.rejects(
    storage.withTenant(A, (tx) =>
      tx.query(
        `insert into blobs (org_id, project_id, sha256, content_type, bytes, width, height) values ($1, $2, $3, 'image/svg+xml', '\\x3c73', 1, 1)`,
        [A, pA, "d".repeat(64)],
      ),
    ),
    /blobs_content_type_check|violates check/,
    "the database refuses a type the application would not store",
  );
  const refusedAs = (sql: string) =>
    assert.rejects(
      storage.withTenant(A, (tx) => tx.query(sql)),
      /permission denied/,
    );
  await refusedAs("update blobs set width = 1");
  await refusedAs(["de", "lete from blobs"].join(""));
  ok("uploaded files are stored once by hash, per tenant, only as raster images; the application role cannot change or remove them");

  /* ---------- M3-8: scheduled task runs ---------- */
  const slot = new Date("2026-11-23T09:00:00Z");
  const slotClaims = await Promise.all(Array.from({ length: 6 }, () => store.claimTaskSlot(pA, "report.weekly", slot)));
  assert.equal(slotClaims.filter(Boolean).length, 1, "six racing claims, one winner");
  await store.finishTaskRun(pA, "report.weekly", slot, { ok: false, error: "x".repeat(3000) });
  await store.finishTaskRun(pA, "report.weekly", slot, { ok: true });
  const [taskRun] = await store.listTaskRuns(pA, 5);
  assert.deepEqual([taskRun?.status, taskRun?.error?.length, taskRun?.slot], ["failed", 2000, "2026-11-23T09:00:00.000Z"], "finished once");
  assert.equal(await storeB.claimTaskSlot(pB, "report.weekly", slot), true, "another tenant has its own slots");
  await assert.rejects(storeB.claimTaskSlot(pA, "report.weekly", new Date("2026-11-30T09:00:00Z")), /not found in this organization/);
  assert.deepEqual(await storeB.listTaskRuns(pA, 5), []);
  await assert.rejects(store.claimTaskSlot(pA, "report.weekly", new Date("2026-11-23T09:00:30Z")), /whole minute/);
  await assert.rejects(store.claimTaskSlot(pA, "Bad Name", slot), RecordStorageError);
  const refusedRun = (sql: string) =>
    assert.rejects(
      storage.withTenant(A, (tx) => tx.query(sql)),
      /permission denied/,
    );
  await refusedRun("update task_runs set slot = slot + interval '1 minute'");
  await refusedRun(["de", "lete from task_runs"].join(""));
  ok("scheduled runs: one claim per slot across racing workers, finished once, per tenant; only the outcome can change");

  /* ---------- M3-10: budgets set by owners, and runs that wait for approval ---------- */
  assert.deepEqual(await storeB.spend(pB, ["project"], 0.1), { ok: false, scope: "project", reason: "no_budget" });
  assert.deepEqual(
    await storeB.spend(pB, ["project"], 0),
    { ok: false, scope: "project", reason: "no_budget" },
    "the store refuses; callers skip zero charges",
  );
  await storeB.setBudgetLimit(pB, { scope: "project", period: "day", limitUsd: 0.3 }, "owner-b");
  await storeB.setBudgetLimit(pB, { scope: "project", period: "month", limitUsd: 1 }, "owner-b");
  await storeB.setBudgetLimit(pB, { scope: "task:report", period: "day", limitUsd: 0.1 }, "owner-b");
  await storeB.setBudgetLimit(pB, { scope: "task:report", period: "run", limitUsd: 2 }, "owner-b");
  assert.deepEqual(await storeB.spend(pB, ["project", "task:report"], 0.1), { ok: true });
  assert.deepEqual(await storeB.spend(pB, ["project", "task:report"], 0.1), { ok: false, scope: "task:report", reason: "exhausted" });
  const periodsB = async () =>
    Object.fromEntries((await storeB.budgetPeriods(pB)).map((p) => [`${p.scope} ${p.period}`, [p.limitUsd, p.spentUsd]]));
  assert.deepEqual(
    await periodsB(),
    { "project day": [0.3, 0.1], "project month": [1, 0.1], "task:report day": [0.1, 0.1] },
    "all or nothing",
  );
  const racing = await Promise.all(Array.from({ length: 10 }, () => storeB.spend(pB, ["project"], 0.05)));
  assert.equal(racing.filter((r) => r.ok).length, 4, "ten racing charges of $0.05 against $0.20 left: four go through");
  assert.deepEqual((await periodsB())["project day"], [0.3, 0.3]);
  assert.deepEqual(
    (await storeB.budgetLimits(pB)).map((l) => [l.scope, l.period, l.limitUsd, l.setBy]),
    [
      ["project", "day", 0.3, "user:owner-b"],
      ["project", "month", 1, "user:owner-b"],
      ["task:report", "day", 0.1, "user:owner-b"],
      ["task:report", "run", 2, "user:owner-b"],
    ],
  );
  await storeB.setBudgetLimit(pB, { scope: "project", period: "day", limitUsd: 0.5 }, "owner-b");
  assert.deepEqual(await storeB.spend(pB, ["project"], 0.2), { ok: true }, "a raised limit applies at once");
  assert.deepEqual(await store.budgetLimits(pB), [], "another tenant sees no limits");

  // M4-1 (0015): racing reservations hold the worst case atomically; settling refunds the rest.
  await storeB.setBudgetLimit(pB, { scope: "project", period: "day", limitUsd: 5 }, "owner-b");
  await storeB.setBudgetLimit(pB, { scope: "project", period: "month", limitUsd: 5 }, "owner-b");
  await storeB.setBudgetLimit(pB, { scope: "agent:copy", period: "day", limitUsd: 1 }, "owner-b");
  const copyDay = async () => (await storeB.budgetPeriods(pB)).find((p) => p.scope === "agent:copy" && p.period === "day")?.spentUsd;
  const reserveB = storeB.reserve?.bind(storeB);
  const settleB = storeB.settle?.bind(storeB);
  const settleA = store.settle?.bind(store);
  assert.ok(reserveB && settleB && settleA, "the Postgres adapter reserves and settles");
  const reserving = await Promise.all(Array.from({ length: 10 }, () => reserveB(pB, ["project", "agent:copy"], 0.3)));
  const held = reserving.filter((r) => r.ok);
  assert.equal(held.length, 3, "ten racing worst cases of $0.30 against $1: three are held, so none can overshoot");
  assert.ok(held.every((r) => typeof r.reservation === "string"));
  assert.equal(await copyDay(), 0.9);
  for (const r of held) assert.equal(await settleB(pB, r.reservation as string, 0.1), 0.2);
  assert.equal(await copyDay(), 0.3, "each call keeps only its actual $0.10");
  await assert.rejects(settleB(pB, held[0]?.reservation as string, 0), /settled already/);
  await assert.rejects(settleA(pB, held[1]?.reservation as string, 0), /does not exist/, "another tenant cannot settle it");
  await assert.rejects(storeB.setBudgetLimit(pB, { scope: "project", period: "day", limitUsd: -1 }, "owner-b"), /limitUsd is a number/);
  const budgetAudit = (
    await db.query(`select actor_id, target from audit_log where org_id = $1 and action = 'budget.set' order by seq`, [B])
  ).rows as { actor_id: string; target: string }[];
  assert.deepEqual(
    budgetAudit.map((r) => r.target),
    [
      "project day 0.300000",
      "project month 1.000000",
      "task:report day 0.100000",
      "task:report run 2.000000",
      "project day 0.500000",
      // the limits the M4-1 reservation case sets
      "project day 5.000000",
      "project month 5.000000",
      "agent:copy day 1.000000",
    ],
  );
  assert.ok(budgetAudit.every((r) => r.actor_id === "owner-b"));
  ok("budgets: nothing is charged without a project budget, limits are the owner's and audited, charges are all or nothing under races");

  const waitSlot = new Date("2026-11-23T10:00:00Z");
  const runId = "6f0b5c2e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
  assert.equal(await store.claimTaskSlot(pA, "report.daily", waitSlot, { id: runId, estimateUsd: 3, waitForApproval: true }), true);
  const [waiting] = await store.listTaskRuns(pA, 5, "waiting_approval");
  assert.deepEqual(
    [waiting?.id, waiting?.status, waiting?.estimateUsd, waiting?.costUsd, waiting?.finishedAt],
    [runId, "waiting_approval", 3, 0, null],
  );
  assert.deepEqual(await store.startApprovedRuns(pA, "report.daily"), [], "a waiting run is not started");
  assert.equal(await storeB.decideTaskRun(pA, runId, "approved", "owner-b"), false, "another tenant cannot approve it");
  assert.equal(await store.decideTaskRun(pA, runId, "approved", "owner-1"), true);
  assert.equal(await store.decideTaskRun(pA, runId, "approved", "owner-1"), false, "only once");
  const starts = await Promise.all(Array.from({ length: 4 }, () => store.startApprovedRuns(pA, "report.daily")));
  assert.equal(starts.flat().length, 1, "four racing ticks: one starts it");
  await store.finishTaskRun(pA, "report.daily", waitSlot, { ok: false, error: "budget_stopped: ...", budgetStopped: true, costUsd: 1.25 });
  const [stopped] = await store.listTaskRuns(pA, 1, "budget_stopped");
  assert.deepEqual([stopped?.id, stopped?.costUsd, stopped?.decidedBy], [runId, 1.25, "user:owner-1"]);
  const cancelSlot = new Date("2026-11-23T10:01:00Z");
  await store.claimTaskSlot(pA, "report.daily", cancelSlot, { estimateUsd: 9, waitForApproval: true });
  const [toCancel] = await store.listTaskRuns(pA, 1, "waiting_approval");
  assert.equal(await store.decideTaskRun(pA, toCancel?.id as string, "cancelled", "owner-1"), true);
  const [cancelled] = await store.listTaskRuns(pA, 1, "cancelled");
  assert.ok(cancelled?.finishedAt, "a cancelled run is finished");
  await assert.rejects(store.listTaskRuns(pA, 5, "bogus" as never), /status is one of/);
  ok("runs that wait: approved or cancelled once, by this tenant, started by one tick, finished with their cost");

  /* ---------- M3-11: per-action telemetry and monitor runs ---------- */
  const callAt = new Date();
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      store.recordActionCall(pA, "site.hours", callAt, { ms: i < 19 ? 8 : 400, ok: i !== 0, costUsd: 0.001 }),
    ),
  );
  const [hourly] = await store.actionMetrics(pA, 1);
  assert.deepEqual(
    [hourly?.action, hourly?.calls, hourly?.errors, hourly?.buckets[0], hourly?.buckets[5], hourly?.costUsd],
    ["site.hours", 20, 1, 19, 1, 0.02],
    "twenty racing calls add up in one hourly row",
  );
  assert.deepEqual(await storeB.actionMetrics(pA, 1), [], "another tenant sees none");
  const shrink = (sql: string) =>
    assert.rejects(
      storage.withTenant(A, (tx) => tx.query(sql)),
      /only grow|permission denied/,
    );
  await shrink("update action_metrics set calls = 0");
  await shrink("update action_metrics set buckets[1] = 0");
  await shrink(["de", "lete from action_metrics"].join(""));
  const monitorRun = {
    id: "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a4b",
    source: "monitor" as const,
    at: new Date().toISOString(),
    version: null,
    passed: 3,
    failed: 1,
    results: [{ kind: "form" as const, target: "form:quote", ok: false, problems: ["Form quote: the project is frozen."], ms: 4 }],
  };
  await store.saveMonitorRun(pA, monitorRun);
  await store.saveMonitorRun(pA, { ...monitorRun, id: "1b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a4b", source: "seo", results: [] });
  const [latestMonitor] = await store.listMonitorRuns(pA, 5, "monitor");
  assert.deepEqual([latestMonitor?.failed, latestMonitor?.results[0]?.target], [1, "form:quote"]);
  assert.equal((await store.listMonitorRuns(pA, 5)).length, 2);
  assert.deepEqual(await storeB.listMonitorRuns(pA, 5), []);
  await shrink("update monitor_runs set failed = 0");
  ok("telemetry rows add up across racing calls and only grow; monitor runs are append-only; both per tenant");

  /* ---------- M3-12: what the weekly report reads, and the reports kept ---------- */
  const weekFrom = new Date(Date.now() - 3_600_000);
  const until = new Date(Date.now() + 3_600_000);
  await store.appendAudit({
    at: "",
    projectId: pA,
    actor: { type: "user", id: "owner.a" },
    action: "change.publish",
    decision: "allow",
    target: "production",
    versionId: v1,
    changeSetId: "11111111-2222-4333-8444-555555555555",
  });
  await store.appendAudit({
    at: "",
    projectId: pA,
    actor: { type: "user", id: "owner.a" },
    action: "change.publish",
    decision: "deny",
    reason: "role_viewer",
    changeSetId: "11111111-2222-4333-8444-555555555555",
  });
  const events = await store.publishEvents(pA, weekFrom, until);
  assert.deepEqual(
    events.map((e) => [e.action, e.versionId, e.actor, e.env]),
    [["change.publish", v1, "user:owner.a", "production"]],
    "only the publish that happened, with its environment",
  );
  assert.deepEqual(await storeB.publishEvents(pA, weekFrom, until), []);
  const counts = await store.recordCounts(pA, weekFrom, until);
  assert.ok(counts.every((c) => typeof c.collection === "string" && c.count > 0));
  const totals = await store.costTotals(pA, weekFrom, until);
  assert.ok(
    totals.some((t) => t.scope === "agent:core.seo" && t.kind === "compute_ms"),
    JSON.stringify(totals),
  );
  assert.equal((await store.monitorRunsBetween(pA, weekFrom, until)).length, 2);
  assert.equal((await store.actionMetricsBetween(pA, new Date(Date.now() - 2 * 3_600_000), until))[0]?.calls, 20);
  const weekly = {
    week: "2026-11-16",
    from: "2026-11-16T00:00:00.000Z",
    to: "2026-11-23T00:00:00.000Z",
    generatedAt: "2026-11-23T07:00:00.000Z",
    checks: { monitorRuns: 1, seoRuns: 0, found: [], fixed: [], open: [] },
    changes: [],
    leads: [{ collection: "leads", count: 2 }],
    visitors: null,
    spend: { totalUsd: 0, byScope: [], tokensIn: 0, tokensOut: 0, budgets: [] },
    actions: [],
  };
  assert.equal(await store.saveReport(pA, weekly), true);
  assert.equal(await store.saveReport(pA, { ...weekly, generatedAt: "2026-11-23T08:00:00.000Z" }), false, "a week is kept once");
  assert.equal((await store.getReport(pA, "2026-11-16"))?.generatedAt, "2026-11-23T07:00:00.000Z");
  assert.deepEqual(await store.listReports(pA, 5), [{ week: "2026-11-16", generatedAt: "2026-11-23T07:00:00.000Z" }]);
  assert.equal(await storeB.getReport(pA, "2026-11-16"), null);
  await assert.rejects(store.saveReport(pA, { ...weekly, week: "2026-11-17" }), /not a Monday/);
  await shrink("update weekly_reports set report = '{}'");
  ok(
    "the weekly report reads publishes (with their environment), records, costs, runs, and telemetry by week; a week's report is kept once, per tenant",
  );

  // Front-door visits (M3-13): recorded, summed by week, per tenant, append-only, and bounded.
  const hour = new Date(Date.now() - 3_600_000);
  const soon = new Date(Date.now() + 60_000);
  const anon = { tier: "anonymous" as const, caller: null, usedModel: false };
  await store.recordVisit(pA, { ...anon, surface: "ask", question: "Do you sell pizza?", answered: false });
  await store.recordVisit(pA, { ...anon, surface: "ask", question: "Do you sell pizza?", answered: false });
  await store.recordVisit(pA, { ...anon, surface: "ask", question: "What are your hours?", answered: true });
  await store.recordVisit(pA, { ...anon, surface: "markdown", question: null, answered: null });
  await store.recordVisit(pA, { ...anon, surface: "ask", question: "x".repeat(500), answered: false });
  const stats = await store.visitStats(pA, hour, soon);
  assert.equal(stats.total, 5);
  assert.equal(stats.answered, 1);
  assert.equal(stats.usedModel, 0);
  assert.deepEqual(stats.bySurface, { ask: 4, markdown: 1 });
  assert.deepEqual(stats.unanswered[0], { question: "Do you sell pizza?", count: 2 });
  assert.equal(stats.unanswered[1]?.question.length, 200, "a long question is cut to 200 characters");
  assert.equal((await storeB.visitStats(pA, hour, soon)).total, 0, "another tenant sees no visits");
  await assert.rejects(
    storage.withTenant(A, (tx) =>
      tx.query(`insert into agent_visits (org_id, project_id, tier, surface, question) values ($1, $2, 'anonymous', 'ask', $3)`, [
        A,
        pA,
        "y".repeat(201),
      ]),
    ),
    /agent_visits_question_length/,
  );
  await assert.rejects(
    storage.withTenant(A, (tx) => tx.query("update agent_visits set answered = true")),
    /permission denied/,
  );
  await assert.rejects(
    storage.withTenant(A, (tx) => tx.query(["de", "lete from agent_visits"].join(""))),
    /permission denied/,
  );
  ok("front-door visits are recorded and summed per tenant, questions are bounded to 200 characters, and the table is append-only");
} finally {
  await storage.close();
}

console.log(`\n${passed} checks passed`);
await db.close();
