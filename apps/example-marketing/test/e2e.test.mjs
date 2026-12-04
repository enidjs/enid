/**
 * The reference marketing site end to end (BUILD_PLAN M3-14), in production on real PostgreSQL:
 * enid-postgres setup, next build, next start, then the seeded site, its embed policy, its forms,
 * the owner's flow for a testimonial (submitted, cited, approved, published, shown), and the front door.
 * Also T-10 (no secret in what a browser receives) and A3.6 (an outside MCP client, 18 of 20).
 * Run: ENID_TEST_DB=postgres node test/e2e.test.mjs
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startProduction } from "./production.mjs";

const { fetch, URLSearchParams } = globalThis;
let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};

// Built with another address than it serves on, as an image is: nothing may keep the build's.
const site = await startProduction({ buildResource: "http://build.invalid" });
const { base, ownerSecret: OWNER_SECRET } = site;
try {
  assert.match(site.setupOutput, /^Database ready: applied 0001_core\.sql/);
  ok("enid-postgres setup prepares the database: migrations, the app's login, the organization, the project");

  /* T-10: nothing secret reaches the browser. The build that just ran, and the server, had every secret set. */
  {
    const secretNames = [
      "ENID_OWNER_SECRET",
      "ENID_RECORDS_KEY",
      "ENID_RECORDS_OLD_KEYS",
      "ENID_TICK_SECRET",
      "ENID_ANTHROPIC_API_KEY",
      "ENID_DATABASE_URL",
      "ENID_DATABASE_ADMIN_URL",
    ];
    const secretValues = secretNames.map((n) => site.env[n]);
    assert.ok(
      secretValues.every((v) => typeof v === "string" && v.length >= 8),
      "every secret had a value during the build",
    );
    // A database URL's password alone is a secret too.
    for (const n of ["ENID_DATABASE_URL", "ENID_DATABASE_ADMIN_URL"]) {
      const password = decodeURIComponent(new URL(site.env[n]).password);
      if (password.length >= 8) secretValues.push(password);
    }
    const fetchPath = (path, headers = {}) => fetch(base + path, { headers, redirect: "manual" });
    const check = (where, body) => {
      for (const value of secretValues) assert.ok(!body.includes(value), `a secret's value is in ${where}`);
      for (const name of secretNames) assert.ok(!body.includes(name), `${name} is named in ${where}`);
    };
    // The checker itself catches a planted value and a planted name, so a pass means something.
    assert.throws(() => check("self-test", `x${secretValues[0]}x`), /a secret's value is in self-test/);
    assert.throws(() => check("self-test", "process.env.ENID_TICK_SECRET"), /ENID_TICK_SECRET is named in self-test/);
    // What the build wrote for browsers: the client bundle and any prerendered output.
    const built = ["../.next/static", "../.next/server/app"].flatMap((dir) =>
      readdirSync(fileURLToPath(new URL(dir, import.meta.url)), { recursive: true, withFileTypes: true })
        .filter((d) => d.isFile() && (dir.endsWith("static") || /\.(html|rsc|body|txt|json)$/.test(d.name)))
        .map((d) => join(d.parentPath, d.name)),
    );
    assert.ok(built.length > 0, "the client bundle was built");
    for (const file of built) check(file, readFileSync(file, "latin1"));
    // What the server sends: every page in the sitemap as HTML and as the RSC payload, and the front door.
    const pages = [...(await (await fetchPath("/sitemap.xml")).text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
    assert.ok(pages.length >= 10, `the sitemap lists the pages: ${pages.length}`);
    let responses = 0;
    for (const path of [...pages, "/llms.txt", "/.well-known/agent-card.json", "/_enid/ask?q=water+heater"]) {
      for (const headers of [{}, { RSC: "1" }]) {
        check(`${path} ${headers.RSC ? "(RSC)" : ""}`, await (await fetchPath(path, headers)).text());
        responses++;
      }
    }
    ok(`T-10: ${built.length} built files and ${responses} responses hold no secret's value and name no secret`);
  }
  const get = (path, headers = {}) => fetch(base + path, { headers, redirect: "manual" });

  /* The seeded site. */
  const home = await get("/");
  const homeHtml = await home.text();
  assert.equal(home.status, 200, site.log());
  assert.match(homeHtml, /<title>Licensed plumbers \| Riverside Plumbing<\/title>/);
  assert.match(homeHtml, /Plumbing fixed right, the first time/);
  // The video is click-to-load (A3.8): the page carries its placeholder, named by its title, and no
  // frame or player address until it is pressed (test/embed.test.mjs, in a browser).
  assert.match(
    homeHtml,
    /<button type="button" class="enid-embed-play">[\s\S]*?<span class="enid-embed-title">An example video<\/span><\/button>/,
  );
  assert.doesNotMatch(homeHtml, /<iframe/);
  const csp = home.headers.get("content-security-policy") ?? "";
  assert.match(
    csp,
    /frame-src https:\/\/www\.youtube-nocookie\.com https:\/\/player\.vimeo\.com(;|$)/,
    "the policy allows exactly the players the site embeds",
  );
  // Every seeded page, by its heading.
  for (const [path, heading] of [
    ["/services/water-heaters", "Water heater repair and installation"],
    ["/services/drain-cleaning", "Drain cleaning"],
    ["/services/leak-detection", "Leak detection"],
    ["/pricing", "Prices"],
    ["/areas", "Areas we serve"],
    ["/faq", "Frequently asked questions"],
    ["/glossary", "Plumbing glossary"],
    ["/contact", "Get a quote"],
    ["/share", "Share your experience"],
    ["/privacy", "Privacy"],
    ["/terms", "Terms"],
    ["/guides/choosing-a-water-heater", "Choosing a water heater"],
    ...["texas", "oklahoma", "louisiana", "arkansas", "new-mexico", "kansas"].map((s) => [`/plumbing/${s}`, "Plumbers in "]),
  ]) {
    const r = await get(path);
    assert.equal(r.status, 200, path);
    assert.match(await r.text(), new RegExp(`<h[12][^>]*>${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), path);
  }
  const texas = await (await get("/plumbing/texas")).text();
  assert.match(texas, /Riverside Plumbing serves 14 towns in Texas\./);
  assert.doesNotMatch(texas, /<meta name="robots" content="noindex/);
  assert.match(await (await get("/plumbing/kansas")).text(), /<meta name="robots" content="noindex/, "a thin state page is noindex");
  const texasMd = await (await get("/plumbing/texas.md")).text();
  assert.match(
    texasMd,
    /Riverside Plumbing serves 14 towns in Texas\. \(source: \[Riverside Plumbing in Texas\]\(https:\/\/example\.com\/riverside\/texas\)\)/,
    "agents read a state page with its facts and sources",
  );
  const robots = await (await get("/robots.txt")).text();
  assert.match(robots, new RegExp(`Sitemap: ${base}/sitemap.xml`), "robots.txt names the address the site serves on, not the build's");
  const llms = await (await get("/llms.txt")).text();
  assert.ok(llms.includes(`${base}/plumbing/texas.md`) && !llms.includes("/plumbing/kansas.md"), llms);
  ok(
    "the seeded site serves every page; the indexed state pages show their facts, the thin one is noindex; frames only from the allowed players",
  );

  /* Forms, as a browser without JavaScript posts them. */
  const formPost = (id, fields, cookie) =>
    fetch(`${base}/_enid/forms/${encodeURIComponent(id)}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: base,
        "sec-fetch-site": "same-origin",
        ...(cookie ? { cookie } : {}),
      },
      body: new URLSearchParams(fields),
    });
  const hidden = (html, name) => new RegExp(`<input [^>]*name="${name}"[^>]*value="([^"]+)"`).exec(html)?.[1];
  const contact = await (await get("/contact")).text();
  const q1 = await formPost("form:quote", {
    _v: hidden(contact, "_v"),
    _key: hidden(contact, "_key"),
    _step: "service",
    _return: "/contact",
    _action: "next",
    service: "water-heater",
  });
  assert.equal(q1.status, 303, await q1.clone().text());
  const visitor = q1.headers
    .getSetCookie()
    .find((c) => c.startsWith("enid_form_"))
    ?.split(";")[0];
  assert.equal((await formPost("form:quote", { _step: "when", _return: "/contact", _action: "next", when: "week" }, visitor)).status, 303);
  const last = {
    _step: "contact",
    _return: "/contact",
    _action: "next",
    _final: "1",
    _consent: "on",
    name: "Ada",
    email: "ada@example.com",
  };
  assert.equal((await formPost("form:quote", last, visitor)).status, 303);
  assert.match(await (await get("/contact", { cookie: visitor })).text(), /We will send your quote within one business day\./);

  /* The owner: a token from the secret, then the leads. */
  const owner = await fetch(`${base}/_enid/api/owner/token`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-enid-owner-secret": OWNER_SECRET },
    body: JSON.stringify({ scopes: ["graph.read", "pages.write", "data.write", "publish", "leads.read"] }),
  });
  assert.equal(owner.status, 201, await owner.clone().text());
  const auth = { authorization: `Bearer ${(await owner.json()).token}` };
  const leads = await (await get("/_enid/api/records?collection=leads", auth)).json();
  assert.equal(leads.records.length, 1, JSON.stringify(leads));
  // Personal fields are stored sealed and opened for a reader with leads.read, as the owner's token has.
  assert.deepEqual(leads.records[0].fields, { service: "water-heater", when: "week", name: "Ada", email: "ada@example.com" });
  ok("a quote request is stored with its personal fields sealed, and the owner reads it with a token from the owner secret");

  /* A testimonial: given through the form, cited and approved by the owner, published, shown. */
  const share = await (await get("/share")).text();
  const said = {
    _v: hidden(share, "_v"),
    _key: hidden(share, "_key"),
    _step: "words",
    _return: "/share",
    _action: "next",
    _final: "1",
    _consent: "on",
  };
  const words = { quote: "They replaced our heater the same afternoon.", displayName: "Maria G.", location: "Austin" };
  assert.equal((await formPost("form:testimonial", { ...said, ...words })).status, 303);
  const given = await (await get("/_enid/api/records?collection=testimonials", auth)).json();
  const record = given.records[0];
  assert.equal(record?.consent?.publish, true, `the consent to publish is stamped on the record: ${JSON.stringify(given)}`);
  const send = (path, body, headers = {}) =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth, ...headers },
      body: JSON.stringify(body),
    });
  // The starter's action proposes the citation as the owner; publishing it is the owner's next step.
  const cited = await send(
    "/_enid/api/actions/marketing.testimonial.cite",
    { input: { record: record.id, instance: "t-maria" } },
    { "idempotency-key": `cite-${record.id}` },
  );
  assert.equal(cited.status, 200, await cited.clone().text());
  const { output: proposed } = await cited.json();
  assert.equal(proposed.status, "approved", JSON.stringify(proposed));
  const made = await (await get(`/_enid/api/change-sets/${proposed.changeSet}`, auth)).json();
  assert.equal(made.actor?.id, "owner", `proposed as the caller, not the action: ${JSON.stringify(made.actor)}`);
  const published = await (await send(`/_enid/api/change-sets/${proposed.changeSet}/publish`, {})).json();
  assert.equal(published.status, "published", JSON.stringify(published));
  const after = await (await get("/")).text();
  assert.match(
    after,
    /<blockquote class="enid-testimonial-quote"><p class="enid-text">They replaced our heater the same afternoon\.<\/p><\/blockquote><figcaption class="enid-testimonial-name">Maria G\., Austin<\/figcaption>/,
  );
  assert.ok(!(await (await get("/index.md")).text()).includes("replaced our heater"), "the front door never reads a record's words");
  ok("a testimonial given with consent to publish is cited, approved, and published by the owner, and shown from its record");

  /* The front door. */
  const asked = await (await get(`/_enid/ask?q=${encodeURIComponent("How much is a call-out?")}`)).json();
  assert.equal(asked.answered, true, JSON.stringify(asked));
  assert.match(asked.answer, /\$89/);
  const heater = await (await get(`/_enid/ask?q=${encodeURIComponent("How much does a water heater cost?")}`)).json();
  assert.equal(heater.answered, true, JSON.stringify(heater));
  assert.equal(heater.sources[0]?.url, `${base}/pricing`, JSON.stringify(heater));
  ok("ask answers from the starter's pages with a quoted source");

  /* A3.6: an outside MCP client, with no Enid code, answers at least 18 of 20 questions with sources, most with no model. */
  const client = new Client({ name: "outside-agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/_enid/mcp/public`)));
  try {
    const { tools } = await client.listTools();
    assert.ok(
      tools.some((t) => t.name === "ask"),
      `the public MCP endpoint offers ask: ${tools.map((t) => t.name).join(", ")}`,
    );
    const questions = JSON.parse(readFileSync(new URL("./questions.json", import.meta.url), "utf8"));
    assert.equal(questions.length, 20);
    let right = 0;
    let noModel = 0;
    const missed = [];
    for (const [question, page, expected] of questions) {
      const r = await client.callTool({ name: "ask", arguments: { question } });
      const a = r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? "{}");
      if (a.usedModel === false) noModel++;
      // Right: from the expected page, quoting the passage that answers it (not just any passage there).
      if (a.answered && a.sources?.[0]?.url === `${base}${page}` && a.answer?.includes(expected)) right++;
      else missed.push(`${question} -> ${a.sources?.[0]?.url ?? "(not answered)"}`);
    }
    assert.ok(right >= 18, `answered from the right page: ${right} of 20. Missed:\n${missed.join("\n")}`);
    assert.ok(noModel >= 16, `answered with no model: ${noModel} of 20 (at least 80%)`);
    ok(`A3.6: an outside MCP client answers ${right} of 20 from the right page with sources, ${noModel} of 20 with no model`);
  } finally {
    await client.close();
  }
} finally {
  await site.stop();
}
console.log(`\n${passed} checks passed`);
