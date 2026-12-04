/**
 * The API Maintenance agent's cases, for people (BUILD_PLAN M4-13): reading needs analytics.read;
 * deciding a code case is modules.write on a rung-6 change through decide() (an editor, a viewer,
 * an agent, a token, a frozen project, and an owner without step-up are refused), and every
 * decision is audited. Approving opens the pull request through the host's port, once, even when
 * two approvals arrive together; a port that fails, answers a bad address, or is missing leaves the
 * case approved, and approving again retries. The port's own error text is never echoed.
 * Run: tsx test/maintenance.test.ts
 */
import assert from "node:assert/strict";
import { CAPABILITIES, type ActorRef, type PullRequestDraft } from "@enidjs/core";
import { devStore, maintenanceService, MaintenanceError, PolicyDeniedError } from "../src/index";
import { Directory } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "maint";
const store = await devStore();
const v = await store.bootstrap(P);
let n = 0;
const key = () => (++n).toString(16).padStart(32, "0");
const codeCase = (extra: Record<string, unknown> = {}) =>
  store.createMaintenanceCase({
    projectId: P,
    key: key(),
    source: "monitor",
    kind: "action",
    target: "action:site.lookup",
    foundBy: "run-1",
    failingVersion: v,
    goodVersion: v,
    diagnosis: { tier: 1, remedy: { kind: "code", action: "site.lookup" }, summary: "action:site.lookup failed when called." },
    test: { kind: "file", path: "test/regressions/site.lookup-0000.test.ts", source: "test('it runs', () => {});" },
    fix: { files: [{ path: "actions/lookup.ts", content: "export const fixed = true;\n" }] },
    status: "code_waiting",
    reason: "fix_ready",
    changeSetId: null,
    runId: null,
    costUsd: 0.01,
    ...extra,
  } as never) as Promise<string>;

const dir = new Directory();
const all = [...CAPABILITIES];
const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: all, stepUp: true });
const ownerNoStepUp = dir.add({ type: "user", id: "owner2" }, { role: "owner", granted: all, stepUp: false });
const editor = dir.add({ type: "user", id: "editor" }, { role: "editor", granted: ["graph.read", "analytics.read", "pages.write"] });
const editorGranted = dir.add(
  { type: "user", id: "editor2" },
  { role: "editor", granted: ["analytics.read", "modules.write"], stepUp: true },
);
const viewer = dir.add({ type: "user", id: "viewer" }, { role: "viewer", granted: ["graph.read", "analytics.read"] });
const agent = dir.add({ type: "agent", id: "enid.api-maintenance", runId: "run-9" }, { granted: ["modules.write", "analytics.read"] });
const token = { type: "user", id: "owner", token: "tok-1" } as unknown as ActorRef;

const opened: PullRequestDraft[] = [];
let failNext = false;
let badUrlNext = false;
let slow: Promise<void> | null = null;
const port = {
  async openPullRequest(draft: PullRequestDraft) {
    if (slow) await slow;
    if (failNext) {
      failNext = false;
      throw new Error("GitHub answered 502 for https://x-access-token:ghs_SECRET@github.com/acme/site");
    }
    if (badUrlNext) {
      badUrlNext = false;
      return { url: "http://github.com/acme/site/pull/0" };
    }
    opened.push(draft);
    return { url: `https://github.com/acme/site/pull/${opened.length}` };
  },
};
const deps = { cases: store, policy: dir, control: store, audit: (e: Parameters<typeof store.appendAudit>[0]) => store.appendAudit(e) };
const service = maintenanceService({ ...deps, code: port });
const audits = (id: string) => store.audit.filter((e) => e.target === id).map((e) => `${e.actor.id}:${e.action}:${e.decision}`);

await test("reading: analytics.read; a list gives files by path, a case whole", async () => {
  const id = await codeCase();
  const { cases } = await service.list(P, viewer);
  const listed = cases.find((c) => c.id === id);
  assert.deepEqual(listed?.test, { kind: "file", path: "test/regressions/site.lookup-0000.test.ts" });
  assert.deepEqual(listed?.fix, { files: [{ path: "actions/lookup.ts" }] });
  const whole = await service.get(P, viewer, id);
  assert.equal(whole.fix?.files[0]?.content, "export const fixed = true;\n");
  await assert.rejects(service.list(P, { type: "user", id: "stranger" }), PolicyDeniedError);
  await assert.rejects(service.list(P, token), PolicyDeniedError, "a token is refused unless the provider scopes tokens");
  await assert.rejects(service.get(P, viewer, "no-such-case"), (e: unknown) => e instanceof MaintenanceError && e.status === 404);
  assert.deepEqual((await service.list("other", viewer)).cases, [], "another project's cases are not listed");
});

await test("deciding: only a person with modules.write and a recent sign-in; every attempt is audited", async () => {
  const id = await codeCase();
  for (const [who, reason] of [
    [viewer, "capability_not_granted"],
    [editor, "capability_not_granted"],
    [editorGranted, "role_editor"],
    [ownerNoStepUp, "step_up_required"],
    [agent, "agent_privileged"],
    [token, "unknown_actor"],
  ] as const) {
    await assert.rejects(
      service.decide(P, who, id, "approve"),
      (e: unknown) => e instanceof PolicyDeniedError && e.reason === reason,
      `${who.id}: ${reason}`,
    );
  }
  assert.equal((await store.getMaintenanceCase(P, id))?.status, "code_waiting", "nothing changed");
  assert.equal(opened.length, 0, "no pull request");
  assert.deepEqual(audits(id), [
    "viewer:maintenance.approve:deny",
    "editor:maintenance.approve:deny",
    "editor2:maintenance.approve:deny",
    "owner2:maintenance.approve:deny",
    "enid.api-maintenance:maintenance.approve:require_approval",
    "owner:maintenance.approve:deny",
  ]);
  // The freeze is read from the project's own control, as every other write reads it.
  await store.setFrozen(P, true);
  await assert.rejects(
    service.decide(P, owner, id, "approve"),
    (e: unknown) => e instanceof PolicyDeniedError && e.reason === "project_frozen",
  );
  await store.setFrozen(P, false);
  assert.equal((await store.getMaintenanceCase(P, id))?.status, "code_waiting", "a frozen project decides nothing");
});

await test("approving opens the pull request once: the failing test and the fix, on a new branch", async () => {
  const id = await codeCase();
  const c = await service.decide(P, owner, id, "approve");
  assert.equal(c.status, "pr_opened");
  assert.equal(c.pullRequest, `https://github.com/acme/site/pull/${opened.length}`);
  assert.equal(c.decidedBy, "user:owner");
  const draft = opened.at(-1);
  assert.match(draft?.branch ?? "", /^enid\/maintenance-[0-9a-f]{12}$/);
  assert.deepEqual(
    draft?.files.map((f) => f.path),
    ["test/regressions/site.lookup-0000.test.ts", "actions/lookup.ts"],
  );
  assert.match(draft?.body ?? "", /written by a model/);
  assert.deepEqual(audits(id), ["owner:maintenance.approve:allow", "owner:maintenance.pr_opened:allow"]);
  const count = opened.length;
  await assert.rejects(service.decide(P, owner, id, "approve"), (e: unknown) => e instanceof MaintenanceError && e.status === 409);
  await assert.rejects(service.decide(P, owner, id, "decline"), (e: unknown) => e instanceof MaintenanceError && e.status === 409);
  assert.equal(opened.length, count, "never opened twice");
});

await test("a port that fails, or none, leaves the case approved; approving again retries", async () => {
  const id = await codeCase({ fix: null, reason: "fix_needed" });
  failNext = true;
  await assert.rejects(
    service.decide(P, owner, id, "approve"),
    (e: unknown) => e instanceof MaintenanceError && e.status === 502 && !e.message.includes("SECRET") && !e.message.includes("github.com"),
    "the port's own error text is not echoed",
  );
  assert.equal((await store.getMaintenanceCase(P, id))?.status, "approved");
  assert.ok(!JSON.stringify(store.audit).includes("SECRET"), "nor audited");
  badUrlNext = true;
  await assert.rejects(service.decide(P, owner, id, "approve"), (e: unknown) => e instanceof MaintenanceError && e.status === 502);
  assert.equal((await store.getMaintenanceCase(P, id))?.status, "approved", "a bad address is not stored");
  assert.deepEqual(audits(id).slice(-4), [
    "owner:maintenance.approve:allow",
    "owner:maintenance.pr_failed:deny",
    "owner:maintenance.approve:allow",
    "owner:maintenance.pr_failed:deny",
  ]);
  const retried = await service.decide(P, owner, id, "approve");
  assert.equal(retried.status, "pr_opened");
  assert.deepEqual(
    opened.at(-1)?.files.map((f) => f.path),
    ["test/regressions/site.lookup-0000.test.ts"],
    "no fix: the test alone",
  );
  assert.match(opened.at(-1)?.body ?? "", /No fix/);

  const portless = maintenanceService(deps);
  const other = await codeCase();
  await assert.rejects(portless.decide(P, owner, other, "approve"), (e: unknown) => e instanceof MaintenanceError && e.status === 409);
  assert.equal((await store.getMaintenanceCase(P, other))?.status, "approved", "it waits for a port");
});

await test("two approvals at once open one pull request", async () => {
  const id = await codeCase();
  const before = opened.length;
  let release = () => {};
  slow = new Promise((r) => (release = r));
  const first = service.decide(P, owner, id, "approve");
  const second = service.decide(P, owner, id, "approve");
  const settled = Promise.allSettled([first, second]);
  await new Promise((r) => setTimeout(r, 10));
  release();
  slow = null;
  const [a, b] = await settled;
  assert.equal(opened.length, before + 1, "the port was called once");
  const ok = [a, b].filter((r) => r.status === "fulfilled");
  const refused = [a, b].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(ok.length, 1);
  assert.ok(refused[0]?.reason instanceof MaintenanceError && refused[0].reason.status === 409, String(refused[0]?.reason));
  assert.equal((await store.getMaintenanceCase(P, id))?.status, "pr_opened");
});

await test("declining: a code case only, once; a data case cannot be approved or declined", async () => {
  const id = await codeCase();
  const declined = await service.decide(P, owner, id, "decline");
  assert.equal(declined.status, "declined");
  assert.equal(declined.decidedBy, "user:owner");
  await assert.rejects(service.decide(P, owner, id, "approve"), (e: unknown) => e instanceof MaintenanceError && e.status === 409);
  const data = await codeCase({ status: "needs_person", reason: "consequential:money", test: null, fix: null });
  await assert.rejects(service.decide(P, owner, data, "approve"), (e: unknown) => e instanceof MaintenanceError && e.status === 409);
  await assert.rejects(service.decide(P, owner, data, "decline"), (e: unknown) => e instanceof MaintenanceError && e.status === 409);
});

await test("a fix may not write outside the repository or to its workflows: the store refuses it", async () => {
  for (const path of ["../outside.ts", "/etc/passwd", ".github/workflows/deploy.yml", ".git/config", "a//b.ts", "a b.ts"])
    await assert.rejects(codeCase({ fix: { files: [{ path, content: "x" }] } }), /path/, path);
  await assert.rejects(codeCase({ test: { kind: "file", path: "../test.ts", source: "x" } }), /path/);
});

console.log(`\n${passed} tests passed`);
