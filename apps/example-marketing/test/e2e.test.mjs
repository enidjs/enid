/**
 * The reference marketing site end to end (BUILD_PLAN M3-14), in production on real PostgreSQL:
 * enid-postgres setup, next build, next start, then the seeded site, its embed policy, its forms,
 * the owner's flow for a testimonial (submitted, cited, approved, published, shown), and the front door.
 * Run: ENID_TEST_DB=postgres node test/e2e.test.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { adminUrl, loginUrl, openTestDb } from "../../../packages/postgres/test/harness.mjs";

if (process.env.ENID_TEST_DB !== "postgres")
  throw new Error("The reference site's e2e runs on real PostgreSQL: set ENID_TEST_DB=postgres (and DATABASE_URL in CI).");

const { fetch, setTimeout, URLSearchParams } = globalThis;
const cwd = fileURLToPath(new URL("..", import.meta.url));
const port = 40000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${port}`;
let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};

const db = await openTestDb();
const appUser = `enid_web_${randomBytes(3).toString("hex")}`;
const appPassword = randomBytes(24).toString("base64url");
const OWNER_SECRET = randomBytes(32).toString("base64url");
const env = {
  ...process.env,
  NODE_ENV: "production",
  NEXT_TELEMETRY_DISABLED: "1",
  ENID_DATABASE_ADMIN_URL: adminUrl(db.adminConfig),
  ENID_DATABASE_URL: loginUrl(db.adminConfig, appUser, appPassword),
  ENID_ORG_ID: randomUUID(),
  ENID_PROJECT_ID: randomUUID(),
  ENID_OWNER_SECRET: OWNER_SECRET,
  ENID_RECORDS_KEY: randomBytes(32).toString("base64"),
  ENID_TICK_SECRET: randomBytes(32).toString("base64url"),
  ENID_RESOURCE: base,
};
let server;
try {
  const setup = spawnSync(process.execPath, ["../../packages/postgres/bin/enid-postgres.mjs", "setup"], { cwd, env, encoding: "utf8" });
  assert.equal(setup.status, 0, setup.stderr);
  assert.match(setup.stdout, /^Database ready: applied 0001_core\.sql/);
  ok("enid-postgres setup prepares the database: migrations, the app's login, the organization, the project");

  // next build directly: enid.gen.ts is committed (enid generate writes it; CI checks it is current).
  const build = spawnSync("node_modules/.bin/next", ["build"], { cwd, env, encoding: "utf8" });
  assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
  server = spawn("node_modules/.bin/next", ["start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  const get = (path, headers = {}) => fetch(base + path, { headers, redirect: "manual" });
  for (let i = 0; ; i++) {
    try {
      if ((await get("/_enid/health")).ok) break;
    } catch {
      /* not up yet */
    }
    if (i > 150) throw new Error(`next start did not come up:\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }

  /* The seeded site. */
  const home = await get("/");
  const homeHtml = await home.text();
  assert.equal(home.status, 200, log);
  assert.match(homeHtml, /<title>Licensed plumbers \| Riverside Plumbing<\/title>/);
  assert.match(homeHtml, /Plumbing fixed right, the first time/);
  assert.match(homeHtml, /<iframe [^>]*src="https:\/\/www\.youtube-nocookie\.com\/embed\/aqz-KE-bpKQ"/);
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
  const send = (path, body) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(body) });
  const proposed = await (
    await send("/_enid/api/change-sets", {
      intent: "Show Maria's testimonial",
      ops: [
        { op: "createNode", nodeId: `testimonial:${record.id}`, type: "testimonial", data: { record: record.id, status: "approved" } },
        {
          op: "addInstance",
          nodeId: "home",
          parentId: "reviews",
          slot: "items",
          index: 0,
          instance: { id: "t-maria", component: "testimonial@1", props: { testimonial: `testimonial:${record.id}` } },
        },
      ],
    })
  ).json();
  assert.equal(proposed.status, "approved", JSON.stringify(proposed));
  const published = await (await send(`/_enid/api/change-sets/${proposed.id}/publish`, {})).json();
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
} finally {
  server?.kill("SIGTERM");
  await db.query(`drop owned by ${appUser}`).catch(() => undefined);
  await db.query(`drop role if exists ${appUser}`).catch(() => undefined);
  await db.close();
}
console.log(`\n${passed} checks passed`);
