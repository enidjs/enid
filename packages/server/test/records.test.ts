/**
 * Reading records and the outbox (BUILD_PLAN M3-3; T-15): who sees personal fields, who may
 * retry a dead delivery, and what is audited.
 * Run: tsx test/records.test.ts
 */
import assert from "node:assert/strict";
import { ephemeralKeys, PolicyDeniedError, recordContext, recordsService, RecordsError, seal } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const keys = await ephemeralKeys();

async function world() {
  const store = new MemoryStore();
  const people = new Directory();
  const editor = people.add({ type: "user", id: "ed" }, { role: "editor", granted: ["graph.read", "data.write", "leads.read"] });
  const analyst = people.add({ type: "user", id: "an" }, { role: "viewer", granted: ["graph.read", "data.read"] });
  const viewer = people.add({ type: "user", id: "vi" }, { role: "viewer", granted: ["graph.read"] });
  const agent = people.add({ type: "agent", id: "core.seo" }, { granted: ["graph.read", "pages.write"] });
  for (const [i, key] of ["key-0000000000000001", "key-0000000000000002"].entries()) {
    await store.insertRecord({
      projectId: P,
      collection: "leads",
      data: { service: i ? "roofing" : "plumbing" },
      pii: await seal(keys, JSON.stringify({ email: `lead${i}@example.com` }), recordContext(P, "leads", key)),
      consent: null,
      source: "form:form:quote@v1",
      idempotencyKey: key,
      deleteAfter: null,
      jobs: [{ kind: "notify", payload: { formId: "form:quote", collection: "leads" } }],
    });
  }
  const svc = recordsService({ records: store, outbox: store, keys, policy: people, audit: (e) => store.appendAudit(e) });
  return { store, svc, editor, analyst, viewer, agent };
}

await test("leads.read opens personal fields, and the read is audited; data.read alone sees the rest; others are refused", async () => {
  const w = await world();
  const full = await w.svc.list(P, w.editor, { collection: "leads" });
  assert.deepEqual(
    full.records.map((r) => [r.fields, r.personal]),
    [
      [{ service: "roofing", email: "lead1@example.com" }, "opened"],
      [{ service: "plumbing", email: "lead0@example.com" }, "opened"],
    ],
    "newest first",
  );
  const read = w.store.audit.filter((e) => e.action === "records.read");
  assert.equal(read.length, 1);
  assert.equal(read[0]?.target, "collection:leads");
  assert.match(read[0]?.reason ?? "", /personal fields of 2 records opened/);
  assert.ok(!JSON.stringify(w.store.audit).includes("example.com"), "the audit never holds a value");

  const partial = await w.svc.list(P, w.analyst, { collection: "leads" });
  assert.deepEqual(
    partial.records.map((r) => [r.fields, r.personal]),
    [
      [{ service: "roofing" }, "withheld"],
      [{ service: "plumbing" }, "withheld"],
    ],
  );
  assert.equal(w.store.audit.filter((e) => e.action === "records.read").length, 1, "nothing personal read, nothing audited");
  await assert.rejects(w.svc.list(P, w.viewer, { collection: "leads" }), PolicyDeniedError);
  await assert.rejects(w.svc.list(P, w.agent, { collection: "leads" }), PolicyDeniedError, "deny by default for agents");
  await assert.rejects(w.svc.list(P, w.editor, { collection: "Leads; drop" }), RecordsError);
  await assert.rejects(w.svc.list(P, w.editor, { collection: "leads", limit: 1000 }), RecordsError);
});

await test("a record whose key is gone is listed without its personal fields, marked unreadable", async () => {
  const w = await world();
  const people = new Directory();
  const ed = people.add({ type: "user", id: "ed" }, { role: "editor", granted: ["leads.read"] });
  const svc = recordsService({
    records: w.store,
    outbox: w.store,
    keys: await ephemeralKeys(),
    policy: people,
    audit: async () => undefined,
  });
  const { records } = await svc.list(P, ed, { collection: "leads" });
  assert.deepEqual(
    records.map((r) => [r.fields, r.personal]),
    [
      [{ service: "roofing" }, "unreadable"],
      [{ service: "plumbing" }, "unreadable"],
    ],
  );
});

await test("dead deliveries: leads.read lists them; retrying needs data.write and is audited either way", async () => {
  const w = await world();
  const job = w.store.outbox[0] as (typeof w.store.outbox)[number];
  job.status = "dead";
  job.attempts = 8;
  job.lastError = "Error: 503 from the CRM";
  assert.deepEqual(
    (await w.svc.jobs(P, w.editor, { status: "dead" })).jobs.map((j) => j.id),
    [job.id],
  );
  await assert.rejects(w.svc.jobs(P, w.analyst, {}), PolicyDeniedError);
  await assert.rejects(w.svc.jobs(P, w.editor, { status: "lost" }), RecordsError);

  await assert.rejects(w.svc.retry(P, job.id, w.viewer), PolicyDeniedError);
  assert.equal(job.status, "dead");
  assert.deepEqual(await w.svc.retry(P, job.id, w.editor), { retried: true });
  assert.deepEqual([job.status, job.attempts], ["pending", 0]);
  assert.deepEqual(await w.svc.retry(P, job.id, w.editor), { retried: false }, "only a dead job is retried");
  assert.deepEqual(
    w.store.audit.filter((e) => e.action === "outbox.retry").map((e) => [e.actor.id, e.decision, e.target]),
    [
      ["vi", "deny", `job:${job.id}`],
      ["ed", "allow", `job:${job.id}`],
      ["ed", "allow", `job:${job.id}`],
    ],
  );
  assert.equal(w.store.audit.at(-1)?.reason, "not_dead");
});

console.log(`\n${passed} tests passed`);
