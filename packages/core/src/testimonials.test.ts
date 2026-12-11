/**
 * Testimonials (BUILD_PLAN M3-14): the node holds a record id and a status, never words; pages
 * place approved ones; a record backs one only from a testimonials collection with consent to publish.
 * Run: tsx src/testimonials.test.ts
 */
import assert from "node:assert/strict";
import type { NodeType } from "./contracts";
import { CollectionData, type StoredRecord } from "./forms";
import {
  buildTestimonials,
  recordProblem,
  TESTIMONIAL_COMPONENT,
  TestimonialData,
  testimonialRefs,
  testimonialReferenceFindings,
} from "./testimonials";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const RECORD = "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a4b";
const node = (id: string, type: NodeType, data: unknown) => ({ id, type, data });
const place = (id: string, testimonial: string) => ({ id, component: TESTIMONIAL_COMPONENT, props: { testimonial } });

test("a testimonial node holds a record id and a status, and no words", () => {
  assert.ok(TestimonialData.safeParse({ record: RECORD, status: "approved" }).success);
  for (const bad of [
    { record: RECORD, status: "approved", quote: "Great!" },
    { record: RECORD, status: "approved", name: "Maria" },
    { record: "not-a-uuid", status: "draft" },
    { record: RECORD, status: "published" },
    { status: "draft" },
  ])
    assert.equal(TestimonialData.safeParse(bad).success, false, JSON.stringify(bad));
});

test("a version's testimonials are built from its testimonial nodes; a bad one is a finding naming it", () => {
  const set = buildTestimonials([
    node("testimonial:a", "testimonial", { record: RECORD, status: "approved" }),
    node("testimonial:b", "testimonial", { record: RECORD, status: "draft", quote: "x" }),
    node("home", "page", {}),
  ]);
  assert.deepEqual([...set.testimonials.keys()], ["testimonial:a"]);
  assert.deepEqual(
    set.findings.map((f) => [f.nodeId, f.code]),
    [["testimonial:b", "testimonial.invalid"]],
  );
});

test("pages place testimonials by node id; each must be an approved testimonial", () => {
  const slots = {
    main: [{ id: "box", component: "box@1", props: {}, slots: { children: [place("t1", "testimonial:a"), place("t2", "testimonial:b")] } }],
  };
  assert.deepEqual(testimonialRefs(slots), [
    { instanceId: "t1", testimonial: "testimonial:a" },
    { instanceId: "t2", testimonial: "testimonial:b" },
  ]);
  const nodes = (status: string) =>
    buildTestimonials([
      node("testimonial:a", "testimonial", { record: RECORD, status: "approved" }),
      node("testimonial:b", "testimonial", { record: RECORD, status }),
    ]);
  assert.deepEqual(testimonialReferenceFindings("home", slots, nodes("approved")), []);
  for (const status of ["draft", "retired"]) {
    const found = testimonialReferenceFindings("home", slots, nodes(status));
    assert.deepEqual(
      found.map((f) => [f.code, f.instanceId]),
      [["testimonial.reference", "t2"]],
    );
    assert.match(found[0]?.message ?? "", new RegExp(`"testimonial:b" is ${status}`));
  }
  const missing = testimonialReferenceFindings("home", { main: [place("t3", "testimonial:none")] }, nodes("approved"));
  assert.match(missing[0]?.message ?? "", /no testimonial "testimonial:none"/);
});

test("a record backs a testimonial only from a testimonials collection, with consent to publish", () => {
  const said = CollectionData.parse({
    name: "testimonials",
    testimonials: true,
    fields: {
      quote: { type: "longtext", label: "Your words", personal: false },
      displayName: { type: "text", label: "Name to show", personal: false },
    },
  });
  const leads = CollectionData.parse({ name: "leads", fields: { note: { type: "longtext", label: "Note" } } });
  const record = (consent: StoredRecord["consent"], collection = "testimonials"): StoredRecord => ({
    id: RECORD,
    collection,
    data: { quote: "They fixed it in an hour.", displayName: "Maria G." },
    pii: null,
    consent,
    source: "form:form:testimonial@v1",
    idempotencyKey: "k",
    createdAt: "2026-11-24T10:00:00.000Z",
    ownerAccountId: null,
    updatedAt: null,
    archivedAt: null,
  });
  const ok = { text: "You may publish this.", version: "t1", acceptedAt: "2026-11-24T10:00:00.000Z", publish: true as const };
  assert.equal(recordProblem(record(ok), said), null);
  assert.match(recordProblem(null, said) ?? "", /does not exist in this project/);
  assert.match(recordProblem(record(ok, "leads"), leads) ?? "", /not in a testimonials collection/);
  assert.match(recordProblem(record(ok), null) ?? "", /not in a testimonials collection/);
  const noPublish = { text: ok.text, version: ok.version, acceptedAt: ok.acceptedAt };
  assert.match(recordProblem(record(noPublish), said) ?? "", /consent does not let the site publish/);
  assert.match(recordProblem(record(null), said) ?? "", /consent does not let the site publish/);
  assert.match(recordProblem({ ...record(ok), data: { displayName: "Maria G." } }, said) ?? "", /no quote/);
  // Words are published as given: never after a change, an archive, or from a visitor's own record.
  assert.match(recordProblem({ ...record(ok), archivedAt: "2026-12-01T00:00:00.000Z" }, said) ?? "", /is archived/);
  assert.match(recordProblem({ ...record(ok), updatedAt: "2026-12-01T00:00:00.000Z" }, said) ?? "", /changed after it was given/);
  assert.match(
    recordProblem({ ...record(ok), ownerAccountId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, said) ?? "",
    /belongs to a visitor account/,
  );
});

console.log(`\n${passed} tests passed`);
