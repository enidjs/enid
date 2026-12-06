/**
 * The email request's work runs after the response through Next.js's after(), so a serverless host
 * keeps the function alive for it (production audit, December 2026). Run: tsx test/after-response.test.ts
 */
import assert from "node:assert/strict";
import { after } from "next/server";
import { afterResponse } from "../src/after-response";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const unhandled: unknown[] = [];
process.on("unhandledRejection", (e) => unhandled.push(e));
const tick = () => new Promise((r) => setTimeout(r, 10));

await test("in a request, the work is handed to after(), which keeps it alive past the response", async () => {
  const scheduled: (() => Promise<unknown>)[] = [];
  let sent = false;
  afterResponse(
    (async () => {
      await tick();
      sent = true;
    })(),
    (task) => scheduled.push(task),
  );
  assert.equal(scheduled.length, 1);
  await (scheduled[0] as () => Promise<unknown>)();
  assert.equal(sent, true, "the task after() waits on is the work itself");
});

await test("a failure is not an unhandled rejection, whether after() takes the work or not", async () => {
  const scheduled: (() => Promise<unknown>)[] = [];
  afterResponse(Promise.reject(new Error("mail down")), (task) => scheduled.push(task));
  assert.equal(await (scheduled[0] as () => Promise<unknown>)(), undefined);
  afterResponse(Promise.reject(new Error("mail down")), () => {
    throw new Error("outside a request");
  });
  await tick();
  assert.deepEqual(unhandled, []);
});

await test("outside a request Next.js's own after() refuses, and the work still runs", async () => {
  assert.throws(() => after(() => undefined));
  let sent = false;
  afterResponse(
    (async () => {
      sent = true;
    })(),
  );
  await tick();
  assert.equal(sent, true);
  assert.deepEqual(unhandled, []);
});

console.log(`\n${passed} tests passed`);
