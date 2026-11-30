/**
 * The Site Manager's 30 golden edit tasks (BUILD_PLAN M4-3; design E13; acceptance A4.1),
 * replayed: each task runs as a dry run of the installed Site Manager through the real app, with
 * the task's recorded reply as the model's answer. A task passes when its one proposal changes
 * exactly the expected node and field, the value has the expected shape, it has no warning, and
 * model review agrees. 24 or more must pass.
 *
 * The recorded replies are hand-written stand-ins until the owner's live measurement (agents.md,
 * "The Site Manager's golden tasks"): this test checks the pipeline end to end, not a model.
 * Run: tsx test/site-manager-golden.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeTransport, textReply, type ProviderRequest } from "@enidjs/agents";
import { devStore } from "@enidjs/server";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";

interface Golden {
  name: string;
  task: string;
  expect: { node: string; path: string[]; shape: string };
  reply: { intent: string; ops: { op: string; nodeId: string; path?: string[]; value?: unknown }[] };
}
const { tasks } = JSON.parse(readFileSync(new URL("../../agents/builtin/evals/site-manager.json", import.meta.url), "utf8")) as {
  tasks: Golden[];
};
assert.equal(tasks.length, 30, "30 golden tasks");

const P = "golden";
const ORIGIN = "http://localhost:3000";
const TOKEN = "g".repeat(43);
const store = await devStore();
await store.setBudgetLimit(P, { scope: "project", period: "day", limitUsd: 50 }, "owner");
await store.setBudgetLimit(P, { scope: "project", period: "month", limitUsd: 500 }, "owner");
const g = starterGraph({ demo: true }) as unknown as Record<string, unknown>;
g["agent:site"] = { type: "agent", data: { agent: "enid.site-manager@1.0.0", grants: ["graph.read", "pages.write"], autonomy: "L1" } };

// The recorded reply for the task the request carries; then "done". Model review agrees.
const models = fakeTransport((req: ProviderRequest) => {
  if (JSON.stringify(req.system ?? "").includes("You check one proposed change")) return textReply('{"verdict":"agrees"}', 100, 5);
  const messages = JSON.stringify(req.messages ?? "");
  const t = tasks.find((x) => messages.includes(JSON.stringify(x.task).slice(1, -1)));
  if (!t) return textReply("I do not know this task.");
  if (messages.includes("tool_result")) return textReply("Done.");
  return {
    text: "",
    toolUses: [{ id: "t1", name: "enid__change__propose", input: t.reply }],
    stop: "tool_use",
    usage: { inputTokens: 300, outputTokens: 60 },
    raw: [{ type: "tool_use", id: "t1", name: "enid__change__propose", input: t.reply }],
  };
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
const call = (method: "GET" | "POST", path: string[], body?: unknown) =>
  (method === "GET" ? app.GET : app.POST)(
    new Request(`${ORIGIN}/_enid/${path.join("/")}`, {
      method,
      headers: {
        cookie: `enid_dev_user=owner; __Host-enid-csrf=${TOKEN}`,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "x-enid-csrf": TOKEN,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ path }) },
  );

const failures: string[] = [];
for (const t of tasks) {
  const asked = await call("POST", ["api", "site-manager", "ask"], { task: t.task, dryRun: true });
  const { runId } = (await asked.json()) as { runId: string };
  for (let i = 0; i < 4; i++) {
    now += 60_000;
    await app.tick();
  }
  const r = (await (await call("GET", ["api", "runs", runId])).json()) as {
    proposals: { ops: { op: string; nodeId: string; path?: string[]; value?: unknown }[]; findings: { level: string; code: string }[] }[];
  };
  const p = r.proposals[0];
  const op = p?.ops[0];
  const why =
    r.proposals.length !== 1
      ? `${r.proposals.length} proposals`
      : p?.ops.length !== 1 ||
          op?.op !== "setField" ||
          op.nodeId !== t.expect.node ||
          JSON.stringify(op.path) !== JSON.stringify(t.expect.path)
        ? "not the expected node and field"
        : !new RegExp(t.expect.shape).test(String(op.value))
          ? "the value's shape"
          : p.findings.some((f) => f.level !== "info")
            ? `findings: ${p.findings.map((f) => f.code).join(", ")}`
            : null;
  if (why) failures.push(`${t.name}: ${why}`);
}
const passedCount = tasks.length - failures.length;
console.log(
  `ok  A4.1 (replayed): ${passedCount} of ${tasks.length} golden tasks pass every check${failures.length ? `; failing: ${failures.join("; ")}` : ""}`,
);
assert.ok(passedCount >= 24, `at least 24 of 30 must pass: ${failures.join("; ")}`);
// Model review runs for every task whose change adds text a page shows: a value equal to the one
// already there adds none, and has nothing to review.
const valueAt = (node: string, path: string[]) =>
  path.reduce<unknown>(
    (v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined),
    (g[node] as { data?: unknown } | undefined)?.data,
  );
const changing = tasks.filter((t) => valueAt(t.expect.node, t.expect.path) !== t.reply.ops[0]?.value).length;
const reviews = models.requests.filter((r) => JSON.stringify(r.system ?? "").includes("You check one proposed change")).length;
assert.equal(reviews, changing, `model review ran once for each of the ${changing} tasks that change their value`);
assert.equal(
  [...store.sets.values()].filter((cs) => cs.projectId === P && cs.actor.id === "enid.site-manager").length,
  0,
  "dry runs left no change set",
);
console.log("\n1 tests passed");
