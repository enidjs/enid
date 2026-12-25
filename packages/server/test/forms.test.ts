/**
 * Forms (BUILD_PLAN M3-2; acceptance A3.7; threats T-13, T-14, T-15): steps, branching, Back,
 * save and resume, consent, idempotency, the honeypot, the rate limit, personal data, the grace
 * window, freeze, audit, and preview.
 * Run: tsx test/forms.test.ts
 */
import assert from "node:assert/strict";
import type { FormDraft, Operation, RecordStore, Sealed, VersionId } from "@enidjs/core";
import {
  ephemeralKeys,
  formService,
  KeyError,
  memoryLimiter,
  open,
  recordContext,
  sealedDrafts,
  type FormOutcome,
  type KeyProvider,
  type SubmitInput,
} from "../src/index";
import { MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const P = "site";
const FORM = "form:quote";
const KEY = "k".repeat(24);
const leads = {
  name: "leads",
  fields: {
    service: {
      type: "enum",
      label: "Service",
      options: [
        { value: "plumbing", label: "Plumbing" },
        { value: "other", label: "Something else" },
      ],
    },
    budget: { type: "number", label: "Budget", min: 0, personal: false },
    details: { type: "longtext", label: "What do you need?" },
    name: { type: "text", label: "Name" },
    email: { type: "email", label: "Email" },
    newsletter: { type: "boolean", label: "Send me the newsletter" },
  },
  retentionDays: 365,
};
const quote = {
  title: "Get a quote",
  collection: "leads",
  steps: [
    {
      id: "service",
      fields: [{ field: "service", required: true }],
      next: [{ if: { field: "service", equals: "other" }, goto: "details" }],
    },
    { id: "budget", fields: [{ field: "budget", required: true }], next: [{ goto: "contact" }] },
    { id: "details", fields: [{ field: "details", required: true }] },
    {
      id: "contact",
      fields: [{ field: "name", required: true }, { field: "email", required: true }, { field: "newsletter" }],
    },
  ],
  consent: { text: "You may contact me about my request.", version: "2026-11" },
  successMessage: "Thanks! We will be in touch.",
};

interface World {
  store: MemoryStore;
  keys: KeyProvider;
  v1: VersionId;
  clock: { t: number };
  svc: ReturnType<typeof formService>;
  post: (fields: Record<string, string>, draftId?: string | null, extra?: Partial<SubmitInput>) => Promise<FormOutcome>;
}

async function world(
  options: { records?: RecordStore; limit?: number; noKeys?: boolean; jobs?: readonly string[]; consent?: Record<string, unknown> } = {},
): Promise<World> {
  const store = new MemoryStore();
  const keys = await ephemeralKeys();
  const clock = { t: Date.parse("2026-11-23T12:00:00Z") };
  store.clock = () => new Date(clock.t);
  const v0 = store.bootstrap(P);
  store.sets.set("cs", { id: "cs" } as never);
  const v1 = await store.commit(P, v0, "cs", [
    { op: "createNode", nodeId: "collection:leads", type: "collection", data: leads },
    { op: "createNode", nodeId: FORM, type: "form", data: options.consent ? { ...quote, consent: options.consent } : quote },
  ] as Operation[]);
  store.envs.set(`${P}:production`, v1);
  const svc = formService({
    storage: store,
    records: options.records ?? store,
    drafts: sealedDrafts(store, keys),
    control: store,
    now: () => new Date(clock.t),
    limiter: memoryLimiter({ limit: options.limit ?? 1000 }),
    ...(options.noKeys ? {} : { keys }),
    ...(options.jobs ? { jobsFor: () => options.jobs ?? [] } : {}),
  });
  const post = (fields: Record<string, string>, draftId: string | null = null, extra: Partial<SubmitInput> = {}) =>
    svc.submit(P, {
      formId: FORM,
      fields,
      draftId,
      client: "203.0.113.7",
      published: store.envs.get(`${P}:production`) ?? null,
      preview: null,
      returnPath: "/quote",
      ...extra,
    });
  return { store, keys, v1, clock, svc, post };
}
/** A record's personal fields, opened with the world's key. */
const personalOf = async (w: World, r: { pii: Sealed | null; collection: string; idempotencyKey: string }) =>
  r.pii ? (JSON.parse(await open(w.keys, r.pii, recordContext(P, r.collection, r.idempotencyKey))) as unknown) : null;
const draftOf = (o: FormOutcome) => {
  assert.equal(o.status, 303, JSON.stringify(o));
  return (o as { draftId: string | null }).draftId;
};
const view = (w: World, draftId: string | null) => w.svc.view(P, { formId: FORM, version: w.v1, draftId, returnPath: "/quote" });

await test("a fresh visitor sees the first step, with a key for one submission", async () => {
  const w = await world();
  const v = await view(w, null);
  assert.ok(v);
  assert.deepEqual([v.step.id, v.step.number, v.first, v.final, v.title], ["service", 1, true, false, "Get a quote"]);
  assert.deepEqual(
    v.fields.map((f) => [f.name, f.type, f.required]),
    [["service", "enum", true]],
  );
  assert.match(v.key, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(v.action, "/_enid/forms/form%3Aquote");
});

await test("steps branch on the answers; Next validates; the last step asks for consent; one record, personal fields apart", async () => {
  const w = await world();
  const empty = await w.post({ _action: "next", _step: "service", _v: w.v1, _key: KEY, service: "" });
  const id = draftOf(empty);
  assert.equal((await view(w, id))?.fields[0]?.error, "Fill in this field.");
  assert.equal((empty as { location: string }).location, "/quote#enid-form-form%3Aquote");

  draftOf(await w.post({ _action: "next", _step: "service", service: "plumbing" }, id));
  let v = await view(w, id);
  assert.deepEqual([v?.step.id, v?.step.number, v?.final], ["budget", 2, false], "plumbing goes to budget");
  draftOf(await w.post({ _action: "next", _step: "budget", budget: "-5" }, id));
  assert.equal((await view(w, id))?.fields[0]?.error, "Enter 0 or more.");
  draftOf(await w.post({ _action: "next", _step: "budget", budget: "500" }, id));
  v = await view(w, id);
  assert.deepEqual(
    [v?.step.id, v?.final, v?.consent?.text],
    ["contact", true, "You may contact me about my request."],
    "budget skips details",
  );

  draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", name: "Ada", email: "not-an-email" }, id));
  v = await view(w, id);
  assert.equal(v?.fields.find((f) => f.name === "email")?.error, "Enter an email address, like name@example.com.");
  draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", name: "Ada", email: "ada@example.com" }, id));
  assert.equal((await view(w, id))?.consent?.error, "Tick the box to agree before sending.", "consent is required");
  assert.equal(w.store.records.length, 0);

  draftOf(
    await w.post(
      { _action: "next", _step: "contact", _final: "1", _consent: "on", name: "Ada", email: "ada@example.com", newsletter: "on" },
      id,
    ),
  );
  assert.equal(w.store.records.length, 1);
  const r = w.store.records[0] as (typeof w.store.records)[number];
  assert.deepEqual(
    r.data,
    { service: "plumbing", budget: 500, newsletter: true },
    "non-personal fields; nothing from the skipped details step",
  );
  assert.deepEqual(await personalOf(w, r), { name: "Ada", email: "ada@example.com" }, "personal fields kept apart");
  assert.ok(r.pii && !r.pii.ciphertext.includes("Ada") && !JSON.stringify(r).includes("ada@example.com"), "and sealed at rest");
  assert.deepEqual([r.collection, r.source, r.idempotencyKey], ["leads", `form:${FORM}@${w.v1}`, KEY]);
  assert.deepEqual(
    [r.consent?.text, r.consent?.version, r.consent?.acceptedAt],
    ["You may contact me about my request.", "2026-11", "2026-11-23T12:00:00.000Z"],
  );
  assert.equal(Object.hasOwn(r.consent ?? {}, "publish"), false, "no publication consent unless the form asks for it");
  assert.equal(r.deleteAfter, "2027-11-23T12:00:00.000Z", "retention");
  const done = await view(w, id);
  assert.deepEqual(done?.done, { message: "Thanks! We will be in touch." });
  assert.deepEqual(w.store.drafts.get(id as string)?.answers, {}, "the draft forgets the answers once sent");
  assert.ok(!JSON.stringify([...w.store.drafts.values()]).includes("Ada"), "drafts hold answers only sealed");
});

await test("consent to publish (M3-14) is stamped on the record, so the record says what was agreed whatever the form says later", async () => {
  const w = await world({ consent: { text: "You may publish what I write here.", version: "t1", publish: true } });
  let id = draftOf(await w.post({ _action: "next", _step: "service", service: "other" }));
  id = draftOf(await w.post({ _action: "next", _step: "details", details: "Great work" }, id));
  draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "Ada", email: "ada@example.com" }, id));
  const [r] = await w.store.listRecords(P, { collection: "leads", limit: 10 });
  assert.deepEqual(r?.consent, {
    text: "You may publish what I write here.",
    version: "t1",
    acceptedAt: "2026-11-23T12:00:00.000Z",
    publish: true,
  });
});

await test("the other branch: details instead of budget, and no budget in the record", async () => {
  const w = await world();
  const id = draftOf(await w.post({ _action: "next", _step: "service", _v: w.v1, _key: KEY, service: "other" }));
  assert.equal((await view(w, id))?.step.id, "details");
  draftOf(await w.post({ _action: "next", _step: "details", details: "A leaking roof" }, id));
  draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "Bo", email: "bo@example.com" }, id));
  assert.deepEqual(w.store.records[0]?.data, { service: "other", newsletter: false });
  assert.deepEqual(await personalOf(w, w.store.records[0] as never), { details: "A leaking roof", name: "Bo", email: "bo@example.com" });
});

await test("Back keeps the answers; save and resume picks up where the visitor left, from a new process", async () => {
  const w = await world();
  const id = draftOf(await w.post({ _action: "next", _step: "service", _v: w.v1, _key: KEY, service: "plumbing" }));
  draftOf(await w.post({ _action: "save", _step: "budget", budget: "1200" }, id));
  // A new service (a restart, or another instance) with the same draft store.
  const later = formService({
    storage: w.store,
    records: w.store,
    drafts: sealedDrafts(w.store, w.keys),
    control: w.store,
    now: () => new Date(w.clock.t + 3 * 86_400_000),
  });
  const resumed = await later.view(P, { formId: FORM, version: w.v1, draftId: id, returnPath: "/quote" });
  assert.deepEqual([resumed?.step.id, resumed?.notice, resumed?.fields[0]?.value], ["budget", "saved", "1200"]);
  draftOf(await w.post({ _action: "back", _step: "budget", budget: "1300" }, id));
  const v = await view(w, id);
  assert.deepEqual([v?.step.id, v?.fields[0]?.value], ["service", "plumbing"], "back to the first step, its answer kept");
  w.clock.t += 8 * 86_400_000;
  assert.equal((await view(w, id))?.step.id, "service", "a draft expires after 7 days");
  assert.equal((await view(w, id))?.fields[0]?.value, "", "and starts empty");
});

await test("the same key stores one record, however often it is sent (T-14)", async () => {
  const w = await world();
  const send = async () => {
    const id = draftOf(await w.post({ _action: "next", _step: "service", _v: w.v1, _key: KEY, service: "other" }));
    draftOf(await w.post({ _action: "next", _step: "details", details: "x" }, id));
    draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "C", email: "c@example.com" }, id));
  };
  await send();
  await send();
  assert.equal(w.store.records.length, 1);
});

await test("spam (T-13): a filled honeypot is answered as a success and stored nowhere; a rate limit per address", async () => {
  const w = await world({ limit: 3 });
  const bot = await w.post({ _action: "next", _step: "service", _hp: "http://spam.example", service: "plumbing" });
  assert.deepEqual([bot.status, (bot as { draftId: unknown }).draftId], [303, null]);
  assert.equal(w.store.drafts.size, 0);
  await w.post({ _action: "next", _step: "service", service: "plumbing" });
  await w.post({ _action: "next", _step: "service", service: "plumbing" });
  const limited = await w.post({ _action: "next", _step: "service", service: "plumbing" });
  assert.equal(limited.status, 429);
  const other = await w.post({ _action: "next", _step: "service", service: "plumbing" }, null, { client: "198.51.100.1" });
  assert.equal(other.status, 303, "another address is not limited");
});

await test("personal fields are stored only sealed, and without a key the form stores nothing (T-15)", async () => {
  const w = await world({ noKeys: true });
  const id = draftOf(await w.post({ _action: "next", _step: "service", _v: w.v1, _key: KEY, service: "plumbing" }));
  draftOf(await w.post({ _action: "next", _step: "budget", budget: "1" }, id));
  const refused = await w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "D", email: "d@example.com" }, id);
  assert.equal(refused.status, 503);
  assert.match((refused as { error: string }).error, /no key to encrypt it, so nothing was stored.*ENID_RECORDS_KEY/);
  assert.equal(w.store.records.length, 0);

  // A sealed value opens only where it belongs, and only with its key.
  const k = await world();
  const kid = draftOf(await k.post({ _action: "next", _step: "service", _v: k.v1, _key: KEY, service: "plumbing" }));
  draftOf(await k.post({ _action: "next", _step: "budget", budget: "1" }, kid));
  draftOf(await k.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "E", email: "e@example.com" }, kid));
  const r = k.store.records[0] as (typeof k.store.records)[number];
  await assert.rejects(
    open(k.keys, r.pii as Sealed, recordContext(P, "leads", "another-key-0000000000000")),
    KeyError,
    "moved to another record",
  );
  await assert.rejects(open(await ephemeralKeys(), r.pii as Sealed, recordContext(P, "leads", KEY)), /No key k_/, "another key");
  const bytes = Buffer.from((r.pii as Sealed).ciphertext, "base64");
  bytes[20] = (bytes[20] ?? 0) ^ 1;
  await assert.rejects(
    open(k.keys, { ...(r.pii as Sealed), ciphertext: bytes.toString("base64") }, recordContext(P, "leads", KEY)),
    KeyError,
    "altered",
  );
});

await test("a record and its delivery jobs are stored together, once (I6, T-14)", async () => {
  const w = await world({ jobs: ["notify", "crm"] });
  const send = async () => {
    const id = draftOf(await w.post({ _action: "next", _step: "service", _v: w.v1, _key: KEY, service: "plumbing" }));
    draftOf(await w.post({ _action: "next", _step: "budget", budget: "9" }, id));
    draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "F", email: "f@example.com" }, id));
  };
  await send();
  await send();
  assert.equal(w.store.records.length, 1);
  const rid = w.store.records[0]?.id;
  assert.deepEqual(
    w.store.outbox.map((j) => [j.kind, j.recordId, j.status, j.attempts, j.payload]),
    [
      ["notify", rid, "pending", 0, { formId: FORM, collection: "leads" }],
      ["crm", rid, "pending", 0, { formId: FORM, collection: "leads" }],
    ],
    "one job per kind, and none for the repeat; the payload holds no answers",
  );
});

await test("A3.7: a form opened before a change still submits within the grace window; after it, the visitor sees the new form", async () => {
  const w = await world();
  let n = 0;
  const open = async () =>
    draftOf(await w.post({ _action: "next", _step: "service", _v: w.v1, _key: `${KEY}${n++}`, service: "plumbing" }));
  const early = await open();
  const late = await open();
  // The form changes: the contact step now also needs a phone number.
  w.store.sets.set("cs2", { id: "cs2" } as never);
  w.clock.t += 60_000;
  const phoneLeads = { ...leads, fields: { ...leads.fields, phone: { type: "tel", label: "Phone" } } };
  const steps = quote.steps.map((s) => (s.id === "contact" ? { ...s, fields: [...s.fields, { field: "phone", required: true }] } : s));
  const v2 = await w.store.commit(P, w.v1, "cs2", [
    { op: "setField", nodeId: "collection:leads", path: [], value: phoneLeads },
    { op: "setField", nodeId: FORM, path: [], value: { ...quote, steps } },
  ] as Operation[]);
  w.store.envs.set(`${P}:production`, v2);

  w.clock.t += 2 * 3_600_000; // two hours later: inside the 72-hour grace window
  draftOf(await w.post({ _action: "next", _step: "budget", budget: "10" }, early));
  draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "E", email: "e@example.com" }, early));
  assert.equal(w.store.records.length, 1, "judged by the form it was opened with: no phone needed");
  assert.equal(w.store.records[0]?.source, `form:${FORM}@${w.v1}`);

  w.clock.t += 80 * 3_600_000; // past the grace window
  draftOf(await w.post({ _action: "next", _step: "budget", budget: "10" }, late));
  const v = await w.svc.view(P, { formId: FORM, version: v2, draftId: late, returnPath: "/quote" });
  assert.deepEqual([v?.notice, v?.step.id, v?.version], ["changed", "service", v2], "the current form, with the answers kept");
  assert.equal(v?.fields[0]?.value, "plumbing");
  assert.equal(w.store.records.length, 1, "nothing stored from the stale form");
});

await test("a record starts as its collection says now; a form opened before a field became staff's no longer sets it (R4)", async () => {
  const w = await world();
  const send = async (key: string, service = "plumbing") => {
    const d = draftOf(await w.post({ _action: "next", _step: "service", _v: w.v1, _key: key, service }));
    draftOf(await w.post({ _action: "next", _step: "budget", budget: "10" }, d));
    return () => w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "E", email: "e@example.com" }, d);
  };
  const finish = await send(`${KEY}s`);
  // Now staff set the service, and each lead has a status that starts as new.
  w.store.sets.set("cs3", { id: "cs3" } as never);
  w.clock.t += 60_000;
  const status = { type: "enum", label: "Status", options: [{ value: "new", label: "New" }], setBy: "staff", startsAs: "new" };
  const v2 = await w.store.commit(P, w.v1, "cs3", [
    {
      op: "setField",
      nodeId: "collection:leads",
      path: [],
      value: { ...leads, fields: { ...leads.fields, service: { ...leads.fields.service, setBy: "staff" }, status } },
    },
    { op: "setField", nodeId: FORM, path: [], value: { ...quote, steps: [{ id: "contact", fields: [{ field: "name" }] }] } },
  ] as Operation[]);
  w.store.envs.set(`${P}:production`, v2);
  draftOf(await finish());
  assert.equal(w.store.records[0]?.source, `form:${FORM}@${w.v1}`, "judged by the form it was opened with");
  assert.deepEqual(
    w.store.records[0]?.data,
    { budget: 10, newsletter: false, status: "new" },
    "no service from the visitor; the status it starts with",
  );
  // A posted value the form does not ask for is never stored.
  draftOf(
    await w.post({
      _action: "next",
      _step: "contact",
      _final: "1",
      _consent: "on",
      _key: `${KEY}t`,
      name: "E",
      status: "done",
      service: "other",
    }),
  );
  assert.deepEqual(w.store.records[1]?.data, { status: "new" });
});

await test("a time that is taken sends the visitor back to the step that asks for it, with their answers and why (R4)", async () => {
  const w = await world();
  w.store.sets.set("cs4", { id: "cs4" } as never);
  const v2 = await w.store.commit(P, w.v1, "cs4", [
    { op: "setField", nodeId: "collection:leads", path: ["oneFor"], value: ["service", "budget"] },
  ] as Operation[]);
  w.store.envs.set(`${P}:production`, v2);
  const send = async (key: string, budget: string) => {
    const d = draftOf(await w.post({ _action: "next", _step: "service", _v: v2, _key: key, service: "plumbing" }));
    draftOf(await w.post({ _action: "next", _step: "budget", budget }, d));
    draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "E", email: "e@example.com" }, d));
    return d;
  };
  await send(`${KEY}u`, "10");
  const d = await send(`${KEY}v`, "10");
  assert.equal(w.store.records.length, 1, "the second is not stored");
  const v = await w.svc.view(P, { formId: FORM, version: v2, draftId: d, returnPath: "/quote" });
  assert.deepEqual(
    [v?.step.id, v?.done, v?.fields[0]?.value, v?.fields[0]?.error],
    ["budget", null, "10", "Service and Budget: already taken. Choose another."],
  );
  draftOf(await w.post({ _action: "next", _step: "budget", budget: "11" }, d));
  draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "E", email: "e@example.com" }, d));
  assert.equal(w.store.records.length, 2, "another choice is stored");
});

await test("security: a public form never stores a reference to a customer's record, whoever sends it (R4)", async () => {
  const w = await world();
  w.store.sets.set("cs5", { id: "cs5" } as never);
  const tickets = { name: "tickets", fields: { subject: { type: "text", label: "Subject" } }, access: { visitor: { read: "own" } } };
  const v2 = await w.store.commit(P, w.v1, "cs5", [
    { op: "createNode", nodeId: "collection:tickets", type: "collection", data: tickets },
    {
      op: "setField",
      nodeId: "collection:leads",
      path: ["fields", "ticket"],
      value: { type: "reference", label: "Ticket", collection: "tickets" },
    },
    { op: "setField", nodeId: FORM, path: ["steps"], value: [{ id: "reply", fields: [{ field: "ticket" }] }] },
  ] as Operation[]);
  w.store.envs.set(`${P}:production`, v2);
  const sent = { _action: "next", _step: "reply", _final: "1", _consent: "on", _v: v2, _key: KEY };
  for (const ticket of ["99999999-9999-4999-8999-999999999999", ""]) {
    const out = await w.post({ ...sent, ticket });
    assert.equal(out.status, 400);
    assert.match((out as { error?: string }).error ?? "", /sent signed in\. Place it with "owner": "visitor"/);
  }
  assert.equal(w.store.records.length, 0, "nothing stored");
});

await test("a frozen project still takes leads; every submission is audited without its input", async () => {
  const w = await world();
  await w.store.setFrozen(P, true);
  const id = draftOf(await w.post({ _action: "next", _step: "service", _v: w.v1, _key: KEY, service: "other" }));
  draftOf(await w.post({ _action: "next", _step: "details", details: "secret leak details" }, id));
  draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "F", email: "f@example.com" }, id));
  assert.equal(w.store.records.length, 1);
  const entry = w.store.audit.find((a) => a.action === "form.submit");
  assert.deepEqual([entry?.decision, entry?.reason, entry?.target, entry?.actor.type], ["allow", "record_create", FORM, "external-agent"]);
  assert.match(entry?.inputHash ?? "", /^[0-9a-f]{64}$/);
  const all = JSON.stringify(w.store.audit);
  for (const secret of ["f@example.com", "secret leak", KEY]) assert.ok(!all.includes(secret), `the audit log holds no ${secret}`);
});

await test("in preview a submission goes through every step but stores nothing", async () => {
  const w = await world();
  const extra = { preview: w.v1, published: "v-elsewhere" as VersionId };
  const id = draftOf(await w.post({ _action: "next", _step: "service", _v: w.v1, _key: KEY, service: "other" }, null, extra));
  draftOf(await w.post({ _action: "next", _step: "details", details: "x" }, id, extra));
  draftOf(await w.post({ _action: "next", _step: "contact", _final: "1", _consent: "on", name: "G", email: "g@example.com" }, id, extra));
  assert.equal(w.store.records.length, 0);
  assert.equal((w.store.drafts.get(id as string) as FormDraft).notice, "done");
});

console.log(`\n${passed} tests passed`);
