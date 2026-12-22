/**
 * The API Maintenance agent (BUILD_PLAN M4-13), installed in a whole app: the monitor finds a
 * regression with no run and no tokens; the agent reproduces it on the failing and the good
 * version, and proposes the restore as its own run, held for a person; a price page is left to a
 * person (the floor); an action that starts throwing gets a regression test file and waits for a
 * person's pull request; an action set to "none" is only recorded. The next run, with nothing new,
 * starts nothing.
 * Run: tsx test/api-maintenance.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { fakeTransport, textReply } from "@enidjs/agents";
import { defineAction, type Conventions, type Operation, type PullRequestDraft } from "@enidjs/core";
import { devStore } from "@enidjs/server";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "maint";
const AGENT = "enid.api-maintenance";
type G = Record<string, { type: string; data: Record<string, unknown> }>;

const GRANTS = ["graph.read", "analytics.read", "pages.write", "data.write", "components.write", "modules.write"];
function graph(): G {
  const g = starterGraph({ demo: true }) as unknown as G;
  g["agent:maint"] = { type: "agent", data: { agent: `${AGENT}@1.0.0`, grants: GRANTS, autonomy: "L1" } };
  return g;
}

// Two actions that start failing when `broken` is set: one the agent maintains, one set to "none".
let broken = false;
const lookup = defineAction({
  id: "site.lookup",
  description: "Looks up a service area by state (test)",
  input: z.object({ state: z.string().min(2).max(40) }).strict(),
  requires: "graph.read",
  output: z.object({ served: z.boolean() }).strict(),
  monitor: { input: { state: "Texas" } },
  run: () => {
    if (broken) throw new Error("The areas service did not answer.");
    return { served: true };
  },
});
const ping = defineAction({
  id: "site.ping",
  description: "Answers a ping (test)",
  input: z.object({}).strict(),
  requires: "graph.read",
  output: z.object({ ok: z.boolean() }).strict(),
  monitor: { input: {} },
  maintenance: { agent: "none" },
  run: () => {
    if (broken) throw new Error("Ping failed.");
    return { ok: true };
  },
});
const conventions: Conventions = {
  components: [],
  actions: [lookup, ping],
  agents: [],
  provides: { components: [], actions: [lookup.id, ping.id], agents: [] },
};

let now = Date.parse("2026-12-01T06:00:30Z");
const store = await devStore();
await store.setBudgetLimit(P, { scope: "project", period: "day", limitUsd: 5 }, "owner");
await store.setBudgetLimit(P, { scope: "project", period: "month", limitUsd: 50 }, "owner");
// Every model call is counted. The agent makes none here (each regression is diagnosed at tier 1);
// the validation ladder's model review of its proposal is the gate's, and agrees.
const FIXED = "export const lookup = defineAction({ /* fixed */ });\n";
const models = fakeTransport((req) => {
  const system = JSON.stringify(req.system ?? "");
  if (system.includes("You check one proposed change")) return textReply('{"verdict":"agrees"}', 300, 5);
  if (system.includes("You fix one action")) return textReply(JSON.stringify({ content: FIXED }), 2000, 40);
  return textReply(JSON.stringify({ choice }), 100, 5);
});
/** The agent's fix-writing calls. */
const fixCalls = () => models.requests.filter((r) => JSON.stringify(r.system ?? "").includes("You fix one action")).length;
// The host's code-change port: it reads the lookup action's module, and records each pull request.
const sourced: string[] = [];
const pulls: PullRequestDraft[] = [];
const codeChanges = {
  async source(actionId: string) {
    sourced.push(actionId);
    return actionId === "site.lookup"
      ? { path: "actions/lookup.ts", content: "export const lookup = defineAction({ /* broken */ });\n" }
      : null;
  },
  async openPullRequest(draft: PullRequestDraft) {
    pulls.push(draft);
    return { url: `https://github.com/acme/site/pull/${pulls.length}` };
  },
};
/** What the fake model chooses when asked which change caused a regression. */
let choice = "none";
/** The agent's own calls: choosing among suspects (tier 3). */
const agentCalls = () => models.requests.filter((r) => JSON.stringify(r.system ?? "").includes("You choose which recent change")).length;
const app = createEnidApp({
  projectId: P,
  storage: store,
  inline: false,
  clock: () => new Date(now),
  initialGraph: () => graph() as never,
  embeds: STARTER_EMBEDS,
  modelTransport: models,
  codeChanges,
  conventions,
});
await app.ready;

const live = async () => (await store.getPublishedVersion(P, "production")) as string;
const agentRuns = () => [...store.agentRuns.values()].filter((r) => r.projectId === P && r.agent === AGENT);
const agentSets = () => [...store.sets.values()].filter((cs) => cs.projectId === P && cs.actor.id === AGENT);
const cases = () => store.listMaintenanceCases(P, 50);
const UNDER_TEST = ["route:/glossary", "route:/pricing", "route:/areas", "action:site.lookup", "action:site.ping"];
const tickAt = async (iso: string) => {
  now = Date.parse(iso);
  await app.tick();
};

await test("a quiet run: the monitor passes, the agent starts no run and spends no tokens", async () => {
  await tickAt("2026-12-01T06:00:30Z");
  const runs = await store.listMonitorRuns(P, 5, "monitor");
  assert.equal(runs.length, 1, "the monitor ran");
  // What this test breaks passes now. (Here the form has no records key and the pages render
  // without the host's React, so those fail from the start: never having passed, they are never
  // a regression, which the cases below also show.)
  const results = runs[0]?.results ?? [];
  for (const target of UNDER_TEST) {
    const mine = results.filter((r) => r.target === target);
    assert.ok(mine.length, `the monitor checks ${target}`);
    assert.ok(
      mine.every((r) => r.ok),
      `${target} passes: ${mine.flatMap((r) => r.problems).join(" / ")}`,
    );
  }
  assert.equal(agentRuns().length, 0, "no run");
  assert.equal(models.requests.length, 0, "no tokens");
  assert.equal((await cases()).length, 0);
});

// A change published past the checks (as an older deployment's validator would have let it):
// it removes the glossary and the price page, whose routes stay, and the actions start failing.
const good = await live();
let culprit = "";
await test("a regression is found only after it fails in two monitor runs in a row", async () => {
  culprit = await store.createChangeSet({
    projectId: P,
    baseVersion: good,
    actor: { type: "person", id: "owner" },
    intent: "Tidy up old pages",
    ops: [
      { op: "deleteNode", nodeId: "glossary" },
      { op: "deleteNode", nodeId: "pricing" },
    ],
    status: "published",
    classification: { rung: 2, riskClass: "content", destructive: true, touched: ["glossary", "pricing"] },
    findings: [],
    tainted: false,
  });
  const next = await store.commit(P, good, culprit, [
    { op: "deleteNode", nodeId: "glossary" },
    { op: "deleteNode", nodeId: "pricing" },
  ]);
  assert.ok(await store.publish(P, "production", next, good));
  broken = true;
  await tickAt("2026-12-01T06:15:30Z");
  assert.equal(agentRuns().length, 0, "one failing run is not yet a regression (a flake)");
  assert.equal((await cases()).length, 0);
});

await test("on the second failing run, the agent handles each regression once, as its own run, diagnosed at tier 1", async () => {
  await tickAt("2026-12-01T06:30:30Z");
  const runs = agentRuns();
  assert.equal(runs.length, 1, "one run for the batch");
  assert.equal(runs[0]?.status, "succeeded", `the run: ${JSON.stringify(runs[0]?.error ?? null)}`);
  assert.equal(agentCalls(), 0, "tier 1 only: the agent made no model call");
  const byTarget = new Map((await cases()).map((c) => [c.target, c]));
  assert.deepEqual(
    [...byTarget.keys()].sort(),
    ["action:site.lookup", "action:site.ping", "route:/glossary", "route:/pricing"],
    "one case per regression",
  );
  for (const c of byTarget.values()) {
    assert.equal(c.runId, runs[0]?.id, "recorded by the run");
    assert.equal(c.failingVersion, await live());
    assert.equal(c.goodVersion, good);
  }

  // The glossary: reproduced on both versions, and its restore proposed, held for a person.
  const glossary = byTarget.get("route:/glossary");
  assert.equal(glossary?.status, "proposed", `glossary: ${glossary?.status} ${glossary?.reason}`);
  assert.equal(glossary.diagnosis.tier, 1);
  assert.deepEqual(glossary.diagnosis.remedy, { kind: "restore", changeSetId: culprit, nodes: ["glossary"] });
  assert.deepEqual(glossary.test, { kind: "probe", target: "route:/glossary", failsOn: await live(), passesOn: good });
  const cs = agentSets().find((x) => x.id === glossary.changeSetId);
  assert.ok(cs, "the change set is the agent's");
  assert.equal(cs.actor.runId, runs[0]?.id, "proposed as the run, so decide() rules as for any agent");
  assert.deepEqual(cs.evidence, [{ kind: "regression", key: glossary.key }]);
  assert.deepEqual(
    cs.ops.map((op) => [op.op, (op as { nodeId?: string }).nodeId]),
    [["createNode", "glossary"]],
  );
  assert.equal(cs.status, "awaiting_approval", "waits for a person: the agent is at L1, and it publishes nothing by itself");

  // The price page: the floor. Text that states a price is never restored by the agent.
  const pricing = byTarget.get("route:/pricing");
  assert.equal(pricing?.status, "needs_person");
  assert.equal(pricing.reason, "consequential:money");
  assert.equal(pricing.changeSetId, null);
  assert.equal(agentSets().length, 1, "only the glossary was proposed");

  // The action that throws: a regression test file from its monitor input, and a pull request that waits for a person.
  const lookupCase = byTarget.get("action:site.lookup");
  assert.equal(lookupCase?.status, "code_waiting");
  assert.equal(lookupCase.test?.kind, "file");
  assert.match((lookupCase.test as { source: string }).source, /site\.lookup/);
  assert.equal(lookupCase.reason, "fix_ready");
  assert.deepEqual(lookupCase.fix, { files: [{ path: "actions/lookup.ts", content: FIXED }] }, "the model's fix, from the module's source");
  assert.equal(fixCalls(), 1, "one call, for the one code regression");
  assert.deepEqual(sourced, ["site.lookup"], "the source of the action set to none is never read");
  assert.equal(runs[0]?.tainted, true, "the source and the failure were read as data");
  assert.equal(cs.tainted, false, "data first: the glossary was proposed before the run read any source");
  assert.equal(pulls.length, 0, "nothing opened until a person approves");

  // The action set to "none": recorded, nothing else.
  const pingCase = byTarget.get("action:site.ping");
  assert.equal(pingCase?.status, "skipped");
  assert.equal(pingCase.reason, "settings_none");

  // decide() ruled on each step, as the run, and it is audited.
  const steps = store.audit.filter((e) => e.projectId === P && e.actor.runId === runs[0]?.id).map((e) => `${e.action}:${e.decision}`);
  assert.ok(steps.includes("maintenance.read_history:allow"), steps.join(", "));
  assert.ok(steps.includes("maintenance.code_change:require_approval"), steps.join(", "));
});

await test("the next runs, with nothing new, start no run and propose nothing again", async () => {
  const setsBefore = agentSets().length;
  const callsBefore = models.requests.length;
  await tickAt("2026-12-01T06:45:30Z");
  await tickAt("2026-12-01T07:00:30Z");
  assert.equal(agentRuns().length, 1, "no second run");
  assert.equal(agentSets().length, setsBefore);
  assert.equal((await cases()).length, 4);
  assert.equal(models.requests.length, callsBefore, "no model call at all");
});

await test("with agents stopped, a new regression starts nothing until they are started again", async () => {
  // A new regression: the glossary restore is still waiting, and now the areas page goes too.
  const base = await live();
  const id = await store.createChangeSet({
    projectId: P,
    baseVersion: base,
    actor: { type: "person", id: "owner" },
    intent: "Remove the areas page",
    ops: [{ op: "deleteNode", nodeId: "areas" }],
    status: "published",
    classification: { rung: 2, riskClass: "content", destructive: true, touched: ["areas"] },
    findings: [],
    tainted: false,
  });
  const next = await store.commit(P, base, id, [{ op: "deleteNode", nodeId: "areas" }]);
  assert.ok(await store.publish(P, "production", next, base));
  await store.setAgentsStopped(P, true);
  await tickAt("2026-12-01T07:15:30Z");
  await tickAt("2026-12-01T07:30:30Z");
  assert.equal(agentRuns().length, 1, "no run while agents are stopped");
  await store.setAgentsStopped(P, false);
  await tickAt("2026-12-01T07:45:30Z");
  assert.equal(agentRuns().length, 2, "a run once they are started");
  const areas = (await cases()).find((c) => c.target === "route:/areas");
  assert.equal(areas?.status, "proposed", `areas: ${areas?.status} ${areas?.reason}`);
});

/** Publishes a change straight to the store, past the checks, as the person who made it. */
async function publishPast(intent: string, ops: Operation[], touched: string[], tainted = false): Promise<string> {
  const base = await live();
  const id = await store.createChangeSet({
    projectId: P,
    baseVersion: base,
    actor: { type: "person", id: "owner" },
    intent,
    ops,
    status: "published",
    classification: { rung: 2, riskClass: "content", destructive: false, touched },
    findings: [],
    tainted,
  });
  assert.ok(await store.publish(P, "production", await store.commit(P, base, id, ops), base));
  return id;
}

const caseOf = async (target: string) => (await cases()).find((c) => c.target === target);
const retarget = (path: string, page: string): Operation => ({ op: "setField", nodeId: `route:${path}`, path: ["page"], value: page });

await test("a novel regression (two changes to what it needs): one tier-3 call chooses among them, and the run is tainted", async () => {
  const runsBefore = agentRuns().length;
  await publishPast(
    "Retitle the terms",
    [{ op: "setField", nodeId: "terms", path: ["title"], value: "Terms of service" }],
    ["terms#title"],
  );
  const second = await publishPast("Point the terms elsewhere", [retarget("/terms", "gone")], ["route:/terms#page"]);
  choice = second;
  await tickAt("2026-12-01T08:00:30Z");
  await tickAt("2026-12-01T08:15:30Z");
  assert.equal(agentCalls(), 1, "one call, for the one novel regression");
  const runs = agentRuns();
  assert.equal(runs.length, runsBefore + 1);
  const run = runs.at(-1);
  assert.equal(run?.tainted, true, "the problems it read are untrusted: the run is tainted before the call");
  assert.ok((run?.costUsd ?? 0) > 0, "the call is metered to the run");
  const terms = await caseOf("route:/terms");
  assert.equal(terms?.status, "proposed", `terms: ${terms?.status} ${terms?.reason}`);
  assert.equal(terms.diagnosis.tier, 3);
  assert.deepEqual(terms.diagnosis.remedy, { kind: "restore", changeSetId: second, nodes: ["route:/terms"] });
  assert.ok(terms.costUsd > 0);
  const cs = agentSets().find((x) => x.id === terms.changeSetId);
  assert.equal(cs?.tainted, true, "proposed by a tainted run: only a person may approve it");
  assert.notEqual(cs.status, "published");
  assert.deepEqual(
    cs.ops.map((op) => [op.op, (op as { nodeId?: string }).nodeId]),
    [["setField", "route:/terms"]],
    "only the chosen change is undone: the retitled page is left as it is",
  );
  // The instruction names only change-set ids; what each change touched is data.
  const asked = models.requests.find((r) => JSON.stringify(r.system ?? "").includes("You choose which recent change"));
  const text = JSON.stringify(asked?.messages ?? "");
  assert.ok(text.includes(second), "the candidates are listed");
});

await test("review of b63bf78: a restore that would also undo another change to the same node waits for a person", async () => {
  await publishPast(
    "Retitle the privacy page",
    [{ op: "setField", nodeId: "privacy", path: ["title"], value: "Your privacy" }],
    ["privacy#title"],
  );
  choice = await publishPast("Remove the privacy page", [{ op: "deleteNode", nodeId: "privacy" }], ["privacy"]);
  await tickAt("2026-12-01T08:30:30Z");
  await tickAt("2026-12-01T08:45:30Z");
  const privacy = await caseOf("route:/privacy");
  assert.equal(privacy?.status, "needs_person");
  assert.equal(privacy.reason, "other_changes", "restoring the page whole would undo the retitle too");
  assert.equal(privacy.changeSetId, null);
});

await test("review of b63bf78: a restore of a node changed again since it broke waits for a person", async () => {
  await publishPast(
    "Point the drains page elsewhere",
    [retarget("/services/drain-cleaning", "gone")],
    ["route:/services/drain-cleaning#page"],
  );
  await tickAt("2026-12-01T09:00:30Z");
  await publishPast("And elsewhere again", [retarget("/services/drain-cleaning", "gone-too")], ["route:/services/drain-cleaning#page"]);
  await tickAt("2026-12-01T09:15:30Z");
  const drains = await caseOf("route:/services/drain-cleaning");
  assert.equal(drains?.diagnosis.tier, 1, "one change broke it");
  assert.equal(drains.status, "needs_person");
  assert.equal(drains.reason, "changed_since", "restoring it would also undo the later change");
});

await test("review of b63bf78: stopping the agents mid-run ends the run; what is left is handled once they start again", async () => {
  await publishPast(
    "Point two service pages elsewhere",
    [retarget("/services/water-heaters", "gone"), retarget("/services/leak-detection", "gone")],
    ["route:/services/water-heaters#page", "route:/services/leak-detection#page"],
  );
  const targets = ["route:/services/water-heaters", "route:/services/leak-detection"];
  await tickAt("2026-12-01T09:30:30Z");
  // The switch turns on as soon as the run has proposed its first fix.
  const before = agentSets().length;
  const stopped = store.agentsStopped.bind(store);
  store.agentsStopped = async (p) => (agentSets().length > before ? true : stopped(p));
  await tickAt("2026-12-01T09:45:30Z");
  store.agentsStopped = stopped;
  const run = agentRuns().at(-1);
  assert.equal(run?.status, "stopped");
  const handled = (await cases()).filter((c) => targets.includes(c.target));
  assert.equal(handled.length, 1, "one handled before the switch; the other has no case, so it is tried again");
  assert.equal(agentSets().length, before + 1);
  await tickAt("2026-12-01T10:00:30Z");
  assert.equal(agentRuns().at(-1)?.status, "succeeded", "a new run: the stopped one does not block it");
  const after = (await cases()).filter((c) => targets.includes(c.target));
  assert.deepEqual(after.map((c) => c.status).sort(), ["proposed", "proposed"]);
});

await test("review of b63bf78: putting back data a tainted run wrote taints the run, so only a person publishes it", async () => {
  // A tainted run's change, approved and live: the FAQ route now points at the home page.
  await publishPast("Point the FAQ at the home page", [retarget("/faq", "home")], ["route:/faq#page"], true);
  await tickAt("2026-12-01T10:15:30Z");
  await publishPast("Point the FAQ elsewhere", [retarget("/faq", "gone")], ["route:/faq#page"]);
  await tickAt("2026-12-01T10:30:30Z");
  await tickAt("2026-12-01T10:45:30Z");
  const faq = await caseOf("route:/faq");
  assert.equal(faq?.status, "proposed", `faq: ${faq?.status} ${faq?.reason}`);
  assert.equal(faq.diagnosis.tier, 1, "no model call: the taint is the data's");
  assert.equal(agentRuns().at(-1)?.tainted, true);
  const cs = agentSets().find((x) => x.id === faq.changeSetId);
  assert.equal(cs?.tainted, true, "the restored data keeps its taint");
});

await test("at L0 a regression is diagnosed once, as a case for a person: nothing is proposed, and no later run pays for it again", async () => {
  const pinned = ["content", "structure"].flatMap((risk) => [0, 1, 2].map((rung) => `${risk}.r${rung}`));
  const at = new Date(now).toISOString();
  for (const cls of pinned) await store.stepClassAutonomy(P, "agent:maint", cls, { kind: "pin", start: "L1", level: "L0" }, at);
  await publishPast(
    "Retitle the guide",
    [{ op: "setField", nodeId: "guide", path: ["title"], value: "A guide to water heaters" }],
    ["guide#title"],
  );
  choice = await publishPast(
    "Point the guide elsewhere",
    [retarget("/guides/choosing-a-water-heater", "gone")],
    ["route:/guides/choosing-a-water-heater#page"],
  );
  const [calls, sets] = [agentCalls(), agentSets().length];
  await tickAt("2026-12-01T11:00:30Z");
  await tickAt("2026-12-01T11:15:30Z");
  const guide = await caseOf("route:/guides/choosing-a-water-heater");
  assert.deepEqual([guide?.status, guide?.reason, guide?.changeSetId], ["needs_person", "denied:propose", null]);
  assert.equal(guide?.diagnosis.tier, 3, "the case says which change is to blame, which is what L0 is for");
  assert.equal(agentCalls(), calls + 1);
  const runs = agentRuns().length;
  assert.equal(agentRuns().at(-1)?.status, "succeeded");
  await tickAt("2026-12-01T11:30:30Z");
  await tickAt("2026-12-02T11:15:30Z");
  assert.deepEqual([agentCalls(), agentRuns().length, agentSets().length], [calls + 1, runs, sets]);
});

const ORIGIN = "http://localhost:3000";
const CSRF = "c".repeat(43);
const params = (path: string[]) => ({ params: Promise.resolve({ path }) });
const api = (who: string, path: string[], method: "GET" | "POST" = "GET") =>
  (method === "GET" ? app.GET : app.POST)(
    new Request(`${ORIGIN}/_enid/${path.join("/")}`, {
      method,
      headers:
        method === "POST"
          ? {
              cookie: `enid_dev_user=${who}; __Host-enid-csrf=${CSRF}`,
              "x-enid-csrf": CSRF,
              origin: ORIGIN,
              "sec-fetch-site": "same-origin",
            }
          : { cookie: `enid_dev_user=${who}` },
    }),
    params(path),
  );

await test("the case API: a viewer reads the cases; an editor cannot approve; the owner's approval opens the pull request", async () => {
  const listed = await api("viewer", ["api", "maintenance"]);
  assert.equal(listed.status, 200);
  const { cases: all } = (await listed.json()) as { cases: { id: string; target: string; status: string; fix: unknown }[] };
  const lookup = all.find((c) => c.target === "action:site.lookup");
  assert.ok(lookup);
  assert.deepEqual(lookup.fix, { files: [{ path: "actions/lookup.ts" }] }, "a list names the files; the case gives them whole");
  const whole = await api("viewer", ["api", "maintenance", lookup.id]);
  assert.equal(((await whole.json()) as { fix: { files: { content: string }[] } }).fix.files[0]?.content, FIXED);
  for (const [who, verb] of [
    ["editor", "approve"],
    ["viewer", "decline"],
  ]) {
    const refused = await api(who as string, ["api", "maintenance", lookup.id, verb as string], "POST");
    assert.equal(refused.status, 403);
    assert.equal(
      ((await refused.json()) as { reason?: string }).reason,
      "capability_not_granted",
      `${who}: refused by decide(), not by a missing token`,
    );
  }
  assert.equal(pulls.length, 0);
  // Review of 1b5c16b: a frozen project refuses the owner's approval, as the app's wiring reads the freeze.
  await store.setFrozen(P, true);
  const frozen = await api("owner", ["api", "maintenance", lookup.id, "approve"], "POST");
  assert.equal(frozen.status, 403);
  assert.equal(((await frozen.json()) as { reason?: string }).reason, "project_frozen");
  await store.setFrozen(P, false);
  assert.equal(pulls.length, 0, "a frozen project opens no pull request");
  const approved = await api("owner", ["api", "maintenance", lookup.id, "approve"], "POST");
  assert.equal(approved.status, 200, await approved.clone().text());
  const body = (await approved.json()) as { status: string; pullRequest: string };
  assert.equal(body.status, "pr_opened");
  assert.equal(body.pullRequest, "https://github.com/acme/site/pull/1");
  assert.deepEqual(
    pulls[0]?.files.map((f) => [f.path, f.path.startsWith("test/") ? "test" : f.content]),
    [
      [pulls[0]?.files[0]?.path, "test"],
      ["actions/lookup.ts", FIXED],
    ],
  );
  assert.equal((await api("owner", ["api", "maintenance", lookup.id, "approve"], "POST")).status, 409, "opened once");
  assert.equal((await api("owner", ["api", "maintenance", lookup.id, "merge"], "POST")).status, 404, "there is no merge");
  assert.equal((await api("owner", ["api", "maintenance", "../x", "approve"], "POST")).status, 404);
});

console.log(`\n${passed} tests passed`);
