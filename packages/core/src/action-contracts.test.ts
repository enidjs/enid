/**
 * Action contracts, generated contract tests, and telemetry arithmetic (BUILD_PLAN M3-11).
 * Run: tsx src/action-contracts.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  actionContractProblems,
  bucketOf,
  contractCases,
  contractProblems,
  hourOf,
  objectiveProblems,
  p95Of,
  summarize,
  type ActionMetric,
} from "./action-contracts";
import type { ActionDef } from "./contracts";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

type AnyAction = ActionDef<any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const refer: AnyAction = {
  id: "leads.refer",
  description: "Refer a lead",
  input: z.object({ name: z.string(), age: z.number().optional(), vip: z.boolean() }).strict(),
  output: z.object({ id: z.string() }).strict(),
  requires: "data.write",
  expose: "linked",
  dataClasses: ["business"],
  objectives: { p95Ms: 300, errorRate: 0.01 },
  monitor: { input: { name: "Ada", vip: false } },
  run: () => ({ id: "x" }),
};

test("maintenance settings are { agent: none | propose | data }, and nothing else", () => {
  for (const agent of ["none", "propose", "data"] as const)
    assert.deepEqual(actionContractProblems({ ...refer, maintenance: { agent } }), [], agent);
  assert.match(
    actionContractProblems({ ...refer, maintenance: { agent: "publish" } as never }).join(" "),
    /maintenance is \{ agent: "none" \| "propose" \| "data" \}/,
  );
  assert.equal(actionContractProblems({ ...refer, maintenance: { agent: "data", extra: 1 } as never }).length, 1, "strict");
  assert.equal(actionContractProblems({ ...refer, maintenance: null as never }).length, 1);
});

test("an exposed action needs an output schema and objectives; a private one does not", () => {
  assert.deepEqual(actionContractProblems(refer), []);
  const bare = { ...refer, output: undefined, objectives: undefined };
  assert.match(actionContractProblems(bare).join(" "), /exposed \(linked\), so it needs an output schema.*needs service objectives/);
  assert.deepEqual(actionContractProblems({ ...bare, expose: "private" }), []);
  // A connection is limited by class of data, so an action open to connected sites names its own.
  for (const dataClasses of [undefined, []])
    assert.match(actionContractProblems({ ...refer, dataClasses }).join(" "), /must say what data it handles: add dataClasses/);
  // What a capability opens about people is personal, whatever else the action says it handles.
  for (const requires of ["leads.read", "records.own.read", "records.own.write"] as const) {
    for (const dataClasses of [["business"], ["public", "business"]] as const)
      assert.match(
        actionContractProblems({ ...refer, requires, dataClasses: [...dataClasses] }).join(" "),
        new RegExp(`requires "${requires}".*add "personal" to its dataClasses`),
      );
    assert.deepEqual(actionContractProblems({ ...refer, requires, dataClasses: ["business", "personal"] }), []);
    assert.deepEqual(actionContractProblems({ ...refer, requires, expose: "private", dataClasses: undefined }), []);
  }
  for (const requires of ["graph.read", "data.read", "analytics.read"] as const)
    assert.deepEqual(actionContractProblems({ ...refer, requires }), [], requires);
  assert.deepEqual(actionContractProblems({ ...refer, expose: "identified", dataClasses: undefined }), []);
  assert.deepEqual(actionContractProblems({ ...bare, expose: undefined }), [], "private by default");
  const bad = actionContractProblems({ ...refer, objectives: { p95Ms: 0.5, errorRate: 2 }, monitor: { input: { name: 1 } } });
  assert.match(bad.join(" "), /p95Ms is a whole number.*errorRate is a share from 0 to 1.*monitor\.input does not pass/);
});

test("contract tests from the input schema: refusals for every field, and the monitor input accepted", () => {
  const names = contractCases(refer).map((c) => `${c.accept ? "+" : "-"} ${c.name}`);
  assert.deepEqual(names, [
    "- an input that is not an object is refused",
    "- a list is refused",
    "+ the monitor input is accepted",
    "- an unknown key is refused",
    "- a missing name is refused",
    "- name of the wrong type is refused",
    "- age of the wrong type is refused",
    "- a missing vip is refused",
    "- vip of the wrong type is refused",
  ]);
  assert.deepEqual(contractProblems(refer), []);
  const loose = { ...refer, input: z.object({ name: z.string(), age: z.number().optional(), vip: z.boolean() }) };
  assert.match(contractProblems(loose).join(" "), /an unknown key is refused, but the input schema accepts it\. Make the schema strict/);
  const coercing = { ...refer, input: z.object({ name: z.coerce.string(), age: z.number().optional(), vip: z.boolean() }).strict() };
  assert.match(contractProblems(coercing).join(" "), /name of the wrong type is refused, but the input schema accepts it/);
});

test("latency buckets, p95, and objectives from hourly rows", () => {
  assert.deepEqual([bucketOf(0), bucketOf(10), bucketOf(11), bucketOf(30_000), bucketOf(30_001)], [0, 0, 1, 10, 11]);
  assert.equal(hourOf(new Date("2026-11-24T09:41:13.120Z")), "2026-11-24T09:00:00.000Z");
  assert.equal(p95Of([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), null);
  assert.equal(p95Of([95, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 10);
  assert.equal(p95Of([90, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0]), 250);
  assert.equal(p95Of([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3]), Infinity);
  const row = (hour: string, calls: number, errors: number, buckets: number[]): ActionMetric => ({
    action: "leads.refer",
    hour,
    calls,
    errors,
    buckets,
    totalMs: 0,
    costUsd: 0.01,
  });
  const pad = (b: number[]) => [...b, ...Array<number>(12 - b.length).fill(0)];
  const [s] = summarize([
    row("2026-11-24T08:00:00.000Z", 10, 0, pad([10])),
    row("2026-11-24T09:00:00.000Z", 30, 2, pad([20, 0, 0, 0, 0, 10])),
  ]);
  assert.deepEqual(s, { action: "leads.refer", calls: 40, errors: 2, errorRate: 0.05, p95Ms: 500, costUsd: 0.02 });
  assert.match(
    objectiveProblems(refer, s).join(" "),
    /p95 latency is over 500 ms, above its objective of 300 ms.*5\.0% of 40 calls failed, above its objective of 1\.0%/,
  );
  assert.deepEqual(objectiveProblems(refer, { ...(s as NonNullable<typeof s>), calls: 5 }), [], "too few calls to judge");
});

console.log(`\n${passed} tests passed`);
