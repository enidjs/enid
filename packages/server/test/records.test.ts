/**
 * Reading records and the outbox (BUILD_PLAN M3-3; T-15): who sees personal fields, who may
 * retry a dead delivery, and what is audited. T-34: records outlive changes to their collection.
 * Run: tsx test/records.test.ts
 */
import assert from "node:assert/strict";
import { createRegistry, type Capability } from "@enidjs/core";
import {
  changeSetService,
  ephemeralKeys,
  PolicyDeniedError,
  recordContext,
  recordsService,
  tokenScoped,
  tokenService,
  RecordsError,
  seal,
  versionService,
} from "../src/index";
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

await test("security: staff who may read personal fields see which customer owns a record; nobody else does", async () => {
  const w = await world();
  const asked: string[] = [];
  const accounts: Record<string, string> = { "acc-1": "cleo@example.com" };
  const people = new Directory();
  const editor = people.add({ type: "user", id: "ed" }, { role: "editor", granted: ["data.read", "leads.read"] });
  const analyst = people.add({ type: "user", id: "an" }, { role: "viewer", granted: ["data.read"] });
  const agent = people.add({ type: "agent", id: "core.copy" }, { granted: ["data.read", "leads.read"] });
  const store = new MemoryStore();
  for (const [i, ownerAccountId] of ["acc-1", "acc-1", "acc-gone", null].entries())
    await store.insertRecord({
      projectId: P,
      collection: "tickets",
      data: { subject: `t${i}` },
      pii: null,
      consent: null,
      source: "form:form:ticket@v1",
      idempotencyKey: `key-00000000000000${i}0`,
      deleteAfter: null,
      jobs: [],
      ownerAccountId,
    });
  const svc = recordsService({
    records: store,
    outbox: store,
    keys,
    policy: people,
    audit: (e) => store.appendAudit(e),
    customerEmail: async (id) => {
      asked.push(id);
      return accounts[id] ?? null;
    },
  });
  const seen = async (by: typeof editor) =>
    (await svc.list(P, by, { collection: "tickets" })).records.map((r) => [r.fields.subject, r.customer]).sort();
  const nobody = ["t0", "t1", "t2", "t3"].map((s) => [s, null]);
  assert.deepEqual(await seen(analyst), nobody, "data.read alone names nobody");
  assert.deepEqual(await seen(agent), nobody, "an agent is never told, whatever it is granted");
  assert.deepEqual([asked, store.audit.length], [[], 0], "not even looked up");
  assert.deepEqual(await seen(editor), [
    ["t0", "cleo@example.com"],
    ["t1", "cleo@example.com"],
    ["t2", null],
    ["t3", null],
  ]);
  assert.deepEqual(asked.sort(), ["acc-1", "acc-gone"], "each account once");
  assert.match(store.audit[0]?.reason ?? "", /the customer of 2 named/);
  assert.ok(!JSON.stringify(store.audit).includes("example.com"), "the audit never holds the email");
  assert.equal((await w.svc.list(P, w.editor, { collection: "leads" })).records[0]?.customer, null, "a site without customer accounts");
  // An agent the editor connected, with every scope that reads records, is not told either.
  const policy = tokenScoped(people, store);
  const tokens = tokenService({
    tokens: store,
    policy,
    control: store,
    audience: "https://site.example",
    audit: (e) => store.appendAudit(e),
  });
  const { token } = await tokens.mint(P, editor, { scopes: ["data.read", "leads.read"], agent: "Claude Code" });
  const verified = await tokens.verify(P, token);
  assert.ok(verified.ok);
  assert.equal(verified.principal.type, "delegate");
  const lookups = asked.length;
  const theirs = recordsService({
    records: store,
    outbox: store,
    keys,
    policy,
    audit: (e) => store.appendAudit(e),
    customerEmail: async (id) => {
      asked.push(id);
      return accounts[id] ?? null;
    },
  });
  const { records } = await theirs.list(P, verified.principal, { collection: "tickets" });
  assert.deepEqual([records.length, records.filter((r) => r.customer).length, asked.length - lookups], [4, 0, 0]);
});

await test("an agent never gets personal fields, whatever it is granted; nothing personal is opened or audited (M4-1)", async () => {
  const w = await world();
  const people = new Directory();
  const all: Capability[] = ["graph.read", "data.read", "data.write", "leads.read"];
  const ours = people.add({ type: "agent", id: "core.copy" }, { granted: all });
  const outside = people.add({ type: "external-agent", id: "peer.example" }, { granted: all });
  const linked = people.add({ type: "app", id: "partner.example" }, { granted: all, linkAccess: "live" });
  const leadsOnly = people.add({ type: "agent", id: "core.leads" }, { granted: ["leads.read"] });
  const human = people.add({ type: "user", id: "ed2" }, { role: "editor", granted: all });
  const svc = recordsService({ records: w.store, outbox: w.store, keys, policy: people, audit: (e) => w.store.appendAudit(e) });
  for (const by of [ours, outside, linked, leadsOnly]) {
    const r = await svc.list(P, by, { collection: "leads" });
    assert.deepEqual(
      r.records.map((x) => [x.fields, x.personal]),
      [
        [{ service: "roofing" }, "withheld"],
        [{ service: "plumbing" }, "withheld"],
      ],
      `${by.type} ${by.id}`,
    );
    assert.ok(!JSON.stringify(r).includes("example.com"));
  }
  assert.equal(w.store.audit.filter((e) => e.action === "records.read").length, 0, "no personal field was opened");
  const opened = await svc.list(P, human, { collection: "leads" });
  assert.ok(
    opened.records.every((x) => x.personal === "opened"),
    "a person with the same grants still opens them",
  );
  await assert.rejects(
    svc.list(P, people.add({ type: "agent", id: "core.none" }, { granted: ["graph.read"] }), { collection: "leads" }),
    PolicyDeniedError,
  );
  // M4-9: without a live connection a linked app gets no record at all.
  const stranger = people.add({ type: "app", id: "stranger.example" }, { granted: all });
  await assert.rejects(
    svc.list(P, stranger, { collection: "leads" }),
    (e: unknown) => e instanceof PolicyDeniedError && e.reason === "no_live_link",
  );
  // Outbox errors can quote a lead: an agent does not list jobs, a person with the grant does.
  for (const by of [ours, outside, linked, leadsOnly])
    await assert.rejects(
      svc.jobs(P, by, {}),
      (e: unknown) => e instanceof PolicyDeniedError && e.reason === "personal_data_never_reaches_a_model",
    );
  assert.ok((await svc.jobs(P, human, {})).jobs.length > 0);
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

await test("T-34: records outlive every change to their collection, a rollback that drops a field included", async () => {
  const w = await world();
  const ALL: Capability[] = ["graph.read", "pages.write", "data.write", "publish", "rollback", "leads.read"];
  const owner = new Directory().add({ type: "user", id: "own" }, { role: "owner", granted: ALL, stepUp: true });
  const people = new Directory();
  people.add({ type: "user", id: "own" }, { role: "owner", granted: ALL, stepUp: true });
  people.add({ type: "user", id: "ed" }, { role: "editor", granted: ["graph.read", "data.write", "leads.read"] });
  const registry = createRegistry([]);
  const changes = changeSetService({ storage: w.store, changeSets: w.store, control: w.store, policy: people, registry, history: w.store });
  const versions = versionService({ storage: w.store, history: w.store, policy: people, registry });
  const records = recordsService({ records: w.store, outbox: w.store, keys, policy: people, audit: (e) => w.store.appendAudit(e) });
  w.store.bootstrap("t34");
  const fields = { service: { type: "text", label: "Service" }, email: { type: "email", label: "Email", personal: true } };
  const change = async (value: unknown, op: "createNode" | "setField") => {
    const r = await changes.propose(
      {
        projectId: "t34",
        intent: "collection",
        ops: [
          op === "createNode"
            ? { op, nodeId: "collection:leads", type: "collection", data: value as never }
            : { op, nodeId: "collection:leads", path: [], value: value as never },
        ],
      },
      owner,
    );
    return r;
  };
  const published = async (r: { id: string; status: string }) => {
    assert.equal(r.status, "approved", JSON.stringify(r));
    await changes.publish("t34", r.id, "production");
    return (await w.store.getPublishedVersion("t34", "production")) as string;
  };
  const v1 = await published(await change({ name: "leads", fields }, "createNode"));
  // Expand: the collection gains a phone field, and a record uses it.
  await published(await change({ name: "leads", fields: { ...fields, phone: { type: "tel", label: "Phone" } } }, "setField"));
  await w.store.insertRecord({
    projectId: "t34",
    collection: "leads",
    data: { service: "plumbing", phone: "555-0100" },
    pii: await seal(keys, JSON.stringify({ email: "t34@example.com" }), recordContext("t34", "leads", "key-t34-0000000001")),
    consent: null,
    source: "form:form:quote@v2",
    idempotencyKey: "key-t34-0000000001",
    deleteAfter: null,
    jobs: [],
  });
  const read = async () => (await records.list("t34", { type: "user", id: "ed" }, { collection: "leads" })).records.map((r) => r.fields);
  const expected = [{ service: "plumbing", phone: "555-0100", email: "t34@example.com" }];
  assert.deepEqual(await read(), expected);
  // A change set may not remove the field: collections only expand.
  const removal = await change({ name: "leads", fields }, "setField");
  assert.equal(removal.status, "invalid");
  assert.match(removal.findings.map((x) => x.message).join(" "), /Removing field "phone"/);
  // A rollback may: it returns the graph to v1, where the collection has no phone field.
  await versions.rollback("t34", "production", v1, { type: "user", id: "own" });
  assert.equal(await w.store.getPublishedVersion("t34", "production"), v1);
  assert.deepEqual(await read(), expected, "the record keeps its phone and its sealed email: records live apart from the graph");
});

console.log(`\n${passed} tests passed`);
