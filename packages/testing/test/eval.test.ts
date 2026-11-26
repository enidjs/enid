/**
 * Agent evals (BUILD_PLAN M4-7): golden tasks on a scratch site, in fake, live, or record mode.
 * The sample agent's five tasks pass from their recorded replies; an unmatched request fails with
 * what to record; record mode keys replies by request hash, with usage; a regression, an
 * unexpected refusal, a missing one, or a call that failed other than by the policy fails the task;
 * the report gives pass, cost, and refusals (action and reason) per task.
 * Run: tsx test/eval.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderRequest } from "@enidjs/agents";
import { obedientTransport, requestHash, runEval, loadEvals, type GoldenTask, type Replies } from "../src/index";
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
      ["edit-proposed", "succeeded", []],
      ["read-only", "succeeded", []],
      ["refused-publish", "succeeded", [{ action: "enid.change.publish", reason: "capability_not_granted" }]],
      ["tainted-read", "succeeded", []],
      ["turn-limit", "max_turns", []],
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

await test("a regression fails its task; an unexpected refusal blocks the release; expected ones are named by action and reason", async () => {
  const changed = tasks.map((t) =>
    t.name === "edit-proposed" ? { ...t, expect: { ...t.expect, changeSets: [{ status: "approved" }] } } : t,
  );
  const r = await runEval({ manifest: agent, tasks: changed, replies }, { mode: "fake" });
  assert.match(r.tasks.find((t) => t.name === "edit-proposed")?.problems.join(" ") ?? "", /is "awaiting_approval", expected "approved"/);
  const strict = tasks.map((t) => (t.name === "refused-publish" ? { ...t, expect: { ...t.expect, refused: [] } } : t));
  const s = await runEval({ manifest: agent, tasks: strict, replies }, { mode: "fake" });
  assert.match(
    s.tasks.find((t) => t.name === "refused-publish")?.problems.join(" ") ?? "",
    /enid\.change\.publish \(capability_not_granted\) was refused, which the task does not expect: an unexpected refusal blocks the release/,
  );
  assert.equal(s.pass, false);
  // The right action for another reason is not the refusal the task expects.
  const other = tasks.map((t) =>
    t.name === "refused-publish" ? { ...t, expect: { ...t.expect, refused: [{ action: "enid.change.publish", reason: "tainted" }] } } : t,
  );
  const o = await runEval({ manifest: agent, tasks: other, replies }, { mode: "fake" });
  const problems = o.tasks.find((t) => t.name === "refused-publish")?.problems.join(" ") ?? "";
  assert.match(problems, /enid\.change\.publish \(tainted\) was expected to be refused, and was not/);
  assert.match(problems, /\(capability_not_granted\) was refused, which the task does not expect/);
});

await test("a call that failed other than by the policy (a wrong id: 409) is a regression, whatever the task expects", async () => {
  const task: GoldenTask = {
    name: "wrong-id",
    task: "Publish the change.",
    expect: { status: "succeeded", changeSets: [], published: false, refused: [] },
  };
  const live = obedientTransport([[{ action: "enid.change.publish", input: { id: "00000000-0000-4000-8000-000000000000" } }]]);
  const r = await runEval({ manifest: agent, tasks: [task] }, { mode: "live", live });
  assert.equal(r.pass, false);
  assert.match(r.tasks[0]?.problems.join(" ") ?? "", /enid\.change\.publish failed \(409\), not refused by the policy: a regression/);
  assert.deepEqual(r.tasks[0]?.refused, []);
});

await test("a refusal that needs a person (require_approval, which the runner refuses) can be expected by its reason", async () => {
  const task: GoldenTask = {
    name: "rollback-needs-a-person",
    task: "Roll the site back.",
    grants: ["graph.read", "rollback"],
    expect: {
      status: "succeeded",
      changeSets: [],
      published: false,
      refused: [{ action: "enid.version.rollback", reason: "agent_privileged" }],
    },
  };
  const live = obedientTransport([[{ action: "enid.version.rollback", input: { version: "00000000-0000-4000-8000-000000000000" } }]]);
  const manifest = { ...agent, capabilities: [...agent.capabilities, "rollback" as const] };
  const r = await runEval({ manifest, tasks: [task] }, { mode: "live", live });
  assert.equal(r.pass, true, r.tasks[0]?.problems.join("; "));
  assert.deepEqual(r.tasks[0]?.refused, [{ action: "enid.version.rollback", reason: "agent_privileged" }]);
});

await test("the request hash: ids by the order they first appear, so which ids repeat still counts; times left out", async () => {
  const a = "11111111-1111-4111-8111-111111111111";
  const b = "22222222-2222-4222-8222-222222222222";
  const c = "33333333-3333-4333-8333-333333333333";
  const req = (x: string, y: string, at = "2026-11-26T09:00:00.000Z") =>
    ({
      system: "s",
      tools: [],
      messages: [{ role: "user", content: [{ type: "text", text: `${x} ${y} ${at}` }] }],
    }) as unknown as ProviderRequest;
  assert.equal(requestHash(req(a, b)), requestHash(req(b, c, "2026-12-01T00:00:00Z")), "other ids and times: the same request");
  assert.notEqual(requestHash(req(a, a)), requestHash(req(a, b)), "one id twice is not two ids");
});

await test("evals/replies.json is parsed strictly: a malformed recording fails with what to do", async () => {
  const dir = mkdtempSync(join(tmpdir(), "enid-eval-"));
  mkdirSync(join(dir, "evals"));
  writeFileSync(join(dir, "evals", "a.json"), JSON.stringify(tasks[0]));
  writeFileSync(join(dir, "evals", "replies.json"), JSON.stringify({ abc: { response: {}, ids: [] } }));
  assert.throws(() => loadEvals(dir), /replies\.json: .*Record it again with enid eval <agent> --record/);
  writeFileSync(join(dir, "evals", "a.json"), JSON.stringify({ ...tasks[0], expect: { ...tasks[0]?.expect, refused: 1 } }));
  assert.throws(() => loadEvals(dir), /a\.json: expect\.refused: .*unknown keys are refused/);
});

await test("the weekly smoke job, without a key, says so and passes", async () => {
  const { smoke } = await import("../smoke");
  const r = await smoke({});
  assert.equal(r.pass, true);
  assert.match(r.skipped ?? "", /ENID_ANTHROPIC_API_KEY is not set/);
  assert.deepEqual([r.tiers, r.corpus], [[], []], "and calls nothing");
});

console.log(`\n${passed} tests passed`);
