/**
 * The starters for a kind of business (create-enid-app --template restaurant | salon | trades).
 *
 * Each in process, on its own dev store, as a new app starts: the seed publishes as one change set
 * with no design finding; every page and the form pass the API Monitor and the SEO scanner; no page
 * sets a colour of its own; every picture a page shows is one the starter ships; and what enid/site.ts
 * says a connected site may ask for fits the collection. The salon's times cannot be booked twice.
 * Run: tsx test/business-starters.test.ts
 */
import assert from "node:assert/strict";
import { CollectionData, FormData as FormNode, heldValues } from "@enidjs/core";
import { devStore } from "@enidjs/server";
import { BUILTIN_INSTALLS } from "../../create-enid-app/src/agents";
import { STARTERS } from "../../create-enid-app/src/starters";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

delete process.env.ENID_ANTHROPIC_API_KEY;
delete process.env.ENID_OPENAI_API_KEY;
process.env.ENID_RECORDS_KEY = Buffer.alloc(32, 7).toString("base64");
const ORIGIN = "http://localhost:3000";
const TOKEN = "c".repeat(43);

type Run = { source: string; passed: number; failed: number; results: { target: string; ok: boolean; problems: string[] }[] };

for (const starter of STARTERS) {
  const graph = starter.graph("Corner Place");
  const pages = Object.entries(graph).filter(([, node]) => node.type === "page");

  await test(`${starter.id}: a new site publishes it as one change set, with no design finding, and every page and the form pass the checks`, async () => {
    const P = `starter-${starter.id}`;
    const store = await devStore();
    const seed: Record<string, { type: string; data: Record<string, unknown> }> = { ...graph };
    for (const a of BUILTIN_INSTALLS) seed[a.node] = { type: "agent", data: { agent: a.agent, grants: [...a.grants], autonomy: "L1" } };
    const app = createEnidApp({
      projectId: P,
      storage: store,
      inline: false,
      resource: ORIGIN,
      clock: () => new Date("2026-12-29T09:00:00Z"),
      links: starter.links,
      initialGraph: () => seed as never,
    });
    await app.ready;
    const live = (await store.getPublishedVersion(P, "production")) as string;
    const ids = new Set((await store.listNodes(P, live, ["page", "route", "theme", "form", "collection", "agent"])).map((node) => node.id));
    assert.deepEqual([...ids].sort(), Object.keys(seed).sort(), "every node of the starter, and no welcome page");
    const sets = [...store.sets.values()].filter((cs) => cs.projectId === P);
    assert.equal(sets.length, 1, "one change set");
    assert.deepEqual(
      (sets[0]?.findings ?? []).map((f) => f.code),
      ["visual.review"],
      JSON.stringify(sets[0]?.findings),
    );

    const r = await app.POST(
      new Request(`${ORIGIN}/_enid/api/checks/run`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          "x-enid-csrf": TOKEN,
          "content-type": "application/json",
          cookie: `enid_dev_user=owner; __Host-enid-csrf=${TOKEN}`,
        },
        body: "{}",
      }),
      { params: Promise.resolve({ path: ["api", "checks", "run"] }) },
    );
    assert.equal(r.status, 200, await r.clone().text());
    const { runs } = (await r.json()) as { runs: Run[] };
    const problems = runs.flatMap((x) => x.results.filter((y) => !y.ok).flatMap((y) => y.problems.map((p) => `${y.target}: ${p}`)));
    assert.deepEqual(problems, [], "no findings");
    assert.equal(runs.find((x) => x.source === "seo")?.passed, starter.pages.length, "the scanner checked every page");
    assert.ok(
      (runs.find((x) => x.source === "monitor")?.passed ?? 0) >= starter.pages.length + 1,
      "the monitor checked every page and the form",
    );
  });

  await test(`${starter.id}: its look is its theme, its pictures ship with it, and its links lead to its own pages`, () => {
    const text = JSON.stringify(pages);
    assert.doesNotMatch(text, /#[0-9a-f]{3,8}\b|style|className|font-family/i, "the pages set no look of their own");
    const pictures = new Set([...text.matchAll(/"src":"\/([^"]+)"/g)].map((m) => m[1]));
    assert.deepEqual([...pictures].sort(), Object.keys(starter.images).sort());
    for (const [file, svg] of Object.entries(starter.images)) {
      assert.match(svg, /^<svg [^>]*viewBox=/, file);
      assert.doesNotMatch(svg, /<script|<foreignObject|\son\w+=|href=/i, `${file} draws and does nothing else`);
    }
    const paths = new Set(starter.pages.map((p) => p.path));
    for (const [, href] of text.matchAll(/"href":"([^"]+)"/g)) assert.ok(paths.has(href as string), `${href} is one of its pages`);
    assert.equal(new Set(starter.pages.map((p) => p.title)).size, starter.pages.length);
    assert.equal(new Set(starter.pages.map((p) => p.description)).size, starter.pages.length);
  });

  await test(`${starter.id}: what a connected site may ask for fits its collection`, () => {
    const collections = Object.values(graph)
      .filter((node) => node.type === "collection")
      .map((node) => CollectionData.parse(node.data));
    for (const [what, { collection }] of Object.entries(starter.links)) {
      const c = collections.find((x) => x.name === collection);
      assert.ok(c, `${what} names a collection it has`);
      for (const field of ["name", "email", "message"]) assert.ok(c.fields[field], `a customer's ${field} has a field to go to`);
      if (what === "availability") assert.deepEqual(c.oneFor, ["date", "time"]);
    }
    for (const node of Object.values(graph)) if (node.type === "form") FormNode.parse(node.data);
  });
}

await test("the salon holds each day and time for one booking; the restaurant, with many tables, does not", () => {
  const bookings = (id: string) => CollectionData.parse(STARTERS.find((s) => s.id === id)?.graph("X")["collection:bookings"]?.data);
  const chosen = { date: "2027-01-08", time: "t1030" };
  assert.deepEqual(heldValues(bookings("salon"), chosen), chosen);
  assert.equal(heldValues(bookings("restaurant"), chosen), null);
});

console.log(`\n${passed} business starter tests passed.`);
process.exit(0);
