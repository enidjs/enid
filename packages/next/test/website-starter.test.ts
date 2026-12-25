/**
 * The website starter, the default for create-enid-app, with Enid's built-in agents installed.
 *
 * In process, on the dev store, with no model key: the seed (the starter's pages and the agents'
 * installs) is published as one change set; every page passes the API Monitor (each is rendered in
 * process) and the SEO scanner with no findings; GET /_enid/api/agents lists the three installs at
 * L1, each granted only what its manifest asks for, with what each does without a model; the
 * approvals page shows them; a day of ticks runs the checks and the agents with no gateway; and
 * listing needs graph.read (a token without it is refused, and so is an unknown caller).
 * Run: tsx test/website-starter.test.ts
 */
import assert from "node:assert/strict";
import { BUILTIN_AGENTS } from "@enidjs/agents/builtin";
import { devStore } from "@enidjs/server";
import { BUILTIN_INSTALLS } from "../../create-enid-app/src/agents";
import { siteNameOf, websiteGraph, WEBSITE_PAGES } from "../../create-enid-app/src/website";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

// No model key: the agents must do what needs no model, and nothing may call a model.
delete process.env.ENID_ANTHROPIC_API_KEY;
delete process.env.ENID_OPENAI_API_KEY;
// The contact form's personal fields are sealed with the records key (production sets it in .env;
// the default dev store makes one in process, but this test passes its own store).
process.env.ENID_RECORDS_KEY = Buffer.alloc(32, 7).toString("base64");

const P = "website";
const ORIGIN = "http://localhost:3000";
const TOKEN = "c".repeat(43);
type Listing = {
  node: string;
  agent: string;
  grants: string[];
  asks: string[];
  autonomy: string;
  status: string;
  note: string;
  runs: string[];
};

/** The seed exactly as enid/seed.ts builds it: starter.json, then the installs in enid/agents.ts. */
function seed() {
  const g: Record<string, { type: string; data: Record<string, unknown> }> = websiteGraph(siteNameOf("my-site"));
  for (const a of BUILTIN_INSTALLS) g[a.node] = { type: "agent", data: { agent: a.agent, grants: [...a.grants], autonomy: "L1" } };
  return g;
}

let now = Date.parse("2026-12-16T09:00:00Z");
const store = await devStore();
const app = createEnidApp({
  projectId: P,
  storage: store,
  inline: false,
  resource: ORIGIN,
  clock: () => new Date(now),
  initialGraph: () => seed() as never,
  // No modelTransport and no key: the app builds no model gateway, so nothing can call a model.
});
await app.ready;

const params = (path: string[]) => ({ params: Promise.resolve({ path }) });
const call = (method: "GET" | "POST", path: string[], headers: Record<string, string>, body?: unknown) =>
  (method === "GET" ? app.GET : app.POST)(
    new Request(`${ORIGIN}/_enid/${path.join("/")}`, {
      method,
      headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "x-enid-csrf": TOKEN, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    params(path),
  );
const as = (who: string) => ({ cookie: `enid_dev_user=${who}; __Host-enid-csrf=${TOKEN}` });

await test("the seed publishes as one change set: the four pages, their routes, the theme, the contact form, and three agent installs", async () => {
  const live = (await store.getPublishedVersion(P, "production")) as string;
  const nodes = await store.listNodes(P, live, ["page", "route", "theme", "form", "collection", "agent"]);
  const ids = new Set(nodes.map((n) => n.id));
  for (const p of WEBSITE_PAGES) {
    assert.ok(ids.has(p.id), `page ${p.id}`);
    assert.ok(ids.has(`route:${p.path}`), `route ${p.path}`);
  }
  for (const id of ["theme", "form:contact", "collection:messages", "agent:site-manager", "agent:seo-manager", "agent:api-maintenance"])
    assert.ok(ids.has(id), id);
  assert.equal(nodes.length, Object.keys(seed()).length, "every node of the seed, and no welcome page");
  const sets = [...store.sets.values()].filter((cs) => cs.projectId === P);
  assert.equal(sets.length, 1, "one change set");
  assert.equal(sets[0]?.status, "published");
  assert.equal(sets[0]?.actor.type, "system", "proposed by the in-process setup actor, through the normal pipeline");
  // The design passes the quality checks (heading order, contrast, alt text): the only note is the
  // one every visual change carries, to compare it before approving.
  assert.deepEqual(
    (sets[0]?.findings ?? []).map((f) => f.code),
    ["visual.review"],
    JSON.stringify(sets[0]?.findings),
  );
});

await test("every colour, font, and radius comes from the theme node: the pages set none of their own", async () => {
  const text = JSON.stringify(websiteGraph("My Site"));
  const pagesOnly = JSON.stringify(Object.entries(websiteGraph("My Site")).filter(([id]) => id !== "theme"));
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(pagesOnly), "no hex colour outside the theme");
  assert.ok(!/style|className|font-family/i.test(pagesOnly), "no style of their own");
  assert.match(text, /"heading":"noto-serif-display"/);
});

await test("the API Monitor and the SEO scanner find nothing on the fresh site (each page renders in process)", async () => {
  const r = await call("POST", ["api", "checks", "run"], as("owner"), {});
  assert.equal(r.status, 200, await r.clone().text());
  const { runs } = (await r.json()) as {
    runs: { source: string; passed: number; failed: number; results: { target: string; ok: boolean; problems: string[] }[] }[];
  };
  const seo = runs.find((x) => x.source === "seo");
  const monitor = runs.find((x) => x.source === "monitor");
  const problems = runs.flatMap((x) => x.results.filter((y) => !y.ok).flatMap((y) => y.problems.map((p) => `${y.target}: ${p}`)));
  assert.deepEqual(problems, [], "no findings");
  assert.equal(seo?.passed, WEBSITE_PAGES.length, "the scanner checked every page");
  assert.ok((monitor?.passed ?? 0) >= WEBSITE_PAGES.length + 1, "the monitor checked every page and the form");
});

await test("GET /_enid/api/agents lists the three installs at L1, each granted only what its manifest asks for", async () => {
  const r = await call("GET", ["api", "agents"], as("viewer"));
  assert.equal(r.status, 200, await r.clone().text());
  const body = (await r.json()) as { agents: Listing[]; checks: { task: string }[]; model: boolean };
  assert.equal(body.model, false);
  assert.deepEqual(
    body.agents.map((a) => a.agent),
    ["enid.api-maintenance@1.0.0", "enid.seo-manager@1.0.0", "enid.site-manager@1.0.0"],
  );
  for (const a of body.agents) {
    assert.equal(a.autonomy, "L1", `${a.agent} starts at L1`);
    const manifest = BUILTIN_AGENTS.find((m) => `${m.id}@${m.version}` === a.agent);
    assert.ok(manifest, `${a.agent} is a built-in agent`);
    assert.deepEqual(a.asks, [...manifest.capabilities]);
    for (const g of a.grants) assert.ok(manifest.capabilities.includes(g as never), `${a.agent}: ${g} is one it asks for`);
    assert.ok(!a.grants.includes("modules.write") && !a.grants.includes("components.write"), `${a.agent}: no code capability`);
    assert.ok(!a.grants.includes("publish") && !a.grants.includes("agents.manage"), `${a.agent}: cannot publish or install`);
  }
  const by = Object.fromEntries(body.agents.map((a) => [a.agent.split("@")[0], a]));
  assert.equal(by["enid.seo-manager"]?.status, "checks_only", "the SEO Manager fixes broken links with no model");
  assert.equal(by["enid.api-maintenance"]?.status, "checks_only");
  assert.equal(by["enid.site-manager"]?.status, "needs_model", "the Site Manager plans with a model");
  assert.match(by["enid.site-manager"]?.note ?? "", /model key/);
  assert.deepEqual(
    body.checks.map((c) => c.task),
    ["enid.monitor", "enid.seo", "enid.report"],
  );
});

await test("the approvals page shows the agents, escaped, with their status", async () => {
  const r = await app.GET(new Request(`${ORIGIN}/_enid/approvals`, { headers: as("owner") }), params(["approvals"]));
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<h2>Agents<\/h2>/);
  assert.match(html, /enid\.seo-manager@1\.0\.0<span class="status status-checks_only">Ready, without a model<\/span>/);
  assert.match(html, /enid\.site-manager@1\.0\.0<span class="status status-needs_model">Waiting for a model key<\/span>/);
  assert.match(html, /SEO scanner \(every day at 06:00 UTC\)/);
});

await test("a stopped project says so: agents stopped show as stopped", async () => {
  await store.setAgentsStopped(P, true);
  const body = (await (await call("GET", ["api", "agents"], as("owner"))).json()) as { agents: Listing[] };
  assert.ok(body.agents.every((a) => a.status === "stopped"));
  await store.setAgentsStopped(P, false);
});

await test("listing needs graph.read: a token without it is refused, and so is a caller with no session", async () => {
  const noSession = await call("GET", ["api", "agents"], {});
  assert.equal(noSession.status, 401);
  const minted = await call("POST", ["api", "tokens"], as("owner"), { scopes: ["leads.read"], label: "no graph.read" });
  assert.equal(minted.status, 201, await minted.clone().text());
  const { token } = (await minted.json()) as { token: string };
  const refused = await call("GET", ["api", "agents"], { authorization: `Bearer ${token}` });
  assert.equal(refused.status, 403, await refused.clone().text());
});

await test("a day of ticks with no model key: the checks and the installed agents run, nothing fails, and no model is called", async () => {
  // 06:00 (the scan, then the SEO Manager), every 15 minutes (the monitor, then API Maintenance), Monday's report.
  for (const at of ["2026-12-21T05:59:30Z", "2026-12-21T06:00:30Z", "2026-12-21T07:00:30Z", "2026-12-21T07:15:30Z"]) {
    now = Date.parse(at);
    await app.tick();
  }
  const listed = (await (await call("GET", ["api", "agents"], as("owner"))).json()) as { model: boolean };
  assert.equal(listed.model, false, "no model gateway, so no model call can happen");
  const runs = (await store.listTaskRuns?.(P, 50)) ?? [];
  const failed = runs.filter((r: { status: string }) => r.status === "failed");
  assert.deepEqual(failed, [], "no task failed");
  const agentSets = [...store.sets.values()].filter((cs) => cs.projectId === P && cs.actor.type === "agent");
  assert.equal(agentSets.length, 0, "a clean site gives the agents nothing to propose");
});

console.log(`\n${passed} checks passed`);
