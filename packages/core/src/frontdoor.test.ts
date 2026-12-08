/**
 * The front door, read tier (BUILD_PLAN M3-13; acceptance A3.6): page Markdown, the ask endpoint
 * answering at least 18 of 20 questions with the right source and no model, the artifacts, and
 * question redaction.
 * Run: tsx src/frontdoor.test.ts
 */
import assert from "node:assert/strict";
import {
  agentCard,
  aiCatalog,
  ask,
  buildAskIndex,
  llmsTxt,
  markdownPath,
  passagesOf,
  pathOfMarkdown,
  redactQuestion,
  siteForAgents,
  terms,
} from "./frontdoor";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

let n = 0;
const text = (t: string, as = "p") => ({ id: `t${++n}`, component: "text@1", props: { text: t, as } });
const rich = (...blocks: unknown[]) => ({ id: `r${++n}`, component: "richtext@1", props: { doc: { type: "doc", content: blocks } } });
const para = (t: string) => ({ type: "paragraph", content: [{ type: "text", text: t }] });
const h2 = (t: string) => ({ type: "heading", level: 2, content: [{ type: "text", text: t }] });
const list = (...items: string[]) => ({
  type: "list",
  ordered: false,
  items: items.map((i) => ({ type: "listItem", content: [para(i)] })),
});
const page = (title: string, description: string, ...main: unknown[]) => ({ title, seo: { title, description }, slots: { main } });
const route = (path: string, pageId: string) => ({ id: `route:${path}`, type: "route", data: { page: pageId } });

const NODES = [
  route("/", "home"),
  route("/services", "services"),
  route("/pricing", "pricing"),
  route("/about", "about"),
  route("/contact", "contact"),
  route("/areas", "areas"),
  route("/faq", "faq"),
  route("/private", "private"),
  {
    id: "home",
    type: "page",
    data: page(
      "Acme Plumbing Austin",
      "Licensed plumbers in Austin for repairs, drains, and water heaters, day and night.",
      text("Emergency plumbing in Austin, 24 hours a day, 7 days a week.", "h1"),
      text(
        "Burst pipe or overflowing toilet? Our emergency line answers around the clock and a plumber can be at your door within 90 minutes.",
      ),
      { id: "f1", component: "fact@1", props: { fact: "license" } },
      { id: "b1", component: "button@1", props: { label: "Get a quote", href: "/contact" } },
    ),
  },
  {
    id: "services",
    type: "page",
    data: page(
      "Plumbing services",
      "Drain cleaning, water heater repair and installation, leak detection, and repiping.",
      rich(
        h2("Drain cleaning"),
        para("We clear blocked sinks, showers, and sewer lines with hydro jetting and camera inspection."),
        h2("Water heater repair and installation"),
        para("We repair and install tank and tankless water heaters from all major brands, usually the same day."),
        h2("Leak detection"),
        para("Acoustic and thermal leak detection finds hidden leaks under slabs and behind walls without tearing them open."),
        h2("Repiping"),
        para("Whole-house repiping with PEX or copper replaces old galvanized pipes."),
      ),
    ),
  },
  {
    id: "pricing",
    type: "page",
    data: page(
      "Prices and fees",
      "What a visit costs: the call-out fee, the hourly rate, and free estimates for larger jobs.",
      text("Our call-out fee is $89, which covers the first 30 minutes of work."),
      text("After that the hourly rate is $120. Weekend and night calls cost 1.5 times the normal rate."),
      text("Estimates for larger jobs such as repiping or a new water heater are free."),
    ),
  },
  {
    id: "about",
    type: "page",
    data: page(
      "About Acme Plumbing",
      "A family business founded in 2004, licensed and insured, with a team of twelve plumbers.",
      text("Acme Plumbing was founded in 2004 by Maria Acme and is still family owned."),
      text("We are fully licensed and insured, and our team of twelve plumbers is background checked."),
      rich(h2("Warranty"), para("Every repair carries a one-year warranty on parts and labor.")),
    ),
  },
  {
    id: "contact",
    type: "page",
    data: page(
      "Contact Acme Plumbing",
      "Call, email, or visit our shop. Opening hours and how to book a plumber.",
      text("Phone: (512) 555-0100. Email: hello@acme-plumbing.example."),
      text("Our shop is at 400 Congress Avenue, Austin, TX 78701."),
      rich(h2("Opening hours"), list("Monday to Friday: 7am to 7pm", "Saturday: 8am to 2pm", "Sunday: closed, emergency line only")),
      { id: "fm", component: "form@1", props: { form: "form:quote" } },
    ),
  },
  {
    id: "areas",
    type: "page",
    data: page(
      "Areas we serve",
      "We serve Austin and the surrounding towns of Round Rock, Cedar Park, Pflugerville, and Georgetown.",
      text("Service area: Austin, Round Rock, Cedar Park, Pflugerville, and Georgetown. Outside these towns a travel fee of $40 applies."),
    ),
  },
  {
    id: "faq",
    type: "page",
    data: page(
      "Frequently asked questions",
      "Answers about payment, scheduling, permits, and guarantees.",
      rich(
        h2("Which payment methods do you take?"),
        para("We take credit cards, debit cards, cash, and offer financing for jobs over $1,000."),
        h2("Do you pull permits?"),
        para("Yes. We pull city permits for water heater installations and repiping, and include the fee in the quote."),
        h2("Can I book online?"),
        para("Yes, book a visit with the quote form on our contact page and we confirm the time by phone."),
      ),
    ),
  },
  { id: "private", type: "page", data: { ...page("Staff only", "Internal notes."), noindex: true } },
  { id: "form:quote", type: "form", data: { title: "Get a quote", collection: "leads", steps: [] } },
  {
    id: "fact:license",
    type: "fact",
    data: {
      key: "license",
      statement: "Texas plumbing license M-39121.",
      status: "approved",
      source: { url: "https://tsbpe.example/license/M-39121", title: "State plumbing board", retrievedAt: "2026-11-01" },
    },
  },
  { id: "fact:draft", type: "fact", data: { key: "draft", statement: "Secret draft discount of 90 percent.", status: "draft" } },
];

const pages = siteForAgents(NODES);
const index = buildAskIndex(passagesOf(pages, NODES));
const BASE = "https://acme-plumbing.example";

test("every indexed page as Markdown: headings, text, rich text, lists, links, approved facts; noindex pages left out", () => {
  assert.deepEqual(
    pages.map((p) => p.path),
    ["/", "/about", "/areas", "/contact", "/faq", "/pricing", "/services"],
  );
  const home = pages.find((p) => p.path === "/")?.markdown ?? "";
  assert.match(home, /^# Acme Plumbing Austin\n\nLicensed plumbers in Austin/);
  assert.match(home, /\n# Emergency plumbing in Austin, 24 hours a day/);
  assert.match(home, /Texas plumbing license M-39121\. \(source: \[State plumbing board\]\(https:\/\/tsbpe\.example\/license\/M-39121\)\)/);
  assert.match(home, /\[Get a quote\]\(\/contact\)/);
  const contact = pages.find((p) => p.path === "/contact")?.markdown ?? "";
  assert.match(contact, /## Opening hours\n\n- Monday to Friday: 7am to 7pm\n\n- Saturday/);
  assert.match(contact, /Form on this page: Get a quote\./);
  const all = pages.map((p) => p.markdown).join("\n");
  assert.ok(!all.includes("Secret draft"), "draft facts are never read");
  assert.ok(!all.includes("Staff only"), "noindex pages are left out");
  assert.equal(markdownPath("/"), "/index.md");
  assert.equal(markdownPath("/about"), "/about.md");
  assert.equal(pathOfMarkdown("/index.md"), "/");
  assert.equal(pathOfMarkdown("/about.md"), "/about");
  assert.equal(pathOfMarkdown("/about"), null);
});

test("A3.6: at least 18 of 20 questions are answered from the right page, with sources, and no model", () => {
  const questions: [string, string][] = [
    ["Do you do emergency plumbing at night?", "/"],
    ["How fast can a plumber get to me in an emergency?", "/"],
    ["What is your license number?", "/"],
    ["Can you unclog a blocked sewer line?", "/services"],
    ["Do you install tankless water heaters?", "/services"],
    ["How do you find a hidden leak under the slab?", "/services"],
    ["Can you replace old galvanized pipes?", "/services"],
    ["How much is the call-out fee?", "/pricing"],
    ["What is your hourly rate?", "/pricing"],
    ["Do weekend calls cost more?", "/pricing"],
    ["Are estimates free?", "/pricing"],
    ["When was the company founded?", "/about"],
    ["Are your plumbers insured and background checked?", "/about"],
    ["Is there a warranty on repairs?", "/about"],
    ["What is your phone number?", "/contact"],
    ["What are your opening hours on Saturday?", "/contact"],
    ["Do you serve Round Rock?", "/areas"],
    ["Is there a travel fee outside your area?", "/areas"],
    ["Which payment methods do you accept?", "/faq"],
    ["Do you pull permits for water heater installations?", "/faq"],
  ];
  const results = questions.map(([q, path]) => {
    const a = ask(index, q, BASE);
    return {
      q,
      ok: a.answered && a.sources[0]?.url === `${BASE}${path}` && a.usedModel === false,
      got: a.sources[0]?.url ?? "(none)",
      answer: a.answer,
    };
  });
  const right = results.filter((r) => r.ok).length;
  const wrong = results.filter((r) => !r.ok);
  assert.ok(
    right >= 18,
    `answered ${right} of 20 from the right page; missed:\n${wrong.map((w) => `  ${w.q} -> ${w.got}: ${w.answer.slice(0, 80)}`).join("\n")}`,
  );
  console.log(`    ${right} of 20 answered from the right page${wrong.length ? `; missed: ${wrong.map((w) => w.q).join(" | ")}` : ""}`);
  const license = ask(index, "What is your license number?", BASE);
  assert.match(license.answer, /M-39121/);
  assert.deepEqual(
    license.sources[1],
    { url: "https://tsbpe.example/license/M-39121", title: "State plumbing board" },
    "a fact cites its own source too",
  );
});

test("questions the site cannot answer are not guessed", () => {
  for (const q of [
    "Do you sell pizza?",
    "What is the capital of France?",
    "",
    "the and of",
    "Tell me about your discount for draft customers",
  ]) {
    const a = ask(index, q, BASE);
    assert.equal(a.answered, false, q);
    assert.deepEqual(a.sources, []);
  }
});

test("llms.txt, the agent card, and the AI catalog point at the Markdown pages, the ask endpoint, and the MCP server", () => {
  const site = { name: "Acme Plumbing", description: "Plumbers in Austin.", base: BASE };
  const llms = llmsTxt(site, pages);
  assert.match(
    llms,
    /^# Acme Plumbing\n\n> Plumbers in Austin\.\n\n## Pages\n\n- \[Acme Plumbing Austin\]\(https:\/\/acme-plumbing\.example\/index\.md\): Licensed plumbers/,
  );
  assert.match(llms, /- \[Prices and fees\]\(https:\/\/acme-plumbing\.example\/pricing\.md\)/);
  assert.match(llms, /\/_enid\/ask\?q=/);
  const card = agentCard(site, [{ id: "site.hours", description: "Opening hours" }]);
  assert.deepEqual(
    card.skills.map((s) => s.id),
    ["ask", "action.site.hours"],
  );
  assert.equal(aiCatalog(site).agents[0]?.card, `${BASE}/.well-known/agent-card.json`);
});

test("composites are read as visitors see them: bindings filled (with defaults), outlets filled with the page's children", () => {
  const nodes = [
    route("/prices", "prices"),
    {
      id: "component:price",
      type: "component",
      data: {
        name: "site.price",
        version: 1,
        props: {
          name: { type: "text", max: 60 },
          price: { type: "text", max: 20 },
          period: { type: "text", max: 20, default: "per visit" },
        },
        accepts: ["items"],
        slots: {
          root: [
            { id: "n", component: "text@1", props: { text: { $prop: "name" }, as: "h2" } },
            { id: "p", component: "text@1", props: { text: { $prop: "price" } } },
            { id: "q", component: "text@1", props: { text: { $prop: "period" } } },
            { id: "o", component: "outlet@1", props: { slot: "items" } },
          ],
        },
      },
    },
    {
      id: "prices",
      type: "page",
      data: page("Prices", "What it costs.", {
        id: "c",
        component: "site.price@1",
        props: { name: "Call-out", price: "$89" },
        slots: { items: [text("Covers the first 30 minutes of work.")] },
      }),
    },
  ];
  const md = siteForAgents(nodes)[0]?.markdown ?? "";
  assert.match(md, /## Call-out\n\n\$89\n\nper visit\n\nCovers the first 30 minutes of work\./);
  const a = ask(buildAskIndex(passagesOf(siteForAgents(nodes), nodes)), "How much is the call-out?", BASE);
  assert.equal(a.answered, true, JSON.stringify(a));
  assert.match(a.answer, /\$89/);
});

test("a composite inside a composite expands too, and an outlet with no children adds nothing", () => {
  const nodes = [
    route("/", "home"),
    {
      id: "component:inner",
      type: "component",
      data: {
        name: "site.inner",
        version: 1,
        props: { t: { type: "text", max: 40 } },
        slots: { root: [{ id: "i", component: "text@1", props: { text: { $prop: "t" } } }] },
      },
    },
    {
      id: "component:outer",
      type: "component",
      data: {
        name: "site.outer",
        version: 1,
        props: { t: { type: "text", max: 40 } },
        accepts: ["items"],
        slots: {
          root: [
            { id: "o", component: "site.inner@1", props: { t: { $prop: "t" } } },
            { id: "s", component: "outlet@1", props: { slot: "items" } },
          ],
        },
      },
    },
    {
      id: "home",
      type: "page",
      data: { title: "Home", slots: { main: [{ id: "x", component: "site.outer@1", props: { t: "Nested words" } }] } },
    },
  ];
  const md = siteForAgents(nodes)[0]?.markdown ?? "";
  assert.match(md, /\n\nNested words\n$/);
});

test("a disclosure (an FAQ accordion) reads as a heading, its summary, over what it opens: a passage of its own", () => {
  const nodes = [
    route("/", "home"),
    {
      id: "home",
      type: "page",
      data: {
        title: "Home",
        slots: {
          main: [
            {
              id: "q1",
              component: "disclosure@1",
              props: { summary: "Do you work weekends?", variant: "card" },
              slots: { children: [rich(para("Yes, on Saturdays."))] },
            },
          ],
        },
      },
    },
  ];
  const md = siteForAgents(nodes)[0]?.markdown ?? "";
  assert.match(md, /\n\n### Do you work weekends\?\n\nYes, on Saturdays\.\n$/);
});

test("the site's chrome is not a page's content: header and footer slots are left out, and link targets are not words", () => {
  const nodes = [
    route("/", "home"),
    {
      id: "home",
      type: "page",
      data: {
        title: "Home",
        slots: {
          header: [{ id: "nav", component: "link@1", props: { href: "/services/water-heaters", text: "Services" } }],
          main: [text("We fix leaks.")],
          footer: [text("100 River Road")],
        },
      },
    },
  ];
  const md = siteForAgents(nodes)[0]?.markdown ?? "";
  assert.match(md, /We fix leaks\./);
  assert.ok(!md.includes("Services") && !md.includes("River Road"), md);
  assert.deepEqual(terms("[Services](/services/water-heaters) and ![a pipe](/pipe.png) leak"), ["servic", "pipe", "leak"]);
  // A word's family trims to one term: plurals, -ed, -ing, and a final e.
  const family = (words: string) => new Set(terms(words)).size;
  for (const words of [
    "serve serves served serving",
    "price prices priced pricing",
    "house houses",
    "license licenses licensed",
    "class classes",
    "box boxes",
    "wish wishes",
    "city cities",
    "service services",
  ])
    assert.equal(family(words), 1, words);
});

test("questions are stored redacted: no email address, phone number, or long number; at most 200 characters", () => {
  assert.equal(
    redactQuestion("Call me at (512) 555-0199 or mail jane.doe@example.com about order 123456"),
    "Call me at [number] or mail [email] about order [number]",
  );
  assert.equal(redactQuestion("x".repeat(500)).length, 200);
  assert.equal(redactQuestion("line\none\u0007 two"), "line one two");
  assert.equal(redactQuestion("Open on 4th July 2026?"), "Open on 4th July 2026?", "short numbers stay");
});

console.log(`\n${passed} tests passed`);
