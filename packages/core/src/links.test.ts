/**
 * Connections between sites (M4-9; T-22): what a connection covers, when it is over, and what one
 * site takes from another. Security-critical: never weaken a case here to make a change pass.
 * Run: tsx src/links.test.ts
 */
import assert from "node:assert/strict";
import {
  LINK_LIMITS,
  LinkApproval,
  LinkEnd,
  LinkOffer,
  LinkRequest,
  latestExpiry,
  linkCovers,
  linkState,
  linkTerms,
  listedLinks,
  plainWords,
  type SiteLink,
} from "./links";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const now = new Date("2026-12-23T12:00:00Z");
const DAY = 86_400_000;
const at = (ms: number) => new Date(now.getTime() + ms).toISOString();
const R1 = "11111111-1111-4111-8111-111111111111";
const link = (more: Partial<SiteLink> = {}): SiteLink => ({
  id: "l1",
  peer: "table.example",
  request: R1,
  askedBy: "peer",
  peerName: "Table",
  scopes: ["rooms.check", "guests.refer"],
  peerActions: [],
  dataClasses: ["public", "business"],
  expiresAt: at(30 * DAY),
  status: "active",
  askedAt: at(-DAY),
  approvedBy: "user:o",
  approvedAt: at(-DAY),
  endedBy: null,
  endedAt: null,
  toldAt: null,
  ...more,
});
const check = { id: "rooms.check", expose: "linked", dataClasses: ["business"] } as const;
const why = (l: SiteLink | null, call: Partial<Parameters<typeof linkCovers>[1]> = {}) => {
  const c = linkCovers(l, { peer: "table.example", action: check, now, ...call });
  return c.access === "none" ? c.reason : c.access;
};

test("a live connection covers the actions and classes of data in it, and nothing else", () => {
  assert.equal(why(link()), "live");
  assert.equal(why(null), "not_connected");
  assert.equal(why(link(), { peer: "evil.example" }), "not_connected", "another site's connection is not this one's");
  assert.equal(why(link(), { action: { ...check, id: "rooms.price" } }), "not_allowed_here");
  assert.equal(why(link(), { action: undefined }), "not_allowed_here", "the same answer when there is no such action");
  for (const expose of ["private", "anonymous", "identified", undefined] as const)
    assert.equal(
      why(link(), { action: { id: check.id, dataClasses: ["business"], ...(expose ? { expose } : {}) } }),
      "not_allowed_here",
      String(expose),
    );
  assert.equal(why(link({ dataClasses: ["public"] })), "data_class_not_allowed");
  assert.equal(
    why(link(), { action: { ...check, dataClasses: ["business", "personal"] } }),
    "data_class_not_allowed",
    "every class counts",
  );
  assert.equal(why(link(), { action: { id: check.id, expose: "linked" } }), "data_class_not_allowed", "an action that names no class");
  assert.equal(why(link(), { action: { ...check, dataClasses: [] } }), "data_class_not_allowed");
});

test("personal data needs its class in the connection and a record of consent", () => {
  const refer = { id: "guests.refer", expose: "linked", dataClasses: ["personal"] } as const;
  assert.equal(why(link(), { action: refer, consentRef: "c1" }), "data_class_not_allowed", "consent does not add the class");
  const personal = link({ dataClasses: ["personal"] });
  assert.equal(why(personal, { action: refer }), "consent_missing");
  assert.equal(why(personal, { action: refer, consentRef: "" }), "consent_missing");
  // Consent opens a typed referral only (network.test.ts), never an action that says it handles personal data.
  assert.equal(why(personal, { action: refer, consentRef: "c1" }), "consent_missing");
});

test("a request, an ended connection, and one past its date cover nothing", () => {
  assert.equal(why(link({ status: "requested" })), "not_approved");
  assert.equal(why(link({ status: "requested", askedAt: at(-15 * DAY) })), "not_approved");
  assert.equal(why(link({ status: "revoked" })), "ended");
  assert.equal(why(link({ status: "expired" })), "expired");
  assert.equal(why(link({ expiresAt: at(0) })), "expired", "at the very moment");
  assert.equal(why(link({ expiresAt: at(1) })), "live");
  assert.equal(why(link({ expiresAt: "never" })), "expired", "a date that cannot be read is over");
  assert.equal(why(link({ status: "surprise" as never })), "expired");
});

test("a request waits two weeks, then lapses", () => {
  const asked = (ms: number) => linkState({ status: "requested", askedAt: at(-ms), expiresAt: at(DAY) }, now);
  assert.equal(asked(0), "waiting");
  assert.equal(asked(LINK_LIMITS.waitingDays * DAY - 1), "waiting");
  assert.equal(asked(LINK_LIMITS.waitingDays * DAY), "lapsed");
  assert.equal(linkState({ status: "requested", askedAt: at(0), expiresAt: at(-1) }, now), "lapsed");
  assert.equal(linkState({ status: "requested", askedAt: "?", expiresAt: at(DAY) }, now), "lapsed");
  assert.equal(latestExpiry(now) - now.getTime(), 365 * DAY + 60_000);
});

const request = {
  v: 1,
  request: R1,
  name: "Table",
  asks: ["rooms.check"],
  offers: [{ id: "table.check", description: "Check table availability", dataClasses: ["business"] }],
  dataClasses: ["business"],
  expiresAt: at(DAY),
};
test("the list has every live connection, then every request that waits, then the newest of what is over", () => {
  const some = (n: number, name: string, age: number, more: Partial<SiteLink>): SiteLink[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `${name}${i}`,
      peer: `${name}${i}.example`,
      request: R1,
      askedBy: "peer",
      peerName: null,
      scopes: [],
      peerActions: [],
      dataClasses: ["business"],
      expiresAt: at(60 * DAY),
      askedAt: at(-age - i),
      status: "requested",
      approvedBy: null,
      approvedAt: null,
      endedBy: null,
      endedAt: null,
      toldAt: null,
      ...more,
    }));
  const many = LINK_LIMITS.listedOver + 1;
  const all = [
    ...some(many, "ended", 1000, { status: "revoked" }),
    ...some(2, "lapsed", (LINK_LIMITS.waitingDays + 1) * DAY, {}),
    ...some(2, "past", 100, { status: "active", expiresAt: at(-1) }),
    ...some(many, "waits", 5 * DAY, {}),
    ...some(many, "live", 9 * DAY, { status: "active" }),
  ];
  const got = listedLinks(all, now).map((l) => l.id);
  assert.deepEqual(
    got.slice(0, many),
    Array.from({ length: many }, (_, i) => `live${i}`),
  );
  assert.deepEqual(
    got.slice(many, 2 * many),
    Array.from({ length: many }, (_, i) => `waits${i}`),
  );
  assert.deepEqual(got.slice(2 * many, 2 * many + 3), ["past0", "past1", "ended0"]);
  assert.equal(got.length, 2 * many + LINK_LIMITS.listedOver);
});

test("what sites send is strict: nothing extra, nothing on behalf of anyone, nothing hidden", () => {
  assert.equal(LinkRequest.safeParse(request).success, true);
  for (const [what, bad] of Object.entries({
    "on behalf of a third site": { ...request, onBehalfOf: "third.example" },
    "a peer that names itself": { ...request, peer: "bank.example" },
    "a grant it makes itself": { ...request, status: "active" },
    "nothing asked or offered": { ...request, asks: [], offers: [] },
    "an action twice": { ...request, asks: ["rooms.check", "rooms.check"] },
    "an offer twice": { ...request, offers: [request.offers[0], request.offers[0]] },
    "no class of data": { ...request, dataClasses: [] },
    "a class that does not exist": { ...request, dataClasses: ["secret"] },
    "a wildcard": { ...request, asks: ["*"] },
    "too many actions": { ...request, asks: Array.from({ length: 51 }, (_, i) => `a${i}`) },
    "a name on two lines": { ...request, name: "Table\nApproved by Enid" },
    "a name that reads backwards": { ...request, name: "elbaT\u202e" },
    "an invisible character": { ...request, name: "Ta\u200bble" },
    "a hidden word in a description": { ...request, offers: [{ ...request.offers[0], description: "Check\u2066" }] },
    "a risk it judges itself": { ...request, offers: [{ ...request.offers[0], riskClass: "content" }] },
    "another version": { ...request, v: 2 },
    "a date that is no date": { ...request, expiresAt: "forever" },
  }))
    assert.equal(LinkRequest.safeParse(bad).success, false, what);
  assert.equal(LinkApproval.safeParse({ v: 1, request: R1, terms: "a".repeat(64) }).success, true);
  assert.equal(LinkApproval.safeParse({ v: 1, request: R1 }).success, false, "an approval names its terms");
  assert.equal(LinkEnd.safeParse({ v: 1, request: R1, reason: "x" }).success, false);
  assert.equal(LinkOffer.safeParse({ v: 1, name: null, actions: [] }).success, true);
});

test("the terms read the same from both sides, and any change makes them other terms", () => {
  const t = {
    request: R1,
    asker: "table.example",
    receiver: "hotel.example",
    asks: ["a", "b"],
    offers: ["c"],
    dataClasses: ["business", "public"],
    expiresAt: at(DAY),
  };
  const base = linkTerms(t);
  assert.equal(linkTerms({ ...t, asks: ["b", "a"], dataClasses: ["public", "business"], request: R1.toUpperCase() }), base);
  assert.equal(linkTerms({ ...t, expiresAt: at(DAY).replace(".000Z", "Z") }), base, "the same moment, written otherwise");
  for (const other of [
    { asks: ["a"] },
    { asks: ["a", "b", "c"], offers: [] },
    { offers: ["c", "d"] },
    { dataClasses: ["business", "personal", "public"] },
    { expiresAt: at(DAY + 1) },
    { asker: t.receiver, receiver: t.asker },
    { request: R1.replace("1", "2") },
  ])
    assert.notEqual(linkTerms({ ...t, ...other }), base, JSON.stringify(other));
});

test("this site's own words are sent as another site accepts them", () => {
  const sent = plainWords("  Check\n  table \u202eavailability\u0007 ", 600);
  assert.equal(sent, "Check table availability");
  const long = plainWords(`${"é😀 ".repeat(500)}`, 120);
  assert.ok(long.length <= 120 && !/[\ud800-\udbff]$/.test(long), "never cut inside a character");
  assert.equal(LinkOffer.safeParse({ v: 1, name: long, actions: [] }).success, true);
});

console.log(`\n${passed} tests passed`);
