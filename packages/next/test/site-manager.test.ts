/**
 * The Site Manager (BUILD_PLAN M4-3; design E14; threat T-09): an owner asks, a run of the
 * installed agent proposes through the change-set service; a dry run is offered only reads and
 * propose, proposes nothing, leaves no change set behind, and returns what it would have proposed
 * with the status each would get. Asking needs an owner or admin; the agent has no publish tool.
 * Run: tsx test/site-manager.test.ts
 */
import assert from "node:assert/strict";
import { fakeTransport, textReply, type ProviderRequest, type ProviderResponse } from "@enidjs/agents";
import { devStore } from "@enidjs/server";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "sm";
const ORIGIN = "http://localhost:3000";
const TOKEN = "c".repeat(43);
type G = Record<string, { type: string; data: Record<string, unknown> }>;

const store = await devStore();
await store.setBudgetLimit(P, { scope: "project", period: "day", limitUsd: 5 }, "owner");
await store.setBudgetLimit(P, { scope: "project", period: "month", limitUsd: 50 }, "owner");
const g = starterGraph({ demo: true }) as unknown as G;
const homeId = String((g["route:/"]?.data as { page?: unknown }).page);
g["agent:site"] = { type: "agent", data: { agent: "enid.site-manager@1.0.0", grants: ["graph.read", "pages.write"], autonomy: "L1" } };

const toolUse = (name: string, input: unknown): ProviderResponse => ({
  text: "",
  toolUses: [{ id: "t1", name, input }],
  stop: "tool_use",
  usage: { inputTokens: 200, outputTokens: 40 },
  raw: [{ type: "tool_use", id: "t1", name, input }],
});
/** The model: proposes a new page title, then says it is done. Model review agrees. */
const offered: string[][] = [];
const models = fakeTransport((req: ProviderRequest) => {
  if (JSON.stringify(req.system ?? "").includes("You check one proposed change")) return textReply('{"verdict":"agrees"}', 100, 5);
  const tools = (req as { tools?: { name: string }[] }).tools ?? [];
  if (tools.length) offered.push(tools.map((t) => t.name).sort());
  const answered = JSON.stringify(req.messages ?? "").includes("tool_result");
  return answered
    ? textReply("Proposed a clearer home page title.")
    : toolUse("enid__change__propose", {
        intent: "Make the home page's title say where we work.",
        ops: [{ op: "setField", nodeId: homeId, path: ["title"], value: "Plumbing in Leeds, done in a day" }],
      });
});
let now = Date.parse("2026-11-30T09:00:00Z");
const app = createEnidApp({
  projectId: P,
  storage: store,
  inline: false,
  clock: () => new Date(now),
  initialGraph: () => g as never,
  embeds: STARTER_EMBEDS,
  modelTransport: models,
});
await app.ready;

const params = (path: string[]) => ({ params: Promise.resolve({ path }) });
const call = (method: "GET" | "POST", path: string[], who: string, body?: unknown) =>
  (method === "GET" ? app.GET : app.POST)(
    new Request(`${ORIGIN}/_enid/${path.join("/")}`, {
      method,
      headers: {
        cookie: `enid_dev_user=${who}; __Host-enid-csrf=${TOKEN}`,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "x-enid-csrf": TOKEN,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    params(path),
  );
const siteSets = () => [...store.sets.values()].filter((cs) => cs.projectId === P && cs.actor.id === "enid.site-manager");
const runUntilDone = async () => {
  for (let i = 0; i < 6; i++) {
    now += 60_000;
    await app.tick();
  }
};

await test("T-09: a dry run is offered reads and propose only, proposes nothing, and returns what it would", async () => {
  const versionsBefore = store.versions.size;
  const asked = await call("POST", ["api", "site-manager", "ask"], "owner", { task: "Make the home page title clearer.", dryRun: true });
  assert.equal(asked.status, 202, await asked.clone().text());
  const { runId } = (await asked.json()) as { runId: string };
  await runUntilDone();
  assert.equal(siteSets().length, 0, "no change set behind it");
  assert.equal(store.versions.size, versionsBefore, "and no version");
  const r = await call("GET", ["api", "runs", runId], "owner");
  const result = (await r.json()) as { status: string; dryRun: boolean; proposals: { intent: string; ops: unknown[]; status: string }[] };
  assert.equal(result.status, "succeeded");
  assert.equal(result.dryRun, true);
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0]?.intent, "Make the home page's title say where we work.");
  assert.equal(result.proposals[0]?.ops.length, 1);
  assert.equal(result.proposals[0]?.status, "awaiting_approval", "what it would get: at L1, a person's approval");
  assert.ok(
    offered[0]?.every((t) => t.startsWith("enid__graph__") || t === "enid__change__propose"),
    `only reads and propose: ${offered[0]?.join(", ")}`,
  );
  assert.ok(
    store.audit.some((a) => a.action === "change.check" && a.reason === "would_be_awaiting_approval"),
    "the check is audited",
  );
});

await test("a run that is not a dry run proposes through the change-set service, and publishes nothing", async () => {
  const asked = await call("POST", ["api", "site-manager", "ask"], "owner", { task: "Make the home page title clearer." });
  assert.equal(asked.status, 202);
  await runUntilDone();
  const sets = siteSets();
  assert.equal(sets.length, 1);
  assert.equal(sets[0]?.status, "awaiting_approval");
  assert.ok(!offered.flat().some((t) => /publish|approve|rollback/.test(t)), "no publish tool, ever");
});

await test("asking needs an owner or admin; a request with extra keys is refused", async () => {
  assert.equal((await call("POST", ["api", "site-manager", "ask"], "editor", { task: "x" })).status, 403);
  assert.equal((await call("POST", ["api", "site-manager", "ask"], "owner", { task: "x", publish: true })).status, 400);
  assert.equal((await call("POST", ["api", "site-manager", "ask"], "owner", { task: "   " })).status, 400);
  assert.ok(store.audit.some((a) => a.action === "agent.ask" && a.decision === "deny"));
});

console.log(`\n${passed} tests passed`);
