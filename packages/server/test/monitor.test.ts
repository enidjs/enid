/**
 * The API Monitor and the SEO scanner (BUILD_PLAN M3-11; acceptance A3.2): a sound site shows no
 * failure, and at least 19 of 20 failures seeded into forms, calculators, pages, and actions are
 * found, each with what to fix. Telemetry adds up per action; operators read and run it.
 * Run: tsx test/monitor.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineComponent, type ActionDef, type JsonObject, type MonitorResult, type Operation } from "@enidjs/core";
import {
  PolicyDeniedError,
  actionRunner,
  apiMonitor,
  ephemeralKeys,
  formService,
  memoryIdempotencyStore,
  memoryLimiter,
  monitorService,
  regressionProbe,
  sealedDrafts,
  seoScanner,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const registry = createRegistry([
  defineComponent({
    id: "core.box",
    version: 1,
    props: z.object({ label: z.string().optional(), year: z.number().optional(), explode: z.boolean().optional() }).strict(),
    slots: ["content"],
    render: () => null,
  }),
  defineComponent({ id: "core.link", version: 1, props: z.object({ href: z.string(), label: z.string() }).strict(), render: () => null }),
  defineComponent({ id: "core.image", version: 1, props: z.object({ src: z.string(), alt: z.string() }).strict(), render: () => null }),
  defineComponent({ id: "calculator", version: 1, props: z.object({ tool: z.string() }).strict(), render: () => null }),
]);
const inst = (id: string, component: string, props: JsonObject = {}) => ({ id, component, props });
const page = (title: string, description: string, main: unknown[]) =>
  ({ title, seo: { title, description }, slots: { main } }) as unknown as JsonObject;

const leads = {
  name: "leads",
  fields: {
    service: {
      type: "enum",
      label: "Service",
      options: [
        { value: "plumbing", label: "Plumbing" },
        { value: "other", label: "Other" },
      ],
    },
    budget: { type: "number", label: "Budget", min: 0, personal: false },
    email: { type: "email", label: "Email", personal: false },
  },
};
const quote = {
  title: "Get a quote",
  collection: "leads",
  steps: [
    { id: "service", fields: [{ field: "service", required: true }], next: [{ goto: "budget" }] },
    { id: "budget", fields: [{ field: "budget", required: true }], next: [{ goto: "contact" }] },
    { id: "contact", fields: [{ field: "email", required: true }] },
  ],
  consent: { text: "You may contact me about my request.", version: "2026-11" },
  successMessage: "Thanks!",
};
const tool = (formula: string, expect: number) => ({
  inputs: {
    price: { type: "number", label: "Price", min: 0 },
    qty: { type: "number", label: "Quantity", min: 1, integer: true, default: 1 },
  },
  outputs: [{ name: "total", label: "Total", formula, format: { style: "currency", currency: "USD" } }],
  tests: [{ inputs: { price: 9.99, qty: 3 }, expect: { total: expect } }],
});
const DESC = (what: string) => `Everything about ${what}: what we do, what it costs, and how to reach us today.`;

const SOUND: Operation[] = [
  {
    op: "createNode",
    nodeId: "home",
    type: "page",
    data: page("Plumbing in Austin", DESC("our plumbing"), [
      inst("l1", "core.link@1", { href: "/about", label: "About" }),
      inst("c1", "calculator@1", { tool: "tool:total" }),
    ]),
  },
  {
    op: "createNode",
    nodeId: "about",
    type: "page",
    data: page("About our plumbers", DESC("the team"), [inst("i1", "core.image@1", { src: "/media/team.jpg", alt: "The team" })]),
  },
  { op: "createNode", nodeId: "route:/", type: "route", data: { page: "home" } },
  { op: "createNode", nodeId: "route:/about", type: "route", data: { page: "about" } },
  { op: "createNode", nodeId: "collection:leads", type: "collection", data: leads },
  { op: "createNode", nodeId: "form:quote", type: "form", data: quote },
  { op: "createNode", nodeId: "tool:total", type: "tool", data: tool("price * qty", 29.97) },
] as Operation[];

type AnyAction = ActionDef<any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const hours: AnyAction = {
  id: "site.hours",
  description: "Opening hours",
  input: z.object({}).strict(),
  output: z.object({ open: z.string() }).strict(),
  requires: "graph.read",
  expose: "anonymous",
  objectives: { p95Ms: 200, errorRate: 0.05 },
  monitor: { input: {} },
  run: () => ({ open: "9-5" }),
};

async function site(ops: Operation[], options: { keys?: boolean; actions?: AnyAction[] } = {}) {
  const store = new MemoryStore();
  const v0 = store.bootstrap(P);
  store.sets.set("cs", { id: "cs" } as never);
  const v1 = await store.commit(P, v0, "cs", ops); // straight into the store: no validation, as a seeded failure would arrive
  store.envs.set(`${P}:production`, v1);
  const keys = await ephemeralKeys();
  const forms = formService({
    storage: store,
    records: store,
    drafts: sealedDrafts(store, keys),
    control: store,
    limiter: memoryLimiter({ limit: 1000 }),
    ...(options.keys === false ? {} : { keys }),
  });
  const pages = async (_version: string, nodes: readonly { id: string; type: string; data: JsonObject }[]): Promise<MonitorResult[]> =>
    nodes
      .filter((n) => n.type === "page")
      .map((n) => {
        const explodes = JSON.stringify(n.data).includes('"explode":true');
        return {
          kind: "page" as const,
          target: `render:${n.id}`,
          ok: !explodes,
          problems: explodes ? [`Page "${n.id}" threw while rendering.`] : [],
          ms: 1,
        };
      });
  const monitor = apiMonitor({
    projectId: P,
    storage: store,
    registry,
    forms,
    actions: options.actions ?? [hours],
    metrics: store,
    pages,
    runs: store,
  });
  const seo = seoScanner({ projectId: P, storage: store, runs: store });
  const probe = regressionProbe({ projectId: P, storage: store, registry, forms, pages });
  return { store, monitor, seo, probe, version: v1 };
}

await test("a sound site: every check passes, in the monitor and the SEO scanner", async () => {
  const s = await site(SOUND);
  const run = await s.monitor.run();
  assert.deepEqual(
    run.results.filter((r) => !r.ok),
    [],
  );
  assert.ok(run.passed >= 10, `checked ${run.passed}`);
  assert.deepEqual([...new Set(run.results.map((r) => r.kind))].sort(), ["action", "calculator", "contract", "form", "objective", "page"]);
  const seo = await s.seo.run();
  assert.deepEqual(
    seo.results.filter((r) => !r.ok),
    [],
  );
  assert.equal((await s.store.listMonitorRuns(P, 5)).length, 2, "both runs are recorded");
});

await test("A3.2: at least 19 of 20 seeded failures in forms, calculators, pages, and actions are found", async () => {
  const seeded: Operation[] = [
    ...SOUND,
    // Forms (5)
    { op: "createNode", nodeId: "form:orphan", type: "form", data: { ...quote, collection: "ghosts" } },
    {
      op: "createNode",
      nodeId: "collection:sizes",
      type: "collection",
      data: { name: "sizes", fields: { size: { type: "number", label: "Size", min: 10, max: 5 } } },
    },
    {
      op: "createNode",
      nodeId: "form:impossible",
      type: "form",
      data: {
        title: "Size",
        collection: "sizes",
        steps: [{ id: "size", fields: [{ field: "size", required: true }] }],
        successMessage: "Thanks",
      },
    },
    {
      op: "createNode",
      nodeId: "form:loop",
      type: "form",
      data: {
        ...quote,
        steps: [
          { id: "a", fields: [{ field: "service" }], next: [{ goto: "b" }] },
          { id: "b", fields: [{ field: "budget" }], next: [{ goto: "a" }] },
        ],
      },
    },
    {
      op: "createNode",
      nodeId: "form:nowhere",
      type: "form",
      data: { ...quote, steps: [{ id: "a", fields: [{ field: "service" }], next: [{ goto: "missing" }] }] },
    },
    {
      op: "createNode",
      nodeId: "collection:contacts",
      type: "collection",
      data: { name: "contacts", fields: { email: { type: "email", label: "Email" } } },
    },
    {
      op: "createNode",
      nodeId: "form:contact",
      type: "form",
      data: {
        title: "Contact",
        collection: "contacts",
        steps: [{ id: "contact", fields: [{ field: "email", required: true }] }],
        successMessage: "Thanks",
      },
    },
    // Calculators (5)
    { op: "createNode", nodeId: "tool:wrong", type: "tool", data: tool("price * qty", 30) },
    { op: "createNode", nodeId: "tool:typo", type: "tool", data: tool("price * qtty", 29.97) },
    { op: "createNode", nodeId: "tool:nofn", type: "tool", data: tool("cube(price) * qty", 29.97) },
    { op: "createNode", nodeId: "tool:divide", type: "tool", data: tool("price / (qty - 3)", 1) },
    {
      op: "createNode",
      nodeId: "calc-page",
      type: "page",
      data: page("Price calculator here", DESC("prices"), [inst("c9", "calculator@1", { tool: "tool:gone" })]),
    },
    // Pages (5)
    { op: "createNode", nodeId: "route:/lost", type: "route", data: { page: "nowhere" } },
    { op: "createNode", nodeId: "ghost-page", type: "page", data: page("A ghost component", DESC("ghosts"), [inst("g1", "core.ghost@1")]) },
    {
      op: "createNode",
      nodeId: "bad-props",
      type: "page",
      data: page("Bad props on a box", DESC("boxes"), [inst("b1", "core.box@1", { year: "nineteen" })]),
    },
    {
      op: "createNode",
      nodeId: "explodes",
      type: "page",
      data: page("A page that throws", DESC("errors"), [inst("e1", "core.box@1", { explode: true })]),
    },
    {
      op: "createNode",
      nodeId: "no-version",
      type: "page",
      data: page("A box from a newer host", DESC("versions"), [inst("n1", "core.box@2")]),
    },
  ] as Operation[];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const actions: AnyAction[] = [
    hours,
    { ...hours, id: "site.broken", monitor: { input: {} }, run: () => Promise.reject(new Error("the upstream API changed")) },
    { ...hours, id: "site.shape", run: () => ({ open: 9 }) },
    { ...hours, id: "site.loose", input: z.object({ name: z.string().optional() }), monitor: { input: {} } },
    { ...hours, id: "site.flaky", monitor: undefined },
    { ...hours, id: "site.slow", objectives: { p95Ms: 1, errorRate: 0.05 }, run: async () => (await sleep(40), { open: "9-5" }) },
  ];
  const s = await site(seeded, { keys: false, actions });
  for (let i = 0; i < 30; i++) await s.store.recordActionCall(P, "site.flaky", new Date(), { ms: 20, ok: i % 3 !== 0 });
  const run = await s.monitor.run();
  const failing = new Set(run.results.filter((r) => !r.ok).map((r) => r.target));
  const expected = [
    "form:form:orphan",
    "form:form:impossible",
    "form:form:loop",
    "form:form:nowhere",
    "form:form:contact",
    "tool:tool:wrong",
    "tool:tool:typo",
    "tool:tool:nofn",
    "tool:tool:divide",
    "page:calc-page",
    "route:/lost",
    "page:ghost-page",
    "page:bad-props",
    "render:explodes",
    "page:no-version",
    "action:site.broken",
    "action:site.shape",
    "action:site.loose",
    "action:site.flaky",
    "action:site.slow",
  ];
  const found = expected.filter((t) => failing.has(t));
  const missed = expected.filter((t) => !failing.has(t));
  assert.ok(
    found.length >= 19,
    `found ${found.length} of 20; missed ${missed.join(", ")}\n${JSON.stringify(
      run.results.filter((r) => !r.ok),
      null,
      1,
    ).slice(0, 3000)}`,
  );
  for (const r of run.results.filter((x) => !x.ok))
    for (const p of r.problems) assert.ok(p.length > 20, `${r.target}: "${p}" says what to fix`);
  assert.ok(
    !failing.has("page:home") && !failing.has("form:form:quote") && !failing.has("tool:tool:total") && !failing.has("action:site.hours"),
    "the sound parts still pass",
  );
  const flaky = run.results.find((r) => r.kind === "objective" && r.target === "action:site.flaky");
  assert.match(flaky?.problems[0] ?? "", /33\.3% of 30 calls failed, above its objective of 5\.0%/);
  console.log(`    found ${found.length} of 20${missed.length ? `; missed ${missed.join(", ")}` : ""}`);
});

await test("the SEO scanner: missing or poor titles and descriptions, duplicates, broken internal links, images with no alt", async () => {
  const s = await site([
    ...SOUND.filter((o) => (o as { nodeId: string }).nodeId !== "about"),
    {
      op: "createNode",
      nodeId: "about",
      type: "page",
      data: {
        title: "About",
        slots: {
          main: [
            inst("i1", "core.image@1", { src: "/media/team.jpg", alt: "" }),
            inst("l2", "core.link@1", { href: "/prices", label: "Prices" }),
          ],
        },
      },
    },
    {
      op: "createNode",
      nodeId: "copy",
      type: "page",
      data: page("Plumbing in Austin", DESC("our plumbing"), [inst("x1", "core.box@1", { label: "Copy" })]),
    },
    { op: "createNode", nodeId: "route:/copy", type: "route", data: { page: "copy" } },
  ] as Operation[]);
  const run = await s.seo.run();
  const problems = Object.fromEntries(run.results.map((r) => [r.target, r.problems.join(" | ")]));
  for (const expected of [
    /title is 5 characters/,
    /no description/,
    /links to \/prices, which is not a page/,
    /image \(\/media\/team\.jpg\) with no alt text/,
  ])
    assert.match(problems["page:/about"] ?? "", expected);
  assert.match(problems["page:/"] ?? "", /shares its title "Plumbing in Austin" with \/copy.*shares its description with \/copy/);
  assert.match(problems["page:/copy"] ?? "", /shares its title/);
  assert.equal(run.failed, 3);
});

await test("telemetry: the action runner adds each call to its hourly row; refusals are not failures", async () => {
  const store = new MemoryStore();
  const dir = new Directory();
  const anon = dir.add({ type: "external-agent", id: "anonymous" }, { granted: ["graph.read"] });
  const actions: AnyAction[] = [hours, { ...hours, id: "site.boom", monitor: undefined, run: () => Promise.reject(new Error("x")) }];
  const runner = actionRunner({
    projectId: P,
    actions,
    policy: dir,
    control: store,
    idempotency: memoryIdempotencyStore(),
    audit: async () => undefined,
    metrics: store,
  });
  for (let i = 0; i < 5; i++) await runner.call("site.hours", {}, anon, `key-${i}-000000000000000`);
  await runner.call("site.hours", { extra: 1 }, anon, "key-bad-input-000"); // refused before it ran: not counted
  await assert.rejects(runner.call("site.boom", {}, anon, "key-boom-0000000"));
  const rows = await store.actionMetrics(P, 1);
  assert.deepEqual(
    rows.map((r) => [r.action, r.calls, r.errors, r.buckets.reduce((a, b) => a + b, 0)]),
    [
      ["site.boom", 1, 1, 1],
      ["site.hours", 5, 0, 5],
    ],
  );
  assert.throws(
    () =>
      actionRunner({
        projectId: P,
        actions: [{ ...hours, output: undefined }],
        policy: dir,
        control: store,
        idempotency: memoryIdempotencyStore(),
        audit: async () => undefined,
      }),
    /exposed \(anonymous\), so it needs an output schema/,
  );
});

await test("operators: reading needs analytics.read; running now needs data.write and is audited", async () => {
  const s = await site(SOUND);
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["analytics.read", "data.write"] });
  const viewer = dir.add({ type: "user", id: "viewer" }, { role: "viewer", granted: ["analytics.read"] });
  const service = monitorService({
    monitor: s.monitor,
    seo: s.seo,
    runs: s.store,
    metrics: s.store,
    policy: dir,
    audit: (e) => s.store.appendAudit(e),
  });
  await assert.rejects(service.runNow(P, viewer), (e: unknown) => e instanceof PolicyDeniedError);
  const ran = await service.runNow(P, owner);
  assert.deepEqual(
    ran.runs.map((r) => [r.source, r.failed]),
    [
      ["monitor", 0],
      ["seo", 0],
    ],
  );
  assert.equal((await service.list(P, viewer, { source: "seo" })).runs.length, 1);
  assert.deepEqual((await service.metrics(P, viewer)).actions, []);
  assert.deepEqual(
    s.store.audit.filter((e) => e.action === "monitor.run").map((e) => [e.actor.id, e.decision]),
    [
      ["viewer", "deny"],
      ["owner", "allow"],
    ],
  );
});

await test("M4-13: regressionProbe runs a monitor result's target on one version, as the monitor does", async () => {
  const s = await site(SOUND);
  const good = s.version;
  // A broken version, straight into the store: a calculator whose test now fails, and a page its route still names.
  const bad = await s.store.commit(P, good, "cs", [
    { op: "setField", nodeId: "tool:total", path: ["tests"], value: [{ inputs: { price: 9.99, qty: 3 }, expect: { total: 30 } }] },
    { op: "deleteNode", nodeId: "about" },
  ] as Operation[]);
  s.store.envs.set(`${P}:production`, bad);
  const run = await s.monitor.run();
  const failing = [...new Set(run.results.filter((r) => !r.ok).map((r) => r.target))].sort();
  assert.ok(failing.includes("tool:tool:total") && failing.includes("route:/about"), failing.join(", "));
  // Every target the monitor checked (but an action's, which is code) gives the same verdict, on the version it ran on.
  for (const target of new Set(run.results.map((r) => r.target))) {
    if (target.startsWith("action:")) continue;
    const mine = await s.probe(bad, [target]);
    assert.ok(mine.length, `a result for ${target}`);
    assert.equal(
      mine.every((r) => r.ok),
      run.results.filter((r) => r.target === target).every((r) => r.ok),
      `${target}: ${mine.flatMap((r) => r.problems).join(" / ")}`,
    );
  }
  // The good version passes the same targets: the reproduction's other half.
  const onGood = await s.probe(good, failing);
  assert.ok(onGood.length >= failing.length);
  assert.ok(
    onGood.every((r) => r.ok),
    JSON.stringify(onGood.filter((r) => !r.ok)),
  );
  assert.equal(onGood.find((r) => r.target === "tool:tool:total")?.kind, "calculator");
});

await test("M4-13: every redirect is checked in every run, as the watch checks it, so one that stops landing is a regression", async () => {
  const s = await site([
    ...SOUND,
    { op: "createNode", nodeId: "redirect:/old-about", type: "redirect", data: { to: "/about" } },
    // A trailing slash lands as a request is redirected: on /about.
    { op: "createNode", nodeId: "redirect:/about-us", type: "redirect", data: { to: "/about/?from=old" } },
  ] as Operation[]);
  const good = s.version;
  assert.deepEqual(
    (await s.monitor.run()).results.filter((r) => r.target === "redirect:/about-us").map((r) => r.ok),
    [true],
    "a trailing slash is not a failure",
  );
  const passed = (await s.monitor.run()).results.filter((r) => r.target === "redirect:/old-about");
  assert.deepEqual(
    passed.map((r) => [r.kind, r.ok]),
    [["page", true]],
    "one result, passing: a redirect that lands is checked too",
  );
  // Its route goes, straight into the store: the redirect no longer lands.
  const bad = await s.store.commit(P, good, "cs", [{ op: "deleteNode", nodeId: "route:/about" }] as Operation[]);
  s.store.envs.set(`${P}:production`, bad);
  const failed = (await s.monitor.run()).results.filter((r) => r.target === "redirect:/old-about");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.ok, false);
  assert.match(failed[0]?.problems.join(" ") ?? "", /leads to \/about, which this version has no page for/);
  // The probe gives the same verdicts on each version.
  assert.deepEqual(
    (await s.probe(bad, ["redirect:/old-about"])).map((r) => r.ok),
    [false],
  );
  assert.deepEqual(
    (await s.probe(good, ["redirect:/old-about"])).map((r) => r.ok),
    [true],
  );
});

await test("M4-13: regressionProbe gives no result for a target it cannot run as the monitor named it", async () => {
  const s = await site(SOUND);
  const out = await s.probe(s.version, [
    "action:site.hours", // code: the agent's regression test file, never a call from here
    "tool:home", // home is a page, not a tool
    "page:nope", // no such node
    "home", // a page is named "page:home", never bare
    "route:/nope", // no such route
  ]);
  assert.deepEqual(
    out.map((r) => r.target),
    [],
  );
  // A node of a type the monitor names bare (a component, an agent) is found by its bare id, colon
  // and all, with the monitor's verdict: here an agent this deployment does not provide.
  const withAgent = await s.store.commit(P, s.version, "cs", [
    { op: "createNode", nodeId: "page:helper", type: "agent", data: { agent: "acme.helper@1.0.0", grants: [], autonomy: "L1" } },
  ] as Operation[]);
  const bare = await s.probe(withAgent, ["page:helper"]);
  assert.deepEqual(
    bare.map((r) => [r.kind, r.target]),
    [["page", "page:helper"]],
  );
  s.store.envs.set(`${P}:production`, withAgent);
  const run = await s.monitor.run();
  const named = run.results.filter((r) => r.target === "page:helper");
  assert.equal(named.length, 1, "the monitor names it the same way");
  assert.equal(bare[0]?.ok, named[0]?.ok);
  assert.equal(bare[0]?.ok, false, bare[0]?.problems.join(" / "));
});

await test("GET /_enid/api/checks/forms: every published form's dry run; it stores and sends nothing; analytics.read, audited", async () => {
  const s = await site([...SOUND, { op: "createNode", nodeId: "form:orphan", type: "form", data: { ...quote, collection: "ghosts" } }]);
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["analytics.read"] });
  const stranger = dir.add({ type: "user", id: "stranger" }, { role: "viewer", granted: [] });
  const service = monitorService({
    monitor: s.monitor,
    seo: s.seo,
    runs: s.store,
    metrics: s.store,
    policy: dir,
    audit: (e) => s.store.appendAudit(e),
  });
  const before = { runs: (await s.store.listMonitorRuns(P, 100)).length, records: s.store.records.length, drafts: s.store.drafts.size };
  const out = await service.formsDryRun(P, owner);
  assert.ok(out.version, "the published version");
  const byId = new Map(out.forms.map((f) => [f.id, f.problems]));
  assert.deepEqual(byId.get("form:quote"), [], "a working form has no problems");
  assert.match((byId.get("form:orphan") ?? []).join(" "), /does not build/, "a broken one says what to fix");
  assert.deepEqual(
    { runs: (await s.store.listMonitorRuns(P, 100)).length, records: s.store.records.length, drafts: s.store.drafts.size },
    before,
    "no monitor run, no record, no draft",
  );
  await assert.rejects(service.formsDryRun(P, stranger), (e: unknown) => e instanceof PolicyDeniedError);
  assert.deepEqual(
    s.store.audit.filter((e) => e.action === "monitor.forms_dry_run").map((e) => [e.actor.id, e.decision]),
    [
      ["owner", "allow"],
      ["stranger", "deny"],
    ],
  );
});

console.log(`\n${passed} tests passed`);
