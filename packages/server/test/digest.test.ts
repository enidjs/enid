/**
 * The daily digest and urgent notices (BUILD_PLAN M4-5; design E7, E8): once a day at 08:00 in the
 * site's time zone, idempotent across ticks; no personal value in any payload; a tainted intent
 * marked; urgent notices sent at once and listed in the next digest; reading needs graph.read.
 * Run: tsx test/digest.test.ts
 */
import assert from "node:assert/strict";
import { DIGEST_JOB, URGENT_JOB, type Digest } from "@enidjs/core";
import { digestReader, digestService, localTime, PolicyDeniedError } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
// Canaries: personal values that must never reach a payload.
const EMAIL = "jane.canary@example.org";
const PHONE = "+44 7700 900123";

async function world(start: string) {
  const store = new MemoryStore();
  store.bootstrap(P);
  const base = (await store.getPublishedVersion(P, "production")) as string;
  const open = (intent: string, tainted = false) =>
    store.createChangeSet({
      projectId: P,
      baseVersion: base,
      actor: { type: "agent", id: "core.copy" },
      intent,
      ops: [{ op: "setField", nodeId: "home", path: ["title"], value: "Roofs" }],
      status: "awaiting_approval",
      classification: { rung: 0, riskClass: "content", destructive: false, touched: ["home"] },
      findings: [{ level: "warning", step: "quality", code: "artifact.text", message: "TODO left in the title." }],
      tainted,
    });
  let now = Date.parse(start);
  const digest = digestService({
    projectId: P,
    changeSets: store,
    digests: store,
    outbox: store,
    timeZone: "Asia/Tokyo",
    now: () => new Date(now),
  });
  return { store, open, digest, at: (iso: string) => void (now = Date.parse(iso)) };
}

const jobs = (store: InstanceType<typeof MemoryStore>, kind: string) => store.outbox.filter((j) => j.kind === kind);

await test("the digest is built once a day at 08:00 in the site's time zone; a repeated tick sends nothing", async () => {
  // 22:30 UTC is 07:30 in Tokyo: not yet.
  const w = await world("2026-11-29T22:30:00Z");
  await w.open("Fix the roofing page title");
  assert.deepEqual(await w.digest.tick(), { day: "2026-11-30", sent: false });
  assert.equal(jobs(w.store, DIGEST_JOB).length, 0);
  // 23:00 UTC is 08:00 in Tokyo, on the 30th.
  w.at("2026-11-29T23:00:00Z");
  assert.deepEqual(await w.digest.tick(), { day: "2026-11-30", sent: true });
  w.at("2026-11-30T02:00:00Z");
  assert.deepEqual(await w.digest.tick(), { day: "2026-11-30", sent: false }, "a later tick the same day sends nothing");
  assert.equal(jobs(w.store, DIGEST_JOB).length, 1, "one job for the day");
  const stored = (await w.store.getDigest(P, "2026-11-30")) as Digest;
  assert.equal(stored.open.length, 1);
  assert.equal(stored.open[0]?.warnings, 1);
  assert.equal(localTime(new Date("2026-11-29T23:00:00Z"), "Asia/Tokyo").hour, 8);
});

await test("two ticks at once store one digest and send one job", async () => {
  const w = await world("2026-11-29T23:05:00Z");
  await w.open("A change");
  const both = await Promise.all([w.digest.tick(), w.digest.tick()]);
  assert.equal(both.filter((r) => r.sent).length, 1);
  assert.equal(jobs(w.store, DIGEST_JOB).length, 1);
});

await test("a payload holds no personal value, and a tainted intent is marked", async () => {
  const w = await world("2026-11-29T23:00:00Z");
  await w.open(`Reply to ${EMAIL} about the quote, or call ${PHONE}`, true);
  await w.digest.urgent({ kind: "security_waiting", summary: `Grant access for ${EMAIL}`, link: "/_enid/approvals" });
  await w.digest.tick();
  for (const j of w.store.outbox) {
    const body = JSON.stringify(j.payload);
    assert.ok(!body.includes(EMAIL) && !body.includes("jane.canary"), `no email in ${j.kind}`);
    assert.ok(!body.includes("7700 900123") && !body.includes("7700900123"), `no phone in ${j.kind}`);
    assert.equal(j.recordId, null, "a job with no record");
  }
  const digest = JSON.parse(jobs(w.store, DIGEST_JOB)[0]?.payload.json ?? "{}") as Digest;
  assert.equal(digest.open[0]?.tainted, true);
  assert.match(digest.open[0]?.intent ?? "", /^\[written by a run that read untrusted content\] /);
  assert.match(jobs(w.store, DIGEST_JOB)[0]?.payload.text ?? "", /Waiting for a person \(1\)/);
});

await test("an urgent notice is enqueued at once, and the next digest lists it", async () => {
  const w = await world("2026-11-29T12:00:00Z");
  await w.digest.urgent({ kind: "budget_stopped", summary: "Run r1 of agent:copy was stopped by its budget.", runId: "r1" });
  assert.equal(jobs(w.store, URGENT_JOB).length, 1, "sent before any tick");
  assert.equal(jobs(w.store, URGENT_JOB)[0]?.payload.kind, "budget_stopped");
  w.at("2026-11-29T23:00:00Z");
  await w.digest.tick();
  const d = (await w.store.getDigest(P, "2026-11-30")) as Digest;
  assert.deepEqual(
    d.urgent.map((u) => u.kind),
    ["budget_stopped"],
  );
  // The next day's digest lists only what came after.
  w.at("2026-11-30T23:00:00Z");
  await w.digest.tick();
  assert.deepEqual((await w.store.getDigest(P, "2026-12-01"))?.urgent, []);
});

await test("reading digests needs graph.read, decided by decide()", async () => {
  const w = await world("2026-11-29T23:00:00Z");
  await w.digest.tick();
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["graph.read"] });
  const nobody = dir.add({ type: "user", id: "nobody" }, { role: "viewer", granted: [] });
  const reader = digestReader({ digests: w.store, policy: dir });
  assert.equal((await reader.list(P, owner)).length, 1);
  await assert.rejects(reader.list(P, nobody), (e: Error) => e instanceof PolicyDeniedError);
  assert.throws(
    () => digestService({ projectId: P, changeSets: w.store, digests: w.store, outbox: w.store, timeZone: "Mars/Olympus" }),
    /time zone/,
  );
});

console.log(`\n${passed} tests passed`);
