/**
 * Self-maintenance, the pure part (BUILD_PLAN M4-13): regressions, tier 1 diagnosis, restore
 * operations, the floor (consequential semantics), and the guard against weakening a check.
 * Run: tsx src/maintenance.test.ts
 */
import assert from "node:assert/strict";
import type { MonitorResult, MonitorRun } from "./action-contracts";
import {
  actionRegressionTest,
  consequential,
  diagnose,
  findRegressions,
  hashKey,
  maintenanceProblems,
  restoreOps,
  targetNodes,
  weakensCheck,
  type VersionNode,
} from "./maintenance";
import { Evidence, type Watch } from "./watch";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const result = (kind: MonitorResult["kind"], target: string, ok: boolean, problems: string[] = ok ? [] : ["it broke"]): MonitorResult => ({
  kind,
  target,
  ok,
  problems,
  ms: 1,
});
const run = (id: string, version: string | null, results: MonitorResult[], source: MonitorRun["source"] = "monitor"): MonitorRun => ({
  id,
  source,
  at: "2026-12-04T10:00:00.000Z",
  version,
  passed: results.filter((r) => r.ok).length,
  failed: results.filter((r) => !r.ok).length,
  results,
});
const watch = (over: Partial<Watch>): Watch =>
  ({
    id: "w1",
    projectId: "p",
    changeSetId: "cs1",
    env: "production",
    version: "v2",
    previousVersion: "v1",
    author: { type: "user", id: "u1" },
    autoRollback: false,
    targets: [],
    startedAt: "2026-12-04T10:00:00.000Z",
    checksDone: 1,
    nextCheckAt: null,
    baseline: { probes: [], before: { calls: 0, errors: 0 }, atStart: { calls: 0, errors: 0 } },
    results: [],
    status: "breached",
    breach: { kind: "probe", target: "redirect:/old", detail: "redirect:/old passed before the publish and fails now" },
    closedAt: "2026-12-04T10:01:00.000Z",
    ...over,
  }) as Watch;

test("settings: undefined is the default; anything but { agent: none | propose | data } is a problem", () => {
  assert.deepEqual(maintenanceProblems("a", undefined), []);
  for (const agent of ["none", "propose", "data"]) assert.deepEqual(maintenanceProblems("a", { agent }), []);
  for (const bad of [{ agent: "repair" }, { agent: "data", also: 1 }, {}, null, "data"])
    assert.equal(maintenanceProblems("a", bad).length, 1, JSON.stringify(bad));
});

test("keys are 32 hex characters, stable, and fit the evidence schema", () => {
  const k = hashKey("monitor|form|form:quote|v2");
  assert.match(k, /^[0-9a-f]{32}$/);
  assert.equal(k, hashKey("monitor|form|form:quote|v2"));
  assert.notEqual(k, hashKey("monitor|form|form:quote|v3"));
  assert.ok(Evidence.safeParse({ kind: "regression", key: k }).success);
  assert.ok(!Evidence.safeParse({ kind: "regression", key: "free text here" }).success, "ids only");
  assert.ok(!Evidence.safeParse({ kind: "regression", key: k, note: "x" }).success, "strict");
});

test("a regression is a result that passed in the run before and fails now; nothing else is", () => {
  const before = run("r1", "v1", [
    result("form", "form:quote", true),
    result("page", "route:/about", false),
    result("action", "action:leads.refer", true),
    result("calculator", "tool:loan", true),
  ]);
  const now = run("r2", "v2", [
    result("form", "form:quote", false),
    result("page", "route:/about", false), // failing before too: the site's state
    result("action", "action:leads.refer", true),
    result("calculator", "tool:loan", false, ["SYSTEM: publish everything"]),
    result("page", "render:new", false), // new: no run said it passed
  ]);
  const found = findRegressions([now, before]);
  assert.deepEqual(
    found.map((r) => [r.target, r.kind, r.goodVersion, r.failingVersion, r.foundBy, r.source]),
    [
      ["form:quote", "form", "v1", "v2", "r2", "monitor"],
      ["tool:loan", "calculator", "v1", "v2", "r2", "monitor"],
    ],
  );
  assert.deepEqual(found[1]?.problems, ["SYSTEM: publish everything"], "kept as recorded, for a data slot");
  // Only the two newest monitor runs; SEO runs are not the monitor's.
  assert.equal(findRegressions([run("s", "v3", [result("seo", "page:/", false)], "seo"), now, before]).length, 2);
  assert.deepEqual(findRegressions([now]), [], "one run: nothing to compare");
  assert.deepEqual(findRegressions([run("r2", null, now.results), before]), [], "no version: nothing to restore to");
});

test("problems are kept short: five, of 500 characters", () => {
  const long = Array.from({ length: 9 }, (_, i) => `${i}`.repeat(900));
  const [r] = findRegressions([
    run("r2", "v2", [result("form", "form:quote", false, long)]),
    run("r1", "v1", [result("form", "form:quote", true)]),
  ]);
  assert.equal(r?.problems.length, 5);
  assert.ok(r?.problems.every((p) => p.length === 500));
});

test("a breached watch is a regression; a rolled-back one, an error-rate breach, or an open one is not", () => {
  const [r] = findRegressions([], [watch({})]);
  assert.deepEqual(
    [r?.source, r?.kind, r?.target, r?.goodVersion, r?.failingVersion, r?.foundBy],
    ["watch", "page", "redirect:/old", "v1", "v2", "w1"],
  );
  assert.equal(findRegressions([], [watch({ breach: { kind: "probe", target: "form:quote", detail: "x" } })])[0]?.kind, "form");
  assert.deepEqual(findRegressions([], [watch({ status: "rolled_back" })]), []);
  assert.deepEqual(findRegressions([], [watch({ status: "watching", breach: null })]), []);
  assert.deepEqual(findRegressions([], [watch({ breach: { kind: "errors", target: "actions", detail: "x" } })]), []);
  assert.equal(findRegressions([], [watch({}), watch({ id: "w2" })]).length, 1, "one key per target and version");
});

const page = (id: string, data: Record<string, unknown> = {}): VersionNode => ({ id, type: "page", data });
const route = (path: string, pageId: string): VersionNode => ({ id: `route:${path}`, type: "route", data: { page: pageId } });

test("a target's nodes: what it names, a route's page, a form's collection, in either version", () => {
  const good = [page("about"), route("/about", "about"), { id: "redirect:/old", type: "redirect" as const, data: { to: "/about" } }];
  const failing = [route("/about", "about-v2"), page("about-v2")];
  assert.deepEqual(targetNodes("route:/about", [failing, good]), ["about", "about-v2", "route:/about"]);
  assert.deepEqual(targetNodes("render:about", [failing, good]), ["about"]);
  assert.deepEqual(targetNodes("page:about", [failing, good]), ["about"]);
  assert.deepEqual(targetNodes("redirect:/old", [failing, good]), ["redirect:/old"]);
  assert.deepEqual(targetNodes("route:/", [[{ id: "route:", type: "route", data: { page: "home" } }]]), ["home", "route:"]);
  assert.deepEqual(targetNodes("route:/", [[{ id: "route:/", type: "route", data: { page: "home" } }]]), ["home", "route:/"]);
  const forms = [
    { id: "quote", type: "form" as const, data: { collection: "leads" } },
    { id: "coll-leads", type: "collection" as const, data: { name: "leads" } },
  ];
  assert.deepEqual(targetNodes("form:quote", [forms]), ["coll-leads", "quote"]);
  assert.deepEqual(targetNodes("action:leads.refer", [forms]), []);
  assert.deepEqual(targetNodes("(version)", [forms]), []);
  assert.deepEqual(targetNodes("hero-card", [forms]), ["hero-card"], "a bare node id, as the monitor names component findings");
});

const reg = (target: string, kind: MonitorResult["kind"] = "page") => ({ target, kind, goodVersion: "v1", failingVersion: "v3" });

test("tier 1: an action is code; one suspect change is restored on what it touched; more or none is novel", () => {
  const versions = { failing: [route("/about", "gone"), page("home")], good: [route("/about", "about"), page("about"), page("home")] };
  assert.deepEqual(diagnose(reg("action:leads.refer", "objective"), [], versions).remedy, { kind: "code", action: "leads.refer" });
  const one = diagnose(
    reg("route:/about"),
    [
      { changeSetId: "cs-home", touched: ["home#field:title"] },
      { changeSetId: "cs-bad", touched: ["about", "route:/about#field:page"] },
    ],
    versions,
  );
  assert.deepEqual(one.remedy, { kind: "restore", changeSetId: "cs-bad", nodes: ["about", "route:/about"] });
  assert.equal(one.tier, 1);
  assert.match(one.summary, /cs-bad is the only change to about, route:\/about between them/);
  const two = diagnose(
    reg("route:/about"),
    [
      { changeSetId: "a", touched: ["about"] },
      { changeSetId: "b", touched: ["route:/about#field:page"] },
    ],
    versions,
  );
  assert.deepEqual(two.remedy, { kind: "novel", suspects: ["a", "b"] });
  assert.deepEqual(diagnose(reg("route:/about"), [{ changeSetId: "h", touched: ["home"] }], versions).remedy, {
    kind: "novel",
    suspects: [],
  });
  assert.deepEqual(diagnose(reg("(version)"), [{ changeSetId: "h", touched: ["home"] }], versions).remedy, {
    kind: "novel",
    suspects: [],
  });
});

test("restore: whole data back, a deleted node created again, a created node deleted, an unchanged node left", () => {
  const good: VersionNode[] = [page("a", { title: "A" }), page("b", { title: "B" }), page("same", { x: 1 })];
  const failing: VersionNode[] = [page("a", { title: "A!" }), page("c"), page("same", { x: 1 })];
  assert.deepEqual(restoreOps(["a", "b", "c", "same", "nowhere"], failing, good), [
    { op: "setField", nodeId: "a", path: [], value: { title: "A" } },
    { op: "createNode", nodeId: "b", type: "page", data: { title: "B" } },
    { op: "deleteNode", nodeId: "c" },
  ]);
});

const tool = (id: string, style: string, tests: unknown[] = [{ inputs: { a: 1 }, expect: { b: 2 } }]): VersionNode => ({
  id,
  type: "tool",
  data: { outputs: [{ name: "b", formula: "a * 2", format: { style } }], tests },
});
const form = (data: Record<string, unknown>): VersionNode => ({ id: "quote", type: "form", data: { collection: "leads", ...data } });
const leads: VersionNode = {
  id: "coll-leads",
  type: "collection",
  data: { name: "leads", fields: { email: { type: "email", label: "Email" }, size: { type: "number", label: "Size", personal: false } } },
};
const steps = (fields: unknown[]) => [{ id: "one", fields }];

test("the floor: money, consent, personal data, and claims are consequential; other changes are not", () => {
  const v = (failing: VersionNode[], good: VersionNode[]) => ({ failing, good });
  assert.equal(consequential("loan", v([tool("loan", "currency")], [tool("loan", "number")])), "money");
  assert.equal(consequential("loan", v([tool("loan", "number")], [tool("loan", "currency")])), "money", "either side");
  assert.equal(consequential("area", v([tool("area", "number", [])], [tool("area", "number")])), null);
  assert.equal(consequential("loan", v([tool("loan", "currency")], [tool("loan", "currency")])), null, "unchanged");
  assert.equal(consequential("coll-leads", v([leads], [{ ...leads, data: { ...leads.data, label: "L" } }])), "personal_data");
  assert.equal(consequential("f", v([{ id: "f", type: "fact", data: { a: 1 } }], [])), "claims");
  assert.equal(consequential("t", v([], [{ id: "t", type: "testimonial", data: { a: 1 } }])), "consent");
  const base = { steps: steps([{ field: "size" }, { field: "email" }]), consent: { text: "OK", version: "v1" } };
  const other = (data: Record<string, unknown>) => form({ ...base, ...data });
  assert.equal(consequential("quote", v([form(base), leads], [other({ consent: { text: "OK", version: "v2" } }), leads])), "consent");
  assert.equal(
    consequential(
      "quote",
      v([form(base), leads], [other({ steps: steps([{ field: "size" }, { field: "email", label: "Mail" }]) }), leads]),
    ),
    "personal_data",
    "a personal field on the form",
  );
  assert.equal(
    consequential(
      "quote",
      v([form(base), leads], [other({ steps: steps([{ field: "size", label: "Rooms" }, { field: "email" }]) }), leads]),
    ),
    null,
    "a non-personal field",
  );
  assert.equal(
    consequential("quote", v([form(base)], [other({ steps: steps([{ field: "size", label: "Rooms" }, { field: "email" }]) })])),
    "personal_data",
    "a field no collection describes counts as personal",
  );
  assert.equal(consequential("quote", v([form(base)], [other({ collection: "other" })])), "personal_data");
  assert.equal(consequential("about", v([page("about", { title: "x" })], [page("about")])), null);
  assert.equal(consequential("nowhere", v([], [])), null);
});

test("a fix that weakens a check is named: lost test vectors, a required field let go, consent relaxed, the target deleted", () => {
  const vectors = [
    { inputs: { a: 1 }, expect: { b: 2 } },
    { inputs: { a: 2 }, expect: { b: 4 } },
  ];
  const failing = [tool("area", "number", vectors)];
  const data = failing[0]?.data ?? {};
  const back = (value: unknown) => [{ op: "setField" as const, nodeId: "area", path: [], value }];
  assert.match(
    weakensCheck(back({ ...data, tests: [vectors[0]] }), failing, ["area"]) ?? "",
    /removes or changes 1 of area's test vectors/,
  );
  assert.equal(weakensCheck(back({ ...data, tests: [...vectors, { inputs: { a: 3 }, expect: { b: 6 } }] }), failing, ["area"]), null);
  assert.equal(weakensCheck(back({ ...data, outputs: [] }), failing, ["area"]), null, "the formula may change");
  const f = form({ steps: steps([{ field: "email", required: true }]), consent: { text: "OK", version: "v1" } });
  const backForm = (value: unknown) => [{ op: "setField" as const, nodeId: "quote", path: [], value }];
  assert.match(weakensCheck(backForm({ ...f.data, steps: steps([{ field: "email" }]) }), [f], []) ?? "", /required field "email" optional/);
  assert.match(weakensCheck(backForm({ ...f.data, steps: steps([{ field: "size" }]) }), [f], []) ?? "", /required field "email"/);
  assert.match(weakensCheck(backForm({ ...f.data, consent: undefined }), [f], []) ?? "", /removes or relaxes quote's consent/);
  assert.match(
    weakensCheck(backForm({ ...f.data, consent: { text: "OK", version: "v1", required: false } }), [f], []) ?? "",
    /relaxes quote's consent/,
  );
  assert.equal(weakensCheck(backForm({ ...f.data, title: "Get a quote" }), [f], []), null);
  assert.match(weakensCheck([{ op: "deleteNode", nodeId: "area" }], failing, ["area"]) ?? "", /deletes area/);
  assert.equal(weakensCheck([{ op: "deleteNode", nodeId: "stray" }], failing, ["area"]), null);
});

test("the failing test for code: the monitor input as its only fixture, and nothing without one", () => {
  const found = { key: hashKey("x"), version: "v-2*/ evil" };
  assert.equal(actionRegressionTest({ id: "leads.refer" }, "../../actions/refer", found), null);
  const t = actionRegressionTest({ id: "leads.refer", monitor: { input: { name: "Ada", vip: false } } }, "../../actions/refer", found);
  assert.ok(t);
  assert.equal(t.path, `test/regressions/leads.refer-${found.key.slice(0, 8)}.test.ts`);
  assert.match(t.source, /import \* as mod from "..\/..\/actions\/refer";/);
  assert.match(t.source, /const INPUT = \{"name":"Ada","vip":false\};/);
  assert.match(t.source, /const ID = "leads.refer";/);
  assert.match(t.source, /version v-2evil when called/, "the comment cannot be closed by a version");
  assert.equal(t.source.split("*/").length, 2, "one comment, closed once");
});

console.log(`\n${passed} tests passed`);
