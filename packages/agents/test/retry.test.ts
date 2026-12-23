/**
 * "Could not try" is not "tried and failed" (R2-4): with the model down or the budget empty, a run
 * keeps its place, asks nothing while it waits, makes the same call again at set times, and ends
 * only when its tries are used up. A tool call never waits: it may have run. A run's own spending
 * limit, a refusal, and an answer that cannot be used end the run as before.
 * Security-critical (budgets, T-16): never weaken a case here to make a change pass.
 * Run: tsx test/retry.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { defineAction, type AgentManifest } from "@enidjs/core";
import { actionRunner, BudgetStoppedError, devStore, memoryIdempotencyStore, meter } from "@enidjs/server";
import {
  agentRunner,
  BUDGET_TRIES,
  couldNotTry,
  decodeCheckpoint,
  fakeTransport,
  ModelError,
  modelGateway,
  nextTry,
  OUTAGE_WAITS_MS,
  ProviderError,
  runPolicy,
  textReply,
  toolName,
  type FakeReply,
  type InstallSource,
} from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const MANIFEST: AgentManifest = {
  id: "copy",
  version: "1.0.0",
  description: "Keeps the site's copy tidy.",
  triggers: [{ type: "manual" }],
  capabilities: ["graph.read"],
  autonomy: { start: "L1", max: "L2" },
  limits: { maxTurns: 20, maxToolCalls: 20, maxSeconds: 300, maxConcurrency: 1 },
  egress: [],
};
const installs: InstallSource = {
  install: async () => ({ install: { agent: "copy@1.0.0", grants: ["graph.read"], autonomy: "L1" }, manifest: MANIFEST }),
};
const down = () => Promise.reject(new ProviderError("503 Service Unavailable", undefined, "no"));
const useHours = (id: string) => ({
  text: "",
  toolUses: [{ id, name: toolName("site.hours"), input: {} }],
  stop: "tool_use" as const,
  usage: { inputTokens: 200, outputTokens: 20 },
  raw: [{ type: "tool_use", id, name: toolName("site.hours"), input: {} }],
});

async function world(reply: FakeReply, o: { dayLimit?: number; runLimitUsd?: number; hours?: () => unknown } = {}) {
  const store = await devStore();
  let clock = Date.parse("2026-12-22T10:00:00Z");
  store.clock = () => new Date(clock);
  await store.setBudgetLimit(P, { scope: "project", period: "day", limitUsd: o.dayLimit ?? 5 }, "owner");
  const calls: string[] = [];
  const stops: { error: string; retryAt?: string }[] = [];
  const transport = fakeTransport(reply);
  const agents = agentRunner({
    projectId: P,
    runs: store,
    agentSwitch: store,
    installs,
    actions: actionRunner({
      projectId: P,
      actions: [
        defineAction({
          id: "site.hours",
          description: "The opening hours",
          input: z.object({}),
          output: z.object({ open: z.boolean() }),
          requires: "graph.read",
          run: ({ ctx }) => {
            calls.push(ctx.idempotencyKey);
            o.hours?.();
            return { open: true };
          },
        }),
      ],
      policy: runPolicy({ policyContext: async () => null }, { runs: store, installs }),
      control: store,
      idempotency: memoryIdempotencyStore(),
      audit: (e) => store.appendAudit(e),
    }),
    gateway: modelGateway({ transport }),
    budgetFor: (run, m) =>
      meter({
        projectId: P,
        scope: `agent:${m.id}`,
        runId: run.id,
        budgets: store,
        ledger: store,
        ...(o.runLimitUsd === undefined ? {} : { runLimitUsd: o.runLimitUsd }),
      }),
    onBudgetStop: async (s) => void stops.push(s),
    now: () => clock,
  });
  let n = 0;
  const start = async () =>
    (await agents.start("agent:copy", { type: "manual", task: "Tidy up." }, `retry-test-key-${String(++n).padStart(4, "0")}`)).id;
  return {
    store,
    agents,
    transport,
    calls,
    stops,
    start,
    advance: (ms: number) => void (clock += ms),
    to: (iso: string) => void (clock = Date.parse(iso)),
    run: (id: string) => store.getRun(P, id),
  };
}

await test("an outage: the run waits, asks nothing meanwhile, and finishes when the model is back, repeating no tool call", async () => {
  let up = true;
  let turn = 0;
  const w = await world(() => {
    if (!up) return down();
    if (++turn === 1) {
      up = false; // the model goes away after its first answer
      return useHours("h1");
    }
    return textReply("Done.");
  });
  const id = await w.start();
  const first = await w.agents.tick();
  assert.deepEqual([first[0]?.status, w.calls.length], ["waiting", 1]);
  assert.match(first[0]?.error ?? "", /did not answer\. It tries again at 2026-12-22T10:02:00/);
  assert.equal((await w.run(id))?.status, "running", "it is not finished");
  const asked = w.transport.requests.length;
  // Before its time: not due, and not run even when asked for by id.
  w.advance(60_000);
  assert.deepEqual(await w.agents.tick(), []);
  assert.equal((await w.agents.runOnce(id)).status, "waiting");
  assert.equal(w.transport.requests.length, asked, "nothing was asked while it waits");
  // Its place is free: another run of the agent may start (here it finds the model down too).
  const other = await w.start();
  assert.equal((await w.agents.runOnce(other)).status, "waiting", "not busy");
  up = true;
  w.advance(60_000);
  assert.equal((await w.agents.runOnce(id)).status, "succeeded");
  const after = await w.run(id);
  assert.deepEqual([after?.status, after?.error], ["succeeded", null]);
  assert.equal(decodeCheckpoint(after?.checkpoint).retry, undefined, "no wait is left on it");
  assert.equal(w.calls.length, 1, "the tool call from before the outage was not made again");
});

await test("an outage that lasts: a set number of tries, at growing intervals, then it ends as failed", async () => {
  const w = await world(down);
  const id = await w.start();
  for (const wait of OUTAGE_WAITS_MS) {
    assert.equal((await w.agents.runOnce(id)).status, "waiting");
    w.advance(wait - 1);
    assert.deepEqual(await w.agents.tick(), [], "not before its time");
    w.advance(1);
  }
  const end = await w.agents.runOnce(id);
  assert.equal(end.status, "failed");
  assert.match(end.error ?? "", /tried as often as it may be/);
  assert.equal(w.transport.requests.length, OUTAGE_WAITS_MS.length + 1);
  w.advance(48 * 3_600_000);
  assert.deepEqual(await w.agents.tick(), [], "and never again");
});

await test("tries are counted in a row: an answer starts the count again", async () => {
  let n = 0;
  // Down on every other call: many outages, never two in a row.
  const w = await world(() => (++n > 16 ? textReply("Done.") : n % 2 ? down() : useHours(`c${n}`)));
  const id = await w.start();
  let status = "";
  for (let i = 0; i < 20 && status !== "succeeded"; i++) {
    status = (await w.agents.runOnce(id)).status;
    if (status === "waiting") {
      const cp = decodeCheckpoint((await w.run(id))?.checkpoint);
      assert.equal(cp.retry?.count, 1);
      w.advance(OUTAGE_WAITS_MS[0] as number);
    }
  }
  assert.equal(status, "succeeded");
});

await test("an empty budget: the owner is told once, no call is made, and the next day's budget finishes the run", async () => {
  const w = await world(() => textReply("Done.", 100, 10), { dayLimit: 0.05 });
  // Something else used up the day.
  assert.equal((await w.store.spend(P, ["project"], 0.05)).ok, true);
  const id = await w.start();
  assert.equal((await w.agents.runOnce(id)).status, "waiting");
  assert.deepEqual(
    w.stops.map((s) => s.retryAt),
    ["2026-12-22T11:00:00.000Z"],
  );
  w.advance(3_600_000);
  assert.equal((await w.agents.runOnce(id)).status, "waiting", "still nothing left an hour later");
  assert.equal(w.stops.length, 1, "told once, not on every try");
  assert.equal(w.transport.requests.length, 0);
  w.to("2026-12-23T00:05:00Z");
  assert.equal((await w.agents.tick())[0]?.status, "succeeded");
  assert.equal(w.transport.requests.length, 1);
});

await test("a budget that stays empty: the run ends budget_stopped after its tries, having spent nothing", async () => {
  const w = await world(() => textReply("Done."), { dayLimit: 0.000001 });
  const id = await w.start();
  for (let i = 0; i < BUDGET_TRIES; i++) {
    assert.equal((await w.agents.runOnce(id)).status, "waiting");
    w.advance(25 * 3_600_000);
  }
  assert.equal((await w.agents.runOnce(id)).status, "budget_stopped");
  assert.equal((await w.run(id))?.status, "budget_stopped");
  assert.deepEqual([w.transport.requests.length, w.stops.length], [0, 1]);
});

await test("never waited for: a run's own limit, a refusal, an unknown tool, and a tool call that a budget stopped", async () => {
  const limited = await world(() => textReply("Done."), { runLimitUsd: 0.000001 });
  assert.equal((await limited.agents.runOnce(await limited.start())).status, "budget_stopped", "the run's own limit");
  assert.deepEqual(
    limited.stops.map((s) => s.retryAt),
    [undefined],
  );
  const refused = await world(() => ({ ...textReply(""), stop: "refusal" as const }));
  assert.equal((await refused.agents.runOnce(await refused.start())).status, "failed");
  const unknown = await world(() => ({ ...useHours("x"), toolUses: [{ id: "x", name: "site__other", input: {} }] }));
  assert.equal((await unknown.agents.runOnce(await unknown.start())).status, "failed");
  const inTool = await world(() => useHours("t1"), {
    hours: () => {
      throw new BudgetStoppedError("budget_stopped: spent", "project");
    },
  });
  const id = await inTool.start();
  assert.equal((await inTool.agents.runOnce(id)).status, "budget_stopped", "a tool call may have run, so it is not tried again");
  inTool.advance(48 * 3_600_000);
  assert.deepEqual(await inTool.agents.tick(), []);
  assert.equal(inTool.calls.length, 1);
});

await test("stopping the agents while a run waits ends it at its next try, with no call", async () => {
  const w = await world(down);
  const id = await w.start();
  await w.agents.runOnce(id);
  await w.store.setAgentsStopped(P, true);
  w.advance(OUTAGE_WAITS_MS[0] as number);
  assert.equal((await w.agents.tick())[0]?.status, "stopped");
  assert.equal(w.transport.requests.length, 1);
});

await test("which errors are could-not-try, and when each try is", async () => {
  assert.equal(couldNotTry(new ModelError("provider", "down")), "outage");
  assert.equal(couldNotTry(new BudgetStoppedError("spent", "project")), "budget");
  assert.equal(couldNotTry(new BudgetStoppedError("the run's own", "agent:copy", true)), null);
  for (const code of ["invalid_request", "unknown_model", "personal_data", "tool_names", "unknown_tool", "refusal"] as const)
    assert.equal(couldNotTry(new ModelError(code, code)), null, code);
  assert.equal(couldNotTry(new Error("anything else")), null);
  const at = new Date("2026-12-31T23:30:00Z");
  assert.equal(nextTry("budget", 1, at), "2027-01-01T00:30:00.000Z");
  assert.equal(nextTry("budget", 2, at), "2027-01-01T00:05:00.000Z", "the next UTC day, across a year");
  assert.equal(nextTry("budget", 3, at), null);
  assert.equal(nextTry("outage", OUTAGE_WAITS_MS.length + 1, at), null);
});

console.log(`\n${passed} tests passed`);
