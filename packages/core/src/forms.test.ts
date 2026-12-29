/**
 * Collections and forms (BUILD_PLAN M3-2): values, branching, the version check, and the
 * expand-only rule for collections (T-34).
 * Run: tsx src/forms.test.ts
 */
import assert from "node:assert/strict";
import type { NodeType } from "./contracts";
import {
  buildForms,
  checkRecordQuery,
  CollectionData,
  collectionChange,
  FieldSpec,
  formRefs,
  heldValues,
  holds,
  isPersonal,
  isTestimonialCollection,
  missingForms,
  nextStep,
  parseAnswer,
  startAnswer,
  startingValues,
  SUBMIT,
  syntheticAnswer,
  takenMessage,
  visitorAccess,
  type FormData,
} from "./forms";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const spec = (s: Record<string, unknown>) => FieldSpec.parse({ label: "x", ...s });
const value = (s: Record<string, unknown>, raw: string | undefined) => parseAnswer(spec(s), raw);

test("answers parse to typed values, or to an error that says what to enter", () => {
  assert.deepEqual(value({ type: "text", max: 5 }, "  hi  "), { ok: true, value: "hi" });
  assert.deepEqual(value({ type: "text", max: 5 }, "toolong"), { ok: false, error: "Use at most 5 characters." });
  assert.deepEqual(value({ type: "text" }, "   "), { ok: true, value: undefined }, "blank is unanswered");
  assert.deepEqual(value({ type: "email" }, "ada@example.com"), { ok: true, value: "ada@example.com" });
  for (const bad of ["ada", "ada@", "@example.com", "a b@example.com", "<x>@example.com"])
    assert.equal(value({ type: "email" }, bad).ok, false, bad);
  assert.deepEqual(value({ type: "tel" }, "+1 (555) 010-0199"), { ok: true, value: "+1 (555) 010-0199" });
  assert.equal(value({ type: "tel" }, "call me").ok, false);
  assert.equal(value({ type: "url" }, "https://example.com/a?b=c").ok, true);
  for (const bad of ["javascript:alert(1)", "example.com", "https://ex ample.com", "data:text/html,x"])
    assert.equal(value({ type: "url" }, bad).ok, false, bad);
  assert.deepEqual(value({ type: "number", min: 1, max: 10, integer: true }, "7"), { ok: true, value: 7 });
  assert.deepEqual(value({ type: "number", integer: true }, "7.5"), { ok: false, error: "Enter a whole number." });
  assert.deepEqual(value({ type: "number", max: 10 }, "11"), { ok: false, error: "Enter 10 or less." });
  assert.equal(value({ type: "number" }, "1e400").ok, false, "not finite");
  assert.deepEqual(value({ type: "date" }, "2026-02-28"), { ok: true, value: "2026-02-28" });
  assert.equal(value({ type: "date" }, "2026-02-30").ok, false, "no such day");
  assert.deepEqual(value({ type: "boolean" }, "on"), { ok: true, value: true });
  assert.deepEqual(value({ type: "boolean" }, undefined), { ok: true, value: false });
  const e = { type: "enum", options: [{ value: "a", label: "A" }] };
  assert.deepEqual(value(e, "a"), { ok: true, value: "a" });
  assert.deepEqual(value(e, "b"), { ok: false, error: "Choose one of the options." });
});

test("personal by default for free text, email, phone, and URL; as marked otherwise", () => {
  assert.deepEqual(
    ["text", "longtext", "email", "tel", "url", "number", "date", "boolean"].map((type) => isPersonal(spec({ type }))),
    [true, true, true, true, true, false, false, false],
  );
  assert.equal(isPersonal(spec({ type: "text", personal: false })), false);
  assert.equal(isPersonal(spec({ type: "number", personal: true })), true);
});

const form: FormData = {
  collection: "leads",
  steps: [
    {
      id: "a",
      fields: [{ field: "kind" }],
      next: [
        { if: { field: "kind", in: ["x", "y"] }, goto: "c" },
        { if: { field: "kind", equals: "z" }, goto: SUBMIT },
      ],
    },
    { id: "b", fields: [{ field: "note" }] },
    { id: "c", fields: [{ field: "ok" }], next: [{ if: { field: "ok", equals: true }, goto: SUBMIT }] },
    { id: "d", fields: [{ field: "n" }] },
  ],
};

test("a field may say that only staff set it, and what it starts as (R4)", () => {
  const status = {
    type: "enum",
    label: "Status",
    options: [
      { value: "new", label: "New" },
      { value: "done", label: "Done" },
    ],
    setBy: "staff",
    startsAs: "new",
  };
  const at = (fields: Record<string, unknown>, asks = "name") =>
    buildForms([
      { id: "c", type: "collection", data: { name: "leads", fields: { name: { type: "text", label: "Name" }, ...fields } } },
      { id: "f", type: "form", data: { collection: "leads", steps: [{ id: "a", fields: [{ field: asks }] }] } },
    ] as never);
  const good = at({ status, done: { type: "boolean", label: "Done", startsAs: false }, n: { type: "number", label: "N", startsAs: 3 } });
  assert.deepEqual(good.findings, []);
  const c = good.collections.get("leads")?.data;
  assert.ok(c);
  assert.deepEqual(startingValues(c), { status: "new", done: false, n: 3 });
  assert.deepEqual(startingValues({ ...c, fields: { ...c.fields, status: { ...c.fields.status, deprecated: true } as never } }), {
    done: false,
    n: 3,
  });
  assert.deepEqual(
    [startAnswer(spec(status)), startAnswer(spec({ type: "boolean", startsAs: true })), startAnswer(spec({ type: "text" }))],
    ["new", "on", ""],
  );
  // A form never asks for a field only staff set.
  assert.match(
    at({ status }, "status")
      .findings.map((f) => f.message)
      .join(),
    /asks for "status", which only staff set\. Remove it from the form/,
  );
  assert.equal(at({ status }, "status").forms.size, 0);
  // A starting value the field could not hold, or personal data, is refused with what to do.
  const why = (field: Record<string, unknown>) => at({ x: { label: "X", ...field } }).findings.map((f) => f.message)[0] ?? "";
  assert.match(why({ ...status, startsAs: "open" }), /cannot start as "open"\. Use one of its options: new, done\./);
  assert.match(why({ type: "text", startsAs: "Kim" }), /is personal, so it has no starting value/);
  assert.match(why({ type: "boolean", startsAs: "yes" }), /not true or false/);
  assert.match(why({ type: "number", startsAs: "3" }), /not a number/);
  assert.match(why({ type: "number", max: 2, startsAs: 3 }), /cannot start as 3\. Enter 2 or less\./);
  assert.match(why({ type: "enum", options: status.options, setBy: "owner" }), /setBy is "staff", or left out/);
});

test("a day that is over is refused, once it is over everywhere (R4)", () => {
  const at = new Date("2026-06-10T11:59:00Z"); // still the 9th in UTC-12
  const day = { type: "date", notBefore: "today" };
  const judge = (v: string, now = at) => parseAnswer(spec(day), v, now);
  assert.deepEqual(judge("2026-06-09"), { ok: true, value: "2026-06-09" });
  assert.deepEqual(judge("2026-06-08"), { ok: false, error: "That day is in the past. Choose today or later." });
  assert.equal(judge("2026-06-09", new Date("2026-06-10T12:00:00Z")).ok, false, "over everywhere now");
  assert.equal(parseAnswer(spec({ type: "date" }), "1999-01-01", at).ok, true, "without the rule, any day");
  assert.equal(judge(syntheticAnswer(spec(day), at)).ok, true, "the monitor's answer is a day to come");
});

test("one record for each combination of fields (R4): checked when proposed, compared only when all are filled in", () => {
  const f = {
    day: { type: "date", label: "Day" },
    time: { type: "text", label: "Time", personal: false },
    who: { type: "text", label: "Who" },
  };
  const why = (oneFor: unknown, more = {}) =>
    buildForms([{ id: "c", type: "collection", data: { name: "b", fields: { ...f, ...more }, oneFor } }] as never)
      .findings.map((x) => x.message)
      .join();
  assert.equal(why(["day", "time"]), "");
  assert.match(why(["day", "nope"]), /"nope", which is not one of its fields/);
  assert.match(why(["who"]), /"who", which is personal, so it is sealed and cannot be compared/);
  assert.match(why(["day", "day"]), /names a field twice/);
  assert.match(why(["old"], { old: { type: "date", label: "Old", deprecated: true } }), /which is deprecated/);
  const c = CollectionData.parse({ name: "b", fields: f, oneFor: ["day", "time"] });
  assert.deepEqual(heldValues(c, { day: "2026-06-10", time: "9", extra: 1 }), { day: "2026-06-10", time: "9" });
  assert.equal(heldValues(c, { day: "2026-06-10" }), null);
  assert.equal(heldValues({ ...c, oneFor: undefined }, { day: "2026-06-10", time: "9" }), null);
  assert.equal(takenMessage(c), "Day and Time: already taken. Choose another.");
  assert.match(
    buildForms([
      {
        id: "c",
        type: "collection",
        data: { name: "b", fields: { d: { type: "date", label: "D", notBefore: "today", startsAs: "2099-01-01" } } },
      },
    ] as never).findings[0]?.message ?? "",
    /takes today or later, so it has no fixed starting value/,
  );
});

test("a field may name another record (R4): its collection must be one customers read; the page fills it in", () => {
  const own = { visitor: { create: "own", read: "own" } };
  const at = (ticket: Record<string, unknown>, tickets: Record<string, unknown> = { access: own }) =>
    buildForms([
      // Out of order on purpose: "a" sorts before the collection it names.
      {
        id: "a",
        type: "collection",
        data: { name: "replies", fields: { ticket: { type: "reference", label: "Ticket", ...ticket } }, access: own },
      },
      { id: "b", type: "collection", data: { name: "tickets", fields: { title: { type: "text", label: "T" } }, ...tickets } },
      { id: "f", type: "form", data: { collection: "replies", steps: [{ id: "r", fields: [{ field: "ticket" }] }] } },
    ] as never);
  const good = at({ collection: "tickets" });
  assert.deepEqual(good.findings, []);
  assert.match(at({ collection: "nope" }).findings[0]?.message ?? "", /names collection "nope", which does not exist/);
  assert.match(
    at({ collection: "tickets" }, {}).findings[0]?.message ?? "",
    /whose records customers cannot read\. Set its access\.visitor\.read to "own"/,
  );
  assert.equal(at({ collection: "tickets" }, {}).collections.has("replies"), false);
  const id = "0F0F0F0F-1111-4111-8111-111111111111";
  assert.deepEqual(value({ type: "reference", collection: "tickets" }, id), { ok: true, value: id.toLowerCase() });
  for (const bad of ["1", "../x", `${id}x`]) assert.equal(value({ type: "reference", collection: "tickets" }, bad).ok, false, bad);
  // What a page fills in must be a field its form asks for, on a customer's own record.
  const why = (props: Record<string, unknown>) =>
    missingForms("page", { main: [{ id: "i", component: "form@1", props: { form: "f", ...props } }] }, good.forms)
      .map((x) => x.message)
      .join();
  const set = { ticket: { $param: "id" } };
  assert.equal(why({ owner: "visitor", set }), "");
  assert.match(why({ owner: "visitor", set: { other: { $param: "id" } } }), /sets "other", which form "f" does not ask for/);
  assert.match(why({ set }), /works only on a customer's own record\. Add "owner": "visitor"/);
  const ref = (collection: string) => CollectionData.parse({ name: "r", fields: { t: { type: "reference", label: "T", collection } } });
  assert.match(
    collectionChange(ref("tickets"), ref("orders")).join(),
    /Pointing field "t" at "orders" would leave stored records naming records of "tickets"/,
  );
});

test("branching: the first rule that holds wins; otherwise the next step; the last step submits", () => {
  assert.equal(nextStep(form, "a", { kind: "x" }), "c");
  assert.equal(nextStep(form, "a", { kind: "z" }), SUBMIT);
  assert.equal(nextStep(form, "a", { kind: "w" }), "b");
  assert.equal(nextStep(form, "c", { ok: "on" }), SUBMIT);
  assert.equal(nextStep(form, "c", {}), "d");
  assert.equal(nextStep(form, "d", {}), SUBMIT);
  assert.equal(holds({ field: "n", equals: 3 }, { n: "3" }), true);
  assert.equal(holds({ field: "n", equals: 3 }, { n: "" }), false);
  assert.equal(holds({ field: "n", filled: true }, { n: " " }), false);
  assert.equal(holds({ field: "n", filled: false }, {}), true);
});

const coll = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ name: "leads", fields, ...extra });
const node = (id: string, type: NodeType, data: unknown) => ({ id, type, data });
const fields = {
  kind: { type: "enum", label: "Kind", options: [{ value: "x", label: "X" }] },
  note: { type: "longtext", label: "Note" },
  old: { type: "text", label: "Old", deprecated: true },
};
const codes = (nodes: ReturnType<typeof node>[]) => buildForms(nodes).findings.map((f) => f.code);

test("a version's collections and forms are checked together", () => {
  const ok = {
    collection: "leads",
    steps: [
      { id: "a", fields: [{ field: "kind" }] },
      { id: "b", fields: [{ field: "note" }] },
    ],
  };
  const set = buildForms([node("c", "collection", coll(fields)), node("f", "form", ok)]);
  assert.deepEqual(set.findings, []);
  assert.ok(set.forms.has("f") && set.collections.has("leads"));
  const withSteps = (steps: unknown[]) => [node("c", "collection", coll(fields)), node("f", "form", { collection: "leads", steps })];
  assert.deepEqual(codes(withSteps([{ id: "a", fields: [{ field: "nope" }] }])), ["form.field"], "a field the collection lacks");
  assert.deepEqual(codes(withSteps([{ id: "a", fields: [{ field: "old" }] }])), ["form.field"], "a deprecated field");
  assert.deepEqual(codes(withSteps([{ id: "a", fields: [{ field: "kind" }, { field: "kind" }] }])), ["form.field"], "asked twice");
  assert.deepEqual(
    codes(
      withSteps([
        { id: "a", fields: [{ field: "kind" }] },
        { id: "a", fields: [{ field: "note" }] },
      ]),
    ),
    ["form.steps"],
  );
  assert.deepEqual(
    codes(
      withSteps([
        { id: "a", fields: [{ field: "kind" }] },
        { id: "b", fields: [{ field: "note" }], next: [{ goto: "a" }] },
      ]),
    ),
    ["form.branch"],
    "only forward, so every path ends",
  );
  assert.deepEqual(codes(withSteps([{ id: "a", fields: [{ field: "kind" }], next: [{ goto: "zz" }] }])), ["form.branch"]);
  assert.deepEqual(
    codes(
      withSteps([
        { id: "a", fields: [{ field: "kind" }], next: [{ if: { field: "note", filled: true }, goto: "b" }] },
        { id: "b", fields: [{ field: "note" }] },
      ]),
    ),
    ["form.branch"],
    "a branch on a field not asked yet",
  );
  assert.deepEqual(codes([node("f", "form", { collection: "nope", steps: [{ id: "a", fields: [{ field: "kind" }] }] })]), [
    "form.collection",
  ]);
  assert.deepEqual(codes([node("c1", "collection", coll(fields)), node("c2", "collection", coll(fields))]), ["collection.duplicate"]);
  assert.deepEqual(codes([node("c", "collection", coll({ n: { type: "number", label: "N", min: 5, max: 1 } }))]), ["collection.invalid"]);
  assert.deepEqual(codes([node("c", "collection", { name: "leads", fields: {} })]), ["collection.invalid"]);
  assert.deepEqual(
    codes([node("f", "form", { collection: "leads", steps: [{ id: "a", fields: [{ field: "kind" }] }], html: "<b>" })]),
    ["form.invalid"],
    "no extra keys",
  );
  assert.deepEqual(
    codes([node("f", "form", { collection: "leads", steps: [{ id: "a", fields: [{ field: "kind" }] }], successPath: "//evil.example" })]),
    ["form.invalid"],
  );
});

test("testimonials (M3-14): the collection holds a quote and a display name given to be published, through a form that asks consent to publish", () => {
  const words = {
    quote: { type: "longtext", label: "Your words", personal: false },
    displayName: { type: "text", label: "How should we show your name?", personal: false },
    location: { type: "text", label: "Town", personal: false },
  };
  const said = { name: "testimonials", fields: words, testimonials: true };
  const asks = (consent: unknown) => ({
    collection: "testimonials",
    steps: [{ id: "a", fields: [{ field: "quote" }, { field: "displayName" }] }],
    consent,
  });
  const publish = { text: "You may publish my words and the name I gave on this site.", version: "v1", publish: true };
  assert.ok(isTestimonialCollection(CollectionData.parse(said)));
  assert.equal(isTestimonialCollection(CollectionData.parse(coll(fields))), false);
  assert.deepEqual(codes([node("t", "collection", said), node("f", "form", asks(publish))]), []);
  assert.deepEqual(
    codes([
      node("c", "collection", coll(fields)),
      node("f", "form", { collection: "leads", steps: [{ id: "a", fields: [{ field: "kind" }] }], consent: publish }),
    ]),
    [],
    "publish consent is allowed on any form",
  );

  const missing = buildForms([node("t", "collection", { ...said, fields: { quote: words.quote } })]).findings;
  assert.deepEqual(
    missing.map((f) => f.code),
    ["collection.testimonials"],
  );
  assert.match(missing[0]?.message ?? "", /needs a "displayName" text field marked "personal": false/);
  const personal = buildForms([
    node("t", "collection", { ...said, fields: { ...words, quote: { type: "longtext", label: "Your words" } } }),
  ]).findings;
  assert.match(personal[0]?.message ?? "", /"quote" is personal/);
  assert.deepEqual(codes([node("t", "collection", { ...said, fields: { ...words, quote: { type: "number", label: "x" } } })]), [
    "collection.testimonials",
  ]);
  // A visitor may never own, change or archive a testimonial's record (security review of A1).
  for (const op of ["create", "read", "update", "archive"]) {
    const found = buildForms([node("t", "collection", { ...said, access: { visitor: { [op]: "own" } } })]).findings;
    assert.deepEqual(
      found.map((f) => f.code),
      ["collection.testimonials"],
      op,
    );
    assert.match(found[0]?.message ?? "", /gives visitors access to its records/);
  }
  assert.deepEqual(codes([node("t", "collection", { ...said, access: { visitor: { update: "none" } } })]), []);

  for (const consent of [undefined, { ...publish, publish: undefined }, { ...publish, required: false }]) {
    const found = buildForms([node("t", "collection", said), node("f", "form", asks(consent))]).findings;
    assert.deepEqual(
      found.map((f) => f.code),
      ["form.consent"],
      JSON.stringify(consent),
    );
    assert.match(
      found[0]?.message ?? "",
      /asks for testimonials, so its consent must say they may be published: set "publish": true, and leave it required/,
    );
  }
});

test("collections only expand (T-34): no removal, retype, rename, or un-marking personal data", () => {
  const before = CollectionData.parse(coll(fields));
  const after = (f: Record<string, unknown>) => CollectionData.parse(coll(f));
  assert.deepEqual(collectionChange(before, after({ ...fields, extra: { type: "date", label: "When" } })), [], "adding a field");
  assert.deepEqual(collectionChange(before, after({ ...fields, note: { ...fields.note, deprecated: true } })), [], "deprecating one");
  assert.match(collectionChange(before, after({ kind: fields.kind, old: fields.old }))[0] ?? "", /Removing field "note".*deprecated/);
  assert.match(
    collectionChange(before, after({ ...fields, note: { type: "text", label: "Note" } }))[0] ?? "",
    /from longtext to text.*Add a new field/,
  );
  assert.match(collectionChange(before, after({ ...fields, note: { ...fields.note, personal: false } }))[0] ?? "", /is personal/);
  assert.match(collectionChange(before, CollectionData.parse({ ...coll(fields), name: "contacts" }))[0] ?? "", /Renaming collection/);
});

test("pages place forms by id; a form the version lacks is a finding", () => {
  const slots = {
    main: [
      { id: "box", component: "box@1", props: {}, slots: { children: [{ id: "f1", component: "form@1", props: { form: "form:quote" } }] } },
    ],
  };
  assert.deepEqual(formRefs(slots), [{ instanceId: "f1", formId: "form:quote", set: [], own: false }]);
  const quote: FormData = { ...form, collection: "leads" };
  assert.deepEqual(missingForms("home", slots, new Map([["form:quote", quote]])), []);
  assert.deepEqual(
    missingForms("home", slots, new Map()).map((f) => [f.nodeId, f.instanceId, f.code]),
    [["home", "f1", "form.unknown"]],
  );
});

test("access rules (Track A): per operation, own or none, default none; strict", () => {
  const base = { name: "todos", fields: { title: { type: "text", label: "Title" } } };
  const plain = CollectionData.parse(base);
  for (const op of ["create", "read", "update", "archive"] as const) assert.equal(visitorAccess(plain, op), "none", `${op} by default`);
  const some = CollectionData.parse({ ...base, access: { visitor: { read: "own", update: "none" } } });
  assert.deepEqual(
    (["create", "read", "update", "archive"] as const).map((op) => visitorAccess(some, op)),
    ["none", "own", "none", "none"],
  );
  // Strict: no other rule values, operations, or audiences; no way to say "all" or "public".
  for (const bad of [
    { visitor: { read: "all" } },
    { visitor: { read: "public" } },
    { visitor: { delete: "own" } },
    { anonymous: { read: "own" } },
    { visitor: { read: "own" }, staff: {} },
  ])
    assert.equal(CollectionData.safeParse({ ...base, access: bad }).success, false, JSON.stringify(bad));
});

test("what connected sites may do: only a collection that can, one at a time, and a box that names its site", () => {
  const fields = {
    date: { type: "date", label: "Day" },
    time: { type: "enum", label: "Time", options: [{ value: "a", label: "6:30 pm" }] },
    name: { type: "text", label: "Name" },
    email: { type: "email", label: "Email" },
    message: { type: "longtext", label: "Message" },
  };
  const c = (more: object = {}) => ({ name: "bookings", fields, oneFor: ["date", "time"], ...more });
  const f = (more: object = {}, required = true) => ({
    collection: "bookings",
    steps: [
      {
        id: "one",
        fields: [
          { field: "name", required },
          { field: "email", required },
        ],
      },
    ],
    ...more,
  });
  const codes = (collection: object, form: object = f(), more: object[] = []) =>
    buildForms([
      { id: "collection:bookings", type: "collection" as NodeType, data: collection },
      ...more.map((data, i) => ({ id: `collection:x${i}`, type: "collection" as NodeType, data: data as unknown })),
      { id: "form:book", type: "form" as NodeType, data: form },
    ]).findings.map((x) => x.code);
  const both = { sharing: { times: true, customers: true } };
  assert.deepEqual(codes(c(both)), []);
  assert.ok(codes(c({ ...both, oneFor: undefined })).includes("collection.sharing"), "two people could have one time");
  const { date, time, name, email } = fields;
  assert.ok(codes(c({ ...both, fields: { date, time, name, email } })).includes("collection.sharing"), "nowhere to keep a message");
  const bare = { ...fields, name: { type: "text", label: "Name", personal: false } };
  assert.ok(codes(c({ ...both, fields: bare })).includes("collection.sharing"), "a name that would not be sealed");
  assert.ok(codes(c(both), f(), [{ ...c(both), name: "more" }]).includes("collection.sharing"), "one at a time");
  assert.equal(CollectionData.safeParse(c({ sharing: { everything: true } })).success, false);

  assert.deepEqual(codes(c(), f({ passOn: [{ site: "table.example" }] })), []);
  assert.ok(codes(c(), f({ passOn: [{ site: "table.example" }] }, false)).includes("form.pass_on"), "nobody could answer them");
  for (const passOn of [
    [{ site: "https://table.example" }],
    [{ site: "Table.example" }],
    [{ site: "10.0.0.1" }],
    [{ site: "table.example", text: "Send my details to a partner" }],
    [{ site: "table.example", required: true }],
    [{ site: "table.example" }, { site: "table.example" }],
    ["a", "b", "c", "d"].map((x) => ({ site: `${x}.example` })),
  ])
    assert.notDeepEqual(codes(c(), f({ passOn })), [], JSON.stringify(passOn));
});

test("record queries are checked before any store runs them", () => {
  const ok = { collection: "todo-items", limit: 10 };
  checkRecordQuery(ok);
  checkRecordQuery({ ...ok, owner: "11111111-1111-4111-8111-111111111111", where: { done: true, n: 2, title: "x" }, cursor: null });
  for (const bad of [
    { ...ok, collection: "Todo" },
    { ...ok, collection: "todo_items; drop table records" },
    { ...ok, limit: 0 },
    { ...ok, limit: 501 },
    { ...ok, owner: "x'; --" },
    { ...ok, cursor: "../../etc" },
    { ...ok, where: { "a.b": 1 } },
    { ...ok, where: { title: { $ne: null } } },
    { ...ok, where: { n: Number.NaN } },
    { ...ok, where: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, 1])) },
  ])
    assert.throws(() => checkRecordQuery(bad as never), JSON.stringify(bad));
});

console.log(`\n${passed} tests passed`);
