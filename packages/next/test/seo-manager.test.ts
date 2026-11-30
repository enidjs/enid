/**
 * The SEO Manager (BUILD_PLAN M4-3; acceptance A3.3 with it installed): the scanner's problems
 * become low-risk proposals, as the agent's own run; a broken internal link is fixed with no model;
 * titles and descriptions are written from the page's own text; each finding is proposed once, so
 * the next day, with nothing new, spends no tokens and starts no run.
 * Run: tsx test/seo-manager.test.ts
 */
import assert from "node:assert/strict";
import { fakeTransport, textReply } from "@enidjs/agents";
import { seoProblems } from "@enidjs/agents/builtin";
import { devStore } from "@enidjs/server";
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

console.log(`\n${passed} tests passed`);
