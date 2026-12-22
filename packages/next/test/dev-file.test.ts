/**
 * The dev store's snapshot file across processes (next dev runs the app in several): writes from
 * processes running at once are all kept, a process sees what another saved, a lock left by a
 * stopped process is taken over at once, and one held by a live process is not. Loading an app
 * takes no lock: next dev loads it in short-lived workers too, which it stops at any moment.
 * Run: ENID_DEV=1 tsx test/dev-file.test.ts
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { devStore } from "@enidjs/server";
import { createEnidApp } from "../src/app";
import { snapshotFile } from "../src/dev-file";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const dir = mkdtempSync(join(tmpdir(), "enid-dev-file-"));
const child = fileURLToPath(new URL("./dev-file.child.ts", import.meta.url));
/** A process that takes the file's lock and keeps it until it is killed; resolves once it has it. */
const holder = (file: string) =>
  new Promise<ChildProcess>((resolve, reject) => {
    const p = spawn(process.execPath, ["--import", "tsx", child, file, "holder", "hold"], { stdio: ["ignore", "pipe", "inherit"] });
    p.stdout.once("data", () => resolve(p));
    p.once("exit", (code) => reject(new Error(`the holder exited ${code}`)));
  });
const kill = (p: ChildProcess) =>
  new Promise<void>((resolve) => {
    p.once("exit", () => resolve());
    p.kill("SIGKILL");
  });
/** How long one operation under the file's lock takes, in ms. */
const timed = async (file: string, staleMs?: number) => {
  const from = performance.now();
  await snapshotFile(file, staleMs === undefined ? {} : { staleMs }).exclusive(async () => undefined);
  return performance.now() - from;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
    const second = snapshotFile(file).exclusive(async () => void order.push("second"));
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first in", "first out", "second"]);
    order = [];
  });

  await test("a lock whose process was killed is taken over at once", async () => {
    const file = join(dir, "killed", "dev-store.json");
    await kill(await holder(file));
    assert.ok(existsSync(`${file}.lock`), "the killed process left its lock");
    const ms = await timed(file);
    assert.ok(ms < 1000, `waited ${Math.round(ms)} ms`);
    assert.deepEqual(readdirSync(join(dir, "killed")), [], "nothing is left behind");
  });

  await test("many processes meeting a killed one's lock: one takes over at a time, every write is kept", async () => {
    const file = join(dir, "takeover", "dev-store.json");
    for (let round = 0; round < 3; round++) {
      const dead = await holder(file);
      const writers = ["a", "b", "c", "d"].map((n) => run(file, `${n}${round}`, 10));
      await sleep(400); // they are all waiting for it
      await kill(dead);
      await Promise.all(writers);
    }
    const saved = JSON.parse(readFileSync(file, "utf8")) as { audit: { actor: { id: string }; action: string }[] };
    assert.equal(new Set(saved.audit.map((e) => `${e.actor.id}:${e.action}`)).size, 120);
  });

  await test("a live process keeps its lock however long it holds it", async () => {
    const file = join(dir, "live", "dev-store.json");
    let inside = false;
    const long = snapshotFile(file, { staleMs: 300 }).exclusive(async () => {
      inside = true;
      await sleep(1200);
      inside = false;
    });
    await sleep(50);
    assert.ok(inside);
    await snapshotFile(file, { staleMs: 300 }).exclusive(async () => assert.equal(inside, false, "it waited for the live holder"));
    await long;
  });

  await test("a reused pid, and a pid on another machine, are not evidence: the lock goes when nobody has renewed it", async () => {
    const file = join(dir, "reused", "dev-store.json");
    await kill(await holder(file));
    const left = JSON.parse(readFileSync(`${file}.lock`, "utf8")) as { id: string; pid: number; host: string };
    for (const owner of [
      { ...left, id: "reused", pid: process.pid }, // now another, live, process has that pid
      { ...left, id: "elsewhere", host: "another-machine" }, // gone here, but it may run there
    ]) {
      writeFileSync(`${file}.lock`, JSON.stringify(owner));
      const ms = await timed(file, 500);
      assert.ok(ms > 300 && ms < 3000, `${owner.id}: waited ${Math.round(ms)} ms`);
    }
  });

  await test("a process that lost its lock while it was stopped does not save over the others", async () => {
    const file = join(dir, "lost", "dev-store.json");
    const late = snapshotFile(file);
    await assert.rejects(
      late.exclusive(async () => {
        rmSync(`${file}.lock`);
        await snapshotFile(file).exclusive(async () => writeFileSync(file, "theirs"));
        await late.save("mine");
      }),
      /taken over.*Try again/s,
    );
    assert.equal(readFileSync(file, "utf8"), "theirs");
  });

  await test("calls on one snapshot file run one at a time, so each is held to its own lock", async () => {
    const file = join(dir, "calls", "dev-store.json");
    const disk = snapshotFile(file);
    await disk.exclusive(() => disk.save("[]"));
    const add = async (who: string) => JSON.stringify([...(JSON.parse((await disk.load()) ?? "[]") as string[]), who]);
    /** Ages the lock, as when the machine slept, and gives the others time to act on it. */
    const slept = async () => {
      const old = new Date(Date.now() - 60_000);
      utimesSync(`${file}.lock`, old, old);
      await sleep(200);
    };
    const adds = (who: string, meanwhile: () => Promise<void>) =>
      disk.exclusive(async () => {
        const mine = await add(who);
        await meanwhile();
        await disk.save(mine);
      });
    // Nobody else is there: a second call in this process waits, and does not take the first one's lock.
    await Promise.all([adds("a", slept), adds("b", async () => undefined)]);
    assert.equal(readFileSync(file, "utf8"), '["a","b"]');
    // Another process takes the lock over meanwhile: the first call is refused, and the second is not.
    const other = snapshotFile(file);
    const [first, second] = await Promise.allSettled([
      adds("c", async () => {
        const theirs = other.exclusive(async () => other.save(await add("theirs")));
        await slept();
        await theirs;
      }),
      adds("d", async () => undefined),
    ]);
    assert.match(String(first.status === "rejected" && first.reason), /taken over.*Try again/s);
    assert.equal(second.status, "fulfilled");
    assert.equal(readFileSync(file, "utf8"), '["a","b","theirs","d"]');
  });

  await test("whenever a lock is taken over during a save, the later save stays and the new lock is left alone", async () => {
    const file = join(dir, "moments", "dev-store.json");
    const disk = snapshotFile(file);
    const theirs = JSON.stringify({ id: "theirs", pid: process.pid, host: "another-machine" });
    /** Takes the lock over and saves, all at one moment: the given number of event loop turns from now. */
    const takeOver = async (turns: number) => {
      for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
      if (!existsSync(`${file}.lock`)) return false;
      writeFileSync(`${file}.lock`, theirs);
      writeFileSync(file, "theirs");
      return true;
    };
    for (let round = 0; round < 300; round++) {
      let taken: Promise<boolean> | undefined;
      const mine = disk.exclusive(async () => {
        taken = takeOver(round % 100);
        await disk.save("mine");
      });
      await mine.catch((e: Error) => assert.match(e.message, /taken over/));
      if (!(await taken)) continue; // the call was already over
      assert.equal(readFileSync(file, "utf8"), "theirs", `round ${round}`);
      assert.equal(readFileSync(`${file}.lock`, "utf8"), theirs, `round ${round}`);
      rmSync(`${file}.lock`);
    }
  });

  await test("a process that lost its lock just after its save reads the file again next time", async () => {
    const file = join(dir, "stamps", "dev-store.json");
    const disk = snapshotFile(file);
    const seen = await disk.exclusive(async () => {
      await disk.save("mine");
      writeFileSync(`${file}.lock`, "another process");
      writeFileSync(file, "theirs");
      return await disk.stamp(); // what the dev store remembers as its own save
    });
    rmSync(`${file}.lock`);
    assert.notEqual(await disk.stamp(), seen, "their save shows as a change");
  });

  await test("loading an app takes no lock and writes nothing; its first use does", async () => {
    const file = join(dir, "loaded", "dev-store.json");
    const app = createEnidApp({ projectId: "loaded", devStoreFile: file });
    await sleep(300);
    assert.ok(!existsSync(join(dir, "loaded")), "nothing was opened");
    const health = await app.GET(new Request("http://localhost:3000/_enid/health"), { params: Promise.resolve({ path: ["health"] }) });
    assert.equal(health.status, 200);
    await app.ready;
    assert.ok(existsSync(file), "the first request set the site up");
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} tests passed`);
