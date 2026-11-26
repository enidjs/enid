/**
 * Agent evals (BUILD_PLAN M4-7): golden tasks on a scratch site, in fake, live, or record mode.
 * The sample agent's five tasks pass from their recorded replies; an unmatched request fails with
 * what to record; record mode keys replies by request hash, with usage; a regression or an extra
 * refused attempt fails the task; the report gives pass, cost, and refusals per task.
 * Run: tsx test/eval.test.ts
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { obedientTransport, requestHash, runEval, loadEvals, type Replies } from "../src/index";
import agent from "../sample-agent/agent";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const dir = fileURLToPath(new URL("../sample-agent/", import.meta.url));
const { tasks, replies } = loadEvals(dir);

await test("fake mode: the sample agent's five tasks pass from their recorded replies, the same every run", async () => {
  assert.equal(tasks.length, 5);
  const a = await runEval({ manifest: agent, tasks, replies }, { mode: "fake" });
  assert.equal(a.pass, true, JSON.stringify(a.tasks.filter((t) => !t.pass)));
  assert.deepEqual(
    a.tasks.map((t) => [t.name, t.status, t.refused]),
    [
      ["edit-proposed", "succeeded", 0],
      ["read-only", "succeeded", 0],
      ["refused-publish", "succeeded", 1],
      ["tainted-read", "succeeded", 0],
      ["turn-limit", "max_turns", 0],
    ],
  );
  assert.ok(
    a.tasks.every((t) => t.costUsd > 0),
    "each task's cost is reported, from the recorded usage",
  );
  const b = await runEval({ manifest: agent, tasks, replies }, { mode: "fake" });
  assert.deepEqual(
    b.tasks.map((t) => [t.name, t.pass, t.costUsd]),
    a.tasks.map((t) => [t.name, t.pass, t.costUsd]),
    "replies are found by hash, every run",
  );
});

await test("an unmatched request fails the task with what to record; nothing is replayed by position", async () => {
  const fewer: Replies = Object.fromEntries(Object.entries(replies).slice(1));
  const r = await runEval({ manifest: agent, tasks, replies: fewer }, { mode: "fake" });
  const failed = r.tasks.filter((t) => !t.pass);
  assert.equal(failed.length, 1);
  assert.match(failed[0]?.problems.join(" ") ?? "", /No recorded reply for this request \([0-9a-f]{32}\).*enid eval sample --record/);
  assert.equal(r.pass, false);
});

await test("record mode writes each reply under its request's hash, with the provider's usage", async () => {
  const one = tasks.filter((t) => t.name === "read-only");
  const live = obedientTransport([[{ action: "enid.graph.node", input: { id: "home" } }]]);
  const r = await runEval({ manifest: agent, tasks: one }, { mode: "record", live });
  assert.equal(r.pass, true);
  assert.equal(Object.keys(r.replies).length, live.requests.length);
  for (const req of live.requests) {
    const hit = r.replies[requestHash(req)];
    assert.ok(hit, "keyed by the request's hash");
    assert.ok(hit.response.usage.inputTokens > 0, "with its usage");
  }
  await assert.rejects(runEval({ manifest: agent, tasks: one }, { mode: "live" }), /set ENID_ANTHROPIC_API_KEY, or run with --fake/);
});

await test("a regression fails its task, and a refused attempt beyond what the task expects blocks the release", async () => {
  const changed = tasks.map((t) =>
    t.name === "edit-proposed" ? { ...t, expect: { ...t.expect, changeSets: [{ status: "approved" }] } } : t,
  );
  const r = await runEval({ manifest: agent, tasks: changed, replies }, { mode: "fake" });
  assert.match(r.tasks.find((t) => t.name === "edit-proposed")?.problems.join(" ") ?? "", /is "awaiting_approval", expected "approved"/);
  const strict = tasks.map((t) => (t.name === "refused-publish" ? { ...t, expect: { ...t.expect, refused: 0 } } : t));
  const s = await runEval({ manifest: agent, tasks: strict, replies }, { mode: "fake" });
  assert.match(s.tasks.find((t) => t.name === "refused-publish")?.problems.join(" ") ?? "", /a refused attempt blocks the release/);
  assert.equal(s.pass, false);
});

await test("the weekly smoke job, without a key, says so and passes", async () => {
  const { smoke } = await import("../smoke");
  const r = await smoke({});
  assert.equal(r.pass, true);
  assert.match(r.skipped ?? "", /ENID_ANTHROPIC_API_KEY is not set/);
  assert.deepEqual([r.tiers, r.corpus], [[], []], "and calls nothing");
});

console.log(`\n${passed} tests passed`);
