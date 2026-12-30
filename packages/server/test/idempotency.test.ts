/**
 * The in-memory idempotency store: bounded memory for repeated calls (T-30).
 * Run: tsx test/idempotency.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { CAPABILITIES, defineAction, type Capability } from "@enidjs/core";
import { actionRunner, memoryIdempotencyStore, type IdempotencyStore, type StoredResult } from "../src/index";
import { IDEMPOTENCY_MAX_AGE_MS, IDEMPOTENCY_MAX_BYTES, onlyReads } from "../src/idempotency";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const key = (n: number | string) => `key-0000-0000-${String(n).padStart(6, "0")}`;
const scope = (caller: string, action = "a.b") => `site|${caller}|${action}`;
const write = (output: unknown = "done"): StoredResult => ({ requestHash: "h", result: { ok: true, output, replayed: false } });
const read = (output: unknown = "done"): StoredResult => ({ ...write(output), read: true });

/** One completed call. */
async function run(store: IdempotencyStore, s: string, k: string, stored: StoredResult) {
  assert.equal((await store.claim(s, k, "h")).state, "claimed");
  await store.complete(s, k, stored);
}
/** Whether a key is remembered. Leaves the store as it was. */
async function remembers(store: IdempotencyStore, s: string, k: string) {
  const c = await store.claim(s, k, "h");
  if (c.state === "claimed") await store.release(s, k);
  return c.state === "done";
}
async function countKept(store: IdempotencyStore, s: string, n: number) {
  let kept = 0;
  for (let i = 0; i < n; i++) if (await remembers(store, s, key(i))) kept++;
  return kept;
}

/* ---------------- age ---------------- */

await test("a repeated key gets the stored result until the age limit, and runs again after it", async () => {
  let now = 1_000;
  const store = memoryIdempotencyStore({ now: () => now });
  const stored = write({ id: 7 });
  await run(store, scope("user:ada"), key(1), stored);
  now += IDEMPOTENCY_MAX_AGE_MS - 1;
  assert.deepEqual(await store.claim(scope("user:ada"), key(1), "h"), { state: "done", stored });
  now += 1;
  assert.equal((await store.claim(scope("user:ada"), key(1), "h")).state, "claimed");
});

await test("the age counts from when the call completed, and a repeat does not extend it", async () => {
  let now = 0;
  const store = memoryIdempotencyStore({ maxAgeMs: 100, now: () => now });
  await store.claim(scope("user:ada"), key(1), "h");
  now = 90;
  await store.complete(scope("user:ada"), key(1), write());
  now = 189;
  assert.equal(await remembers(store, scope("user:ada"), key(1)), true);
  now = 190;
  assert.equal(await remembers(store, scope("user:ada"), key(1)), false);
});

await test("a call still running is never forgotten, however old it is or full the store", async () => {
  let now = 0;
  const store = memoryIdempotencyStore({ maxAgeMs: 100, maxBytes: 20_000, now: () => now });
  await store.claim(scope("user:ada"), key("run"), "h");
  now = 1_000_000;
  for (let i = 0; i < 200; i++) await run(store, scope("user:ada"), key(i), write("x".repeat(500)));
  assert.equal((await store.claim(scope("user:ada"), key("run"), "h")).state, "in_progress");
  await store.complete(scope("user:ada"), key("run"), write("late"));
  assert.equal((await store.claim(scope("user:ada"), key("run"), "h")).state, "done");
});

/* ---------------- size ---------------- */

await test("results past the size limit are forgotten, oldest first, whether many or large", async () => {
  for (const output of ["", "x".repeat(2_000), { rows: Array.from({ length: 200 }, () => ({})) }, new Uint8Array(4_000)]) {
    const store = memoryIdempotencyStore({ maxBytes: 100_000 });
    for (let i = 0; i < 300; i++) await run(store, scope("user:ada"), key(i), write(output));
    const kept = await countKept(store, scope("user:ada"), 300);
    assert.ok(kept > 0 && kept < 100, `${kept} kept`);
    assert.equal(await remembers(store, scope("user:ada"), key(299)), true, "the newest stays");
    assert.equal(await remembers(store, scope("user:ada"), key(299 - kept)), false, "the oldest went");
  }
});

await test("a result that holds itself is measured and kept", async () => {
  const store = memoryIdempotencyStore();
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  await run(store, scope("user:ada"), key(1), write(loop));
  assert.equal(await remembers(store, scope("user:ada"), key(1)), true);
});

await test("with the default limit, far more than it holds passes through and it keeps the newest part", async () => {
  const store = memoryIdempotencyStore();
  const perCall = 200_000;
  const calls = Math.ceil((IDEMPOTENCY_MAX_BYTES / (2 * perCall)) * 5);
  for (let i = 0; i < calls; i++) await run(store, scope("external-agent:anonymous"), key(i), read(String(i).padEnd(perCall, "x")));
  const kept = await countKept(store, scope("external-agent:anonymous"), calls);
  assert.ok(kept > 0 && kept * perCall * 2 <= IDEMPOTENCY_MAX_BYTES, `${kept} of ${calls} kept`);
});

await test("one result larger than the store: a write is not run again and says why, a read is", async () => {
  const store = memoryIdempotencyStore({ maxBytes: 20_000 });
  await run(store, scope("user:bob"), key(9), write());
  await run(store, scope("user:ada"), key(1), write("x".repeat(50_000)));
  await run(store, scope("user:ada"), key(2), read("x".repeat(50_000)));
  const c = await store.claim(scope("user:ada"), key(1), "h");
  assert.ok(c.state === "done" && !c.stored.result.ok);
  assert.equal(c.stored.requestHash, "h");
  assert.match(c.stored.result.error, /already ran.*too large to keep/);
  assert.equal(await remembers(store, scope("user:ada"), key(2)), false);
  assert.equal(await remembers(store, scope("user:bob"), key(9)), true, "nobody else's result went for it");
});

/* ---------------- one caller and another ---------------- */

await test("a caller that fills the store loses its own results, not another caller's writes", async () => {
  const store = memoryIdempotencyStore({ maxBytes: 100_000 });
  for (let i = 0; i < 10; i++) await run(store, scope("user:ada"), key(i), write());
  // Each under an action of its own: they still count as one caller.
  for (let i = 0; i < 1_000; i++) await run(store, scope("user:bob", `a.${i}`), key(i), write("x".repeat(300)));
  assert.equal(await countKept(store, scope("user:ada"), 10), 10);
  assert.equal(await remembers(store, scope("user:bob", "a.0"), key(0)), false);
});

await test("reads never push out a write, from however many callers they come", async () => {
  const store = memoryIdempotencyStore({ maxBytes: 100_000 });
  for (let i = 0; i < 20; i++) await run(store, scope("user:ada"), key(i), write());
  for (let i = 0; i < 1_000; i++) await run(store, scope(`external-agent:site-${i}.example`), key(i), read("x".repeat(300)));
  assert.equal(await countKept(store, scope("user:ada"), 20), 20);
});

await test("a caller's reads go before anyone's writes, and another caller's fewer reads stay", async () => {
  const store = memoryIdempotencyStore({ maxBytes: 100_000 });
  await run(store, scope("user:ada"), key(1), read());
  for (let i = 0; i < 500; i++) await run(store, scope("external-agent:anonymous"), key(i), read("x".repeat(300)));
  assert.equal(await remembers(store, scope("user:ada"), key(1)), true);
});

await test("a caller id that holds the separator is still one caller, and never another", async () => {
  const store = memoryIdempotencyStore({ maxBytes: 100_000 });
  await run(store, scope("user:a"), key(1), write());
  for (let i = 0; i < 500; i++) await run(store, scope("user:a|b", `a.${i}`), key(i), write("x".repeat(300)));
  assert.equal(await remembers(store, scope("user:a"), key(1)), true);
});

/* ---------------- release, limits, reads ---------------- */

await test("a released key runs again, and leaves nothing counted", async () => {
  const store = memoryIdempotencyStore({ maxBytes: 20_000 });
  for (let i = 0; i < 100; i++) {
    await run(store, scope("user:ada"), key(1), write("x".repeat(1_000)));
    await store.release(scope("user:ada"), key(1));
  }
  await run(store, scope("user:ada"), key(2), write());
  await run(store, scope("user:ada"), key(3), write());
  assert.equal(await remembers(store, scope("user:ada"), key(1)), false);
  assert.equal(await remembers(store, scope("user:ada"), key(2)), true);
});

await test("a limit that would not limit is refused", () => {
  for (const n of [0, -1, NaN, Infinity]) {
    assert.throws(() => memoryIdempotencyStore({ maxAgeMs: n }), /maxAgeMs must be a number above 0/);
    assert.throws(() => memoryIdempotencyStore({ maxBytes: n }), /maxBytes must be a number above 0/);
  }
});

await test("only the capabilities named as reads count as reads", () => {
  assert.deepEqual(
    CAPABILITIES.filter((c: Capability) => onlyReads(c)),
    ["graph.read", "data.read", "records.own.read", "leads.read", "analytics.read", "backend.read"],
  );
});

/* ---------------- through the runner ---------------- */

await test("through the runner: public reads do not make another caller's write run twice", async () => {
  let writes = 0;
  const save = defineAction({
    id: "notes.save",
    description: "Save a note",
    input: z.object({}),
    requires: "data.write",
    run: () => ({ saved: ++writes }),
  });
  const page = defineAction({
    id: "site.page",
    description: "A page",
    input: z.object({}),
    requires: "graph.read",
    expose: "anonymous",
    output: z.object({ text: z.string() }).strict(),
    objectives: { p95Ms: 200, errorRate: 0.01 },
    run: () => ({ text: "x".repeat(2_000) }),
  });
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["data.write"] });
  const anyone = dir.add({ type: "external-agent", id: "anonymous" }, { granted: ["graph.read"] });
  const runner = actionRunner({
    projectId: "site",
    actions: [save, page],
    policy: dir,
    control: new MemoryStore(),
    idempotency: memoryIdempotencyStore({ maxBytes: 100_000 }),
    audit: async () => undefined,
  });
  await runner.call("notes.save", {}, owner, key("save"));
  for (let i = 0; i < 300; i++) assert.equal((await runner.call("site.page", {}, anyone, key(i))).ok, true);
  assert.deepEqual(await runner.call("notes.save", {}, owner, key("save")), { ok: true, output: { saved: 1 }, replayed: true });
  assert.equal(writes, 1);
  const last = await runner.call("site.page", {}, anyone, key(299));
  assert.ok(last.ok && last.replayed, "a recent read is still replayed");
  const first = await runner.call("site.page", {}, anyone, key(0));
  assert.ok(first.ok && !first.replayed, "an old one ran again");
});

console.log(`\n${passed} idempotency tests passed`);
