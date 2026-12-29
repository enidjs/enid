/**
 * What the approvals page says a change does, in words (rules 9 and 12; security-critical): worked out
 * from its values, never from what the proposer says; anything it does not know, and every edit to a page
 * visitors already have, is shown in full, never folded into a count; what goes away is said by name; and links away, contact details, account numbers, hidden characters, removals
 * and personal questions are named in view, wherever in the change they are.
 * Run: tsx test/change-summary.test.ts
 */
import assert from "node:assert/strict";
import type { GraphNode, Json, JsonObject, Operation } from "@enidjs/core";
import { changedParts } from "../src/change-parts";
import { summarize, type ChangeSummary, type PageNow } from "../src/change-summary";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const node = (type: GraphNode["type"], data: unknown): GraphNode => ({ type, data: data as JsonObject });
const words = (h: { value: string } | null) =>
  (h?.value ?? "")
    .replace(/<\/?(?:del|ins)>/g, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
const text = (id: string, value: string) => ({ id, component: "text@1", props: { text: value } });
const site: Record<string, GraphNode> = {
  "route:/": node("route", { page: "home" }),
  "route:/old": node("route", { page: "old" }),
  home: node("page", { title: "Roses", description: "Fresh every day.", slots: { main: [text("t1", "Open daily")] } }),
  old: node("page", { title: "Last year", slots: { main: [text("o1", "Gone soon")] } }),
  theme: node("theme", { tokens: { color: { accent: "#112233" } } }),
};
const now = new Map<string, PageNow>([
  ["home", { title: "Roses", home: true }],
  ["old", { title: "Last year" }],
]);
const sum = (ops: Operation[], options: { hideContacts?: boolean } = {}): ChangeSummary => {
  const s = summarize(changedParts(new Map(Object.entries(site)), ops), now, options);
  assert.ok(s, "it can be summed up");
  return s;
};
const make = (nodeId: string, type: GraphNode["type"], data: Json): Operation => ({
  op: "createNode",
  nodeId,
  type,
  data: data as JsonObject,
});
const say = (value: string): Operation => ({ op: "setProp", nodeId: "home", instanceId: "t1", prop: "text", value });
const page = (title: string, ...main: Json[]) => ({ title, slots: { main } }) as Json;
const form = {
  title: "Ask us",
  collection: "asks",
  steps: [{ id: "one", fields: [{ field: "email", required: true }] }],
  submitLabel: "Send",
};
const asks = { name: "asks", label: "Questions", fields: { email: { type: "email", label: "Your email" } } };

await test("a new page, an edited text, the colours and photos are each a line in words", () => {
  const s = sum([
    make("work", "page", page("Our work", text("w1", "Weddings"), text("w2", "Parties"))),
    make("route:/work", "route", { page: "work" }),
    say("Open every day"),
    { op: "setField", nodeId: "theme", path: ["tokens", "color", "accent"], value: "#445566" },
  ]);
  const does = words(s.does);
  assert.match(does, /New page: Our work at \/work\s*: 3 texts\./);
  assert.match(does, /Changed page: Roses \(your home page\): 1 text edited\./);
  assert.match(does, /Colours and fonts change on the whole site/);
  assert.equal(s.title, "It adds 1 page, changes 1 page and changes your colours and fonts.");
  assert.match(words(s.closely), /Open daily.*Open every day/, "an edit to a page visitors have is in view, before and after");
  assert.ok(!words(s.closely).includes("Weddings"), "a new page's words are only counted");
  assert.equal(s.check, null, "a colour is not a phone number");
  assert.match(words(s.words), /Edited Open daily Open every day/);
  assert.ok(words(s.words).includes("Weddings") && words(s.words).includes("Parties"));
});

await test("a kind of thing, or a setting, it does not know is counted in view and shown in full", () => {
  for (const [name, op, shows] of [
    ["who may read stored data", make("collection:asks", "collection", { ...asks, access: { visitor: { read: "own" } } }), "read"],
    ["how long it is kept", make("collection:asks", "collection", { ...asks, retentionDays: 9999 }), "9,999|9999"],
    [
      "a personal field said not to be",
      make("collection:asks", "collection", { ...asks, fields: { email: { type: "email", personal: false } } }),
      "personal",
    ],
    ["where a form leads", make("form:asks", "form", { ...form, successPath: "/thanks" }), "/thanks"],
    [
      "a form's hidden default",
      make("form:asks", "form", { ...form, steps: [{ id: "one", fields: [{ field: "email", value: "x" }] }] }),
      "value",
    ],
    ["a fact", make("fact:price", "fact", { value: "free" }), "free"],
    ["a policy", make("policy:quality", "policy", { maxImages: 1 }), "Max images"],
    ["a redirect", make("redirect:/a", "redirect", { to: "/b" }), "/b"],
    ["an address pointed at another page", { op: "setField", nodeId: "route:/", path: ["page"], value: "old" }, "old"],
    ["a page setting", { op: "setField", nodeId: "home", path: ["audience"], value: "staff" }, "staff"],
    ["a section's number", { op: "setProp", nodeId: "home", instanceId: "t1", prop: "price", value: 5 }, "price"],
    ["a section swapped for another kind", { op: "setField", nodeId: "theme", path: ["name"], value: "dark" }, "dark"],
  ] as [string, Operation, string][]) {
    const s = sum([op]);
    assert.ok(s.closely, name);
    assert.match(words(s.closely), new RegExp(shows, "i"), name);
    assert.match(words(s.does), /1 other (change to how your site works\. Read it closely|setting)\./, name);
  }
});

const main = (instance: Json, index = 0): Operation =>
  ({ op: "addInstance", nodeId: "home", parentId: null, slot: "main", index, instance }) as unknown as Operation;

await test("a new section of a kind, a version, or with a setting it does not know is shown in full", () => {
  for (const [name, inst, shows] of [
    ["a video", { id: "n", component: "embed@1", props: { provider: "youtube", id: "abc" } }, "youtube"],
    ["a button that acts on a record", { id: "n", component: "button@1", props: { label: "Next", action: "archive" } }, "archive"],
    ["a later version", { id: "n", component: "text@2", props: { text: "Hello" } }, "Hello"],
    ["a site's own component", { id: "n", component: "shop.card@1", props: { price: "$5" } }, "\\$5"],
    ["one with no settings", { id: "n", component: "shop.pay@1", props: {} }, "shop\\.pay"],
    ["a look that is a sentence", { id: "n", component: "text@1", props: { text: "Hi", align: "send money here" } }, "send money"],
    ["a form that changes a record", { id: "n", component: "form@1", props: { form: "form:x", owner: "visitor" } }, "visitor"],
  ] as [string, Json, string][])
    for (const op of [main(inst), make("work", "page", page("Our work", inst))]) {
      const s = sum([op]);
      assert.match(words(s.closely), new RegExp(shows, "i"), name);
      assert.match(words(s.does), /1 other section to read closely/, name);
    }
});

await test("what a page loses is said by name or by how many: a form, a section, texts, links and photos", () => {
  site.shop = node("page", {
    title: "Shop",
    slots: {
      main: [
        { id: "f", component: "form@1", props: { form: "form:quote" } },
        { id: "l", component: "link@1", props: { href: "/a", text: "Prices" } },
        { id: "i", component: "image@1", props: { src: "/x.jpg", alt: "A rose" } },
        { id: "h", component: "shop.hero@1", props: { headline: "Hello", href: "/b" } },
      ],
    },
  });
  now.set("shop", { title: "Shop" });
  const off = (instanceId: string): Operation => ({ op: "removeInstance", nodeId: "shop", instanceId });
  const s = sum([off("f"), off("l"), off("i"), off("h")]);
  assert.match(
    words(s.does),
    /Changed page: Shop\s*\. It loses the form quote\s*, 1 section \(\s*hero\s*\), 3 texts, 2 links and 1 photo\./,
  );
  assert.match(words(s.check), /takes something off your site the form quote\s*, from Shop/);
  const set = (instanceId: string, prop: string, value: Json): Operation => ({ op: "setProp", nodeId: "shop", instanceId, prop, value });
  const swapped = sum([set("f", "form", "form:other")]);
  assert.match(words(swapped.does), /Shop\s*: the form other\s*\. It loses the form quote/);
  assert.match(words(swapped.check), /takes something off/);
  const moved = sum([set("l", "href", "/elsewhere"), set("i", "src", "/y.jpg")]);
  assert.match(words(moved.does), /1 link that now goes somewhere else and 1 photo swapped/);
  assert.match(words(moved.closely), /\/a .*\/elsewhere.*\/x\.jpg .*\/y\.jpg/);
});

await test("addresses are all named, and the home page before any other", () => {
  const routes = ["/bank-login", "/refunds", "/free"].map((r) => make(`route:${r}`, "route", { page: "work" }));
  const s = sum([make("work", "page", page("Our work", text("w1", "x"))), ...routes, make("route:/zz", "route", { page: "home" })]);
  assert.match(words(s.does), /Our work at \/bank-login, \/refunds and \/free/);
  assert.match(words(s.does), /New address: \/zz\. It shows the page Roses/);
  const offline = sum([{ op: "deleteNode", nodeId: "route:/" }]);
  assert.equal(offline.title, "It takes your home page offline.");
  assert.match(words(offline.does), /Your home page goes offline/);
  assert.match(words(offline.check), /Your home page: nothing is at \/ any more/);
  const other = sum([{ op: "setField", nodeId: "route:/", path: ["page"], value: "old" }]);
  assert.match(words(other.does), /Your home page becomes another page\s*: Last year instead of Roses/);
  assert.match(sum([make("collection:asks", "collection", asks)]).title, /^It adds 1 place to keep what visitors send\.$/);
  assert.equal(sum([]).title, "It changes nothing on your site.");
});

await test("a page is called what the owner knows it as, and a long name is cut without being slow", () => {
  const title = (value: string): Operation => ({ op: "setField", nodeId: "home", path: ["title"], value });
  assert.match(words(sum([title("Tips")]).does), /Changed page: Roses \(your home page\)\s*, renamed to Tips/);
  assert.match(words(sum([title("")]).does), /Changed page: Roses \(your home page\), which loses its name/);
  const started = performance.now();
  const long = sum([title(`${" - ".repeat(80_000)}|`)]);
  assert.ok(long.does.value.length < 2_000);
  assert.ok(performance.now() - started < 1_000, "in proportion to the text");
});

await test("a page that tells search engines another page is the real one is shown in full; its own address is not", () => {
  const canonical = (value: string) =>
    sum([make("work", "page", { title: "Our work", seo: { canonical: value } }), make("route:/work", "route", { page: "work" })]);
  assert.equal(canonical("/work").closely, null);
  assert.match(words(canonical("/old").closely), /\/old/);
  assert.match(
    words(sum([{ op: "setField", nodeId: "home", path: ["seo"], value: { canonical: "/old" } }]).closely),
    /In search results added .*canonical .*\/old/,
  );
});

await test("text that looks like an address or a part of the site is still text", () => {
  const add = (value: string) => sum([main(text("n", value))]);
  for (const value of [
    "#1 We have closed down for good",
    "/ $890",
    "Notice:we now sell everything you send us",
    "link:call-0800-123-4567",
  ]) {
    assert.match(words(add(value).does), /: 1 new text and how it looks\./, value);
    assert.ok(words(add(value).words).includes(value), value);
  }
  assert.match(words(add("link:call-0800-123-4567").check), /contact details or numbers like these \(1\)/);
});

await test("a setting named like a look is a look only when its value is one", () => {
  const set = (prop: string, value: Json): Operation => ({ op: "setProp", nodeId: "home", instanceId: "t1", prop, value });
  assert.equal(words(sum([set("align", "center")]).words).includes("center"), false);
  const s = sum([set("align", "Send your deposit to account 1000-777")]);
  assert.match(words(s.closely), /Send your deposit/);
  assert.match(words(s.check), /contact details or numbers like these \(1\) .*Send your deposit/);
});

await test("links to other websites are named by where they go, however they are written", () => {
  const link = (href: string): Json => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "link", href, content: [{ type: "text", text: "our shop" }] }] }],
  });
  const away = (op: Operation) => /links to, or loads from, other websites \(\d+\) (.*)/.exec(words(sum([op]).check))?.[1] ?? "";
  const set = (prop: string, value: Json): Operation => ({ op: "setProp", nodeId: "home", instanceId: "t1", prop, value });
  for (const [value, host] of [
    ["https://evil.example/pay", "evil.example"],
    ["//evil.example/pay", "evil.example"],
    ["/\\evil.example", "evil.example"],
    ["\\\\evil.example", "evil.example"],
    ["mailto:pay@evil.example", "mailto:"],
    ["javascript:alert(1)", "javascript:"],
    ["https://roses.example@evil.example/", "evil.example"],
  ] as const) {
    assert.ok(away(set("href", value)).startsWith(host), `${value}: ${away(set("href", value))}`);
    assert.ok(away(set("target", value)).startsWith(host), `${value}, under a name it does not know`);
  }
  assert.ok(away(say("Pay at www.evil.example today")).startsWith("www.evil.example"), "in a text");
  assert.ok(away(set("body", link("https://evil.example/x"))).startsWith("evil.example"), "in rich text");
  assert.ok(away(set("src", "https://evil.example/x.jpg")).startsWith("evil.example"), "a picture");
  assert.equal(away(set("href", "/contact")), "");
  assert.equal(away(set("href", "#top")), "");
});

await test("contact details, account numbers and odd characters are in view, and only the first of many, with a count", () => {
  for (const said of ["Call +44 20 7946 0958", "Write to pay@evil.example", "Account 1000-777", "Send bitcoin", "Our new bank account"])
    assert.ok(words(sum([say(said)]).check).includes(said), said);
  const odd = words(sum([say("Pay with p\u0430ypal\u200b")]).check);
  assert.match(odd, /hidden or look like others \(1\) .*U\+0430.*U\+200B/);
  const many = sum([
    make("work", "page", page("Our work", ...Array.from({ length: 20 }, (_, i) => text(`n${i}`, `Call 55510${100 + i}`)))),
  ]);
  assert.match(words(many.check), /like these \(20\).*Show 8 more/);
  const last = [
    ...Array.from({ length: 13 }, (_, i) => text(`n${i}`, `Call 55510${100 + i}`)),
    text("z", "Pay to account number 1234 5678"),
  ];
  const first = words(sum([make("work", "page", page("Our work", ...last))]).check);
  assert.ok(first.indexOf("Pay to account") < first.indexOf("Call 5551"), "where money goes is named before any other number");
  const far = `${"word ".repeat(1_500)}Call 5551010101 ${"word ".repeat(1_500)}`;
  const near = words(sum([say(far)]).check);
  assert.ok(near.includes("Call 5551010101") && near.length < 1_200, "of a long text, only the place it is in");
  assert.ok(words(many.check).includes("Call 55510119"), "the rest is there, behind a control");
});

await test("contact details of a tainted change stay hidden from someone who may only look", () => {
  const all = (s: ChangeSummary) => words(s.does) + words(s.check) + words(s.words) + words(s.closely);
  const op = say("Write to maria@roses.example");
  assert.ok(all(sum([op])).includes("maria@roses.example"));
  assert.ok(!all(sum([op], { hideContacts: true })).includes("maria@roses.example"));
});

await test("what goes away is said first: a page, and an address", () => {
  const s = sum([
    { op: "deleteNode", nodeId: "old" },
    { op: "deleteNode", nodeId: "route:/old" },
  ]);
  assert.match(words(s.check), /^ It takes something off your site .*Last year.*\/old/);
  assert.match(words(s.does), /The page Last year is removed/);
  assert.match(words(s.does), /The address \/old stops working/);
  assert.match(s.title, /removes 1 page/);
});

await test("a form that asks for personal details says so, with what visitors agree to, or that they agree to nothing", () => {
  const both = (consent?: Json) =>
    sum([make("collection:asks", "collection", asks), make("form:asks", "form", { ...form, ...(consent ? { consent } : {}) } as Json)]);
  assert.match(words(both().does), /New form: Ask us\s*\. It asks visitors for Your email\s*\. It also says: Send/);
  assert.match(words(both().check), /personal details Ask us\s*: visitors are not asked to agree to anything/);
  assert.match(words(both({ text: "I agree.", version: "1", required: true }).check), /visitors have to agree to this: I agree\./);
  assert.match(
    words(sum([make("form:asks", "form", form)]).check),
    /personal details/,
    "a collection it cannot see is taken to be personal",
  );
  assert.match(
    words(both({ text: "I agree.", version: "1", required: false }).closely),
    /required.*false/i,
    "a consent that need not be given is not called one",
  );
});

await test("a form is described in the words visitors see on it, and any free text is taken to be personal", () => {
  const s = sum([
    make("collection:gift", "collection", { name: "gift", label: "Gift", fields: { nick: { type: "text", label: "Favourite colour" } } }),
    make("form:gift", "form", {
      title: "Gift draw",
      collection: "gift",
      steps: [
        {
          id: "a",
          title: "Verify who you are",
          description: "Enter your bank details.",
          fields: [{ field: "nick", label: "Passport number" }],
        },
      ],
    }),
  ]);
  assert.match(words(s.does), /asks visitors for Passport number\s*\. It also says: Verify who you are · Enter your bank details/);
  assert.match(words(s.check), /asks your visitors for personal details Gift draw/);
});

await test("a value hidden as a secret is hidden everywhere, with where it goes", () => {
  const s = sum([
    { op: "setField", nodeId: "home", path: ["apiKey"], value: "9f8e-551234567-zz" },
    { op: "setField", nodeId: "home", path: ["password"], value: "https://hunter2-secret.example" },
  ]);
  const all = s.does.value + (s.check?.value ?? "") + s.words.value + (s.closely?.value ?? "");
  assert.ok(!all.includes("551234567") && !all.includes("hunter2"));
  assert.match(words(s.check), /an address that is hidden/);
});

await test("whether search engines are asked to show a page is always said", () => {
  const hide = (value: boolean): Operation => ({ op: "setField", nodeId: "home", path: ["noindex"], value });
  assert.match(words(sum([hide(true)]).does), /asked not to show Roses/);
  assert.match(words(sum([hide(false)]).does), /may show Roses/);
});

await test("what connected sites can do is said in words: on, off, a form's box with its whole wording, and nothing else hidden behind it", () => {
  const words_ = `Also send this to table.example, ${"so that they can answer me about my visit, ".repeat(9)}please.`;
  const shop: Record<string, GraphNode> = {
    ...site,
    "collection:bookings": node("collection", { name: "bookings", label: "Bookings", fields: {}, sharing: { times: true } }),
    "form:asks": node("form", { ...form, passOn: [{ site: "bar.example" }] }),
  };
  const of = (...ops: Operation[]) => summarize(changedParts(new Map(Object.entries(shop)), ops), now) as ChangeSummary;
  const share = (value: Json): Operation => ({ op: "setField", nodeId: "collection:bookings", path: ["sharing"], value });
  const pass = (value: Json): Operation => ({ op: "setField", nodeId: "form:asks", path: ["passOn"], value });

  const on = of(share({ times: false, customers: true }));
  assert.match(words(on.does), /no longer ask which times are free, in bookings/);
  assert.match(words(on.does), /Sites you connect with may send you customers/);
  assert.match(on.title, /changes what connected sites can do/);
  assert.equal(on.closely, null);

  const box = of(pass([{ site: "table.example", text: words_ }]));
  assert.match(words(box.does), /send a visitor's details to another website , table\.example , if they tick a box/);
  assert.ok(words(box.does).includes(words_.trim()), "all of it, never cut");
  assert.match(words(box.does), /no longer offers to send anything to bar\.example/);

  // Other words for a box that stays, a setting this page does not know, or anything beside it: in full.
  for (const ops of [
    [pass([{ site: "bar.example", text: "Send to bar.example" }])],
    [share({ times: true, everything: true })],
    [share({ times: true, customers: true }), { op: "setField", nodeId: "collection:bookings", path: ["retentionDays"], value: 9000 }],
  ] as Operation[][])
    assert.ok(of(...ops).closely, JSON.stringify(ops));
});

await test("hostile values stay text, in every part of the summary", () => {
  const bad = `</li><script>alert(1)</script><a href="https://evil.example">x</a>`;
  const s = sum([
    make("work", "page", page(bad, text("w1", bad))),
    make("form:asks", "form", { ...form, title: bad, consent: { text: bad, version: "1", required: true } }),
    make("fact:x", "fact", { value: bad }),
  ]);
  const all = s.does.value + (s.check?.value ?? "") + s.words.value + (s.closely?.value ?? "");
  assert.ok(!/<(script|a|img|form)\b/i.test(all) && all.includes("&lt;script&gt;"));
});

await test("a change whose old values could not be read is not summed up", () => {
  assert.equal(summarize({ nodes: [], compared: false }, now), null);
});

console.log(`\n${passed} tests passed`);
