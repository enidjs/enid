/**
 * createEnidApp's initialGraph (BUILD_PLAN M3-14): an empty project publishes the given graph in
 * place of the welcome page, as one change set; a graph that does not validate stops the app with
 * its findings instead of being skipped.
 * Run: tsx test/seed.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { BUILTIN_INSTALLS } from "../../create-enid-app/src/agents";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const dir = mkdtempSync(join(tmpdir(), "enid-seed-"));
/** The published version's nodes, read from the dev store's snapshot. */
function published(file: string, project: string): Map<string, { type: string; data: unknown }> {
  const s = JSON.parse(readFileSync(file, "utf8")) as {
    envs: [string, string][];
    versions: [string, { graph: [string, { type: string; data: unknown }][] }][];
  };
  const version = new Map(s.envs).get(`${project}:production`);
  const v = s.versions.find(([id]) => id === version);
  return new Map(v?.[1].graph ?? []);
}

try {
  await test("an empty project publishes initialGraph, composites and all, in place of the welcome page", async () => {
    const file = join(dir, "starter.json");
    const app = createEnidApp({
      projectId: "seeded",
      devStoreFile: file,
      inline: false,
      embeds: STARTER_EMBEDS,
      initialGraph: () => starterGraph({ demo: true }),
    });
    await app.ready;
    const nodes = published(file, "seeded");
    assert.equal(nodes.get("home")?.type, "page");
    assert.equal(nodes.get("component:marketing.hero")?.type, "component");
    assert.equal(nodes.get("route:/plumbing/texas")?.type, "route");
    assert.equal(Object.keys(starterGraph({ demo: true })).length, nodes.size, "every node of the graph, and no welcome page");
  });

  // The marketing template's enid/seed.ts, which the hosted site image is built from (ops/site-image).
  await test("the marketing template's seed publishes with the Site Manager installed, proposing only", async () => {
    const file = join(dir, "marketing.json");
    const manager = BUILTIN_INSTALLS.find((a) => a.node === "agent:site-manager");
    assert.ok(manager);
    const app = createEnidApp({
      projectId: "marketing",
      devStoreFile: file,
      inline: false,
      embeds: STARTER_EMBEDS,
      initialGraph: () => ({
        ...starterGraph(),
        [manager.node]: { type: "agent", data: { agent: manager.agent, grants: [...manager.grants], autonomy: "L1" } },
      }),
    });
    await app.ready;
    const nodes = published(file, "marketing");
    assert.equal(nodes.get("home")?.type, "page");
    assert.deepEqual(nodes.get("agent:site-manager"), {
      type: "agent",
      data: { agent: "enid.site-manager@1.0.0", grants: ["graph.read", "pages.write"], autonomy: "L1" },
    });
    assert.deepEqual(
      [...nodes].filter(([, n]) => n.type === "agent").map(([id]) => id),
      ["agent:site-manager"],
    );
  });

  await test("an initialGraph that does not validate stops the app with what to fix", async () => {
    const app = createEnidApp({
      projectId: "broken",
      devStoreFile: join(dir, "broken.json"),
      inline: false,
      initialGraph: () => ({ home: { type: "page", data: { slots: { main: [{ id: "x", component: "nope@1", props: {} }] } } } }),
    });
    await assert.rejects(app.ready, /initialGraph does not validate.*nope@1/s);
  });
  await test("after a seed that failed, the next start with a fixed graph publishes it; a seeded site is left alone", async () => {
    const file = join(dir, "retry.json");
    const broken = createEnidApp({
      projectId: "retry",
      devStoreFile: file,
      inline: false,
      initialGraph: () => ({ home: { type: "page", data: { slots: { main: [{ id: "x", component: "nope@1", props: {} }] } } } }),
    });
    await assert.rejects(broken.ready, /does not validate/);
    const fixed = createEnidApp({
      projectId: "retry",
      devStoreFile: file,
      inline: false,
      embeds: STARTER_EMBEDS,
      initialGraph: () => starterGraph(),
    });
    await fixed.ready;
    assert.equal(published(file, "retry").get("home")?.type, "page", "the fixed graph is published on the next start");
    const again = createEnidApp({
      projectId: "retry",
      devStoreFile: file,
      inline: false,
      initialGraph: () => ({ other: { type: "page", data: { title: "Other" } } }),
    });
    await again.ready;
    assert.equal(published(file, "retry").has("other"), false, "a site with content is never seeded again");
  });

  await test("seed: false publishes nothing", async () => {
    const file = join(dir, "noseed.json");
    const app = createEnidApp({ projectId: "noseed", devStoreFile: file, inline: false, seed: false, initialGraph: () => starterGraph() });
    await app.ready;
    assert.equal(published(file, "noseed").size, 0);
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} tests passed`);
