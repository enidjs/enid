/**
 * What the approvals page says a change does, value by value (rules 9 and 12; security-critical):
 * the old and new value of every field and prop, found by stable id; every value shown as text,
 * with invisible and look-alike characters spelled out; long values cut with all of them one
 * click away; nothing shaped like a secret shown; and a view that is cut says so.
 * Run: tsx test/change-values.test.ts
 */
import assert from "node:assert/strict";
import type { GraphNode, JsonObject, Operation } from "@enidjs/core";
import { changedParts, type NodeChange } from "../src/change-parts";
import { renderChanges, shownText, VIEW_LIMITS } from "../src/change-values";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const node = (type: GraphNode["type"], data: unknown): GraphNode => ({ type, data: data as JsonObject });
const show = (
  base: Record<string, GraphNode>,
  ops: Operation[],
  options: { hideContacts?: boolean; limits?: { lines: number; chars: number } } = {},
) => renderChanges(changedParts(new Map(Object.entries(base)), ops), { limits: VIEW_LIMITS.one, ...options });
/** The page's text as a person reads it: tags out, entities back, spaces folded. */
const words = (h: { value: string }) =>
  h.value
    .replace(/<[^>]*>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
const parts = (base: Record<string, GraphNode>, ops: Operation[]): NodeChange[] => changedParts(new Map(Object.entries(base)), ops).nodes;

const calculator = node("tool", {
  title: "Price",
  inputs: { visits: { type: "number", label: "Visits", min: 1, max: 9, default: 2 } },
  outputs: [
    { name: "sub", label: "Before discount", formula: "visits * 80", hidden: true },
    { name: "total", label: "Total", formula: "if(visits > 5, sub * 0.9, sub)" },
  ],
  tests: [{ inputs: { visits: 2 }, expect: { total: 160 } }],
});

await test("a formula's old and new value show, named by the output's own name, with what changed marked", () => {
  const ops: Operation[] = [
    { op: "setField", nodeId: "tool:price", path: ["outputs", 1, "formula"], value: "if(visits > 5, sub * 0.09, sub)" },
  ];
  const [change] = parts({ "tool:price": calculator }, ops);
  assert.deepEqual(change?.parts[0]?.values, [
    {
      at: ["outputs", "total", "formula"],
      what: "changed",
      before: "if(visits > 5, sub * 0.9, sub)",
      after: "if(visits > 5, sub * 0.09, sub)",
    },
  ]);
  const out = show({ "tool:price": calculator }, ops);
  assert.match(
    words(out.html),
    /Calculator tool:price changed .*outputs › total › formula changed .*Before .*sub \* 0\. ?9, sub\).*After .*sub \* 0\. ?0 ?9, sub\)/,
  );
  assert.match(out.html.value, /<ins>0<\/ins>/, "the added digit is marked");
  assert.equal(out.cut, 0);
});

await test("a new calculator shows every formula, limit, option and test in full", () => {
  const out = words(show({}, [{ op: "createNode", nodeId: "tool:price", type: "tool", data: calculator.data }]).html);
  for (const said of [
    "Calculator tool:price added",
    "visits * 80",
    "if(visits > 5, sub * 0.9, sub)",
    "min : 1",
    "hidden : true",
    "total : 160",
  ])
    assert.ok(out.includes(said), `${said} in ${out}`);
});

await test("who may read or write a collection shows, old and new", () => {
  const todos = node("collection", { name: "todos", access: { read: "own", create: "own" }, fields: [{ name: "title", type: "text" }] });
  const out = words(
    show({ "collection:todos": todos }, [
      { op: "setField", nodeId: "collection:todos", path: ["access"], value: { read: "public", create: "own" } },
      {
        op: "setField",
        nodeId: "collection:todos",
        path: ["fields"],
        value: [
          { name: "title", type: "text" },
          { name: "phone", type: "text" },
        ],
      },
    ]).html,
  );
  assert.match(out, /access › read changed Before own After public/);
  assert.match(out, /fields › phone added/);
  assert.ok(!out.includes("create"), "what stays the same is not listed");
});

const page = node("page", {
  title: "Home",
  slots: {
    main: [
      { id: "hero", component: "marketing.hero@1", props: { headline: "Roofs fixed", cta: { href: "/contact", label: "Call" } } },
      { id: "body", component: "text@1", props: { text: "Hello" } },
      { id: "list", component: "stack@1", props: {}, slots: { items: [{ id: "one", component: "text@1", props: { text: "One" } }] } },
    ],
  },
});

await test("sections are named by component and id: changed, added, removed with what they held, and moved, in words", () => {
  const out = words(
    show({ home: page }, [
      { op: "setProp", nodeId: "home", instanceId: "hero", prop: "headline", value: "Roofs mended" },
      { op: "removeInstance", nodeId: "home", instanceId: "list" },
      {
        op: "addInstance",
        nodeId: "home",
        parentId: null,
        slot: "main",
        index: 2,
        instance: { id: "new", component: "image@1", props: { src: "https://x.example/a.png", alt: "A roof" } },
      },
      { op: "moveInstance", nodeId: "home", instanceId: "hero", parentId: null, slot: "main", index: 1 },
    ]).html,
  );
  assert.match(out, /Page home changed/);
  assert.match(out, /Section marketing\.hero@1 hero changed and moved from first in main to after body in main/);
  assert.match(out, /headline changed Before Roofs .*fix.*ed After Roofs .*mend.*ed/);
  assert.match(out, /Section image@1 new added after hero in main/);
  assert.match(out, /src added .*https:\/\/x\.example\/a\.png/);
  assert.match(out, /Section stack@1 list removed/);
  assert.match(out, /Section text@1 one removed .*text removed .*One/, "a removed section's contents show too");
});

await test("setting a value to what it already is, and undoing an edit in the same change, are not listed", () => {
  const out = show({ home: page }, [
    { op: "setField", nodeId: "home", path: ["title"], value: "Other" },
    { op: "setField", nodeId: "home", path: ["title"], value: "Home" },
  ]);
  assert.match(words(out.html), /Nothing would change/);
});

await test("deleting a page shows what goes", () => {
  const out = words(show({ home: page }, [{ op: "deleteNode", nodeId: "home" }]).html);
  assert.match(out, /Page home removed .*title removed .*Home .*headline removed .*Roofs fixed/);
});

await test("a change whose base cannot be read still shows each new value, and says the old one is missing", () => {
  const out = words(show({}, [{ op: "setField", nodeId: "home", path: ["title"], value: "New title" }]).html);
  assert.match(out, /old values could not be read/i);
  assert.match(out, /title .*New title/);
});

await test("rich text reads as text, with its headings, marks and link targets spelled out, never as HTML", () => {
  const doc = (href: string) => ({
    type: "doc",
    content: [
      { type: "heading", level: 2, content: [{ type: "text", text: "Prices" }] },
      { type: "paragraph", content: [{ type: "text", text: "Pay here", marks: [{ type: "bold" }, { type: "link", href }] }] },
      {
        type: "list",
        ordered: false,
        items: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "<b>one</b>" }] }] }],
      },
    ],
  });
  const base = {
    p: node("page", { slots: { main: [{ id: "t", component: "richtext@1", props: { body: doc("https://good.example/pay") } }] } }),
  };
  const out = show(base, [{ op: "setProp", nodeId: "p", instanceId: "t", prop: "body", value: doc("https://evil.example/pay") }]);
  assert.match(words(out.html), /heading 2.*Prices/);
  assert.match(words(out.html).replace(/\s/g, ""), /linktohttps:\/\/evil\.example\/pay/);
  assert.match(words(out.html), /<b>one<\/b>/);
  assert.ok(!/<a\s|<b>/.test(out.html.value), "no live link or markup");
});

await test("hostile values stay text: markup, attribute breaks, links and field names", () => {
  const bad = `"><script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:alert(1)">x</a>`;
  const out = show({ home: page }, [
    { op: "setField", nodeId: "home", path: ["title"], value: bad },
    { op: "setField", nodeId: "home", path: [`<i onclick="x">`], value: { [`"><svg onload=x>`]: [bad] } },
    {
      op: "setProp",
      nodeId: "home",
      instanceId: "hero",
      prop: "cta",
      value: { href: "https://bank.example@evil.example/", label: "Call" },
    },
  ]);
  assert.ok(!/<(script|img|a|svg|i|iframe)\b/i.test(out.html.value), out.html.value);
  assert.ok(out.html.value.includes("&lt;script&gt;"));
  assert.match(words(out.html), /goes to evil\.example/, "an address says which site it really goes to");
});

await test("invisible, direction-changing and look-alike characters are spelled out", () => {
  const said = (s: string) => words(shownText(s));
  assert.match(said("pay\u200bment"), /\[U\+200B zero-width space\]/);
  assert.match(said("a\u202egnp.exe"), /\[U\+202E direction control\]/);
  assert.match(said("x\u{e0041}"), /\[U\+E0041 hidden tag character\]/);
  assert.match(said("a\u00a0b"), /\[U\+00A0 no-break space\]/);
  assert.match(said("p\u0430ypal"), /\u0430 \[U\+0430 Cyrillic letter\]/, "one Cyrillic letter in a Latin word");
  assert.match(said("visit \u0441\u043e\u0441\u043e now"), /U\+0441 Cyrillic letter/, "a whole word of look-alikes in Latin text");
  assert.match(said("https://ex\u00e4mple.example/"), /U\+00E4/, "any letter outside plain ASCII in an address");
  assert.match(said("\u200b".repeat(5000)), /4,999 more/);
  assert.equal(
    shownText("\u041f\u0440\u0438\u0432\u0435\u0442, \u043c\u0438\u0440 \u0441 Enid").value.includes("U+"),
    false,
    "Russian text reads as it is",
  );
  assert.equal(shownText("Caf\u00e9 \u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u2764\ufe0f ok\nline two").value.includes("U+"), false);
  // A change of one look-alike letter is spelled out even though only that letter differs.
  const out = words(show({ home: page }, [{ op: "setField", nodeId: "home", path: ["title"], value: "H\u043eme" }]).html);
  assert.match(out, /U\+043E Cyrillic letter/);
});

await test("a number and the same digits as text are told apart; empty, null and blank values are named", () => {
  const base = { x: node("theme", { a: 15, b: "x", c: "y", d: [1] }) };
  const out = words(
    show(base, [
      { op: "setField", nodeId: "x", path: ["a"], value: "15" },
      { op: "setField", nodeId: "x", path: ["b"], value: "" },
      { op: "setField", nodeId: "x", path: ["c"], value: null },
      { op: "setField", nodeId: "x", path: ["d"], value: [] },
    ]).html,
  );
  assert.match(out, /a changed Before 15 After 15 \(as text\)/);
  assert.match(out, /b changed Before x After \(empty text\)/);
  assert.match(out, /c changed Before y After \(null\)/);
  assert.match(out, /d changed .*After \(empty list\)/);
});

await test("long text is cut around what changed, with all of it behind a control that needs no script", () => {
  const long = (mid: string) => `${"start ".repeat(300)}${mid}${" end".repeat(300)}`;
  const base = { home: node("page", { description: long("9 to 5") }) };
  const out = show(base, [{ op: "setField", nodeId: "home", path: ["description"], value: long("9 to 2") }]);
  assert.match(out.html.value, /<details>/);
  assert.match(words(out.html), /Show all [\d,]+ characters/);
  const brief = out.html.value.replace(/<details>[\s\S]*?<\/details>/g, "");
  assert.ok(brief.includes("<ins>2</ins>") && brief.includes("<del>5</del>"), "the changed part is in view without opening anything");
  assert.ok(brief.length < 2500, `the short form is short (${brief.length})`);
});

await test("a secret is never shown, and the reader is told; a secret's name is not a secret", () => {
  const key = ["sk", "live", "Ab1".repeat(12)].join("_");
  const out = show({ home: page }, [
    { op: "setField", nodeId: "home", path: ["title"], value: `Use ${key} here` },
    { op: "setField", nodeId: "home", path: ["settings"], value: { apiKey: "Hunter2 is my password", secret: "billing.token" } },
  ]);
  assert.ok(!out.html.value.includes("Ab1Ab1") && !out.html.value.includes("Hunter2"));
  assert.match(words(out.html), /looks like a secret/);
  assert.match(words(out.html), /billing\.token/);
});

await test("contact details are hidden when asked: someone who may only look at a change from a tainted run", () => {
  const ops: Operation[] = [
    { op: "setField", nodeId: "home", path: ["title"], value: "Ring Jane on +44 20 7946 0958 or jane@example.com" },
  ];
  assert.match(words(show({ home: page }, ops).html), /jane@example\.com/);
  const hidden = words(show({ home: page }, ops, { hideContacts: true }).html);
  assert.ok(!hidden.includes("jane@example.com") && !hidden.includes("7946"), hidden);
  assert.match(hidden, /removed/);
});

await test("a view over its limit is cut and says how much is missing", () => {
  const ops: Operation[] = Array.from(
    { length: 30 },
    (_, i) => ({ op: "setField", nodeId: "home", path: [`f${i}`], value: `v${i}` }) as Operation,
  );
  const out = show({ home: page }, ops, { limits: { lines: 10, chars: 10_000 } });
  assert.equal(out.cut, 20);
  assert.ok(!words(out.html).includes("v29"));
  const wide = show({ home: page }, [{ op: "setField", nodeId: "home", path: ["f"], value: "x".repeat(5000) }], {
    limits: { lines: 10, chars: 1000 },
  });
  assert.equal(wide.cut, 1);
});

console.log(`\n${passed} tests passed`);
