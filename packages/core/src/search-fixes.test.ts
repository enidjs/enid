/**
 * What an agent may put live with no person (R2-1; security-critical): search titles, search
 * descriptions, alt text, and internal links, and nothing else. Run: tsx src/search-fixes.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChangeSetRecord } from "./changeset-store";
import { classify, type NodeType, type Operation } from "./contracts";
import { isSearchFix, newNumbers, publishesItself, wordsOf } from "./search-fixes";

const field = (path: string[], value: unknown, nodeId = "home") => ({ op: "setField", nodeId, path, value }) as Operation;
const prop = (name: string, value: unknown, nodeId = "home") =>
  ({ op: "setProp", nodeId, instanceId: "hero", prop: name, value }) as Operation;
/** A change as the platform stores it: classified by classify(), never by the test. */
const change = (ops: Operation[], type: NodeType = "page", over: Partial<ChangeSetRecord> = {}) => {
  const { rung, riskClass, destructive, touched, lowRisk } = classify(ops, () => type);
  return {
    ops,
    classification: { rung, riskClass, destructive, touched, ...(lowRisk ? { lowRisk } : {}) },
    status: "approved",
    actor: { type: "agent", id: "enid.seo-manager", runId: "r1" },
    decidedBy: null,
    ...over,
  } as ChangeSetRecord;
};

test("search titles and descriptions, alt text, and internal links are search fixes", () => {
  for (const op of [
    field(["seo", "title"], "Roof repairs in Leeds"),
    field(["seo", "description"], "What a roof repair costs."),
    field(["seo", "imageAlt"], "A slate roof"),
    prop("alt", "A slate roof"),
    prop("href", "/pricing"),
  ])
    assert.equal(isSearchFix(change([op])), true, JSON.stringify(op));
});

test("nothing else is, alone or beside a search fix", () => {
  const fix = field(["seo", "title"], "Roof repairs in Leeds");
  const others: [string, Operation, NodeType?][] = [
    ["the page's own title", field(["title"], "Roofs")],
    ["the page's own description", field(["description"], "Roofs")],
    ["a caption", prop("caption", "Before and after")],
    ["words on the page", prop("label", "Now half price")],
    ["a whole seo object", field(["seo"], { title: "Roofs" })],
    ["hiding a page from search", field(["noindex"], true)],
    ["another seo field", field(["seo", "canonical"], "/other")],
    ["a link to another site", prop("href", "https://example.com/")],
    ["a link that leaves the site by its slashes", prop("href", "//example.com/")],
    ["a link that runs a script", prop("href", "javascript:alert(1)")],
    ["alt text that is not text", prop("alt", { text: "x" })],
    ["removing a part", { op: "removeInstance", nodeId: "home", instanceId: "hero" } as Operation],
    ["deleting a page", { op: "deleteNode", nodeId: "home" } as Operation],
    ["a theme", field(["seo", "title"], "x", "theme"), "theme"],
    ["a form", field(["seo", "title"], "x", "form:quote"), "form"],
    ["a collection", field(["seo", "title"], "x", "collection:leads"), "collection"],
    ["a calculator", field(["seo", "title"], "x", "tool:quote"), "tool"],
    ["a rule", field(["seo", "title"], "x", "rule:quote"), "rule"],
    ["a fact", field(["seo", "title"], "x", "fact:phone"), "fact"],
    ["policy", field(["seo", "title"], "x", "policy"), "policy"],
    ["a testimonial", field(["seo", "title"], "x", "testimonial:ann"), "testimonial"],
    ["a route", field(["seo", "title"], "x", "route:/"), "route"],
    ["a redirect", field(["seo", "title"], "x", "redirect:/old"), "redirect"],
    ["an agent's install", field(["seo", "title"], "x", "agent:seo"), "agent"],
  ];
  for (const [what, op, type] of others) {
    assert.equal(isSearchFix(change([op], type)), false, what);
    if (!type) assert.equal(isSearchFix(change([fix, op])), false, `${what}, beside a search fix`);
  }
  // The list is this file's own: a wider low risk in classify() would not widen it.
  const low = { ...change([fix]).classification, lowRisk: true };
  for (const path of [["title"], ["seo", "title", "0"], ["seo", "canonical"], ["seo"]])
    assert.equal(isSearchFix({ ops: [field(path, "x")], classification: low }), false, path.join("."));
  assert.equal(isSearchFix(change([])), false, "no change at all");
  const c = change([fix]);
  assert.equal(isSearchFix({ ...c, classification: { ...c.classification, lowRisk: false } }), false, "classify() did not say low risk");
});

test("it publishes itself only when an agent made it, decide() allowed it, and no person decided", () => {
  const ops = [prop("href", "/pricing")];
  assert.equal(publishesItself(change(ops)), true);
  for (const type of ["user", "external-agent", "app", "delegate", "system"] as const)
    assert.equal(publishesItself(change(ops, "page", { actor: { type, id: "x" } })), false, type);
  assert.equal(publishesItself(change(ops, "page", { decidedBy: "user:owner" })), false, "a person approved it: it is theirs to publish");
  for (const status of ["awaiting_approval", "rejected", "conflict", "published", "rolled_back"] as const)
    assert.equal(publishesItself(change(ops, "page", { status })), false, status);
});

test("a number the page does not show is found; a link's address is not words", () => {
  assert.deepEqual(wordsOf([field(["seo", "title"], "Roofs"), prop("alt", "A roof"), prop("href", "/2024")]), ["Roofs", "A roof"]);
  const shown = ["Repairs from £1,200.", "Open since 1998"];
  assert.deepEqual(newNumbers(["Repairs from £1,200, since 1998."], shown), []);
  assert.deepEqual(newNumbers(["Repairs from £99"], shown), ["99"]);
  assert.deepEqual(newNumbers(["Repairs from £1200"], shown), ["1200"], "written another way: a person looks");
  assert.deepEqual(newNumbers(["Repairs from £120"], shown), ["120"], "part of a shown number is not that number");
  assert.deepEqual(newNumbers(["Repairs from £９９"], shown), ["99"], "wide digits");
  assert.deepEqual(newNumbers(["Slate roofs in Leeds"], []), []);
});
