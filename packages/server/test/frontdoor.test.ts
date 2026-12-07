/**
 * The front door over a store (BUILD_PLAN M3-13): artifacts built once per published version,
 * ask with no model, the MCP ask tool, rate limits with Retry-After, and visits recorded with the
 * question redacted, never failing a request. T-24: the abuse burst against the ask.
 * Run: tsx test/frontdoor.test.ts
 */
import assert from "node:assert/strict";
import { graphFrom, type AgentVisit, type JsonObject } from "@enidjs/core";
import { frontDoor, refusalAudits, windowLimiter } from "../src/index";
import { MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const BASE = "https://acme.example";
const text = (id: string, t: string, as = "p") => ({ id, component: "text@1", props: { text: t, as } });

function publish(store: MemoryStore, id: string, headline: string) {
  const g = graphFrom({
    home: {
      type: "page",
      data: { title: "Acme", description: "Plumbers in Austin.", slots: { main: [text("h", headline, "h1")] } } as JsonObject,
    },
    "route:/": { type: "route", data: { page: "home" } },
    hours: {
      type: "page",
      data: { title: "Opening hours", slots: { main: [text("o", "We are open Monday to Friday from 7am to 7pm.")] } } as JsonObject,
    },
    "route:/hours": { type: "route", data: { page: "hours" } },
  });
  if (!g.ok) throw new Error(g.finding.message);
  store.versions.set(id, {
    project: P,
    graph: g.graph,
    changeSetId: null,
    seq: store.versions.size,
    createdAt: "2026-11-01T00:00:00.000Z",
  });
  store.envs.set(`${P}:production`, id);
}

function world(options: { visits?: (v: AgentVisit) => Promise<void> } = {}) {
  const store = new MemoryStore();
  let builds = 0;
  const listNodes = store.listNodes.bind(store);
  store.listNodes = async (...args: Parameters<typeof listNodes>) => {
    builds++;
    return listNodes(...args);
  };
  const recorded: AgentVisit[] = [];
  const door = frontDoor({
    projectId: P,
    storage: store,
    env: "production",
    base: () => `${BASE}/`,
    publicActions: () => [{ id: "site.hours", description: "Opening hours" }],
    visits: {
      recordVisit: async (_p, v) => {
        if (options.visits) await options.visits(v);
        recorded.push(v);
      },
    },
  });
  return { store, door, recorded, builds: () => builds };
}

await test("nothing published: no artifacts, and ask says so without guessing", async () => {
  const { door } = world();
  assert.equal(await door.llmsTxt(), null);
  assert.equal(await door.markdown("/index.md"), null);
  const { answer } = await door.ask("When are you open?");
  assert.equal(answer.answered, false);
  assert.equal(answer.usedModel, false);
});

await test("artifacts are built once per published version and rebuilt when another is published", async () => {
  const { store, door, builds } = world();
  publish(store, "v1", "Plumbing in Austin");
  const llms = await door.llmsTxt();
  assert.equal(llms?.version, "v1");
  assert.match(llms?.text ?? "", /^# Acme\n\n> Plumbers in Austin\.\n/);
  assert.ok(llms?.text.includes(`- [Opening hours](${BASE}/hours.md)`), llms?.text);
  assert.match((await door.markdown("/index.md"))?.text ?? "", /# Plumbing in Austin/);
  await door.markdown("/hours.md");
  await door.agentCard();
  await door.ask("When are you open?");
  assert.equal(builds(), 1, "one build serves every artifact and question of a version");
  publish(store, "v2", "Drains cleared today");
  assert.match((await door.markdown("/index.md"))?.text ?? "", /# Drains cleared today/);
  assert.equal(builds(), 2);
  assert.equal(await door.markdown("/missing.md"), null);
  assert.equal(await door.markdown("/hours"), null, "only a .md address names a page");
});

await test("ask quotes the page with its source, over HTTP and the MCP tool, and refuses bad arguments", async () => {
  const { store, door } = world();
  publish(store, "v1", "Plumbing in Austin");
  const { answer } = await door.ask("When are you open on Monday?");
  assert.equal(answer.answered, true);
  assert.match(answer.answer, /Monday to Friday from 7am to 7pm/);
  assert.equal(answer.sources[0]?.url, `${BASE}/hours`);
  const tool = door.askTool();
  assert.equal(tool.name, "ask");
  const out = await tool.call({ question: "When are you open on Monday?" }, { type: "external-agent", id: "anonymous" });
  assert.equal((out.structuredContent as { sources: { url: string }[] }).sources[0]?.url, `${BASE}/hours`);
  for (const bad of [{}, { question: "" }, { question: "x".repeat(501) }, { question: "hi", extra: 1 }])
    assert.equal((await tool.call(bad, { type: "external-agent", id: "anonymous" })).isError, true, JSON.stringify(bad));
  const card = await door.agentCard();
  assert.deepEqual(
    card.card.skills.map((s) => s.id),
    ["ask", "action.site.hours"],
  );
});

await test("every hit is a visit; questions are stored redacted; a failing visit store never fails a request", async () => {
  const { store, door, recorded } = world();
  publish(store, "v1", "Plumbing in Austin");
  await door.llmsTxt();
  await door.markdown("/hours.md");
  await door.aiCatalog();
  await door.mcpHit();
  await door.ask("Call me on +1 (512) 555-0199 or jo@example.com: do you sell pizza?");
  assert.deepEqual(
    recorded.map((v) => v.surface),
    ["catalog", "markdown", "catalog", "mcp", "ask"],
  );
  const asked = recorded[4];
  assert.equal(asked?.question, "Call me on [number] or [email]: do you sell pizza?");
  assert.equal(asked?.answered, false);
  assert.equal(asked?.usedModel, false);
  assert.ok(
    recorded.every((v) => v.tier === "anonymous" && v.caller === null),
    "no caller or address is stored",
  );

  const broken = world({ visits: () => Promise.reject(new Error("disk full")) });
  publish(broken.store, "v1", "Plumbing in Austin");
  const logged: unknown[] = [];
  const error = console.error;
  console.error = (...a: unknown[]) => void logged.push(a);
  try {
    assert.equal((await broken.door.ask("When are you open?")).answer.answered, true);
    assert.ok(await broken.door.llmsTxt());
  } finally {
    console.error = error;
  }
  assert.equal(logged.length, 2);
});

await test("rate limits: a fixed window per address, refused with the seconds to wait, other addresses unaffected", async () => {
  const clock = { t: 1_000_000 };
  const limiter = windowLimiter({ limit: 3, windowMs: 60_000, now: () => clock.t });
  for (let i = 0; i < 3; i++) assert.equal(limiter.hit("a").ok, true);
  clock.t += 15_000;
  assert.deepEqual(limiter.hit("a"), { ok: false, retryAfter: 45 });
  assert.equal(limiter.hit("b").ok, true);
  clock.t += 45_000;
  assert.equal(limiter.hit("a").ok, true, "a new window opens");

  const { door } = world();
  let refused = 0;
  for (let i = 0; i < 31; i++) if (!door.admit("ask", "203.0.113.1").ok) refused++;
  assert.equal(refused, 1, "ask allows 30 a minute");
  for (let i = 0; i < 60; i++) assert.equal(door.admit("mcp", "203.0.113.1").ok, true);
  assert.equal(door.admit("mcp", "203.0.113.1").ok, false, "the public MCP allows 60 a minute");
});

await test("rate limits are bounded: a flood of made-up keys cannot grow memory past the bound; expired windows go first, then the oldest keys", async () => {
  const clock = { t: 1_000_000 };
  const limiter = windowLimiter({ limit: 2, windowMs: 60_000, now: () => clock.t, maxKeys: 100 });
  for (let i = 0; i < 3; i++) limiter.hit("held");
  assert.equal(limiter.hit("held").ok, false);
  // 99 more keys fill the bound; the next new key drops the oldest tenth, "held" among them.
  for (let i = 0; i < 99; i++) assert.equal(limiter.hit(`k${i}`).ok, true);
  assert.equal(limiter.hit("new").ok, true);
  assert.equal(limiter.hit("held").ok, true, "the oldest key was dropped to make room (the cost of the bound)");
  // Later keys keep their windows: k98 was hit once, so two more hits are its limit's edge.
  assert.equal(limiter.hit("k98").ok, true);
  assert.equal(limiter.hit("k98").ok, false, "a recent key keeps its count");
  // Expired windows go first: a minute later, all of them make room without evicting live ones.
  clock.t += 60_000;
  for (let i = 0; i < 300; i++) assert.equal(limiter.hit(`fresh${i}`).ok, true);
  assert.equal(limiter.hit("fresh299").ok, true);
  assert.equal(limiter.hit("fresh299").ok, false, "the newest key's window is intact");
});

await test("refusal audits are bounded: the first ones a window get a row, the rest one count, handed back once", async () => {
  const clock = { t: 1_000_000 };
  const audits = refusalAudits({ limit: 3, windowMs: 60_000, now: () => clock.t });
  assert.equal(audits.attempt(), null, "nothing to report before any refusal");
  // A rate-limited refusal never gets a row, even as the window's first.
  assert.equal(audits.refusal(false), false);
  const rows = Array.from({ length: 10_000 }, () => audits.refusal(true)).filter(Boolean).length;
  assert.equal(rows, 3, "10,000 refusals in a window: 3 rows");
  assert.equal(audits.attempt(), null, "the same window: no count yet");
  clock.t += 60_000;
  assert.deepEqual(audits.attempt(), { count: 9_998, since: 1_000_000 }, "the next window: the count, exactly");
  assert.equal(audits.attempt(), null, "handed back once");
  assert.equal(audits.refusal(true), true, "a new window's first refusal gets its row");
  clock.t += 60_000;
  assert.equal(audits.attempt(), null, "a window with every refusal audited leaves no count");
});

await test("N1: the count is written when the window closes, once: by the timer, or by the next attempt if it comes first", async () => {
  const clock = { t: 1_000_000 };
  const timers: { fn: () => void; ms: number }[] = [];
  const written: { count: number; since: number }[] = [];
  const audits = refusalAudits({
    limit: 2,
    windowMs: 60_000,
    now: () => clock.t,
    schedule: (fn, ms) => void timers.push({ fn, ms }),
    onWindowEnd: (ended) => void written.push(ended),
  });
  audits.attempt();
  clock.t += 5_000;
  for (let i = 0; i < 500; i++) audits.refusal(i % 2 === 0);
  assert.equal(timers.length, 1, "one timer a window, however many refusals");
  assert.equal(timers[0]?.ms, 55_000, "set for the window's end");
  clock.t += 55_000;
  timers[0]?.fn();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(written, [{ count: 498, since: 1_000_000 }], "written when the window closed, with no request after it");
  assert.equal(audits.attempt(), null, "and not again by the next attempt");

  // The next attempt comes first: it hands the count back, and the late timer writes nothing.
  for (let i = 0; i < 5; i++) audits.refusal(true);
  assert.equal(timers.length, 2);
  clock.t += 60_000;
  assert.deepEqual(audits.attempt(), { count: 3, since: 1_060_000 });
  timers[1]?.fn();
  await Promise.resolve();
  assert.equal(written.length, 1, "the late timer writes nothing");
  // A window with every refusal audited sets no timer.
  audits.refusal(true);
  audits.refusal(true);
  assert.equal(timers.length, 2);
});

await test("T-24: a burst of anonymous asks is limited per address, other callers go on, and no answer ever uses a model", async () => {
  const { store, door } = world();
  publish(store, "v1", "Plumbing in Austin");
  let admitted = 0;
  const waits = new Set<number>();
  for (let i = 0; i < 1_000; i++) {
    const r = door.admit("ask", "198.51.100.7");
    if (r.ok) admitted++;
    else waits.add(r.retryAfter);
  }
  assert.equal(admitted, 30, "30 a minute from one address, however many it sends");
  assert.ok(
    [...waits].every((s) => s > 0 && s <= 60),
    "each refusal says how long to wait",
  );
  assert.equal(door.admit("ask", "198.51.100.8").ok, true, "another address is unaffected");
  // The ask is deterministic: there is no model behind it, so an anonymous burst costs nothing to answer.
  for (const q of ["When are you open on Monday?", "Do you work on Sunday?", "What is your phone number?"]) {
    const { answer } = await door.ask(q);
    assert.equal(answer.usedModel, false, q);
  }
});

console.log(`\n${passed} tests passed`);
