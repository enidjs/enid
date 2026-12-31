/**
 * The deal formats, what is signed, and where a deal stands (SPEC §11.5; T-15, T-22, T-23, T-66).
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx src/deals.test.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { sharedFormatProblems } from "./network";
import { defineAction } from "./contracts";
import {
  DEAL_FORMATS,
  DEAL_STEPS,
  DealOffer,
  DealOfferAnswer,
  DealOfferInput,
  DealPrice,
  DealRequest,
  DealRequestAnswer,
  DealStep,
  DealStepAnswer,
  DealStepInput,
  dealState,
  dealText,
  offerIsOpen,
  offerProblem,
  requestProblem,
  stepProblem,
  stepText,
  type DealSide,
  type DealState,
  type DealStepName,
  type DealTerms,
  type TakenStep,
} from "./deals";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const now = new Date("2027-01-04T12:00:00Z");
const request: DealRequest = {
  id: "11111111-1111-4111-8111-111111111111",
  what: "An electrician for two hours",
  when: { from: "2027-01-08", to: "2027-01-08", minutes: 120 },
  area: "Quincy",
  answerBy: "2027-01-05T17:00:00-05:00",
};
const offer: DealOffer = {
  id: "22222222-2222-4222-8222-222222222222",
  request: request.id,
  price: { amount: "180.50", currency: "USD", taxIncluded: true },
  starts: "2027-01-08T09:00:00-05:00",
  minutes: 120,
  terms: "Labour only.\nParts are extra.",
  openUntil: "2027-01-07T12:00:00-05:00",
};
const deal: DealTerms = { asker: "plumber.example", maker: "electrician.example", request, offer };
const HASH = "a".repeat(64);
const signed = (step: DealStepName) => ({
  deal: HASH,
  step,
  at: "2027-01-06T10:00:00Z",
  key: `${"A".repeat(42)}A`,
  signature: `${"A".repeat(85)}A`,
});
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/* ---------- the messages ---------- */

test("a request says what, when and where, strictly", () => {
  const ok = (v: unknown) => DealRequest.safeParse(v).success;
  assert.ok(ok(request));
  assert.ok(ok({ id: request.id, what: "A van for a day", answerBy: request.answerBy }));
  for (const bad of [
    { id: "1" },
    { id: "AAAAAAAA-1111-4111-8111-111111111111" },
    { what: "" },
    { what: "An\u202eelectrician" },
    { what: "x".repeat(201) },
    { answerBy: "Friday" },
    { answerBy: "2027-01-05T17:00:00" },
    { answerBy: "2027-01-05T17:00Z" },
    { answerBy: "2027-01-05T17:00:00.000Z" },
    { answerBy: `2027-01-05T17:00:00.${"1".repeat(1000)}Z` },
    { answerBy: "2027-01-05T17:00:00+00:00" },
    { answerBy: "2027-01-05T17:00:00-00:00" },
    { answerBy: "2027-01-05T17:00:00+99:00" },
    { answerBy: "2027-02-30T17:00:00Z" },
    { when: { from: "2027-01-09", to: "2027-01-08" } },
    { when: { from: "2027-01-08" } },
    { budget: "500" },
    { customer: "Ana Ruiz" },
  ])
    assert.ok(!ok({ ...request, ...bad }), JSON.stringify(bad));
});

test("an email address or a phone number is refused in every text of a request or an offer, and ordinary text is not", () => {
  const found = (text: string) => {
    const reasons = [
      ...(["what", "details", "area"] as const).map((field) => requestProblem({ ...request, [field]: text }, now)?.reason),
      offerProblem(request, { ...offer, terms: text }, now)?.reason,
    ];
    assert.equal(new Set(reasons).size, 1, `every text is read the same way: ${text}`);
    return reasons[0];
  };
  for (const contact of [
    "ana@example.com",
    "ana@example.com, 2nd floor",
    "call 617 555 0100",
    "+1 (617) 555-0100",
    "phone:6175550100",
    "617/555/0100",
    "617\u2013555\u20130100",
    "\uff16\uff11\uff17\uff15\uff15\uff15\uff10\uff11\uff10\uff10",
    "01.23.45.67.89",
    "2027-01-08 617 555 0100",
  ])
    assert.equal(found(contact), "contact_details", contact);
  for (const plain of [
    "Any time on 2027-01-08, about 120 minutes, for 2 sockets",
    "Fri 2027-01-08 2 sockets",
    "2027-01-08 (2 hours)",
    "2027-01-08 - 2027-01-10",
    "01/08/2027 - 01/10/2027",
    "Open 9.00-17.00",
    "Between 9:00 and 17:30, 200 amp",
  ])
    assert.equal(found(plain), undefined, plain);
});

test("the guess about contact details is no part of the format: a signed deal stays readable whatever it says", () => {
  assert.doesNotThrow(() => dealText({ ...deal, request: { ...request, what: "Licence 1234567" } }));
});

test("a price is written the way a person reads it, in one way", () => {
  const ok = (amount: unknown, more = {}) => DealPrice.safeParse({ amount, currency: "USD", taxIncluded: true, ...more }).success;
  for (const good of ["180", "180.50", "0.99", "999999999.99"]) assert.ok(ok(good), good);
  for (const bad of [
    180,
    "180.00",
    "18050 cents",
    "180.5",
    "1.500",
    "1,500",
    "-180",
    "+180",
    "1e3",
    "0180",
    " 180",
    "0",
    "0.00",
    "1000000000",
    "NaN",
  ])
    assert.ok(!ok(bad), String(bad));
  assert.ok(!ok("180", { currency: "$" }));
  assert.ok(!ok("180", { taxIncluded: undefined }), "whether tax is in it is always said");
  assert.ok(DealOffer.safeParse({ ...offer, price: "free" }).success);
  assert.ok(!DealOffer.safeParse({ ...offer, price: undefined }).success, "a price is never left out");
});

test("an offer answers its own request, signed, or says no", () => {
  const ok = (v: unknown) => DealOfferInput.safeParse(v).success;
  assert.ok(ok({ request: request.id, offer: { offer, signed: signed("offer") } }));
  assert.ok(ok({ request: request.id, offer: null }));
  assert.ok(!ok({ request: request.id }), "a missing offer is not a no");
  assert.ok(!ok({ request: offer.id, offer: { offer, signed: signed("offer") } }), "for another request");
  assert.ok(!ok({ request: request.id, offer: { offer } }), "unsigned");
  assert.ok(!ok({ request: request.id, offer: { offer, signed: signed("accept") } }), "signed as something else");
  assert.ok(!ok({ request: request.id, offer: { offer: { ...offer, note: "x" }, signed: signed("offer") } }));
  assert.ok(DealOfferAnswer.safeParse({ received: false, reason: "too_late" }).success);
  assert.ok(!DealOfferAnswer.safeParse({ received: false }).success);
  for (const reason of ["too_late", "too_far_ahead", "contact_details"])
    for (const answer of [DealRequestAnswer, DealOfferAnswer]) assert.ok(answer.safeParse({ received: false, reason }).success, reason);
  assert.ok(!DealOfferAnswer.safeParse({ received: true, best: "170" }).success, "nothing about other offers comes back");
});

test("a step names its deal and is signed, and the answer to accept is agree or decline", () => {
  const ok = (v: unknown) => DealStepInput.safeParse(v).success;
  for (const step of DEAL_STEPS) {
    assert.ok(DealStep.safeParse(signed(step)).success, step);
    assert.equal(ok(signed(step)), step !== "offer", step);
    const reply = DealStepAnswer.safeParse({ recorded: true, reply: signed(step) }).success;
    assert.equal(reply, step === "agree" || step === "decline", step);
  }
  for (const bad of [
    { deal: "a" },
    { deal: "A".repeat(64) },
    { step: "pay" },
    { at: "now" },
    { signature: "" },
    { signature: `${"A".repeat(85)}B` },
    { side: "asker" },
    { state: "agreed" },
  ])
    assert.ok(!ok({ ...signed("accept"), ...bad }), JSON.stringify(bad));
  assert.ok(!DealStepAnswer.safeParse({ recorded: true, state: "done" }).success, "no site is told where a deal stands");
});

test("no site can offer or take these messages yet: an action that claims one of the formats is refused", () => {
  assert.deepEqual(Object.keys(DEAL_FORMATS), ["network/request@1", "network/offer@1", "network/deal@1"]);
  for (const [schema, f] of Object.entries(DEAL_FORMATS)) {
    const action = defineAction({
      id: schema.replace("/", ".").replace("@", ".v"),
      description: "Claims a deal format",
      schema,
      input: f.input as never,
      output: f.output as never,
      requires: "records.create",
      expose: "linked",
      dataClasses: ["business"],
      objectives: { p95Ms: 500, errorRate: 0.01 },
      run: () => ({}) as never,
    });
    assert.match(sharedFormatProblems(action).join(" "), /shared format/, schema);
  }
});

/* ---------- what is signed ---------- */

test("both sites get the same text for a deal, and it never changes for this format", () => {
  const backwards = (v: unknown): unknown =>
    v !== null && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v)
            .reverse()
            .map(([k, x]) => [k, backwards(x)]),
        )
      : v;
  const text = dealText(deal);
  assert.equal(dealText(backwards(deal) as DealTerms), text, "the order of members does not matter");
  assert.equal(
    dealText({ ...deal, request: { ...request, details: undefined } }),
    text,
    "a member left out and an undefined one are the same",
  );
  // The exact text and its hash, for anyone who writes this in another language. A released format never changes.
  assert.equal(
    text,
    '{"asker":"plumber.example","maker":"electrician.example","offer":{"id":"22222222-2222-4222-8222-222222222222","minutes":120,' +
      '"openUntil":"2027-01-07T12:00:00-05:00","price":{"amount":"180.50","currency":"USD","taxIncluded":true},' +
      '"request":"11111111-1111-4111-8111-111111111111","starts":"2027-01-08T09:00:00-05:00","terms":"Labour only.\\nParts are extra."},' +
      '"request":{"answerBy":"2027-01-05T17:00:00-05:00","area":"Quincy","id":"11111111-1111-4111-8111-111111111111",' +
      '"what":"An electrician for two hours","when":{"from":"2027-01-08","minutes":120,"to":"2027-01-08"}},"type":"enid/deal-terms@1"}',
  );
  assert.equal(sha256(text), "93840372aad2129de67db18ed28c7808b7314da63a0a5b82aa1251ef8250089b");
});

test("any change to a deal makes it another deal", () => {
  const changed: DealTerms[] = [
    { ...deal, asker: "other.example" },
    { ...deal, maker: "other.example" },
    { ...deal, asker: deal.maker, maker: deal.asker },
    { ...deal, request: { ...request, what: "An electrician for three hours" } },
    { ...deal, request: { ...request, area: undefined } },
    { ...deal, request: { ...request, answerBy: "2027-01-05T22:00:00Z" } },
    { ...deal, offer: { ...offer, id: "33333333-3333-4333-8333-333333333333" } },
    { ...deal, offer: { ...offer, price: "free" } },
    { ...deal, offer: { ...offer, price: { amount: "180.51", currency: "USD", taxIncluded: true } } },
    { ...deal, offer: { ...offer, price: { amount: "180.50", currency: "CAD", taxIncluded: true } } },
    { ...deal, offer: { ...offer, price: { amount: "180.50", currency: "USD", taxIncluded: false } } },
    { ...deal, offer: { ...offer, terms: "Labour only.\nParts are extra!" } },
    { ...deal, offer: { ...offer, starts: "2027-01-08T10:00:00-05:00" } },
    { ...deal, offer: { ...offer, openUntil: "2027-01-07T13:00:00-05:00" } },
  ];
  assert.equal(new Set([deal, ...changed].map(dealText)).size, changed.length + 1);
  for (const bad of [
    { ...deal, maker: deal.asker },
    { ...deal, maker: "https://electrician.example" },
    { ...deal, offer: { ...offer, request: offer.id } },
    { ...deal, extra: 1 },
    { ...deal, offer: { ...offer, discount: "10" } },
  ])
    assert.throws(() => dealText(bad as DealTerms), Error, JSON.stringify(bad).slice(0, 80));
});

test("reading a message never rewrites it: what was signed is what is kept", () => {
  assert.equal(JSON.stringify(DealRequest.parse(request)), JSON.stringify(request));
  assert.equal(JSON.stringify(DealOffer.parse(offer)), JSON.stringify(offer));
});

test("one signature never passes for another step, side, deal or time", () => {
  const at = "2027-01-06T10:00:00Z";
  const texts = DEAL_STEPS.flatMap((step) =>
    (["asker", "maker"] as const).flatMap((side) =>
      [HASH, "b".repeat(64)].flatMap((d) => [at, "2027-01-06T10:00:01Z"].map((t) => stepText({ deal: d, side, step, at: t }))),
    ),
  );
  assert.equal(new Set(texts).size, DEAL_STEPS.length * 8);
  assert.equal(
    stepText({ deal: HASH, side: "asker", step: "accept", at }),
    `{"at":"${at}","deal":"${HASH}","side":"asker","step":"accept","type":"enid/deal-step@1"}`,
  );
  for (const t of texts) assert.notEqual(t.slice(0, 20), dealText(deal).slice(0, 20));
  assert.throws(() => stepText({ deal: "x", side: "asker", step: "accept", at }));
  assert.throws(() => stepText({ deal: HASH, side: "owner" as DealSide, step: "accept", at }));
});

/* ---------- time ---------- */

test("late requests and offers are refused, and an offer outlives the time to answer", () => {
  assert.equal(requestProblem(request, now), null);
  assert.equal(requestProblem(request, new Date(request.answerBy))?.reason, "too_late");
  assert.equal(requestProblem({ ...request, answerBy: "2028-01-05T17:00:00Z" }, now)?.reason, "too_far_ahead");
  assert.equal(offerProblem(request, offer, now), null);
  assert.equal(offerProblem(request, offer, new Date(request.answerBy))?.reason, "too_late");
  const reason = (more: Partial<DealOffer>) => offerProblem(request, { ...offer, ...more }, now)?.reason;
  assert.equal(reason({ openUntil: request.answerBy }), "too_late", "it would run out before anyone compares it");
  assert.equal(reason({ openUntil: "2027-01-08T09:00:01-05:00" }), "too_late", "open after the job starts");
  assert.equal(reason({ starts: "2027-12-01T09:00:00Z", openUntil: "2027-06-01T09:00:00Z" }), "too_far_ahead");
  assert.equal(reason({ starts: "2029-01-01T09:00:00Z" }), "too_far_ahead");
});

test("a yes counts only while the offer is open, by the maker's clock too", () => {
  const end = Date.parse(offer.openUntil);
  assert.equal(offerIsOpen(offer, new Date(end - 1), "asker"), true);
  assert.equal(offerIsOpen(offer, new Date(end), "asker"), false);
  assert.equal(offerIsOpen(offer, new Date(end + 59_999), "maker"), true, "clocks may differ by a minute");
  assert.equal(offerIsOpen(offer, new Date(end + 60_000), "maker"), false);
});

/* ---------- where a deal stands ---------- */

const A = (step: DealStepName): TakenStep => ({ side: "asker", step });
const M = (step: DealStepName): TakenStep => ({ side: "maker", step });
/** Takes the steps one by one, each of which must be allowed. */
const after = (...steps: TakenStep[]): DealState => {
  steps.forEach((s, i) => assert.equal(stepProblem(steps.slice(0, i), s), null, `${s.side} ${s.step} after ${i}`));
  return dealState(steps);
};
const AGREED = [M("offer"), A("accept"), M("agree")];

test("a deal goes one way, and nothing is agreed until both have said so", () => {
  assert.equal(after(M("offer")), "offered");
  assert.equal(after(M("offer"), A("decline")), "closed");
  assert.equal(after(M("offer"), A("accept")), "accepted");
  assert.equal(after(M("offer"), A("accept"), M("decline")), "closed", "too late, or the time is gone");
  assert.equal(after(M("offer"), A("accept"), A("cancel")), "cancelled");
  assert.equal(after(...AGREED), "agreed");
  assert.equal(after(...AGREED, M("done")), "agreed", "one side's word is not enough");
  assert.equal(after(...AGREED, M("done"), A("done")), "done");
  assert.equal(after(...AGREED, M("cancel")), "cancelled");
  assert.equal(after(...AGREED, M("done"), A("dispute")), "disputed");
  assert.equal(after(...AGREED, A("cancel"), M("cancel")), "cancelled");
  assert.equal(after(...AGREED, A("dispute"), M("settle")), "disputed");
  assert.equal(after(...AGREED, A("dispute"), M("settle"), A("settle")), "settled");
});

test("a step out of turn is refused, and a repeated one changes nothing", () => {
  const no = (taken: TakenStep[], next: TakenStep) => {
    const p = stepProblem(taken, next);
    assert.ok(p !== null && p !== "repeated" && p.reason === "not_now" && p.error.endsWith("."), `${next.side} ${next.step}`);
  };
  no([], A("accept"));
  no([], M("agree"));
  no([], A("offer"));
  no([M("offer")], M("accept"));
  no([M("offer")], M("agree"));
  no([M("offer")], M("decline"));
  no([M("offer"), A("decline")], A("accept"));
  no([M("offer"), A("accept")], A("agree"));
  no([M("offer"), A("accept")], A("decline"));
  no([M("offer"), A("accept"), M("decline")], M("agree"));
  for (const step of ["done", "cancel", "dispute", "settle"] as const) {
    no([M("offer")], A(step));
    no([M("offer"), A("accept")], M(step));
    no([M("offer"), A("accept"), M("decline")], M(step));
  }
  no(AGREED, M("decline"));
  no(AGREED, A("decline"));
  no(AGREED, A("settle"));
  no([...AGREED, A("done")], A("cancel"));
  no([...AGREED, A("done")], A("dispute"));
  no([...AGREED, A("cancel")], A("done"));
  for (const taken of [[M("offer")], [M("offer"), A("accept")], AGREED, [...AGREED, A("done")]])
    for (const s of taken) assert.equal(stepProblem(taken, s), "repeated", `${s.side} ${s.step}`);
});

test("nobody calls off a job that the other side says is done", () => {
  for (const [x, y] of [
    [M, A],
    [A, M],
  ] as const) {
    assert.equal(after(...AGREED, x("done"), y("cancel")), "disputed");
    assert.equal(after(...AGREED, y("cancel"), x("done")), "disputed");
    assert.equal(after(...AGREED, x("done"), y("cancel"), x("settle"), y("settle")), "settled");
  }
});

test("one settle from each side closes everything, and nobody opens it again", () => {
  const settled = [...AGREED, A("dispute"), A("settle"), M("settle")];
  assert.equal(after(...settled), "settled");
  for (const step of ["done", "cancel", "dispute"] as const)
    for (const s of [A(step), M(step)]) assert.notEqual(stepProblem(settled, s), null, `${s.side} ${step}`);
  assert.equal(after(...AGREED, A("dispute"), A("settle"), M("dispute")), "disputed", "until the other has settled too");
});

test("nobody ends a dispute by calling the job off", () => {
  assert.equal(after(...AGREED, A("dispute"), M("cancel")), "disputed");
  assert.equal(after(...AGREED, M("cancel"), A("dispute")), "disputed");
});

test("whatever crosses on its way, both sites end in the same place, and no step is lost", () => {
  // Every way two honest sites can act and hear from each other. Each has its own steps, in the order it
  // took them, and has heard the first so many of the other's.
  type Site = { own: DealStepName[]; heard: number };
  type Both = readonly [Site, Site];
  const SIDES = ["asker", "maker"] as const;
  const other = (i: 0 | 1) => (i === 0 ? 1 : 0);
  const steps = (b: Both, i: 0 | 1): TakenStep[] => [
    ...b[i].own.map((step) => ({ side: SIDES[i], step })),
    ...b[other(i)].own.slice(0, b[i].heard).map((step) => ({ side: SIDES[other(i)], step })),
  ];
  const put = (b: Both, i: 0 | 1, site: Site): Both => (i === 0 ? [site, b[1]] : [b[0], site]);
  /** Site i hears the other's next step. Undefined when there is none, or it is refused. */
  const hear = (b: Both, i: 0 | 1): Both | undefined => {
    const step = b[other(i)].own[b[i].heard];
    if (!step || stepProblem(steps(b, i), { side: SIDES[other(i)], step }) !== null) return undefined;
    return put(b, i, { ...b[i], heard: b[i].heard + 1 });
  };
  const start: Both = [
    { own: [], heard: 1 },
    { own: ["offer"], heard: 0 },
  ];
  const seen = new Set([JSON.stringify(start)]);
  const todo: Both[] = [start];
  const ends = new Set<DealState>();
  for (let b = todo.pop(); b; b = todo.pop()) {
    const where = JSON.stringify(b);
    const next: (Both | undefined)[] = [hear(b, 0), hear(b, 1)];
    for (const i of [0, 1] as const)
      for (const step of DEAL_STEPS)
        if (stepProblem(steps(b, i), { side: SIDES[i], step }) === null) next.push(put(b, i, { ...b[i], own: [...b[i].own, step] }));
    for (const n of next) {
      if (!n || seen.has(JSON.stringify(n))) continue;
      seen.add(JSON.stringify(n));
      todo.push(n);
    }
    // From here, let everything arrive.
    let end: Both = b;
    for (let n: Both | undefined = b; n; n = hear(end, 0) ?? hear(end, 1)) end = n;
    assert.deepEqual([end[0].heard, end[1].heard], [end[1].own.length, end[0].own.length], `a step never arrives: ${where}`);
    const state = dealState(steps(end, 0));
    assert.equal(dealState(steps(end, 1)), state, where);
    ends.add(state);
    // Whoever has not settled a dispute yet can.
    if (state === "disputed")
      for (const i of [0, 1] as const)
        assert.ok(end[i].own.includes("settle") || stepProblem(steps(end, i), { side: SIDES[i], step: "settle" }) === null, where);
  }
  assert.ok(seen.size > 100, `${seen.size} situations`);
  assert.deepEqual([...ends].sort(), ["accepted", "agreed", "cancelled", "closed", "disputed", "done", "offered", "settled"]);
});

console.log(`\n${passed} tests passed`);
