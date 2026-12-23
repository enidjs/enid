/**
 * The daily digest and urgent notices (BUILD_PLAN M4-5; design E7, E8): once a day at 08:00 in the
 * site's time zone, idempotent across ticks; no personal value in any payload; a tainted intent
 * marked; urgent notices sent at once and listed in the next digest; reading needs graph.read;
 * backend writes waiting for a person, and those that ended uncertain since the last digest, listed
 * by their sentence, a sealed one by its operation alone (B1-5b).
 * Run: tsx test/digest.test.ts
 */
import assert from "node:assert/strict";
import {
  DIGEST_JOB,
  DIGEST_PAYLOAD_MAX,
  digestText,
  fitDigest,
  URGENT_JOB,
  withoutContacts,
  type Digest,
  type NewBackendOperation,
} from "@enidjs/core";
import { digestReader, digestService, localTime, memoryBackendOperations, PolicyDeniedError } from "../src/index";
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

await test("a waiting change is told of at once, once in ten minutes, and is not repeated among the digest's urgent notices", async () => {
  const w = await world("2026-11-29T12:00:00Z");
  const waits = () => w.digest.urgent({ kind: "change_waiting", summary: "A change by claude, acting for owner, waits for a person." });
  await Promise.all(Array.from({ length: 20 }, waits));
  w.at("2026-11-29T12:09:59Z");
  await waits();
  assert.equal(jobs(w.store, URGENT_JOB).length, 1, "however many it proposes");
  await w.digest.urgent({ kind: "security_waiting", summary: "Grant access" });
  assert.equal(jobs(w.store, URGENT_JOB).length, 2, "another kind is never held back");
  w.at("2026-11-29T12:10:01Z");
  await waits();
  assert.equal(jobs(w.store, URGENT_JOB).length, 3);
  w.at("2026-11-29T23:00:00Z");
  await w.digest.tick();
  assert.deepEqual(
    ((await w.store.getDigest(P, "2026-11-30")) as Digest).urgent.map((u) => u.kind),
    ["security_waiting"],
  );
});

await test("review of 31e1b6e: an urgent notice's intent is marked when tainted, with contacts removed; its summary keeps ids", async () => {
  const w = await world("2026-11-29T12:00:00Z");
  const runId = "3f2a1b7c-1234-4abc-8def-123456789abc";
  await w.digest.urgent({
    kind: "security_waiting",
    summary: `Security change ${runId} waits.`,
    intent: `Write to ${EMAIL}`,
    tainted: true,
  });
  const n = JSON.parse(jobs(w.store, URGENT_JOB)[0]?.payload.json ?? "{}") as { summary: string; intent: string; tainted: boolean };
  assert.equal(n.summary, `Security change ${runId} waits.`, "an id is not taken for a phone number");
  assert.match(n.intent, /^\[written by a run that read untrusted content\] Write to \[removed\]$/);
  assert.equal(n.tainted, true);
  assert.match(jobs(w.store, URGENT_JOB)[0]?.payload.text ?? "", /\[written by a run that read untrusted content\]/);
  // Dates and ids stay; numbers that stand alone like a phone go.
  assert.equal(withoutContacts("Open late on 2026-12-24, see /blog/2026/12/24"), "Open late on 2026-12-24, see /blog/2026/12/24");
  assert.equal(withoutContacts(`Call (0113) 496 0000 or ${PHONE}`), "Call [removed] or [removed]");
});

await test("taking contacts out of a long text takes time in proportion to it, and still finds every one", async () => {
  for (const bit of ["a.", "a", "1- ", "1 ", "a@", "9"]) {
    const long = bit.repeat(Math.ceil(250_000 / bit.length));
    const from = performance.now();
    const out = withoutContacts(`${long} ${EMAIL} ${long} (0113) 496 0000`);
    const ms = performance.now() - from;
    assert.ok(ms < 2000, `${JSON.stringify(bit)}: ${Math.round(ms)} ms`);
    assert.ok(!out.includes(EMAIL) && !out.includes("496 0000"), bit);
  }
  assert.equal(withoutContacts("a@b@c.example, <x.y+z@d.example> (e@f.example)"), "a@[removed] <[removed]> ([removed])");
});

await test("review of 31e1b6e: a busy day's digest is cut to fit one outbox job, and says how many more there are", async () => {
  const w = await world("2026-11-29T23:00:00Z");
  for (let i = 0; i < 60; i++) await w.open(`${"A long intent about the roofing page. ".repeat(12)}${i}`);
  for (let i = 0; i < 300; i++)
    await w.digest.urgent({ kind: "budget_stopped", summary: `Run r${i} was stopped by its budget. ${"x".repeat(200)}` });
  assert.equal((await w.digest.tick()).sent, true);
  const job = jobs(w.store, DIGEST_JOB)[0];
  assert.ok(job, "the job was written");
  assert.ok(new TextEncoder().encode(JSON.stringify(job.payload)).length <= DIGEST_PAYLOAD_MAX);
  const d = JSON.parse(job.payload.json ?? "{}") as Digest;
  assert.equal(d.open.length + d.openMore, 60, "every waiting change set is counted");
  assert.equal(d.urgent.length + d.urgentMore, 300, "every urgent notice is counted");
});

await test("review of 31e1b6e: a digest stored but never queued is queued by a later tick, once", async () => {
  const w = await world("2026-11-29T23:00:00Z");
  await w.open("A change");
  const real = w.store.enqueue.bind(w.store);
  let fail = true;
  const outbox = {
    listJobs: w.store.listJobs.bind(w.store),
    enqueue: (...a: Parameters<typeof real>) => (fail ? Promise.reject(new Error("down")) : real(...a)),
  };
  let now = Date.parse("2026-11-29T23:00:00Z");
  const digest = digestService({
    projectId: P,
    changeSets: w.store,
    digests: w.store,
    outbox,
    timeZone: "Asia/Tokyo",
    now: () => new Date(now),
  });
  await assert.rejects(digest.tick(), /down/);
  fail = false;
  now += 5 * 60_000;
  assert.equal((await digest.tick()).sent, false, "too soon: the tick that stored it may still be queuing it");
  now += 10 * 60_000;
  assert.equal((await digest.tick()).sent, true, "queued again");
  now += 60 * 60_000;
  assert.equal((await digest.tick()).sent, false);
  assert.equal(jobs(w.store, DIGEST_JOB).length, 1);
});

await test("review of 31e1b6e: with no enid.digest handler, the digest is stored and not queued", async () => {
  const w = await world("2026-11-29T23:00:00Z");
  const digest = digestService({
    projectId: P,
    changeSets: w.store,
    digests: w.store,
    outbox: w.store,
    timeZone: "Asia/Tokyo",
    deliver: false,
    now: () => new Date("2026-11-29T23:00:00Z"),
  });
  assert.equal((await digest.tick()).sent, false);
  assert.ok(await w.store.getDigest(P, "2026-11-30"), "stored, to read on the page and the API");
  assert.equal(jobs(w.store, DIGEST_JOB).length, 0);
});

await test("one clock decides which urgent notices a digest lists, however far the store's clock is from the site's", async () => {
  // The store stamps jobs with the wall clock; the digest service runs on its own. Run the service
  // far in the past and far in the future of the wall clock: neither may repeat or drop a notice.
  for (const year of ["2001", "2099"]) {
    const w = await world(`${year}-03-01T12:00:00Z`);
    await w.digest.urgent({ kind: "budget_stopped", summary: "Run r1 was stopped by its budget.", runId: "r1" });
    w.at(`${year}-03-01T23:00:00Z`); // 08:00 on the 2nd in Tokyo
    await w.digest.tick();
    assert.deepEqual(
      (await w.store.getDigest(P, `${year}-03-02`))?.urgent.map((u) => u.runId),
      ["r1"],
      `${year}: listed once`,
    );
    w.at(`${year}-03-02T03:00:00Z`); // after that digest, the same day
    await w.digest.urgent({ kind: "budget_stopped", summary: "Run r2 was stopped by its budget.", runId: "r2" });
    w.at(`${year}-03-02T23:00:00Z`);
    await w.digest.tick();
    assert.deepEqual(
      (await w.store.getDigest(P, `${year}-03-03`))?.urgent.map((u) => u.runId),
      ["r2"],
      `${year}: the next digest lists only the newer notice, neither repeated nor dropped`,
    );
  }
});

await test("B1-5b: backend writes waiting, and those uncertain since the last digest, are listed; a sealed one by its id alone", async () => {
  const store = new MemoryStore();
  store.bootstrap(P);
  let now = Date.parse("2026-12-15T07:00:00Z");
  const backend = memoryBackendOperations(() => new Date(now));
  const digest = digestService({ projectId: P, changeSets: store, digests: store, outbox: store, backend, now: () => new Date(now) });
  const op = (id: string, over: Partial<NewBackendOperation> = {}): NewBackendOperation => ({
    id,
    projectId: P,
    connector: "billing",
    operation: "noteInvoice",
    kind: "write",
    input: { id: "inv_abcdefgh", flag: "late" },
    says: "Flag invoice inv_abcdefgh as late",
    sealed: null,
    actor: { type: "agent", id: "agent:site-manager" },
    runId: null,
    tainted: false,
    idempotencyKey: null,
    viaAllowance: false,
    createdAt: new Date(now).toISOString(),
    ...over,
  });
  const steps = async (id: string, list: ("approved" | "started" | "uncertain" | "succeeded")[], at: string) => {
    for (const step of list)
      await backend.appendBackendStep(P, { operationId: id, step, by: "user:owner", reason: null, status: null, at });
  };
  // Ended uncertain before the first digest: listed in it, and never again.
  await backend.insertBackendOperation(op("old-uncertain"));
  await steps("old-uncertain", ["approved", "started", "uncertain"], "2026-12-15T07:10:00Z");
  // Within the overlap before a digest: listed in it and repeated once in the next, never dropped.
  now = Date.parse("2026-12-15T07:58:00Z");
  await backend.insertBackendOperation(op("edge-uncertain"));
  await steps("edge-uncertain", ["approved", "started", "uncertain"], "");
  now = Date.parse("2026-12-15T08:00:00Z");
  await digest.tick();
  assert.deepEqual((await store.getDigest(P, "2026-12-15"))?.backend?.map((b) => b.id).sort(), ["edge-uncertain", "old-uncertain"]);

  now = Date.parse("2026-12-15T12:00:00Z");
  await backend.insertBackendOperation(op("pending-1", { says: `Send a gentle reminder to ${EMAIL} for invoice inv_abcdefgh` }));
  await backend.insertBackendOperation(op("tainted-1", { tainted: true }));
  await backend.insertBackendOperation(
    op("sealed-1", { operation: "sendReminder", input: null, says: null, sealed: { ciphertext: "AAAA", keyId: "k1" } }),
  );
  await backend.insertBackendOperation(op("delete-1", { operation: "voidInvoice", kind: "delete", says: "Void invoice inv_abcdefgh" }));
  await backend.insertBackendOperation(op("sent-1"));
  await steps("sent-1", ["approved", "started", "succeeded"], "2026-12-15T12:01:00Z");
  await backend.insertBackendOperation(op("new-uncertain"));
  await steps("new-uncertain", ["approved", "started", "uncertain"], "2026-12-15T12:02:00Z");

  now = Date.parse("2026-12-16T08:00:00Z");
  assert.deepEqual(await digest.tick(), { day: "2026-12-16", sent: true });
  const d = (await store.getDigest(P, "2026-12-16")) as Digest;
  const by = new Map((d.backend ?? []).map((b) => [b.id, b]));
  assert.deepEqual(
    [...by.keys()].sort(),
    ["delete-1", "edge-uncertain", "new-uncertain", "pending-1", "sealed-1", "tainted-1"],
    "waiting and newly uncertain (and the one in the overlap, again); not sent, not the old one",
  );
  assert.equal(by.get("new-uncertain")?.status, "uncertain");
  assert.equal(by.get("pending-1")?.status, "pending");
  assert.equal(by.get("sealed-1")?.says, null, "a sealed sentence is never in the digest");
  assert.match(by.get("tainted-1")?.says ?? "", /^\[written by a run that read untrusted content\]/);
  const payload = jobs(store, DIGEST_JOB).at(-1)?.payload ?? {};
  for (const v of Object.values(payload)) assert.ok(!v.includes(EMAIL), "no contact in the payload");
  const text = payload.text ?? "";
  assert.match(text, /Backend writes waiting for a person \(Enid cannot undo one once it is sent\):/);
  assert.match(text, /- billing\.sendReminder \(it sends personal data: read it on the approvals page\)/);
  assert.match(text, /Void invoice inv_abcdefgh \[billing\.voidInvoice, a delete, agent:agent:site-manager\]/);
  assert.match(text, /Backend writes that may or may not have arrived/);
});

await test("B1-5b: a digest with many backend writes is cut to fit one job, and counts the rest", async () => {
  const item = (i: number) => ({
    id: `op-${i}`,
    operation: "billing.noteInvoice",
    kind: "write" as const,
    status: "pending" as const,
    says: `Flag invoice inv_${String(i).padStart(8, "0")} as late ${"x".repeat(400)}`,
    tainted: false,
    actor: "agent:agent:site-manager",
    at: "2026-12-16T08:00:00Z",
    link: "/_enid/approvals",
  });
  const big: Digest = {
    day: "2026-12-16",
    timeZone: "UTC",
    generatedAt: "2026-12-16T08:00:00Z",
    open: [],
    openMore: 0,
    urgent: [],
    urgentMore: 0,
    levels: [],
    backend: Array.from({ length: 300 }, (_, i) => item(i)),
    backendMore: 0,
  };
  const fit = fitDigest(big);
  assert.ok(JSON.stringify(fit).length < DIGEST_PAYLOAD_MAX);
  assert.equal((fit.backend?.length ?? 0) + (fit.backendMore ?? 0), 300, "every write listed or counted");
  assert.match(digestText(fit), /and \d+ more backend writes at \/_enid\/approvals/);
  // An older digest, stored before backend writes existed, still reads.
  const old: Digest = { ...big };
  delete old.backend;
  delete old.backendMore;
  assert.ok(!digestText(old).includes("Backend writes"));
});

await test("review: uncertain writes are listed before waiting ones, so the cap never cuts them; a store that fails leaves the digest", async () => {
  const store = new MemoryStore();
  store.bootstrap(P);
  store.bootstrap("other");
  let now = Date.parse("2026-12-15T12:00:00Z");
  const backend = memoryBackendOperations(() => new Date(now));
  const digest = digestService({ projectId: P, changeSets: store, digests: store, outbox: store, backend, now: () => new Date(now) });
  const base = (id: string): NewBackendOperation => ({
    id,
    projectId: P,
    connector: "billing",
    operation: "noteInvoice",
    kind: "write",
    input: { id: "inv_abcdefgh" },
    says: "Flag invoice inv_abcdefgh as late",
    sealed: null,
    actor: { type: "agent", id: "agent:site-manager" },
    runId: null,
    tainted: false,
    idempotencyKey: null,
    viaAllowance: false,
    createdAt: new Date(now).toISOString(),
  });
  for (let i = 0; i < 60; i++) await backend.insertBackendOperation(base(`p-${i}`));
  await backend.insertBackendOperation(base("unsure"));
  for (const step of ["approved", "started", "uncertain"] as const)
    await backend.appendBackendStep(P, { operationId: "unsure", step, by: "user:owner", reason: null, status: null, at: "" });
  now = Date.parse("2026-12-16T08:00:00Z");
  await digest.tick();
  const d = (await store.getDigest(P, "2026-12-16")) as Digest;
  assert.equal(d.backend?.[0]?.id, "unsure");
  assert.equal(d.backend?.length, 50);
  assert.equal(d.backendMore, 11, "the rest counted");

  const failing = digestService({
    projectId: "other",
    changeSets: store,
    digests: store,
    outbox: store,
    backend: {
      listBackendOperations: async () => {
        throw new Error("down");
      },
    },
    now: () => new Date(now),
  });
  assert.deepEqual(await failing.tick(), { day: "2026-12-16", sent: true }, "sent without the backend writes");
});

console.log(`\n${passed} tests passed`);
