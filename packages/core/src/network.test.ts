/**
 * The shared formats of connected sites, and what counts as a referral (M4-10; A4.7; T-15, T-22).
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx src/network.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { actionContractProblems } from "./action-contracts";
import { CAPABILITIES, decide, defineAction, type ActionDef } from "./contracts";
import { linkCovers, linkReaches, type SiteLink } from "./links";
import {
  AvailabilityInput,
  AvailabilityOutput,
  LeadInput,
  LeadOutput,
  SharedConsent,
  formatOfAction,
  isReferral,
  sharedAction,
  sharedActionId,
} from "./network";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
type AnyAction = ActionDef<any, any>;
const now = new Date("2026-12-28T12:00:00Z");
const REF = "22222222-2222-4222-8222-222222222222";
const takes = sharedAction("network/lead@1", { run: () => ({ received: true as const }) }) as AnyAction;
const link = (more: Partial<SiteLink> = {}): SiteLink => ({
  id: "l1",
  peer: "florist.example",
  request: "11111111-1111-4111-8111-111111111111",
  askedBy: "peer",
  peerName: null,
  scopes: ["network.lead.v1", "leads.plain", "guests.read"],
  peerActions: [{ id: "network.lead.v1", description: "Refer", dataClasses: ["personal"] }],
  dataClasses: ["business", "personal"],
  expiresAt: "2027-06-01T00:00:00.000Z",
  status: "active",
  askedAt: "2026-12-27T00:00:00.000Z",
  approvedBy: "user:o",
  approvedAt: "2026-12-27T00:00:00.000Z",
  endedBy: null,
  endedAt: null,
  toldAt: null,
  ...more,
});
const cover = (action: AnyAction, l: SiteLink = link()) => {
  const c = linkCovers(l, { peer: "florist.example", action, now, consentRef: REF });
  return c.access === "none" ? c.reason : c.access;
};

test("a question about free times is a day and a number: no words fit in it, in either direction", () => {
  assert.ok(AvailabilityInput.safeParse({ date: "2027-01-08", party: 6 }).success);
  for (const bad of [
    {},
    { date: "Friday" },
    { date: "2027-02-30" },
    { date: "2027-01-08", note: "hello" },
    { date: "2027-01-08", party: 1.5 },
  ])
    assert.ok(!AvailabilityInput.safeParse(bad).success, JSON.stringify(bad));
  assert.ok(AvailabilityOutput.safeParse({ date: "2027-01-08", times: ["18:30"] }).success);
  for (const times of [["half past six"], ["25:00"], ["18:30:15"], Array(97).fill("18:30")])
    assert.ok(!AvailabilityOutput.safeParse({ date: "2027-01-08", times }).success, String(times[0]));
});

test("a referral names a person and a way to reach them, strictly, with nothing hidden", () => {
  const person = { name: "Ana Ruiz", email: "ana@example.com" };
  const ok = (v: unknown) => LeadInput.safeParse(v).success;
  assert.ok(ok({ person, interest: "Roses", message: "For Friday.\nThank you", date: "2027-01-08", time: "09:00", party: 2 }));
  assert.ok(ok({ person: { name: "Ana", phone: "+1 555 0100" } }));
  for (const bad of [
    { person: { name: "Ana" } },
    { person: { email: "ana@example.com" } },
    ...["a\u202eb@example.com", "a\u0000b@example.com", "a\u001b[2J@example.com", "ana@example\u{e0041}.com", "a\u200bna@example.com"].map(
      (email) => ({ person: { name: "Ana", email } }),
    ),
    { person: { ...person, email: "not an address" } },
    { person: { ...person, ssn: "1" } },
    { person, onBehalfOf: "other.example" },
    { person: { ...person, name: "Ana\u202e" } },
    { person, message: "x\u0000y" },
    { person, message: "x".repeat(2001) },
  ])
    assert.ok(!ok(bad), JSON.stringify(bad));
  assert.ok(!LeadOutput.safeParse({ received: true, record: "id" }).success, "nothing of what is stored comes back");
  assert.ok(SharedConsent.safeParse({ ref: REF, text: "Yes", version: "v1", acceptedAt: now.toISOString() }).success);
  for (const bad of [{ ref: "c1" }, { text: "" }, { version: "" }, { acceptedAt: "today" }, { publish: true }])
    assert.ok(!SharedConsent.safeParse({ ref: REF, text: "Yes", version: "v1", acceptedAt: now.toISOString(), ...bad }).success);
});

test("an action's id names its format, and an action that only claims one is refused", () => {
  assert.equal(sharedActionId("network/lead@1"), "network.lead.v1");
  assert.equal(formatOfAction("network.availability.v1.tables"), "network/availability@1");
  for (const id of ["network.lead.v2", "network.order.v1", "network.lead", "leads.refer", "network.lead.v1.", "network.lead.v1.a.b"])
    assert.equal(formatOfAction(id), null, id);
  assert.deepEqual(actionContractProblems(takes), []);
  const claims: Partial<AnyAction>[] = [
    { input: LeadInput.extend({ extra: z.string().optional() }) },
    { input: z.object({}) },
    { output: z.object({ everything: z.string() }) },
    { requires: "data.read" },
    { schema: undefined as never },
    { schema: "network/availability@1" },
    { dataClasses: ["business"] },
    { id: "leads.refer" },
    { id: "network.lead.v2" },
  ];
  for (const claim of claims) {
    const a = { ...takes, ...claim } as AnyAction;
    assert.match(actionContractProblems(a).join(" "), /shared format/, JSON.stringify(Object.keys(claim)));
    assert.equal(isReferral(a), false, JSON.stringify(Object.keys(claim)));
  }
  assert.equal(isReferral({ ...takes, expose: "private" }), false);
  assert.throws(() => sharedAction("network/lead@1", { name: "Two Words", run: () => ({ received: true as const }) }), /lowercase/);
});

test("only a typed referral, with its class in the connection and consent with the call, may store something", () => {
  assert.equal(cover(takes), "referral");
  assert.equal(linkCovers(link(), { peer: "florist.example", action: takes, now }).access, "none");
  assert.equal(cover(takes, link({ dataClasses: ["business"] })), "data_class_not_allowed");
  assert.equal(cover(takes, link({ scopes: [] })), "not_allowed_here");
  assert.equal(cover(takes, link({ status: "revoked" })), "ended");
  assert.equal(cover(takes, link({ status: "requested" })), "not_approved");
  // An action of one's own that requires records.create is never a referral: at most it is a read, and decide() refuses it.
  const plain = defineAction({
    id: "leads.plain",
    description: "Store",
    input: LeadInput,
    output: LeadOutput,
    requires: "records.create",
    expose: "linked",
    dataClasses: ["personal"],
    objectives: { p95Ms: 500, errorRate: 0.01 },
    run: () => ({ received: true as const }),
  }) as AnyAction;
  assert.equal(cover(plain), "consent_missing");
  assert.equal(cover({ ...plain, dataClasses: ["business"] }), "live");
  // Nor may anyone's details be read, whatever consent the site that would receive them claims.
  assert.equal(cover({ ...plain, id: "guests.read", requires: "leads.read" }), "consent_missing");
});

test("a referral opens storing it and nothing else, not even a read; a live connection opens no storing", () => {
  const actor = { type: "app" as const, id: "florist.example", tier: "linked" as const };
  for (const capability of CAPABILITIES)
    for (const projectFrozen of [false, true]) {
      const d = decide({
        actor,
        granted: [...CAPABILITIES],
        capability,
        linkAccess: "referral",
        tainted: true,
        projectFrozen,
        stepUp: true,
        recordAccess: "own",
      });
      assert.equal(d.decision, capability === "records.create" ? "allow" : "deny", capability);
    }
  const create = { actor, granted: ["records.create"] as const, capability: "records.create" as const };
  assert.deepEqual(decide({ ...create, linkAccess: "referral" }), { decision: "allow", reason: "linked_referral" });
  assert.equal(decide({ ...create, linkAccess: "live" }).reason, "linked_site_reads_only");
  assert.equal(decide({ ...create, linkAccess: "none" }).reason, "no_live_link");
  assert.equal(decide({ ...create, granted: [], linkAccess: "referral" }).reason, "capability_not_granted");
});

test("this site calls another only within what its own owner agreed to", () => {
  const reach = (l: SiteLink | null, more: Partial<Parameters<typeof linkReaches>[1]> = {}) => {
    const c = linkReaches(l, {
      peer: "florist.example",
      action: "network.lead.v1",
      dataClasses: ["personal"],
      consentRef: REF,
      now,
      ...more,
    });
    return c.access === "none" ? c.reason : c.access;
  };
  assert.equal(reach(link()), "live");
  assert.equal(reach(null), "not_connected");
  assert.equal(reach(link(), { peer: "evil.example" }), "not_connected");
  assert.equal(reach(link(), { action: "network.lead.v1.other" }), "not_allowed_here");
  assert.equal(reach(link({ status: "revoked" })), "ended");
  assert.equal(reach(link({ status: "requested" })), "not_approved");
  assert.equal(reach(link({ expiresAt: now.toISOString() })), "expired");
  assert.equal(linkReaches(link(), { peer: "florist.example", action: "network.lead.v1", now }).access, "none", "no consent");
  // The other site calls its action business: a person's details are personal all the same.
  const mislabelled = link({
    peerActions: [{ id: "network.lead.v1", description: "x", dataClasses: ["business"] }],
    dataClasses: ["business"],
  });
  assert.equal(reach(mislabelled), "data_class_not_allowed");
});

console.log(`\n${passed} tests passed`);
