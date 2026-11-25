/**
 * A storage that fails is tried again (M3-14 follow-up): createEnidApp forgets a failed attempt
 * and the next call tries again, at most once a second, so a database that was down when the app
 * started does not leave it broken; /_enid/health answers 503 until the storage is connected and
 * set up, without saying why.
 * Run: tsx test/storage-retry.test.ts
 */
import assert from "node:assert/strict";
import { devStore } from "@enidjs/server";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type App = ReturnType<typeof createEnidApp>;
const health = async (app: App) => {
  const r = await app.GET(new Request("http://localhost:3000/_enid/health"), { params: Promise.resolve({ path: ["health"] }) });
  return { status: r.status, body: (await r.json()) as unknown };
};
// The failures are logged on purpose; keep the test's output readable.
const logged: string[] = [];
const error = console.error;
console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));

try {
  await test("a storage that fails twice is tried again after a backoff that doubles, and then serves", async () => {
    let calls = 0;
    const store = await devStore();
    const app = createEnidApp({
      projectId: "retry",
      inline: false,
      storage: () => {
        calls++;
        if (calls <= 2) throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
        return store;
      },
    });
    await assert.rejects(app.ready, /ECONNREFUSED/);
    assert.equal(calls, 1);
    // Within the second, every call fails at once and shares the last failure: no new attempt.
    for (let i = 0; i < 5; i++) assert.deepEqual(await health(app), { status: 503, body: { ok: false } }, "no reason in the body");
    assert.equal(calls, 1, "no attempt within a second of the last failure");
    await sleep(1100);
    assert.equal((await health(app)).status, 503);
    assert.equal(calls, 2, "the second attempt, after 1 s");
    await sleep(1100);
    assert.equal((await health(app)).status, 503);
    assert.equal(calls, 2, "the backoff doubled to 2 s: no attempt yet");
    await sleep(1000);
    const [a, b] = await Promise.all([health(app), health(app)]);
    assert.deepEqual(a, { status: 200, body: { ok: true } });
    assert.equal(b.status, 200);
    assert.equal(calls, 3, "concurrent checks share one attempt");
    assert.ok(await store.getPublishedVersion("retry", "production"), "the setup ran once the storage was there");
    assert.equal((await health(app)).status, 200);
    assert.equal(calls, 3, "a storage that holds is kept");
    assert.deepEqual(
      logged.filter((l) => l.includes("ECONNREFUSED 10.0.0.5")),
      [
        "enid: opening the storage failed (connect ECONNREFUSED 10.0.0.5:5432). Trying again in 1 s.",
        "enid: opening the storage failed (connect ECONNREFUSED 10.0.0.5:5432). Trying again in 2 s.",
      ],
      "each failure goes to the server's log once, with its reason",
    );
  });

  await test("a setup that cannot succeed runs once: health checks do not run it again", async () => {
    const store = await devStore();
    const app = createEnidApp({
      projectId: "bad-seed",
      inline: false,
      storage: store,
      initialGraph: () => ({ home: { type: "page", data: { slots: { main: [{ id: "x", component: "nope@1", props: {} }] } } } }),
    });
    await assert.rejects(app.ready, /initialGraph does not validate/);
    const proposals = () => [...store.sets.values()].filter((c) => c.projectId === "bad-seed").length;
    assert.equal(proposals(), 1);
    for (let i = 0; i < 5; i++) assert.equal((await health(app)).status, 503);
    await sleep(1100);
    for (let i = 0; i < 3; i++) assert.equal((await health(app)).status, 503);
    assert.equal(proposals(), 1, "no change set (and no audit entry) per health check: the failure needs a restart");
    assert.ok(
      logged.some((l) =>
        /^enid: setting up the site failed \(createEnidApp initialGraph does not validate.*Fix it, then start the app again\.$/s.test(l),
      ),
    );
  });

  await test("health waits at most 2 seconds for an attempt that hangs", async () => {
    const app = createEnidApp({ projectId: "hang", inline: false, storage: () => new Promise(() => undefined) });
    const started = Date.now();
    assert.equal((await health(app)).status, 503);
    const took = Date.now() - started;
    assert.ok(took >= 1900 && took < 3000, `took ${took} ms`);
  });

  await test("a storage that works answers health with 200 at once", async () => {
    const app = createEnidApp({ projectId: "fine", inline: false, storage: await devStore() });
    await app.ready;
    assert.deepEqual(await health(app), { status: 200, body: { ok: true } });
  });
} finally {
  console.error = error;
}
console.log(`\n${passed} tests passed`);
