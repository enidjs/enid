/**
 * Search fixes that go live by themselves (R2-1; the owner's decision D11), in a whole app: off
 * until the owner turns it on; then a fix goes live with no person and is watched, and a seeded bad
 * one is rolled back and the agent asks again. Security-critical.
 * Run: tsx test/search-fixes.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { fakeTransport, textReply } from "@enidjs/agents";
import { defineComponent, type Conventions } from "@enidjs/core";
import { devStore, needsService } from "@enidjs/server";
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
const ON = { agent: "enid.seo-manager@1.1.0", grants: ["graph.read", "pages.write", "publish"], autonomy: "L2" };

/** A site with the SEO Manager installed as given, and broken links of a kind that breaks its page when one is mended. */
async function site(
  projectId: string,
  install: Record<string, unknown>,
  opts: { breaks?: boolean; title?: string; links?: number; kept?: boolean } = {},
) {
  const g = starterGraph({ demo: true }) as unknown as G;
  const homeId = String((g["route:/"]?.data as { page?: unknown }).page);
  const home = g[homeId]?.data as { slots: Record<string, unknown[]> };
  const slot = Object.keys(home.slots)[0] as string;
  for (let i = 0; i < (opts.links ?? 1); i++)
    home.slots[slot]?.push({ id: `typo${i}`, component: "test.link@1", props: { label: "Prices", href: "/pricng" } });
  g["agent:seo"] = { type: "agent", data: install };
  const link = defineComponent({
    id: "test.link",
    version: 1,
    props: z.object({ label: z.string(), href: z.string() }).strict(),
    render: (p: { label: string; href: string }) => {
      if (opts.breaks && p.href === "/pricing") throw new Error("no price list");
      return null;
    },
  });
  const conventions = {
    components: [link],
    actions: [],
    agents: [],
    provides: { components: ["test.link@1"], actions: [], agents: [] },
  } as unknown as Conventions;
  const state = { now: Date.parse("2026-12-22T05:59:00Z") };
  const store = await devStore();
  store.clock = () => new Date(state.now);
  await store.setBudgetLimit(projectId, { scope: "project", period: "day", limitUsd: 5 }, "owner");
  // The site used the SEO Manager before: a person approved one of its fixes, and it was kept.
  if (opts.kept)
    await store.stepClassAutonomy(
      projectId,
      "agent:seo",
      "content.r0.meta",
      { kind: "kept", start: "L1", cap: "L1" },
      "2026-12-01T00:00:00Z",
    );
  const models = fakeTransport((req) => {
    if (JSON.stringify(req.system ?? "").includes("You check one proposed change")) return textReply('{"verdict":"agrees"}', 300, 5);
    if (JSON.stringify(req.messages ?? "").includes("title for search results"))
      return textReply(JSON.stringify({ text: opts.title ?? "Plumbing prices in Leeds, explained" }), 400, 12);
    return textReply('{"text":"What each plumbing job costs in Leeds, what changes the price, and how we quote first."}', 400, 25);
  });
  const app = createEnidApp({
    projectId,
    storage: store,
    inline: false,
    clock: () => new Date(state.now),
    initialGraph: () => g as never,
    embeds: STARTER_EMBEDS,
    modelTransport: models,
    conventions,
  });
  await app.ready;
  const sets = () => [...store.sets.values()].filter((cs) => cs.actor.id === "enid.seo-manager");
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      state.now += MINUTE;
      await app.tick();
    }
  };
  const live = async () => (await store.getPublishedVersion(projectId, "production")) as string;
  return {
    store,
    sets,
    pass,
    later: (minutes: number) => void (state.now += minutes * MINUTE),
    live,
    models,
    /** To the daily scan, and through it. */
    scan: async () => {
      state.now = Date.parse("2026-12-22T06:00:30Z");
      await app.tick();
    },
    href: async (id = "typo0") => {
      const page = JSON.stringify((await store.readNode(projectId, await live(), homeId))?.data);
      return new RegExp(`"id":"${id}".*?"href":"([^"]*)"`).exec(page)?.[1];
    },
    links: () => sets().filter((cs) => cs.ops.some((op) => op.op === "setProp" && op.prop === "href")),
    level: async () => (await store.getClassAutonomy(projectId, "agent:seo", "content.r0.meta"))?.level,
    needs: () =>
      needsService({
        projectId,
        changeSets: store,
        runs: store,
        watches: store,
        cases: store,
        monitorRuns: store,
        outbox: store,
        delivery: { digest: true, urgent: true, lacks: [] },
        policy: { policyContext: async () => null } as never,
        now: () => new Date(state.now),
      } as never),
  };
}

await test("on: a search fix goes live with no person, is watched, and is kept; one at a time", async () => {
  const s = await site("fix-on", ON);
  const before = await s.live();
  await s.scan();
  await s.pass(1);
  const published = () => s.sets().filter((cs) => cs.status === "published");
  assert.equal(
    published().length,
    1,
    s
      .sets()
      .map((c) => `${c.intent}: ${c.status} ${c.findings.map((f) => f.code)}`)
      .join("; "),
  );
  assert.notEqual(await s.live(), before);
  const first = published()[0];
  assert.equal(first?.decidedBy, null, "no person decided");
  assert.equal((await s.store.openWatches("fix-on", "production")).length, 1, "it is watched");
  await s.pass(10);
  assert.equal(published().length, 1, "the next one waits for the watch");
  const asked = s.models.requests.length;
  await s.pass(240);
  const left = s.sets().filter((cs) => cs.status === "approved");
  assert.deepEqual(left, [], "every search fix went live in its turn");
  assert.equal(await s.href(), "/pricing");
  assert.equal(s.models.requests.length, asked, "publishing asks no model");
  for (const cs of published()) {
    assert.equal(cs.outcome?.kind, "kept");
    assert.ok(
      cs.ops.every((op) =>
        op.op === "setField" ? op.path[0] === "seo" && op.path.length === 2 : op.op === "setProp" && ["alt", "href"].includes(op.prop),
      ),
      JSON.stringify(cs.ops),
    );
  }
});

await test("on: a bad one is rolled back by itself, and the agent asks from then on", async () => {
  const s = await site("fix-bad", ON, { breaks: true, links: 2 });
  await s.scan();
  await s.pass(240);
  // Both links were proposed in the same moment, so either may go first; only one ever does.
  const bad = s.links().find((cs) => cs.status === "rolled_back");
  const rest = s.links().filter((cs) => cs !== bad);
  assert.ok(bad, "the first one broke the page and was rolled back");
  assert.equal(await s.href("typo0"), "/pricng", "the page is as it was");
  assert.equal(await s.href("typo1"), "/pricng");
  assert.equal(await s.level(), "L1");
  assert.equal(rest.length, 1);
  for (const cs of rest) assert.equal(cs.status, "awaiting_approval", "the next one waits for a person");
  assert.ok(
    s.store.outbox.some((j) => j.kind === "enid.urgent" && JSON.stringify(j.payload).includes(bad?.id ?? "?")),
    "the owner is told at once",
  );
});

await test("on, for a site whose agent only asked until now: it works from the next scan, and still falls after a rollback", async () => {
  const s = await site("fix-later", ON, { kept: true });
  await s.scan();
  await s.pass(1);
  assert.equal(s.sets().filter((cs) => cs.status === "published").length, 1);
  const bad = await site("fix-later-bad", ON, { kept: true, breaks: true, links: 2 });
  await bad.scan();
  await bad.pass(240);
  assert.deepEqual(
    bad
      .links()
      .map((cs) => cs.status)
      .sort(),
    ["awaiting_approval", "rolled_back"],
  );
});

await test("off: until the owner turns it on, nothing is published, at either version", async () => {
  const off: [string, Record<string, unknown>][] = [
    ["as installed until now", { agent: "enid.seo-manager@1.0.0", grants: ["graph.read", "pages.write"], autonomy: "L1" }],
    ["the old version, given everything", { ...ON, agent: "enid.seo-manager@1.0.0" }],
    ["at L1", { ...ON, autonomy: "L1" }],
    ["without publish", { ...ON, grants: ["graph.read", "pages.write"] }],
  ];
  for (const [i, [what, install]] of off.entries()) {
    const s = await site(`fix-off-${i}`, install);
    const before = await s.live();
    await s.scan();
    await s.pass(30);
    assert.ok(s.sets().length > 0, `${what}: it still proposes`);
    assert.deepEqual([...new Set(s.sets().map((cs) => cs.status))], ["awaiting_approval"], what);
    assert.equal(await s.live(), before, what);
  }
});

await test("stopped or frozen, nothing goes live; a day later the owner is shown what waits", async () => {
  for (const how of ["stopped", "frozen"] as const) {
    const id = `fix-${how}`;
    const s = await site(id, ON);
    await s.scan();
    const set = (on: boolean) => (how === "stopped" ? s.store.setAgentsStopped(id, on) : s.store.setFrozen(id, on));
    await set(true);
    const at = await s.live();
    await s.pass(30);
    assert.equal(await s.live(), at, how);
    const waiting = async () => (await s.needs().build()).items.filter((n) => n.kind === "change_not_live");
    assert.deepEqual(await waiting(), [], "nothing for the owner to do yet");
    s.later(24 * 60);
    await s.pass(1);
    assert.equal(await s.live(), at, `${how}, a day later`);
    assert.ok((await waiting()).some((n) => /A small fix has not gone live yet/.test(n.title)));
  }
});

await test("a title with a price the page does not show waits for a person", async () => {
  const s = await site("fix-price", ON, { title: "Plumbing in Leeds from £4317 a visit" });
  await s.scan();
  await s.pass(240);
  const priced = s.sets().filter((cs) => JSON.stringify(cs.ops).includes("4317"));
  assert.ok(priced.length > 0);
  for (const cs of priced) assert.equal(cs.status, "awaiting_approval", cs.findings.map((f) => f.code).join());
});

console.log(`\n${passed} passed`);
