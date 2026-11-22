/**
 * Snapshot files for enid pull and enid push (BUILD_PLAN M2-1).
 * Run: tsx test/files.test.ts
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSnapshot, SnapshotError, writeSnapshot, type SnapshotNode } from "../src/files";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const root = await mkdtemp(join(tmpdir(), "enid-cli-"));
const nodes: SnapshotNode[] = [
  { id: "home", type: "page", data: { title: "Home", slots: { main: [{ id: "h", component: "text@1", props: { text: "Hi" } }] } } },
  { id: "route:/pricing", type: "route", data: { page: "pricing" } },
  { id: "pricing", type: "page", data: { title: "Pricing" } },
];
const refuses = (pattern: RegExp) => (e: Error) => e instanceof SnapshotError && pattern.test(e.message);

try {
  await test("a pulled snapshot is one file per node, named by encoded id, and reads back as the same graph", async () => {
    const dir = join(root, "a");
    assert.equal(await writeSnapshot(dir, "v1", nodes), 3);
    assert.deepEqual((await readdir(join(dir, "route"))).sort(), ["route%3A%2Fpricing.json"]);
    assert.deepEqual(JSON.parse(await readFile(join(dir, "enid-base.json"), "utf8")), { version: "v1" });
    const back = await readSnapshot(dir);
    assert.equal(back.base, "v1");
    assert.deepEqual(back.nodes.map((n) => n.id).sort(), nodes.map((n) => n.id).sort());
    assert.equal(back.graph.get("route:/pricing")?.type, "route");
  });

  await test("pulling again replaces node files (a deleted node disappears) and leaves other files alone", async () => {
    const dir = join(root, "a");
    await writeFile(join(dir, "NOTES.md"), "mine");
    await writeSnapshot(dir, "v2", nodes.slice(0, 1));
    assert.deepEqual(await readdir(join(dir, "route")), []);
    assert.equal(await readFile(join(dir, "NOTES.md"), "utf8"), "mine");
    assert.equal((await readSnapshot(dir)).base, "v2");
  });

  await test("pull refuses a directory that is not an earlier snapshot", async () => {
    const dir = join(root, "b");
    await writeSnapshot(join(dir, "x"), "v1", []);
    await writeFile(join(dir, "precious.txt"), "do not touch");
    await assert.rejects(writeSnapshot(dir, "v1", nodes), refuses(/not empty and is not an Enid snapshot/));
    assert.equal(await readFile(join(dir, "precious.txt"), "utf8"), "do not touch");
  });

  await test("push refuses files it cannot trust, with a fix", async () => {
    const dir = join(root, "c");
    await writeSnapshot(dir, "v1", nodes);
    const page = join(dir, "page", "home.json");
    const original = await readFile(page, "utf8");
    const broken = async (content: string, pattern: RegExp) => {
      await writeFile(page, content);
      await assert.rejects(readSnapshot(dir), refuses(pattern));
      await writeFile(page, original);
    };
    await broken("{", /not valid JSON/);
    await broken(JSON.stringify({ id: "other", type: "page", data: {} }), /must match the file name/);
    await broken(JSON.stringify({ id: "home", type: "route", data: {} }), /must be "page"/);
    await broken(JSON.stringify({ id: "home", type: "page", data: [] }), /"data" must be an object/);
    await broken(JSON.stringify({ id: "home", type: "page", data: {}, extra: 1 }), /exactly/);
    await broken(JSON.stringify({ id: "home", type: "page", data: { slots: {} } }), /not a valid graph/);
    await writeFile(join(dir, "page", "route%3A%2Fpricing.json"), JSON.stringify({ id: "route:/pricing", type: "page", data: {} }));
    await assert.rejects(readSnapshot(dir), refuses(/more than one type directory/));
    await rm(join(dir, "page", "route%3A%2Fpricing.json"));
    await rm(join(dir, "enid-base.json"));
    await assert.rejects(readSnapshot(dir), refuses(/Run enid pull/));
  });
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(`\n${passed} tests passed`);
