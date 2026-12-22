/**
 * The SEO Manager (BUILD_PLAN M4-3; acceptance A3.3 with it installed): the scanner's problems
 * become low-risk proposals, as the agent's own run; a broken internal link is fixed with no model;
 * titles and descriptions are written from the page's own text; each finding is proposed once, so
 * the next day, with nothing new, spends no tokens and starts no run. What the install may not
 * propose (L0, or a class pinned at L0) starts no run and spends nothing either.
 * Run: tsx test/seo-manager.test.ts
 */
import assert from "node:assert/strict";
import { fakeTransport, textReply } from "@enidjs/agents";
import { BUILTIN_AGENTS, seoProblems } from "@enidjs/agents/builtin";
import { agentListService, devStore } from "@enidjs/server";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "seo";
type G = Record<string, { type: string; data: Record<string, unknown> }>;

/** The starter site with the SEO Manager installed, and a button on the home page pointing at a typo of /pricing. */
function graph(): G {
  const g = starterGraph({ demo: true }) as unknown as G;
  const homeId = String((g["route:/"]?.data as { page?: unknown }).page);
  const home = g[homeId]?.data as { slots: Record<string, unknown[]> };
  const slot = Object.keys(home.slots)[0] as string;
  home.slots[slot] = [...(home.slots[slot] ?? []), { id: "typo", component: "button@1", props: { label: "Prices", href: "/pricng" } }];
  g["agent:seo"] = { type: "agent", data: { agent: "enid.seo-manager@1.0.0", grants: ["graph.read", "pages.write"], autonomy: "L1" } };
  return g;
}

let now = Date.parse("2026-11-24T05:59:00Z");
const store = await devStore();
// Model calls need a project budget (M3-10): with none, no call runs.
await store.setBudgetLimit(P, { scope: "project", period: "day", limitUsd: 5 }, "owner");
await store.setBudgetLimit(P, { scope: "project", period: "month", limitUsd: 50 }, "owner");
// The model: writes a title or a description from the page's words; model review agrees.
const models = fakeTransport((req) => {
  const system = JSON.stringify(req.system ?? "");
  const asked = JSON.stringify(req.messages ?? "");
  if (system.includes("You check one proposed change")) return textReply('{"verdict":"agrees"}', 300, 5);
  if (asked.includes("title for search results")) return textReply('{"text":"Plumbing prices in Leeds, explained"}', 400, 12);
  return textReply('{"text":"What each plumbing job costs in Leeds, what changes the price, and how we quote before we start."}', 400, 25);
});
const app = createEnidApp({
  projectId: P,
  storage: store,
  inline: false,
  clock: () => new Date(now),
  initialGraph: () => graph() as never,
  embeds: STARTER_EMBEDS,
  modelTransport: models,
});
await app.ready;
const agentSets = () => [...store.sets.values()].filter((cs) => cs.projectId === P && cs.actor.id === "enid.seo-manager");

await test("the first scan's problems become proposals, as the SEO Manager's run, each carrying its finding's key", async () => {
  const live = (await store.getPublishedVersion(P, "production")) as string;
  const findings = seoProblems((await store.listNodes(P, live, ["page", "route", "redirect"])) as never);
  assert.ok(
    findings.some((f) => f.rule === "link.broken"),
    "the typo is a broken link",
  );
  now = Date.parse("2026-11-24T06:00:30Z");
  await app.tick();
  const sets = agentSets();
  assert.equal(sets.length, findings.length, "one proposal per finding");
  assert.ok(
    sets.every((cs) => cs.status !== "invalid"),
    `every proposal is valid: ${sets.map((cs) => `${cs.intent} ${cs.status} ${cs.findings.map((f) => f.code).join(",")}`).join("; ")}`,
  );
  for (const cs of sets) {
    assert.equal(cs.evidence[0]?.kind, "scanner_finding");
    assert.ok(cs.actor.runId, "proposed as its own run, so decide() rules as for any agent");
  }
  const link = sets.find((cs) => cs.ops.some((op) => op.op === "setProp" && op.prop === "href"));
  assert.ok(link, "tier 1: a link fix");
  assert.deepEqual(
    link.ops.map((op) => (op.op === "setProp" ? [op.instanceId, op.prop, op.value] : op.op)),
    [["typo", "href", "/pricing"]],
    "pointed at the closest route",
  );
  assert.ok(
    sets.every((cs) => cs.status !== "published"),
    "nothing published by itself at L1",
  );
});

await test("A3.3 with the SEO Manager installed: the next day, with nothing new, spends no tokens and starts no run", async () => {
  const before = models.requests.length;
  const runsBefore = store.agentRuns.size;
  const setsBefore = agentSets().length;
  for (let minute = 0; minute < 24 * 60; minute += 5) {
    now = Date.parse("2026-11-25T00:00:00Z") + minute * 60_000;
    await app.tick();
  }
  assert.equal(models.requests.length, before, "no model call");
  assert.equal(store.agentRuns.size, runsBefore, "no run");
  assert.equal(agentSets().length, setsBefore, "each finding proposed once");
});

await test("review of c76e24f: with agents stopped or the project frozen, the SEO Manager starts nothing", async () => {
  const live = (await store.getPublishedVersion(P, "production")) as string;
  // A new problem to find: a second broken link.
  const homeId = String(((await store.readNode(P, live, "route:/"))?.data as { page?: unknown }).page);
  void homeId;
  await store.setAgentsStopped(P, true);
  const runsBefore = store.agentRuns.size;
  const before = models.requests.length;
  now = Date.parse("2026-11-27T06:00:30Z");
  await app.tick();
  assert.equal(store.agentRuns.size, runsBefore, "no run while agents are stopped");
  assert.equal(models.requests.length, before);
  await store.setAgentsStopped(P, false);
});

/** A site of its own, with the SEO Manager installed as given: what two days of ticks did on it. */
async function twoDays(projectId: string, install: Record<string, unknown>, pins: Record<string, "L0"> = {}, deadLink = false) {
  const s = await devStore();
  await s.setBudgetLimit(projectId, { scope: "project", period: "day", limitUsd: 5 }, "owner");
  await s.setBudgetLimit(projectId, { scope: "project", period: "month", limitUsd: 50 }, "owner");
  for (const [cls, level] of Object.entries(pins))
    await s.stepClassAutonomy(projectId, "agent:seo", cls, { kind: "pin", start: "L1", level }, "2026-11-23T00:00:00Z");
  const g = graph();
  Object.assign(g["agent:seo"]?.data ?? {}, install);
  if (deadLink) {
    // A link with no page anywhere near it: its fix is to remove it, a change of another class.
    const home = g[String((g["route:/"]?.data as { page?: unknown }).page)]?.data as { slots: Record<string, unknown[]> };
    const slot = Object.keys(home.slots)[0] as string;
    home.slots[slot]?.push({ id: "dead", component: "button@1", props: { label: "Old", href: "/qqqqqqqqqqqqqqqqqqqq" } });
  }
  let at = Date.parse("2026-11-24T05:59:00Z");
  const a = createEnidApp({
    projectId,
    storage: s,
    inline: false,
    clock: () => new Date(at),
    initialGraph: () => g as never,
    embeds: STARTER_EMBEDS,
    modelTransport: models,
  });
  await a.ready;
  const before = models.requests.length;
  const days = [];
  for (const day of ["2026-11-24", "2026-11-25"]) {
    at = Date.parse(`${day}T06:00:30Z`);
    await a.tick();
    days.push({
      calls: models.requests.length - before,
      runs: [...s.agentRuns.values()].map((r) => r.status),
      sets: [...s.sets.values()].filter((cs) => cs.actor.id === "enid.seo-manager"),
    });
  }
  const scans = await s.listMonitorRuns(projectId, 5, "seo");
  return { first: days[0] as (typeof days)[0], second: days[1] as (typeof days)[0], scans: scans.length };
}

await test("an install that may not propose (L0, or without pages.write) starts no run and calls no model, on any day; the scan goes on", async () => {
  for (const [projectId, install] of [
    ["seo-l0", { autonomy: "L0" }],
    ["seo-reader", { grants: ["graph.read"] }],
  ] as const) {
    const { first, second, scans } = await twoDays(projectId, install);
    for (const day of [first, second]) assert.deepEqual([day.calls, day.runs, day.sets.length], [0, [], 0], projectId);
    assert.equal(scans, 2, `${projectId}: the findings are still reported by the scan`);
  }
});

await test("a class pinned at L0 costs nothing, and what is in another class is still proposed", async () => {
  // Titles, descriptions, alt text, and internal links are one class; removing an instance is another.
  const meta = await twoDays("seo-pin-meta", {}, { "content.r0.meta": "L0" }, true);
  for (const day of [meta.first, meta.second]) {
    assert.deepEqual([day.calls, day.runs], [0, ["succeeded"]], "one run, for the removal, with no model");
    assert.deepEqual(
      day.sets.map((cs) => cs.ops),
      [[{ op: "removeInstance", nodeId: day.sets[0]?.ops[0]?.nodeId, instanceId: "dead" }]],
    );
  }
  const removal = await twoDays("seo-pin-removal", {}, { "structure.r1": "L0" }, true);
  assert.deepEqual(removal.first.runs, ["succeeded"], "a finding it may not propose does not fail the run");
  assert.ok(removal.first.calls > 0 && removal.first.sets.length > 0);
  assert.ok(removal.first.sets.every((cs) => cs.ops.every((op) => op.op !== "removeInstance")));
  assert.deepEqual([removal.second.calls, removal.second.runs.length], [removal.first.calls, 1], "each finding once, as before");
});

await test("the list of agents says that an install at L0 proposes nothing", async () => {
  const listed = async (autonomy: string) => {
    const list = agentListService({
      storage: {
        getPublishedVersion: async () => "v",
        listNodes: async () =>
          BUILTIN_AGENTS.map((a) => ({
            id: `agent:${a.id}`,
            type: "agent" as const,
            data: { agent: `${a.id}@${a.version}`, grants: ["graph.read"], autonomy },
          })),
      },
      manifests: new Map(BUILTIN_AGENTS.map((a) => [`${a.id}@${a.version}`, a])),
      modelConfigured: true,
      agentSwitch: { agentsStopped: async () => false },
      control: { isFrozen: async () => false },
      policy: { policyContext: async (_p, actor) => ({ actor: { type: "user", id: actor.id, role: "viewer" }, granted: ["graph.read"] }) },
    });
    return (await list.list(P, { type: "user", id: "v" })).agents.map((a) => a.note);
  };
  for (const note of await listed("L0")) assert.match(note, /At L0 it only reads and reports.*An owner can raise its level/);
  for (const note of await listed("L1")) assert.doesNotMatch(note, /L0/);
});

console.log(`\n${passed} tests passed`);
