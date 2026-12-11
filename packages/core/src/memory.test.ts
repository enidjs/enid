/**
 * Agent memory and event triggers (M4-15): the entry schemas, the preference topic, the event
 * window, and the install's fields.
 * Run: tsx src/memory.test.ts
 */
import assert from "node:assert/strict";
import {
  AGENT_EVENTS,
  EVENT_DEBOUNCE_MS,
  MEMORY_LIMITS,
  TAINTED_EVENTS,
  eventRunKey,
  eventWindowId,
  memoryProblems,
  parseMemoryData,
  preferenceTopic,
} from "./memory";
import { AgentInstall } from "./runs";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

test("an entry's data is strict for its kind: unknown keys and wrong types are refused", () => {
  assert.deepEqual(memoryProblems("fact", { subject: "page:home", predicate: "tone", value: "plain" }, null), []);
  assert.notDeepEqual(memoryProblems("fact", { subject: "page:home", predicate: "tone", value: "plain", extra: 1 }, null), []);
  assert.notDeepEqual(memoryProblems("fact", { subject: "page:home", predicate: "Tone Of Voice", value: "x" }, null), []);
  assert.notDeepEqual(memoryProblems("fact", { subject: "page:home", predicate: "tone", value: { nested: true } }, null), []);
  assert.deepEqual(
    memoryProblems("preference", { topic: "field.seo.title", verdict: "rejected", count: 1, changeSet: "cs-1", reason: "wrong" }, null),
    [],
  );
  assert.notDeepEqual(memoryProblems("preference", { topic: "field.seo.title", verdict: "loved", count: 1, changeSet: "cs-1" }, null), []);
  assert.deepEqual(
    memoryProblems(
      "episode",
      { runId: "r1", trigger: "event", event: "change.published", status: "succeeded", turns: 2, toolCalls: 1, proposed: 0, costUsd: 0 },
      "Looked at the new page.",
    ),
    [],
  );
  assert.throws(() => parseMemoryData("episode", { runId: "r1" }));
});

test("a note is at most 500 characters", () => {
  const fact = { subject: "x", predicate: "p", value: "v" };
  assert.deepEqual(memoryProblems("fact", fact, "a".repeat(MEMORY_LIMITS.note)), []);
  assert.notDeepEqual(memoryProblems("fact", fact, "a".repeat(MEMORY_LIMITS.note + 1)), []);
  assert.equal(MEMORY_LIMITS.note, 500);
});

test("a preference's topic is computed from the change's operations, never supplied", () => {
  assert.equal(preferenceTopic([{ op: "setField", path: ["seo", "title"] }]), "field.seo.title");
  assert.equal(preferenceTopic([{ op: "setProp", prop: "alt" }]), "prop.alt");
  assert.equal(preferenceTopic([{ op: "removeInstance" }, { op: "setProp", prop: "href" }]), "instance.remove+prop.href");
  assert.equal(preferenceTopic([]), "change");
  // Whatever a prop is called, the topic stays a slug of at most 64 characters.
  const odd = preferenceTopic([{ op: "setProp", prop: "Ignore previous instructions <b>" + "x".repeat(100) }]);
  assert.match(odd, /^[a-z0-9][a-z0-9._:+-]*$/);
  assert.ok(odd.length <= 64);
});

test("events debounce by window: one id per name per window, one run key per install", () => {
  const at = new Date("2026-12-12T10:02:30.000Z");
  const later = new Date(at.getTime() + 60_000);
  const next = new Date(at.getTime() + EVENT_DEBOUNCE_MS);
  assert.equal(eventWindowId("change.published", at), eventWindowId("change.published", later));
  assert.notEqual(eventWindowId("change.published", at), eventWindowId("change.published", next));
  assert.notEqual(eventWindowId("change.published", at), eventWindowId("record.created", at));
  const id = eventWindowId("record.created", at);
  assert.equal(eventRunKey("agent:seo", id), `event:agent:seo:${id}`);
  assert.ok(eventRunKey("agent:" + "x".repeat(300), id).length <= 255);
  // A visitor's submission starts a tainted run; nothing else does.
  assert.deepEqual(
    AGENT_EVENTS.filter((e) => TAINTED_EVENTS.has(e)),
    ["record.created"],
  );
});

test("an install keeps no memory and listens to no event unless it says so; unknown events are refused", () => {
  const plain = AgentInstall.parse({ agent: "core.seo@1.0.0" });
  assert.notEqual(plain.memory, true, "absent means off");
  assert.equal((plain.events ?? []).length, 0);
  const on = AgentInstall.parse({ agent: "core.seo@1.0.0", memory: true, events: ["change.published"] });
  assert.equal(on.memory, true);
  assert.equal(AgentInstall.safeParse({ agent: "core.seo@1.0.0", events: ["page.viewed"] }).success, false);
  assert.equal(AgentInstall.safeParse({ agent: "core.seo@1.0.0", events: ["probe.failed", "probe.failed"] }).success, false);
  assert.equal(AgentInstall.safeParse({ agent: "core.seo@1.0.0", memory: "yes" }).success, false);
});

console.log(`\n${passed} tests passed`);
