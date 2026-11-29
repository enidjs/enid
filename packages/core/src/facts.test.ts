/**
 * The facts registry and programmatic page guardrails (BUILD_PLAN M3-5): fact data, current and
 * stale facts, references, regulated terms, and thin combination pages.
 * Run: tsx src/facts.test.ts
 */
import assert from "node:assert/strict";
import {
  agentTextCharacters,
  agentTextFindings,
  ContentPolicy,
  buildFacts,
  combinationOf,
  compositeDefaultRefs,
  factComposites,
  CONTENT_POLICY_ID,
  factReferenceFindings,
  factRefs,
  MAX_TEXT_PIECES,
  policyCounts,
  policyTextFindings,
  readAs,
  readLoose,
  unclearPolicyFindings,
  regulatedFindings,
  regulatedTerm,
  specificFacts,
  thinFindings,
  type FactSet,
  unclearReasons,
} from "./facts";
import { expandComposites } from "./quality";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const TODAY = "2026-11-23";
const approved = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  statement: `Statement ${key}.`,
  status: "approved",
  source: { url: "https://example.com/source", retrievedAt: "2026-11-01" },
  reviewer: "Dana, compliance",
  reviewBy: "2027-05-01",
  ...extra,
});
const node = (id: string, type: "fact" | "policy" | "page", data: unknown) => ({ id, type, data });
const set = (...nodes: ReturnType<typeof node>[]): FactSet => buildFacts(nodes, TODAY);
const fact1 = (id: string, key: string) => ({ id, component: "fact@1", props: { fact: key } });
const text = (id: string, t: string) => ({ id, component: "text@1", props: { text: t } });

test("an approved fact has a source, a reviewer, and a review-by date; keys are unique", () => {
  const s = set(
    node("fact:a", "fact", approved("a")),
    node("fact:b", "fact", { key: "b", statement: "Draft.", status: "draft" }),
    node("fact:c", "fact", { key: "c", statement: "No source.", status: "approved", reviewer: "x", reviewBy: "2027-01-01" }),
    node("fact:a2", "fact", approved("a")),
    node("fact:d", "fact", approved("d", { source: { url: "http://example.com", retrievedAt: "2026-01-01" } })),
    node("fact:e", "fact", approved("e", { html: "<b>" })),
    node("fact:f", "fact", approved("Bad Key")),
  );
  assert.deepEqual([...s.byKey.keys()].sort(), ["a", "b"]);
  assert.deepEqual(
    s.findings.map((f) => [f.nodeId, f.code]),
    [
      ["fact:a2", "fact.duplicate"],
      ["fact:c", "fact.invalid"],
      ["fact:d", "fact.invalid"],
      ["fact:e", "fact.invalid"],
      ["fact:f", "fact.invalid"],
    ],
  );
  assert.match(s.findings.find((f) => f.nodeId === "fact:c")?.message ?? "", /source: An approved fact needs source/);
  assert.match(s.findings.find((f) => f.nodeId === "fact:d")?.message ?? "", /https:\/\//);
  assert.deepEqual([s.byKey.get("a")?.current, s.byKey.get("b")?.current], [true, false]);
});

test("a fact past its review-by date is stale; the review-by day itself is still current", () => {
  const s = set(
    node("fact:old", "fact", approved("old", { reviewBy: "2026-11-22" })),
    node("fact:today", "fact", approved("today", { reviewBy: TODAY })),
  );
  assert.deepEqual([s.byKey.get("old")?.current, s.byKey.get("today")?.current], [false, true]);
});

test("fact@1 must name an approved, current fact, anywhere in the tree", () => {
  const s = set(
    node("fact:a", "fact", approved("a")),
    node("fact:d", "fact", { key: "d", statement: "x", status: "draft" }),
    node("fact:r", "fact", { ...approved("r"), status: "retired" }),
    node("fact:s", "fact", approved("s", { reviewBy: "2026-01-01" })),
  );
  const slots = {
    main: [
      fact1("ok", "a"),
      {
        id: "box",
        component: "box@1",
        props: {},
        slots: { children: [fact1("draft", "d"), fact1("gone", "nope"), fact1("ret", "r"), fact1("stale", "s")] },
      },
    ],
  };
  assert.equal(factRefs(slots).length, 5);
  const found = factReferenceFindings("home", slots, s);
  assert.deepEqual(
    found.map((f) => [f.instanceId, f.code]),
    [
      ["draft", "fact.unapproved"],
      ["gone", "fact.unknown"],
      ["ret", "fact.unapproved"],
      ["stale", "fact.stale"],
    ],
  );
  assert.match(found[3]?.message ?? "", /review-by date 2026-01-01 has passed/);
});

test("regulated terms match whole words, ignoring case, by plain comparison", () => {
  assert.equal(regulatedTerm("Low APR today", ["apr"]), "apr");
  assert.equal(regulatedTerm("APRIL sale", ["APR"]), null, "not inside a word");
  assert.equal(regulatedTerm("unguaranteed", ["guaranteed"]), null);
  assert.equal(regulatedTerm("Results GUARANTEED.", ["guaranteed"]), "guaranteed");
  assert.equal(regulatedTerm("FDIC-insured", ["FDIC"]), "FDIC");
  assert.equal(regulatedTerm("Save 50% off now", ["% off"]), "% off", "a term with a symbol at its edge");
  assert.equal(regulatedTerm("Über APR", ["über"]), "über", "letters beyond ASCII");
  assert.equal(regulatedTerm("(a+)+$ is just text", ["(a+)+"]), "(a+)+", "terms are not regular expressions");
  assert.equal(regulatedTerm("", ["apr"]), null);
});

test("regulated terms outside a fact are refused: title, description, SEO, and any prop, but not fact@1", () => {
  const policy = { regulatedTerms: ["APR", "guaranteed"] };
  const page = {
    title: "Best APR in town",
    description: "Guaranteed approval",
    seo: { title: "x", og: { description: "Low APR" } },
    slots: {
      main: [
        text("hero", "Rates you can trust"),
        fact1("rate", "apr.min"),
        { id: "box", component: "box@1", props: {}, slots: { children: [text("claim", "Approval guaranteed!")] } },
        {
          id: "rt",
          component: "richtext@1",
          props: { doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Our APR is low" }] }] } },
        },
      ],
    },
  };
  const found = regulatedFindings("home", page, policy);
  assert.deepEqual(
    found.map((f) => [f.code, f.instanceId ?? null, f.step]),
    [
      ["fact.required", null, "policy"],
      ["fact.required", null, "policy"],
      ["fact.required", null, "policy"],
      ["fact.required", "claim", "policy"],
      ["fact.required", "rt", "policy"],
    ],
  );
  assert.match(found[0]?.message ?? "", /The title of "home" says "APR".*approved fact and show it with fact@1/);
  assert.deepEqual(regulatedFindings("home", page, {}), [], "no terms, no check");
  assert.deepEqual(
    regulatedFindings("component:x", { tree: { root: [text("t", "low apr")] } }, policy).map((f) => f.instanceId),
    ["t"],
    "composites too",
  );
});

test("combination pages are indexed only with enough approved facts scoped exactly to them; else noindex", () => {
  const tx = { state: "texas", service: "roofing" };
  const s = set(
    node(CONTENT_POLICY_ID, "policy", { programmatic: { minFacts: 2 } }),
    node("fact:1", "fact", approved("tx.1", { scope: tx })),
    node("fact:2", "fact", approved("tx.2", { scope: tx })),
    node("fact:3", "fact", approved("tx.3", { scope: { state: "texas" } })),
    node("fact:4", "fact", approved("tx.4", { scope: tx, reviewBy: "2026-01-01" })),
    node("fact:5", "fact", { key: "tx.5", statement: "d", status: "draft", scope: tx }),
  );
  const page = (keys: string[], extra: Record<string, unknown> = {}) => ({
    combination: tx,
    slots: { main: keys.map((k, i) => fact1(`f${i}`, k)) },
    ...extra,
  });
  assert.deepEqual(specificFacts(page(["tx.1", "tx.2", "tx.1"]), s), ["tx.1", "tx.2"], "distinct facts");
  assert.deepEqual(thinFindings("p", page(["tx.1", "tx.2"]), s), []);
  const thin = thinFindings("p", page(["tx.1", "tx.3", "tx.4", "tx.5"]), s);
  assert.deepEqual(
    thin.map((f) => f.code),
    ["page.thin"],
    "a broader scope, a stale fact, and a draft do not count",
  );
  assert.match(thin[0]?.message ?? "", /shows 1 approved fact specific to it; it needs 2 to be indexed.*"noindex": true/);
  assert.deepEqual(thinFindings("p", page(["tx.1"], { noindex: true }), s), [], "a thin page may be published noindex");
  assert.deepEqual(thinFindings("p", { slots: {} }, s), [], "not a combination page");
  assert.deepEqual(
    thinFindings("p", { combination: { State: "x" } }, s).map((f) => f.code),
    ["page.combination"],
  );
  assert.deepEqual(
    thinFindings("p", { combination: {} }, s).map((f) => f.code),
    ["page.combination"],
  );
  assert.deepEqual(combinationOf({ combination: tx }), tx);
  const defaults = set(node("fact:1", "fact", approved("tx.1", { scope: tx })));
  assert.match(thinFindings("p", page(["tx.1"]), defaults)[0]?.message ?? "", /needs 3/, "the default minimum is 3");
});

test("the content policy is checked; an invalid one is a finding and applies nothing", () => {
  const s = set(node(CONTENT_POLICY_ID, "policy", { regulatedTerms: ["xx"], extra: 1 }));
  assert.deepEqual(
    s.findings.map((f) => f.code),
    ["policy.invalid"],
  );
  assert.deepEqual(s.policy, {});
  assert.deepEqual(set(node("policy:other", "policy", { anything: true })).findings, [], "other policy nodes are not the content policy");
});

test("a fact key passed through a composite's props is a reference, nested composites and defaults included", () => {
  const s = set(node("fact:a", "fact", approved("a")), node("fact:d", "fact", { key: "d", statement: "Draft.", status: "draft" }));
  const comp = (name: string, props: Record<string, unknown>, root: unknown[]) => ({
    type: "component",
    data: { name, version: 1, props, slots: { root } },
  });
  const composites = factComposites([
    // stat binds its key prop to fact@1, with a default; card nests stat and binds its own prop to stat's.
    comp("x.stat", { key: { type: "text", default: "d" }, label: { type: "text" } }, [
      { id: "f", component: "fact@1", props: { fact: { $prop: "key" } } },
      text("l", "Label"),
    ]),
    comp("x.card", { factKey: { type: "text" } }, [{ id: "inner", component: "x.stat@1", props: { key: { $prop: "factKey" } } }]),
    // A cycle reaches nothing more, and does not loop.
    comp("x.loop", { k: { type: "text" } }, [{ id: "self", component: "x.loop@1", props: { k: { $prop: "k" } } }]),
    { type: "page", data: { title: "not a composite" } },
  ]);
  assert.deepEqual([...composites.keys()], ["x.stat@1", "x.card@1", "x.loop@1"]);
  const slots = {
    main: [
      { id: "s-ok", component: "x.stat@1", props: { key: "a" } },
      { id: "s-unknown", component: "x.stat@1", props: { key: "nope" } },
      { id: "s-default", component: "x.stat@1", props: {} },
      { id: "c-draft", component: "x.card@1", props: { factKey: "d" } },
      { id: "loop", component: "x.loop@1", props: { k: "a" } },
    ],
  };
  assert.equal(factRefs(slots).length, 0, "without the composites, nothing is resolved (as before)");
  assert.deepEqual(factRefs(slots, composites), [
    { instanceId: "s-ok", component: "x.stat@1", key: "a" },
    { instanceId: "s-unknown", component: "x.stat@1", key: "nope" },
    { instanceId: "s-default", component: "x.stat@1", key: "d" },
    { instanceId: "c-draft", component: "x.card@1", key: "d" },
  ]);
  assert.deepEqual(
    factReferenceFindings("home", slots, s, composites).map((f) => [f.instanceId, f.code]),
    [
      ["s-unknown", "fact.unknown"],
      ["s-default", "fact.unapproved"],
      ["c-draft", "fact.unapproved"],
    ],
  );
  // The composite's own default, checked on the component node.
  assert.deepEqual(compositeDefaultRefs("x.stat@1", composites), [{ prop: "key", key: "d" }]);
  const own = factReferenceFindings("component:x.stat", { root: [] }, s, composites, compositeDefaultRefs("x.stat@1", composites));
  assert.equal(own[0]?.code, "fact.unapproved");
  assert.match(own[0]?.message ?? "", /^The default of prop "key" shows fact "d", which is draft\./);
  // Facts placed through a composite count toward a combination page's minimum.
  const tx = set(...["1", "2", "3"].map((n) => node(`fact:tx.${n}`, "fact", approved(`tx.${n}`, { scope: { state: "texas" } }))));
  const page = {
    combination: { state: "texas" },
    slots: { main: ["1", "2", "3"].map((n) => ({ id: `s${n}`, component: "x.stat@1", props: { key: `tx.${n}` } })) },
  };
  assert.deepEqual(specificFacts(page, tx, composites), ["tx.1", "tx.2", "tx.3"]);
  assert.deepEqual(thinFindings("p", page, tx, composites), []);
  assert.equal(thinFindings("p", page, tx).length, 1, "without the composites the page looks thin, as before");
});

test("step 3 (M4-4): a forbidden term, or a claim's outdated wording, in a page's text is refused", () => {
  const policy = ContentPolicy.parse({
    forbiddenTerms: ["cheapest", "best in town"],
    claims: [{ name: "phone", current: "0113 496 0000", outdated: ["0113 496 0999"] }],
  });
  const page = (title: string) => ({
    title,
    slots: { main: [{ id: "b", component: "core.box@1", props: { label: "Call 0113 496 0000" } }] },
  });
  assert.deepEqual(policyTextFindings("home", page("Roof repairs"), policy), []);
  const forbidden = policyTextFindings("home", page("The cheapest roofer in Leeds"), policy);
  assert.deepEqual(
    forbidden.map((f) => [f.level, f.step, f.code]),
    [["error", "policy", "policy.forbidden"]],
  );
  assert.match(forbidden[0]?.message ?? "", /says "cheapest", which the content policy forbids/);
  assert.deepEqual(policyTextFindings("home", page("Cheapestville roofing"), policy), [], "whole words only");
  const old = policyTextFindings(
    "home",
    { title: "Roofs", slots: { main: [{ id: "b", component: "core.box@1", props: { label: "Call 0113 496 0999" } }] } },
    policy,
  );
  assert.match(old[0]?.message ?? "", /states the phone as "0113 496 0999", which is out of date\. The site says "0113 496 0000"/);
  assert.equal(
    ContentPolicy.safeParse({ claims: [{ name: "phone", current: "x", outdated: [] }] }).success,
    false,
    "a claim lists what to refuse",
  );
});

test("step 3 (M4-4): the whole page is read, at any depth, as its words: never cut short", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest", "free"] });
  // Nested 40 deep, past where a capped walk stopped.
  let deep: unknown = { id: "t", component: "text@1", props: { text: "We are the cheapest" } };
  for (let i = 0; i < 40; i++) deep = { id: `s${i}`, component: "stack@1", props: {}, slots: { children: [deep] } };
  assert.deepEqual(
    policyTextFindings("home", { title: "Roofs", slots: { main: [deep] } }, policy).map((f) => f.code),
    ["policy.forbidden"],
  );
  // After 6000 other pieces of text.
  const many = Array.from({ length: 6000 }, (_, i) => ({ id: `b${i}`, component: "text@1", props: { text: `Line ${i}` } }));
  const late = { title: "Roofs", slots: { main: [...many, { id: "z", component: "text@1", props: { text: "the cheapest" } }] } };
  assert.deepEqual(
    policyTextFindings("home", late, policy).map((f) => f.code),
    ["policy.forbidden"],
  );
  // A word split across rich-text runs is one word.
  const split = {
    title: "Roofs",
    slots: {
      main: [
        {
          id: "r",
          component: "richtext@1",
          props: {
            doc: {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "the chea" },
                    { type: "text", text: "pest", marks: [{ type: "bold" }] },
                  ],
                },
              ],
            },
          },
        },
      ],
    },
  };
  assert.deepEqual(
    policyTextFindings("home", split, policy).map((f) => f.code),
    ["policy.forbidden"],
  );
  // Addresses and ids are not words: a link to /free-quote, an instance "free-quote".
  const ids = {
    title: "Roofs",
    slots: { main: [{ id: "free-quote", component: "button@1", props: { href: "/free-quote", label: "Get a quote" } }] },
  };
  assert.deepEqual(policyTextFindings("home", ids, policy), []);
  // Past the hard limit, the page is too large to check: refused, never passed.
  const huge = {
    title: "x",
    slots: { main: Array.from({ length: MAX_TEXT_PIECES + 10 }, (_, i) => ({ id: `h${i}`, component: "text@1", props: { text: "ok" } })) },
  };
  assert.deepEqual(
    policyTextFindings("home", huge, policy).map((f) => [f.level, f.code]),
    [["error", "policy.too_large"]],
  );
});

test("the plain reading: what shows nothing, spacing, and compatibility forms read as shown, and are refused", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest", "best in town"], regulatedTerms: ["APR"] });
  for (const t of [
    "The chea­pest plumber", // a soft hyphen
    "The chea​pest plumber", // a zero-width space
    "The chea⁠pest plumber", // a word joiner
    "The chea‮pest plumber", // a bidi control
    "The ＣＨＥＡＰＥＳＴ plumber", // full-width letters
    "The best  in town", // two spaces
    "The best\nin town",
    "The best\tin town",
    "The best in town",
    "The bestㅤin town", // a Hangul filler shows as a space
    "The best⠀in town", // so does the Braille blank
  ])
    assert.deepEqual(
      policyTextFindings("home", { title: t }, policy).map((f) => f.code),
      ["policy.forbidden"],
      JSON.stringify(t),
    );
  assert.equal(regulatedTerm("Only 3.9% A​PR", ["APR"]), "APR");
  assert.equal(regulatedTerm("April showers", ["APR"]), null, "still whole words");
  // Words are split as a reader splits them: a Cyrillic term beside a Latin letter is still a word.
  assert.equal(regulatedTerm("x-гарантия на 5 лет", ["гарантия"]), "гарантия");
  // Scripts written without spaces need no word boundary.
  assert.equal(regulatedTerm("当店は最安値です", ["最安値"]), "最安値");
  assert.equal(regulatedTerm("ราคาถูกที่สุด", ["ถูกที่สุด"]), "ถูกที่สุด");
  // A key that names an option is skipped only for a value shaped like one.
  const typed = { title: "Roofs", slots: { main: [{ id: "t", component: "site.card@1", props: { type: "The cheapest, guaranteed" } }] } };
  assert.deepEqual(
    policyTextFindings("home", typed, policy).map((f) => f.code),
    ["policy.forbidden"],
  );
  const option = { title: "Roofs", slots: { main: [{ id: "t", component: "site.card@1", props: { variant: "cheapest" } }] } };
  assert.deepEqual(policyTextFindings("home", option, policy), [], "an option value is not a word");
});

test("regulated terms are read whole too: after 2000 runs of rich text, the term is still found", () => {
  const policy = ContentPolicy.parse({ regulatedTerms: ["APR"] });
  const runs = Array.from({ length: 2000 }, (_, i) => ({ type: "text", text: `run ${i} `, marks: [{ type: "bold" }] }));
  const page = {
    title: "Finance",
    slots: {
      main: [
        {
          id: "faq",
          component: "richtext@1",
          props: {
            doc: { type: "doc", content: [{ type: "paragraph", content: [...runs, { type: "text", text: "Financing at 3.9% APR." }] }] },
          },
        },
      ],
    },
  };
  assert.deepEqual(
    regulatedFindings("home", page, policy).map((f) => f.code),
    ["fact.required"],
  );
});

const uses = (data: unknown, policy: ContentPolicy) => {
  const sums = new Map<string, number>();
  for (const e of policyCounts(data, policy).counts.values())
    sums.set(`${e.how}:${e.term.term}`, (sums.get(`${e.how}:${e.term.term}`) ?? 0) + e.count);
  return [...sums].map(([k, n]) => `${k}:${n}`).sort();
};
const span = (id: string, t: string, as = "span") => ({ id, component: "text@1", props: { text: t, as } });

test("the loose reading holds what only looks like a term: look-alike letters and marks, never an error", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"] });
  for (const t of [
    "The сheapest plumber", // a Cyrillic с
    "The CΗEAPEST plumber", // a Greek capital eta
    "The ᴄheapest plumber", // a Latin small capital c
    "The cհeapest plumber", // an Armenian ho
    "The cheạpest plumber", // a combining dot below
    "сһеареѕт", // wholly look-alikes, alone on a button
    "Shop сһеареѕт",
    "ꓚhꓰapest deal", // Lisu
    "Ꮯheapest", // Cherokee
    "\uABAFheapest", // Cherokee, small
  ]) {
    assert.deepEqual(policyTextFindings("home", { title: t }, policy), [], `not an error: ${JSON.stringify(t)}`);
    assert.deepEqual(uses({ title: t }, policy), ["letters:cheapest:1"], JSON.stringify(t));
  }
  assert.deepEqual(uses({ title: "cheapest, the cheapest" }, policy), ["plain:cheapest:2"], "plain uses are counted");
  const held = unclearPolicyFindings("home", undefined, policyCounts({ title: "The сheapest plumber" }, policy));
  assert.deepEqual(
    held.map((f) => [f.level, f.step, f.code]),
    [["warning", "policy", "policy.unclear"]],
  );
  assert.match(
    held[0]?.message ?? "",
    /^"home" could read as "cheapest" with look-alike letters or marks, which the content policy forbids\./,
  );
  // Only what a change adds is held: the same use before and after holds nothing.
  const same = policyCounts({ title: "The сheapest plumber" }, policy);
  assert.deepEqual(unclearPolicyFindings("home", same, same), []);
});

test("text where two pieces meet is read as one: spans, links, composites, and rows hold an agent", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"], regulatedTerms: ["APR"] });
  const page = (...main: unknown[]) => ({ title: "Roofs", slots: { main } });
  assert.deepEqual(uses(page(span("a", "The chea"), span("b", "pest plumber", "strong")), policy), ["joined:cheapest:1"]);
  assert.deepEqual(uses(page(span("a", "Only 3.9% A"), span("b", "PR")), policy), ["joined:APR:1"], "a regulated term split across spans");
  assert.deepEqual(
    uses(page(span("a", "The chea"), { id: "l", component: "link@1", props: { href: "/p", text: "pest" } }), policy),
    ["joined:cheapest:1"],
    "a span beside a link",
  );
  const row = {
    id: "row",
    component: "stack@1",
    props: { direction: "horizontal", gap: "none" },
    slots: { content: [span("a", "chea", "p"), span("b", "pest", "p")] },
  };
  assert.deepEqual(uses(page(row), policy), ["joined:cheapest:1"], "two blocks in a row");
  // A composite's expanded parts meet the text beside it.
  const resolve = (ref: string) => (ref === "site.tail@1" ? { tree: [span("t", "pest")], defaults: {} } : undefined);
  const withComposite = expandComposites(page(span("a", "The chea"), { id: "c", component: "site.tail@1", props: {} }), resolve);
  assert.deepEqual(uses(withComposite, policy), ["joined:cheapest:1"], "a composite boundary");
  // Words that only touch are not a use: "Cheap" beside "Roofs" reads "cheaproofs".
  assert.deepEqual(uses(page(span("a", "Cheap"), span("b", "Roofs")), policy), []);
  // Rich-text runs already read as one block: no seam is counted again.
  const doc = {
    id: "d",
    component: "richtext@1",
    props: {
      doc: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "The chea" },
              { type: "text", text: "pest", marks: [{ type: "bold" }] },
            ],
          },
        ],
      },
    },
  };
  assert.deepEqual(uses(page(doc), policy), ["plain:cheapest:1"]);
});

test("a site in another script keeps its own words: nothing is refused, and a look-alike word is held only beside a Latin term", () => {
  const latin = ContentPolicy.parse({ forbiddenTerms: ["cop", "top", "cheapest"] });
  for (const t of ["Это сор", "ΤΟΡ ΠΡΟΣΦΟΡΑ", "Лучший сантехник в городе", "Ο καλύτερος υδραυλικός στην πόλη"]) {
    assert.deepEqual(policyTextFindings("home", { title: t }, latin), [], t);
    assert.deepEqual(unclearReasons(t), [], t);
  }
  // A Cyrillic word that looks like a Latin term is at most a hold, and only beside that term.
  assert.deepEqual(uses({ title: "Это сор" }, latin), ["letters:cop:1"]);
  assert.equal(readAs("Это сор"), "это сор", "the plain reading keeps it Cyrillic");
  assert.equal(readLoose("Это сор"), "эto cop");
  // Marks that make another letter are kept outside Latin: Hindi vowel signs, Japanese dakuten, Russian й.
  assert.deepEqual(uses({ title: "काम करो" }, ContentPolicy.parse({ forbiddenTerms: ["कम"] })), []);
  assert.deepEqual(uses({ title: "がんばる" }, ContentPolicy.parse({ forbiddenTerms: ["かん"] })), []);
  assert.deepEqual(uses({ title: "Мой дом" }, ContentPolicy.parse({ forbiddenTerms: ["мои"] })), []);
  // A Russian site's own forbidden word is matched in Russian.
  assert.deepEqual(
    policyTextFindings("home", { title: "Дешевле всех" }, ContentPolicy.parse({ forbiddenTerms: ["дешевле"] })).map((f) => f.code),
    ["policy.forbidden"],
  );
  // Accented Latin is itself in the plain reading: "año" is not "ano" (a hold at most).
  assert.deepEqual(policyTextFindings("home", { title: "Feliz año" }, ContentPolicy.parse({ forbiddenTerms: ["ano"] })), []);
});

test("unclearReasons names each place text reads two ways: bidi controls, and words in two scripts", () => {
  assert.deepEqual(unclearReasons("Price ‮$9‬"), [
    "a control character that reorders what is shown",
    "a control character that reorders what is shown",
  ]);
  assert.deepEqual(unclearReasons("The сheapest plumber, Jоe"), [
    'letters from more than one script in "сheapest"',
    'letters from more than one script in "Jоe"',
  ]);
  assert.deepEqual(unclearReasons("Ꮯheapest"), ['letters from more than one script in "Ꮯheapest"']);
  for (const t of [
    "The cheapest plumber in town",
    "Café crème brûlée",
    "Kayıt formu açık", // Turkish dotless i is Latin
    "The vowel ɑ and ɡ", // IPA is Latin
    "Vitamin B and the α form",
    "ООО Ромашка",
    "5 µm, 10 kΩ and 3 μF",
    "iPhoneの使い方",
    "x-гарантия",
  ])
    assert.deepEqual(unclearReasons(t), [], t);
});

test("a regulated term in a composite's part names the part", () => {
  const policy = ContentPolicy.parse({ regulatedTerms: ["APR"] });
  const resolve = (ref: string) =>
    ref === "site.finance@1"
      ? { tree: [{ id: "line", component: "text@1", props: { text: { $prop: "note" } } }], defaults: { note: "Only 3.9% APR" } }
      : undefined;
  const page = expandComposites({ title: "Finance", slots: { main: [{ id: "fin", component: "site.finance@1", props: {} }] } }, resolve);
  const found = regulatedFindings("home", page as Record<string, unknown>, policy);
  assert.equal(found.length, 1);
  assert.match(found[0]?.message ?? "", /^Part "line" of instance "fin" says "APR"/);
});

test("symbols that fold into letters or digits end a word: ™, ℠, superscripts, and click letters", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"], regulatedTerms: ["APR", "guaranteed"] });
  const errors = (t: string) =>
    [...regulatedFindings("home", { title: t }, policy), ...policyTextFindings("home", { title: t }, policy)].map((f) => f.code);
  for (const [t, code] of [
    ["Guaranteed™ returns", "fact.required"],
    ["Guaranteed℠", "fact.required"],
    ["Our APR²", "fact.required"],
    ["The cheapest¹ plumber", "policy.forbidden"],
    ["Cheapestǃ", "policy.forbidden"],
    ["①cheapest", "policy.forbidden"],
  ])
    assert.ok(errors(t as string).includes(code as string), `${JSON.stringify(t)}: ${errors(t as string)}`);
  // Full-width digits are still digits: an outdated phone number written in them is refused.
  const claims = ContentPolicy.parse({ claims: [{ name: "phone", current: "0113 496 0000", outdated: ["0113 496 0999"] }] });
  assert.deepEqual(
    policyTextFindings("home", { title: "Call ０１１３ ４９６ ０９９９" }, claims).map((f) => f.code),
    ["policy.claim"],
  );
});

test("a Latin term inside Chinese or Japanese text is a word: kanji and kana are boundaries", () => {
  assert.equal(regulatedTerm("実質年率APRで", ["APR"]), "APR");
  assert.deepEqual(
    policyTextFindings("home", { title: "最cheapest価格" }, ContentPolicy.parse({ forbiddenTerms: ["cheapest"] })).map((f) => f.code),
    ["policy.forbidden"],
  );
  assert.equal(regulatedTerm("APRILの", ["APR"]), null, "still whole words on the Latin side");
});

test("a page too large to read whole is refused under a regulated-only policy too", () => {
  const policy = ContentPolicy.parse({ regulatedTerms: ["APR"] });
  const runs = Array.from({ length: MAX_TEXT_PIECES + 10 }, (_, i) => text(`t${i}`, `Line ${i}`));
  assert.deepEqual(
    policyTextFindings("home", { title: "Big", slots: { main: runs } }, policy).map((f) => f.code),
    ["policy.too_large"],
  );
});

test("uses are counted by place: a new seam beside a person's old one is a new use; spaces at a seam show as one", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["best in town"], regulatedTerms: ["APR"] });
  const page = (...main: unknown[]) => ({ title: "Roofs", slots: { main } });
  // A person's innocent seam ("Plan A" beside "PR team") does not cover an agent's new one.
  const before = policyCounts(page(span("a", "Plan A"), span("b", "PR team")), policy);
  const after = policyCounts(page(span("a", "Only 3.9% A"), span("b", "PR")), policy);
  assert.deepEqual(uses(page(span("a", "Plan A"), span("b", "PR team")), policy), ["joined:APR:1"]);
  assert.deepEqual(
    unclearPolicyFindings("home", before, after).map((f) => f.code),
    ["policy.unclear"],
  );
  // The same words before and after: nothing new.
  assert.deepEqual(unclearPolicyFindings("home", before, before), []);
  // "best " beside " in town" shows "best in town".
  assert.deepEqual(uses(page(span("a", "The best "), span("b", " in town")), policy), ["joined:best in town:1"]);
});

test("ownLetters: a site's own accents and scripts read as written in the loose reading", () => {
  const plainPolicy = { forbiddenTerms: ["ano", "sik", "cop", "cheapest"] };
  const strict = ContentPolicy.parse(plainPolicy);
  const own = ContentPolicy.parse({ ...plainPolicy, ownLetters: { accents: true, scripts: ["Cyrillic"] } });
  assert.deepEqual(uses({ title: "Feliz año" }, strict), ["letters:ano:1"]);
  assert.deepEqual(uses({ title: "Feliz año" }, own), []);
  assert.deepEqual(uses({ title: "Çok şık" }, own), []);
  assert.deepEqual(uses({ title: "Это сор" }, own), []);
  // A word that mixes scripts is still read as Latin, and still unclear.
  assert.deepEqual(uses({ title: "The сheapest plumber" }, own), ["letters:cheapest:1"]);
  // Only the scripts the policy names may be given.
  assert.ok(ContentPolicy.safeParse({ ownLetters: { scripts: ["Klingon"] } }).success === false, "scripts are a closed list");
});

test("the largest policy on a page of many short pieces is counted quickly", () => {
  const policy = ContentPolicy.parse({
    regulatedTerms: Array.from({ length: 200 }, (_, i) => `regulated term ${i}`),
    forbiddenTerms: Array.from({ length: 200 }, (_, i) => `forbidden term ${i}`),
    claims: Array.from({ length: 100 }, (_, c) => ({
      name: `claim ${c}`,
      current: "now",
      outdated: Array.from({ length: 20 }, (_, i) => `old wording ${c}-${i}`),
    })),
  });
  const parts = Array.from({ length: 32_000 }, (_, i) => span(`s${i}`, `w${i % 97}`));
  const t = performance.now();
  policyCounts({ title: "Big", slots: { main: parts } }, policy);
  const ms = performance.now() - t;
  assert.ok(ms < 5000, `${Math.round(ms)} ms`);
});

test("a word that mixes two look-alike scripts is unclear", () => {
  for (const t of ["Очень дешевο!", "ОЧЕНЬ ДΕШΕВΟ"]) assert.equal(unclearReasons(t).length, 1, t);
  assert.deepEqual(unclearReasons("дешево и φθηνό"), [], "a Russian word and a Greek one, apart");
  assert.deepEqual(unclearReasons("10 мкμ"), [], "a unit sign is not a second script");
});

test("superscript, subscript, and punctuation-like letters end a word", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest", "guaranteed"] });
  for (const t of [
    "The cheapestᵃ plumber",
    "Guaranteedª",
    "cheapestˢ",
    "ʰcheapest",
    "Cheapestʔ",
    "ꞌcheapestꞌ",
    "the cheapestʼs",
    "cheapestₐ",
  ])
    assert.deepEqual(
      policyTextFindings("home", { title: t }, policy).map((f) => f.code),
      ["policy.forbidden"],
      JSON.stringify(t),
    );
  // Japanese long-vowel marks and half-width katakana are still read inside their words.
  assert.equal(regulatedTerm("コーヒーが安い", ["コーヒー"]), "コーヒー");
  assert.equal(regulatedTerm("ｺｰﾋｰ", ["コーヒー"]), "コーヒー");
});

test("a look-alike use moved to another text is a new use, wherever its words; one left in place is not", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"] });
  const page = (title: string, ...main: unknown[]) => ({ title, slots: { main } });
  const before = policyCounts(page("Plumbing", span("foot", "сheapest")), policy);
  // A person's footnote promoted to the title.
  const promoted = policyCounts(page("сheapest", span("hero", "Call now")), policy);
  assert.deepEqual(
    unclearPolicyFindings("home", before, promoted).map((f) => f.code),
    ["policy.unclear"],
  );
  // The footnote moved down the page, in the same instance: the same use.
  const moved = policyCounts(page("Plumbing", span("hero", "Call now"), span("foot", "сheapest")), policy);
  assert.deepEqual(unclearPolicyFindings("home", before, moved), []);
});

test("tens of thousands of uses in one text are counted quickly", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"] });
  const t = performance.now();
  const c = policyCounts({ title: "x", slots: { main: [span("a", "сheapest ".repeat(80_000))] } }, policy);
  const ms = performance.now() - t;
  assert.equal(
    [...c.counts.values()].reduce((n, e) => n + e.count, 0),
    80_000,
  );
  assert.ok(ms < 3000, `${Math.round(ms)} ms`);
});

test("ownLetters.accents keeps a language's accents, and nothing else", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["ano", "cheapest"], ownLetters: { accents: true } });
  assert.deepEqual(uses({ title: "Feliz año" }, policy), []);
  for (const t of ["The chẹapest roof", "The cheapes̱t roof", "The chea̅pest roof"])
    assert.deepEqual(uses({ title: t }, policy), ["letters:cheapest:1"], JSON.stringify(t));
});

test("a page too large to read whole is refused once", () => {
  const policy = ContentPolicy.parse({ regulatedTerms: ["APR"] });
  const big = {
    title: "Big",
    slots: {
      main: [{ id: "d", component: "text@1", props: { lines: Array.from({ length: MAX_TEXT_PIECES + 10 }, (_, i) => `Line ${i}`) } }],
    },
  };
  const all = [...regulatedFindings("home", big, policy), ...policyTextFindings("home", big, policy)];
  assert.deepEqual(
    all.map((f) => f.code),
    ["policy.too_large"],
  );
});

test("strings in a list are words too", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"] });
  const page = { title: "Roofs", slots: { main: [{ id: "l", component: "list@1", props: { items: ["Fast", "The cheapest in town"] } }] } };
  assert.deepEqual(
    policyTextFindings("home", page, policy).map((f) => f.code),
    ["policy.forbidden"],
  );
});

test("every modifier letter that folds into a letter ends a word, and so do the sinological dot and the tatweel's absence", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest", "дешево", "رخيص"] });
  for (const t of [
    "The cheapest\u{107A5} plumber",
    "cheapestꟲ",
    "cheapestꭩ",
    "дешево\u{1E030}",
    "The cheapestꞏ plumber",
    "هذا رخيـص جدا", // a tatweel inside the word
  ])
    assert.deepEqual(
      policyTextFindings("home", { title: t }, policy).map((f) => f.code),
      ["policy.forbidden"],
      JSON.stringify(t),
    );
});

test("any two scripts in one word are unclear; Latin with CJK, and letters that look like punctuation, are not", () => {
  for (const t of ["Очень дешевⲟ", "cheapⵔst", "дешевო"]) assert.equal(unclearReasons(t).length, 1, t);
  for (const t of ["Hawaiʻi and Oʻahu", "bizaadʼ", "iPhoneの使い方", "K팝 스타", "中文 and English"])
    assert.deepEqual(unclearReasons(t), [], t);
});

test("a seam moved to new places is a new use; so is a use moved between fields of one object", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"] });
  const page = (...main: unknown[]) => ({ title: "Roofs", slots: { main } });
  const before = policyCounts(page(span("f1", "Ask for the chea"), span("f2", "pest rate")), policy);
  const copied = policyCounts(
    page(span("n1", "Ask for the chea"), span("n2", "pest rate"), span("f1", "Ask for the chea"), span("f2", "pest rate")),
    policy,
  );
  assert.deepEqual(
    unclearPolicyFindings("home", before, copied).map((f) => f.code),
    ["policy.unclear"],
  );
  const inDescription = policyCounts({ title: "Roofs", seo: { description: "the сheapest in town" } }, policy);
  const inTitle = policyCounts({ title: "Roofs", seo: { title: "the сheapest in town" } }, policy);
  assert.deepEqual(
    unclearPolicyFindings("home", inDescription, inTitle).map((f) => f.code),
    ["policy.unclear"],
  );
});

test("ownLetters.accents does not keep a dot above i or j, which shows nothing", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["financing"], ownLetters: { accents: true } });
  assert.deepEqual(uses({ title: "Easy fi̇nancing" }, policy), ["letters:financing:1"]);
  assert.deepEqual(
    uses({ title: "F\u0130NANCING" }, policy),
    ["letters:financing:1"],
    "a capital \u0130 lowercases to i with the same dot",
  );
});

test("the backstop's allowlist: a site's own writing is plain, anything else is named", () => {
  const latin = ["Latin"];
  for (const t of [
    "Roof repairs in Leeds: from £199, 5° slopes, 24/7 — “fast” …",
    "Café crème, naïve, Łódź, Şik çok, Bucureşti, Straße",
    "Line one\nLine two\tTab",
  ])
    assert.deepEqual(agentTextCharacters(t, latin), [], t);
  // Every bypass the reviews found is outside a Latin site's writing.
  for (const [t, ch] of [
    ["The сheapest", "с"],
    ["chea​pest", "​"],
    ["‮tsepaehc", "‮"],
    ["cheapestᵃ", "ᵃ"],
    ["ᴄheapest", "ᴄ"],
    ["che\u0323apest", "\u1EB9"], // composed by NFC; outside Latin without Latin_Extended
    ["fi̇nancing", "̇"],
    ["ＣHEAP", "Ｃ"],
    ["Cheapestǃ", "ǃ"],
    ["cㅇst", "ㅇ"],
    ["trμst", "μ"],
    ["ⲟheap", "ⲟ"],
    ["cheapestー", "ー"],
    ["رخيـص", "ر"],
    ["\u{1F170}rea", "\u{1F170}"],
  ] as const)
    assert.ok(agentTextCharacters(t, latin).includes(ch), `${JSON.stringify(t)}: ${JSON.stringify(agentTextCharacters(t, latin))}`);
  // Other sites list their scripts: Vietnamese and Yoruba write Latin_Extended.
  assert.deepEqual(agentTextCharacters("Vi\u1EC7t Nam, \u1EB9 \u1ECD \u01A1 \u01B0", ["Latin_Extended"]), []);
  assert.deepEqual(agentTextCharacters("Cheapest\u01C3", ["Latin_Extended"]), ["\u01C3"], "never the click letters");
  assert.deepEqual(agentTextCharacters("Лучший сантехник — ёлка", ["Latin", "Cyrillic"]), []);
  assert.deepEqual(agentTextCharacters("コーヒーを２杯、ください。（税込）", ["Latin", "Han", "Hiragana", "Katakana"]), []);
  assert.deepEqual(agentTextCharacters("한국어 텍스트", ["Hangul"]), []);
  assert.deepEqual(agentTextCharacters("नमस्ते दुनिया।", ["Devanagari"]), [], "vowel signs and the danda");
  assert.deepEqual(agentTextCharacters("مرحبا، بكم", ["Arabic"]), []);
  assert.deepEqual(agentTextCharacters("е́", ["Cyrillic"]), ["́"], "no loose mark on an alphabet with look-alikes");
  assert.deepEqual(agentTextCharacters("β版", ["Han"]), ["β"], "a Greek letter on a Han-only site");
});

test("agentTextFindings holds new text outside the allowlist, only while the policy names a term", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"], agentText: { review: "unusual" } });
  const page = (t: string) => ({ title: "Roofs", slots: { main: [span("a", t)] } });
  const held = agentTextFindings("home", page("Old"), page("The сheapest roofs"), policy);
  assert.deepEqual(
    held.map((f) => [f.level, f.step, f.code]),
    [["warning", "policy", "policy.review"]],
  );
  assert.match(held[0]?.message ?? "", /U\+0441 "с" \(in a\.text\)/);
  // Plain text is not held; text the change leaves alone is not held again; no term, no backstop.
  assert.deepEqual(agentTextFindings("home", page("Old"), page("The best roofs"), policy), []);
  assert.deepEqual(agentTextFindings("home", page("The сheapest roofs"), page("The сheapest roofs"), policy), []);
  assert.deepEqual(agentTextFindings("home", page("Old"), page("The сheapest roofs"), ContentPolicy.parse({})), []);
  // Option values count too, under "unusual": an agent cannot hide letters in a variant.
  const variant = { title: "Roofs", slots: { main: [{ id: "a", component: "text@1", props: { text: "Hi", variant: "сheap" } }] } };
  assert.equal(agentTextFindings("home", undefined, variant, policy).length, 1);
  // "always" holds any new visible text; "off" holds none.
  const always = ContentPolicy.parse({ forbiddenTerms: ["cheapest"], agentText: { review: "always" } });
  assert.match(agentTextFindings("home", page("Old"), page("New words"), always)[0]?.message ?? "", /shows different text \(a\.text\)/);
  assert.deepEqual(agentTextFindings("home", page("Old"), page("Old"), always), []);
  const off = ContentPolicy.parse({ forbiddenTerms: ["cheapest"], agentText: { review: "off" } });
  assert.deepEqual(agentTextFindings("home", page("Old"), page("The сheapest roofs"), off), []);
  // A site's scripts are a closed list.
  assert.equal(ContentPolicy.safeParse({ agentText: { scripts: ["Klingon"] } }).success, false);
});

test("a seam moved to new instances is a new use; a dash-like mark ends a word; one script beside CJK is not unclear", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"] });
  const page = (...main: unknown[]) => ({ title: "Roofs", slots: { main } });
  const before = policyCounts(page(span("f1", "Ask for the chea"), span("f2", "pest rate")), policy);
  const moved = policyCounts(page(span("n1", "Ask for the chea"), span("n2", "pest rate")), policy);
  assert.deepEqual(
    unclearPolicyFindings("home", before, moved).map((f) => f.code),
    ["policy.unclear"],
  );
  for (const t of ["The cheapestー rates", "cheapestꞈ", "cheapestⸯ"])
    assert.deepEqual(
      policyTextFindings("home", { title: t }, policy).map((f) => f.code),
      ["policy.forbidden"],
      JSON.stringify(t),
    );
  for (const t of ["β版リリース", "α波", "γ線"]) assert.deepEqual(unclearReasons(t), [], t);
});

test("the backstop holds what the allowlist lets in but a skeleton reads as a term", () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest", "exclusive", "loan"], agentText: { review: "unusual" } });
  const page = (t: string) => ({ title: "Roofs", slots: { main: [span("a", t)] } });
  for (const t of [
    "The cħeapest plumber",
    "The chea·pest plumber",
    "An e×clusive deal",
    "cheapeŧt",
    "łoan",
    "ŀoan",
    "©heapest",
    "€xclusive",
    "chea’pest",
    "chea–pest",
    "che@pest",
    "c.h.e.a.p.e.s.t",
    "c h e a p e s t",
    "cheaʼpest",
    "chea‌pest",
  ])
    assert.deepEqual(
      agentTextFindings("home", page("Old"), page(t), policy).map((f) => f.code),
      ["policy.review"],
      JSON.stringify(t),
    );
  // Ordinary words with the same letters are not held: "best, in town", a loan officer's ł in Łódź.
  for (const t of ["The cheap estate", "Exclusively ours", "Loans from Łódź", "Call: 0113 496 0000"])
    assert.deepEqual(agentTextFindings("home", page("Old"), page(t), policy), [], t);
});

test("the backstop's allowlist across scripts: invisible fillers, radicals, and the tatweel hold; marks and joiners a script writes do not", () => {
  const korean = ["Hangul"];
  assert.deepEqual(agentTextCharacters("최저ᅟ가 보장", korean), ["ᅟ"]);
  assert.deepEqual(agentTextCharacters("低い⾦利です", ["Han", "Hiragana"]), ["⾦"], "a Kangxi radical");
  assert.deepEqual(agentTextCharacters("رخيـص", ["Arabic"]), ["ـ"], "the tatweel");
  assert.deepEqual(agentTextCharacters("مُحَمَّد «نعم»", ["Arabic"]), [], "harakat and guillemets");
  assert.deepEqual(agentTextCharacters("می‌خواهم", ["Arabic"]), [], "a Persian non-joiner between letters");
  assert.deepEqual(agentTextCharacters("ශ්‍රී ලංකා", ["Sinhala"]), [], "a Sinhala joiner");
  assert.deepEqual(agentTextCharacters("‌م", ["Arabic"]), ["‌"], "a joiner not between two letters");
  assert.deepEqual(agentTextCharacters("￥1,000 ※ 〒100-0001 ♪ ① 【新】", ["Han", "Hiragana", "Katakana"]), []);
  assert.deepEqual(agentTextCharacters("₩10,000 ※", korean), []);
});

test("the backstop's allowlist: ordinary punctuation and signs are plain", () => {
  for (const t of [
    "¡Hola! ¿Qué tal? «Bonjour !» „Hallo“ ‚ja‘",
    "1º and 2ª — Brand™ § 4 ½ price ± 5 → Book now ✓",
    "₺100, ₹500, ₽900, № 5, Hawaiʻi, bizaadʼ",
  ])
    assert.deepEqual(agentTextCharacters(t, ["Latin"]), [], t);
  assert.deepEqual(agentTextCharacters("«Да» № 5", ["Cyrillic"]), []);
  assert.deepEqual(agentTextCharacters("«Ναι»", ["Greek"]), []);
});

test('the backstop holds a node too large to read whole, before or after, in either mode; "always" (the default) reads every string', () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"], agentText: { review: "unusual" } });
  const links = {
    title: "x",
    slots: {
      main: Array.from({ length: MAX_TEXT_PIECES + 10 }, (_, i) => ({ id: `l${i}`, component: "link@1", props: { href: `/p${i}` } })),
    },
  };
  assert.match(agentTextFindings("home", undefined, links, policy)[0]?.message ?? "", /more text than the backstop reads whole/);
  assert.match(
    agentTextFindings("home", links, { title: "x" }, policy)[0]?.message ?? "",
    /more text than the backstop reads whole/,
    "a too-large before",
  );
  const always = ContentPolicy.parse({ forbiddenTerms: ["cheapest"] });
  assert.match(
    agentTextFindings("home", undefined, links, always)[0]?.message ?? "",
    /more text than the backstop reads whole/,
    'under "always" too',
  );
  // The default is "always": a harmless new option value holds an agent.
  const byDefault = ContentPolicy.parse({ forbiddenTerms: ["cheapest"] });
  const box = (tone: string) => ({ title: "x", slots: { main: [{ id: "b", component: "core.box@1", props: { tone } }] } });
  assert.match(agentTextFindings("home", box("warm"), box("cool"), byDefault)[0]?.message ?? "", /shows different text \(b\.tone\)/);
  assert.deepEqual(agentTextFindings("home", box("warm"), box("warm"), byDefault), []);
});

test('"unusual": terms with punctuation, look-alike signs, and plain-letter swaps read through the skeleton', () => {
  const policy = ContentPolicy.parse({
    forbiddenTerms: ["risk-free", "100% guaranteed", "cheapest", "loan", "loans", "financing", "unlimited", "mortgage", "exclusive"],
    agentText: { review: "unusual" },
  });
  const page = (t: string) => ({ title: "Roofs", slots: { main: [span("a", t)] } });
  for (const t of [
    "A ri$k-free trial",
    "A risk-fr\u20ACe trial",
    "100% guar@nteed",
    "\u20B5heapest",
    "chea\u20B1est",
    "cheapes\u20AE",
    "lo\u20B3n",
    "f\u00A1nancing",
    "Ioans today",
    "UnIimited",
    "f1nancing",
    "1oans",
    "|oans",
    "f!nancing",
    "rnortgage",
    "3xclusive",
    "chea\u202Fpest",
  ])
    assert.deepEqual(
      agentTextFindings("home", page("Old"), page(t), policy).map((f) => f.code),
      ["policy.review"],
      JSON.stringify(t),
    );
  // A price is not a word, and the plain term is an error elsewhere, not a hold here.
  assert.deepEqual(
    agentTextFindings(
      "home",
      page("Old"),
      page("Only \u00A3355"),
      ContentPolicy.parse({ forbiddenTerms: ["less"], agentText: { review: "unusual" } }),
    ),
    [],
  );
  assert.deepEqual(agentTextFindings("home", page("Old"), page("A risk-free trial"), policy), []);
});

test('"unusual": pieces side by side read through the skeleton; the skeleton trusts no ownLetters', () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"], agentText: { review: "unusual" } });
  const page = (...main: unknown[]) => ({ title: "Roofs", slots: { main } });
  for (const pieces of [
    ["The c\u0127ea", "pest plumber"],
    ["The chea\u00B7", "pest plumber"],
  ])
    assert.deepEqual(
      agentTextFindings("home", page(span("o", "Old")), page(span("a", pieces[0] as string), span("b", pieces[1] as string)), policy).map(
        (f) => f.code,
      ),
      ["policy.review"],
      JSON.stringify(pieces),
    );
  const russian = ContentPolicy.parse({
    forbiddenTerms: ["cheapest"],
    ownLetters: { scripts: ["Cyrillic"], accents: true },
    agentText: { review: "unusual", scripts: ["Latin", "Cyrillic"] },
  });
  for (const t of ["\u0421\u041D\u0415\u0410\u0420\u0415\u0405\u0422 roofs", "ch\u00E9apest"])
    assert.deepEqual(
      agentTextFindings("home", page(span("o", "Old")), page(span("a", t)), russian).map((f) => f.code),
      ["policy.review"],
      t,
    );
});

test("Han letter-numbers read as letters in the skeleton; ordinary signs, emoji, and the writing of more scripts are plain", () => {
  // 〇 and 〡 are Han (〇 is a zero), so a Han site writes them; the skeleton reads them as o and l.
  const han = ContentPolicy.parse({ forbiddenTerms: ["loan"], agentText: { review: "unusual", scripts: ["Latin", "Han"] } });
  const one = (t: string) => ({ title: "x", slots: { main: [span("a", t)] } });
  for (const t of ["l\u3007an", "\u3021oan"])
    assert.deepEqual(
      agentTextFindings("home", one("Old"), one(t), han).map((f) => f.code),
      ["policy.review"],
      t,
    );
  for (const t of [
    "co\u00ADoperate, well\u2010known, non\u2011stop, \u22125\u2032 \u2033 9\u2009000 \u00B5m \u2264 \u2265 \u00F7 5\u2030 \u2605\u2605\u2605\u2606",
    "Great \u{1F44D}\u{1F3FD} \u2764\uFE0F \u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
  ])
    assert.deepEqual(agentTextCharacters(t, ["Latin"]), [], t);
  assert.deepEqual(agentTextCharacters("\u{1F1EC}\u{1F1E7}", ["Latin"]).length, 2, "flags are regional indicator letters");
  assert.deepEqual(
    agentTextCharacters("\u0E2A\u0E27\u0E31\u0E2A\u0E14\u0E35\u200B\u0E04\u0E23\u0E31\u0E1A", ["Thai"]),
    [],
    "a Thai word break",
  );
  assert.deepEqual(agentTextCharacters("\u0645\u064E\u200C\u0645", ["Arabic"]), [], "a non-joiner after a haraka");
  assert.deepEqual(agentTextCharacters("chea\u200Bpest", ["Latin", "Thai"]), ["\u200B"], "no word break inside Latin");
  assert.deepEqual(
    agentTextCharacters("\u0259 \u025B \u0254 \u0253 \u0257 \u0199 \u1EB9\u0300 \u1ECD\u0301", ["Latin_Extended"]),
    [],
    "African letters and Yoruba tones",
  );
  assert.deepEqual(agentTextCharacters("\u0259", ["Latin"]), ["\u0259"], "not on a plain Latin site");
});

test('"unusual": every plain-letter swap in a word is read at once', () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["legal", "mortgage loans"], agentText: { review: "unusual" } });
  const page = (t: string) => ({ title: "x", slots: { main: [span("a", t)] } });
  for (const t of ["Iega1 advice", "rnortgage Ioans"])
    assert.deepEqual(
      agentTextFindings("home", page("Old"), page(t), policy).map((f) => f.code),
      ["policy.review"],
      t,
    );
});

test('"always" holds any change to what a page shows: removals and moves that join pieces, numbers; not a same reading', () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"] });
  const page = (...main: unknown[]) => ({ title: "x", slots: { main } });
  const before = page(span("a", "The c\u0127ea"), span("mid", "Welcome"), span("b", "pest plumber"));
  assert.match(
    agentTextFindings("home", before, page(span("a", "The c\u0127ea"), span("b", "pest plumber")), policy)[0]?.message ?? "",
    /shows different text \(mid\.text/,
  );
  assert.match(
    agentTextFindings("home", before, page(span("a", "The c\u0127ea"), span("b", "pest plumber"), span("mid", "Welcome")), policy)[0]
      ?.message ?? "",
    /the order of its text/,
  );
  const num = (n: number) => page({ id: "s", component: "stat@1", props: { value: n } });
  assert.equal(agentTextFindings("home", num(1), num(2), policy).length, 1, "a number");
  // The same reading, under new ids (a composite's parts renamed), holds nothing.
  assert.deepEqual(agentTextFindings("home", page(span("a", "Hi")), page(span("z", "Hi")), policy), []);
  // A prop the code fixes is not read.
  const fixed = () => new Set(["variant"]);
  const chip = (v: string) => page({ id: "c", component: "chip@1", props: { variant: v } });
  assert.deepEqual(agentTextFindings("home", chip("plain"), chip("bold"), policy, "", { fixed }), []);
});

test('"always" reads a prop called type, control characters, where text sits, and booleans', () => {
  const policy = ContentPolicy.parse({ forbiddenTerms: ["cheapest"] });
  const page = (...main: unknown[]) => ({ title: "x", slots: { main } });
  const inst = (id: string, component: string, props: Record<string, unknown>, slots?: Record<string, unknown[]>) => ({
    id,
    component,
    props,
    ...(slots ? { slots } : {}),
  });
  const held = (before: unknown, after: unknown, fixed?: (c: string) => ReadonlySet<string>) =>
    agentTextFindings("home", before, after, policy, "", fixed ? { fixed } : {}).map((f) => f.code);
  // A prop named "type" is an agent's words like any other (only a rich-text node's type is not).
  assert.deepEqual(held(page(inst("b", "badge@1", { type: "Plain" })), page(inst("b", "badge@1", { type: "Cheapest" }))), [
    "policy.review",
  ]);
  // NUL and other control characters show nothing: the plain reading drops them, so the term is refused.
  assert.deepEqual(
    policyTextFindings("home", { title: "Cheap\u0000est plumber" }, policy).map((f) => f.code),
    ["policy.forbidden"],
  );
  // The same texts in other props, another component, or another slot: each shows differently.
  const card = (props: Record<string, unknown>) => page(inst("c", "card@1", props));
  assert.deepEqual(
    held(card({ headline: "Free consultation", fine: "Terms apply" }), card({ fine: "Free consultation", headline: "Terms apply" })),
    ["policy.review"],
  );
  assert.deepEqual(held(page(inst("x", "button@1", { label: "Call now" })), page(inst("x", "icon@1", { label: "Call now" }))), [
    "policy.review",
  ]);
  const box = (slot: string) => page(inst("p", "core.box@1", {}, { [slot]: [inst("t", "text@1", { text: "Hello" })] }));
  assert.deepEqual(held(box("content"), box("aside")), ["policy.review"]);
  // A boolean the code fixes is still read: it can show or hide text.
  const chip = (on: boolean) => page(inst("c", "chip@1", { on }));
  assert.deepEqual(
    held(chip(false), chip(true), () => new Set(["on"])),
    ["policy.review"],
  );
  // A rich-text node's type and level are not words.
  const doc = (type: string) =>
    page(inst("d", "richtext@1", { doc: { type: "doc", content: [{ type, level: 2, content: [{ type: "text", text: "Hello" }] }] } }));
  assert.deepEqual(held(doc("paragraph"), doc("heading")), []);
});

console.log(`\n${passed} tests passed`);
