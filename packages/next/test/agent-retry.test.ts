/**
 * Every built-in agent recovers from an outage and an empty budget (R2-4), in a whole app: the SEO
 * Manager and API Maintenance here (the Site Manager is a run of the general runner:
 * packages/agents/test/retry.test.ts). What the model could not be asked about waits, costs nothing
 * while it waits, is taken up at its time, and is a person's only after the last try.
 * Run: tsx test/agent-retry.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { fakeTransport, OUTAGE_WAITS_MS, ProviderError, textReply } from "@enidjs/agents";
import { defineAction, type Conventions } from "@enidjs/core";
import { devStore } from "@enidjs/server";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
type G = Record<string, { type: string; data: Record<string, unknown> }>;
const MINUTE = 60_000;
const GRANTS = ["graph.read", "analytics.read", "pages.write", "data.write", "components.write", "modules.write"];
const FIXED = "export const lookup = defineAction({ /* fixed */ });\n";

/** A site with one of the built-in agents, a model that can be taken away, and an action that can be broken. */
async function site(projectId: string, agent: "seo" | "maint", startsAt: string, dayLimit = 5) {
  const g = starterGraph({ demo: true }) as unknown as G;
  if (agent === "seo") {
    const home = g[String((g["route:/"]?.data as { page?: unknown }).page)]?.data as { slots: Record<string, unknown[]> };
    const slot = Object.keys(home.slots)[0] as string;
    home.slots[slot]?.push({ id: "typo", component: "button@1", props: { label: "Prices", href: "/pricng" } });
    g["agent:seo"] = { type: "agent", data: { agent: "enid.seo-manager@1.0.0", grants: ["graph.read", "pages.write"], autonomy: "L1" } };
  } else {
    g["agent:maint"] = { type: "agent", data: { agent: "enid.api-maintenance@1.0.0", grants: GRANTS, autonomy: "L1" } };
  }
  const state = { now: Date.parse(startsAt), down: false, broken: false };
  const store = await devStore();
  store.clock = () => new Date(state.now);
  await store.setBudgetLimit(projectId, { scope: "project", period: "day", limitUsd: dayLimit }, "owner");
  const models = fakeTransport((req) => {
    if (state.down) return Promise.reject(new ProviderError("503 Service Unavailable", undefined, "no"));
    const system = JSON.stringify(req.system ?? "");
    if (system.includes("You check one proposed change")) return textReply('{"verdict":"agrees"}', 300, 5);
    if (system.includes("You fix one action")) return textReply(JSON.stringify({ content: FIXED }), 2000, 40);
    if (JSON.stringify(req.messages ?? "").includes("title for search results"))
      return textReply('{"text":"Plumbing prices in Leeds, explained"}', 400, 12);
    return textReply(
      '{"text":"What each plumbing job costs in Leeds, what changes the price, and how we quote before we start."}',
      400,
      25,
    );
  });
  const lookup = defineAction({
    id: "site.lookup",
    description: "Looks up a service area by state (test)",
    input: z.object({ state: z.string().min(2).max(40) }).strict(),
    requires: "graph.read",
    output: z.object({ served: z.boolean() }).strict(),
    monitor: { input: { state: "Texas" } },
    run: () => {
      if (state.broken) throw new Error("The areas service did not answer.");
      return { served: true };
    },
  });
  const conventions: Conventions = {
    components: [],
    actions: [lookup],
    agents: [],
    provides: { components: [], actions: [lookup.id], agents: [] },
  };
  const app = createEnidApp({
    projectId,
    storage: store,
    inline: false,
    clock: () => new Date(state.now),
    initialGraph: () => g as never,
    embeds: STARTER_EMBEDS,
    modelTransport: models,
    conventions,
    codeChanges: {
      source: async () => ({ path: "actions/lookup.ts", content: "export const lookup = defineAction({ /* broken */ });\n" }),
      openPullRequest: async () => ({ url: "https://github.com/acme/site/pull/1" }),
    },
  });
  await app.ready;
  const id = agent === "seo" ? "enid.seo-manager" : "enid.api-maintenance";
  return {
    state,
    store,
    /** The agent's own calls: the ladder's review of each proposal is the gate's. */
    asked: () => models.requests.filter((r) => !JSON.stringify(r.system ?? "").includes("You check one proposed change")).length,
    tick: async (iso: string) => {
      state.now = Date.parse(iso);
      await app.tick();
    },
    /** Ticks every 15 minutes for this long, from now. */
    pass: async (ms: number) => {
      for (const end = state.now + ms; state.now < end;) {
        state.now += 15 * MINUTE;
        await app.tick();
      }
    },
    runs: () => [...store.agentRuns.values()].filter((r) => r.agent === id),
    sets: () => [...store.sets.values()].filter((cs) => cs.actor.id === id),
    cases: () => store.listMaintenanceCases(projectId, 50),
    urgent: () => store.outbox.filter((j) => j.kind === "enid.urgent").map((j) => JSON.stringify(j.payload)),
  };
}

await test("SEO Manager, an outage: the link is fixed anyway, the model is asked once, and the rest is proposed when it is back", async () => {
  const s = await site("retry-seo", "seo", "2026-12-22T05:59:00Z");
  s.state.down = true;
  await s.tick("2026-12-22T06:00:30Z");
  assert.equal(s.runs().length, 1);
  assert.equal(s.runs()[0]?.status, "failed");
  assert.match(s.runs()[0]?.error ?? "", /did not answer\. It tries again at/);
  assert.equal(s.asked(), 1, "asked once, not once for each finding");
  assert.equal(s.sets().length, 1, "the broken link needs no model");
  s.state.down = false;
  await s.tick("2026-12-22T06:15:30Z");
  assert.deepEqual(
    s.runs().map((r) => r.status),
    ["failed", "succeeded"],
  );
  assert.ok(s.sets().length > 1, "the titles and descriptions followed, the same morning");
  const keys = s.sets().map((cs) => (cs.evidence[0] as { key?: string }).key);
  assert.equal(new Set(keys).size, keys.length, "each finding proposed once");
  const [asked, runs] = [s.asked(), s.runs().length];
  await s.pass(6 * 60 * MINUTE);
  assert.deepEqual([s.asked(), s.runs().length], [asked, runs], "and nothing more");
});

await test("SEO Manager, an outage all day: a set number of tries, then none until the next day's scan", async () => {
  const s = await site("retry-seo-long", "seo", "2026-12-22T05:59:00Z");
  s.state.down = true;
  await s.tick("2026-12-22T06:00:30Z");
  await s.pass(17 * 60 * MINUTE);
  assert.equal(s.runs().length, OUTAGE_WAITS_MS.length + 1);
  assert.equal(s.asked(), OUTAGE_WAITS_MS.length + 1, "one call for each try");
  assert.match(s.runs().at(-1)?.error ?? "", /tried as often as it may be/);
  s.state.down = false;
  await s.tick("2026-12-23T06:00:30Z");
  assert.equal(s.runs().at(-1)?.status, "succeeded");
});

await test("SEO Manager, an empty budget: the owner is told once, nothing is asked, and the next day's budget finishes it", async () => {
  const s = await site("retry-seo-budget", "seo", "2026-12-22T05:59:00Z", 1);
  assert.equal((await s.store.spend("retry-seo-budget", ["project"], 1)).ok, true);
  await s.tick("2026-12-22T06:00:30Z");
  assert.equal(s.runs()[0]?.status, "budget_stopped");
  await s.pass(10 * 60 * MINUTE);
  assert.equal(s.asked(), 0);
  assert.equal(s.runs().length, 2, "tried again after an hour, then not until the next day");
  assert.equal(s.urgent().filter((p) => p.includes("budget_stopped")).length, 1, "told once");
  await s.tick("2026-12-23T00:15:30Z");
  assert.equal(s.runs().at(-1)?.status, "succeeded");
  assert.ok(s.asked() > 0);
});

/** Breaks the action, and lets the monitor see it twice. */
async function regress(s: Awaited<ReturnType<typeof site>>) {
  await s.tick("2026-12-22T09:00:30Z");
  s.state.broken = true;
  await s.tick("2026-12-22T09:15:30Z");
}
const lookupCase = async (s: Awaited<ReturnType<typeof site>>) => (await s.cases()).find((c) => c.target === "action:site.lookup");

await test("API Maintenance, an outage: no case while it waits, and the fix is written when the model is back, by a clean run", async () => {
  const s = await site("retry-maint", "maint", "2026-12-22T08:59:00Z");
  await regress(s);
  s.state.down = true;
  await s.tick("2026-12-22T09:30:30Z");
  assert.equal(s.runs()[0]?.status, "failed");
  assert.equal(await lookupCase(s), undefined, "nothing is known about it yet, so it is not a person's");
  s.state.down = false;
  await s.tick("2026-12-22T09:45:30Z");
  const c = await lookupCase(s);
  assert.deepEqual([c?.status, c?.reason], ["code_waiting", "fix_ready"], "the fix, ready for a person to approve");
  assert.equal(s.runs().length, 2, "a new run: the first had read untrusted text");
  assert.equal(c?.runId, s.runs()[1]?.id);
  const asked = s.asked();
  await s.pass(3 * 60 * MINUTE);
  assert.deepEqual([s.asked(), s.runs().length], [asked, 2], "handled once");
});

await test("API Maintenance, an outage that lasts: after the last try, a person gets the case", async () => {
  const s = await site("retry-maint-long", "maint", "2026-12-22T08:59:00Z");
  await regress(s);
  s.state.down = true;
  await s.tick("2026-12-22T09:30:30Z");
  await s.pass(12 * 60 * MINUTE);
  assert.equal(s.asked(), OUTAGE_WAITS_MS.length + 1);
  const c = await lookupCase(s);
  assert.ok(c, "a person's now");
  assert.equal(c.fix, null, "with no fix written");
  const runs = s.runs().length;
  await s.pass(6 * 60 * MINUTE);
  assert.equal(s.runs().length, runs, "and never tried again");
});

await test("API Maintenance, an empty budget: told once, nothing asked, and fixed with the next day's budget", async () => {
  const s = await site("retry-maint-budget", "maint", "2026-12-22T08:59:00Z", 1);
  await regress(s);
  assert.equal((await s.store.spend("retry-maint-budget", ["project"], 1)).ok, true);
  await s.tick("2026-12-22T09:30:30Z");
  assert.equal(s.runs()[0]?.status, "budget_stopped");
  await s.pass(14 * 60 * MINUTE);
  assert.equal(s.asked(), 0);
  assert.equal(await lookupCase(s), undefined);
  assert.equal(s.urgent().filter((p) => p.includes("budget_stopped")).length, 1);
  await s.tick("2026-12-23T00:15:30Z");
  assert.equal((await lookupCase(s))?.reason, "fix_ready");
});

console.log(`\n${passed} tests passed`);
