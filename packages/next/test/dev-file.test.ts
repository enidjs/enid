/**
 * The dev store's snapshot file across processes (next dev runs the app in several): writes from
 * processes running at once are all kept, a process sees what another saved, and a lock left by a
 * stopped process is taken over.
 * Run: tsx test/dev-file.test.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { devStore } from "@enidjs/server";
import { snapshotFile } from "../src/dev-file";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const dir = mkdtempSync(join(tmpdir(), "enid-dev-file-"));
const child = fileURLToPath(new URL("./dev-file.child.ts", import.meta.url));
const run = (file: string, name: string, count: number) =>
  new Promise<void>((resolve, reject) => {
    const p = spawn(process.execPath, ["--import", "tsx", child, file, name, String(count)], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${name} exited ${code}: ${err}`))));
  });

try {
  await test("four processes writing at once: every write is kept", async () => {
    const file = join(dir, "race", "dev-store.json");
    await Promise.all(["p1", "p2", "p3", "p4"].map((n) => run(file, n, 25)));
    const saved = JSON.parse(readFileSync(file, "utf8")) as { audit: { actor: { id: string }; action: string }[] };
    const kept = new Set(saved.audit.map((e) => `${e.actor.id}:${e.action}`));
    assert.equal(kept.size, 100, `kept ${kept.size} of 100`);
  });

  await test("a store that opened first sees what another process saved later", async () => {
    const file = join(dir, "seen", "dev-store.json");
    const early = await devStore({ persistence: snapshotFile(file), nodeEnv: "development" });
    assert.equal(early.audit.length, 0);
    await run(file, "later", 3);
    assert.equal(await early.getPublishedVersion("site", "production"), null);
    assert.equal(early.audit.length, 3, "its next operation reloaded the snapshot");
  });

  await test("a lock left by a stopped process is taken over; a fresh one is waited for", async () => {
    const file = join(dir, "stale", "dev-store.json");
    const persistence = snapshotFile(file);
    await persistence.exclusive?.(async () => undefined); // creates the folder
    writeFileSync(`${file}.lock`, "99999");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    const store = await devStore({ persistence, nodeEnv: "development" });
    await store.appendAudit({
      at: new Date().toISOString(),
      projectId: "site",
      actor: { type: "user", id: "u" },
      action: "after.stale",
      decision: "allow",
    });
    let order: string[] = [];
    const first = persistence.exclusive?.(async () => {
      order.push("first in");
      await new Promise((r) => setTimeout(r, 200));
      order.push("first out");
    });
    await new Promise((r) => setTimeout(r, 20));
    const second = persistence.exclusive?.(async () => void order.push("second"));
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first in", "first out", "second"]);
    order = [];
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} tests passed`);
