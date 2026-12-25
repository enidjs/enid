/**
 * The approvals page in a real browser, against `next start` of test/editor-app: changes proposed by
 * someone else, over MCP with an operator token, read and published by an owner with the page alone.
 *
 * The page answers no script at all; every check here runs with scripting off, on a phone's screen,
 * and the buttons are pressed by keyboard.
 *
 * Run: next build test/editor-app && node test/approvals-browser.test.mjs
 * Needs the browser once: npx playwright install chromium
 */
/* global document, getComputedStyle -- used only inside evaluate callbacks, which run in the browser */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const { fetch, setTimeout } = globalThis; // Node 24 web globals
const cwd = fileURLToPath(new URL("..", import.meta.url));
const port = 40000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${port}`;
const server = spawn("node_modules/.bin/next", ["start", "test/editor-app", "-p", String(port), "-H", "127.0.0.1"], {
  cwd,
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ENID_RESOURCE: base },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OLD = "Plumbing fixed right, the first time";
const NEW = "Plumbing done properly, start to finish";

let browser;
try {
  for (let i = 0; ; i++) {
    const up = await fetch(`${base}/`).then(async (r) => r.ok && (await r.text()).includes(OLD)).catch(() => false); // prettier-ignore
    if (up) break;
    if (i > 150) throw new Error(`the site did not come up:\n${log}`);
    await sleep(200);
  }

  /* ---------- the one who proposes: an editor's assistant, over MCP ---------- */
  const mint = async (who, input) => {
    const res = await fetch(`${base}/_enid/api/tokens`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `enid_test_user=${who}; __Host-enid-csrf=${"c".repeat(43)}`,
        "x-enid-csrf": "c".repeat(43),
        origin: base,
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ scopes: ["graph.read", "pages.write", "data.write"], ...input }),
    });
    const minted = await res.json();
    assert.ok(minted.token, JSON.stringify(minted));
    return minted.token;
  };
  const assistant = await mint("editor", { label: "assistant" });
  const propose = async (intent, ops, token = assistant) => {
    const res = await fetch(`${base}/_enid/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "enid.propose", arguments: { intent, ops } } }),
    });
    const { result } = await res.json();
    assert.ok(result && !result.isError, JSON.stringify(result));
    assert.equal(result.structuredContent.status, "awaiting_approval", JSON.stringify(result.structuredContent));
    assert.equal(result.structuredContent.approvalUrl, `${base}/_enid/approvals/${result.structuredContent.id}`);
    return result.structuredContent;
  };

  /* ---------- the one who decides: a browser, and nothing else ---------- */
  browser = await chromium.launch();
  /** Someone signed in, on a phone, with scripting off. */
  const person = async (who) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, javaScriptEnabled: false });
    if (who) await context.addCookies([{ name: "enid_test_user", value: who, url: base }]);
    const page = await context.newPage();
    page.on("dialog", () => assert.fail("a dialog opened"));
    page.on("request", (r) => assert.ok(r.url().startsWith(base), `the page asked for ${r.url()}`));
    return page;
  };
  const owner = await person("owner");
  /** Tab until the button, link or control with this text (and, for a button, this change) has the focus. */
  const tabTo = async (page, text, id = "") => {
    for (let i = 0; i < 300; i++) {
      await page.keyboard.press("Tab");
      const f = await page.evaluate(() => {
        const el = document.activeElement;
        return { text: (el?.textContent ?? "").trim(), about: el?.getAttribute("aria-describedby") ?? "" };
      });
      if (f.text === text && f.about.includes(id)) return;
    }
    assert.fail(`Tab never reached ${text} on ${page.url()}`);
  };
  const press = async (page, text, id) => {
    await tabTo(page, text, id);
    await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.keyboard.press("Enter")]);
  };
  const said = async (page) => (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const visitor = async (path) => (await fetch(`${base}${path}`)).text();
  /** One h1, no script, nothing wider than the phone. */
  const sound = async (page, name) => {
    const r = await page.evaluate(() => ({
      h1: document.querySelectorAll("h1").length,
      live: document.querySelectorAll("script, img, iframe, object, svg, main a[href^='http'], main a[href^='//']").length,
      wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.deepEqual(r, { h1: 1, live: 0, wide: 0 }, name);
  };

  /* ---------- a headline: read it, one press, live ---------- */
  const headline = await propose("A better headline", [
    { op: "setProp", nodeId: "home", instanceId: "hero", prop: "headline", value: NEW },
  ]);
  const opened = await owner.goto(headline.approvalUrl, { waitUntil: "load" });
  assert.equal(opened.status(), 200);
  assert.match(opened.headers()["content-security-policy"] ?? "", /style-src 'self' 'nonce-/);
  assert.equal(await owner.locator("button.main").evaluate((b) => getComputedStyle(b).color), "rgb(255, 255, 255)", "styled, by nonce");
  await sound(owner, "the change's page");
  let text = await said(owner);
  assert.ok(text.includes(OLD) && text.includes(NEW), "the old and the new headline");
  assert.match(text, /Headline changed Before .* After /);
  assert.match(text, /From editor, sent by a tool or assistant that uses their key/);
  assert.ok(!(await visitor("/")).includes(NEW), "not live yet");
  await press(owner, "Approve and publish", headline.id);
  await sound(owner, "the list");
  assert.match(await said(owner), /Approved and published: it is live now/);
  await owner.goto(`${base}/`, { waitUntil: "load" });
  assert.ok((await owner.locator("body").innerText()).includes(NEW), "the public page changed");
  ok("a headline proposed over MCP: the owner reads old and new, presses one button by keyboard, and the public page changes");

  /* ---------- a connected agent's two links, on a phone where nobody is signed in ---------- */
  const agent = await mint("owner", { agent: "Claude Code" });
  const WORDS = "Leaks fixed by Friday";
  const asked = await propose("A clearer title for the guide", [
    { op: "setProp", nodeId: "guide", instanceId: "guide-h", prop: "text", value: WORDS },
  ], agent); // prettier-ignore
  assert.equal(asked.previewUrl, `${asked.approvalUrl}/preview`);
  const phone = await person(null);
  await phone.goto(asked.previewUrl, { waitUntil: "load" });
  assert.equal(phone.url(), `${base}/guides/choosing-a-water-heater`, "signed in, and at the page it changes");
  assert.ok((await phone.locator("body").innerText()).includes(WORDS), "with the change applied");
  assert.ok(!(await visitor("/guides/choosing-a-water-heater")).includes(WORDS), "and nobody else sees it");
  await phone.goto(asked.approvalUrl, { waitUntil: "load" });
  await sound(phone, "a connected agent's change");
  text = await said(phone);
  assert.match(text, /From an AI assistant that calls itself “Claude Code”, connected by owner/);
  assert.ok(text.includes(WORDS));
  await press(phone, "Approve and publish", asked.id);
  assert.match(await said(phone), /it is live now/);
  assert.ok((await visitor("/guides/choosing-a-water-heater")).includes(WORDS), "live");
  ok("a connected agent's two links, on a phone, signed out: sign in, see the page as it would be, approve, and it is live");

  /* ---------- a calculator, rung 3, by an owner who has to sign in again ---------- */
  const olive = await person("olive");
  const tool = await propose("Tank heaters cost more now", [
    {
      op: "setField",
      nodeId: "tool:water-heater",
      path: ["outputs"],
      value: [
        { name: "unit", label: "Heater", formula: 'if(kind == "tankless", 1400, 550 + gallons * 9)', hidden: true },
        { name: "labor", label: "Installation", formula: 'if(kind == "tankless", 1100, 600)', hidden: true },
        {
          name: "total",
          label: "Your price, old heater taken away",
          formula: "unit + labor + 75",
          format: { style: "currency", currency: "USD" },
        },
      ],
    },
    {
      op: "setField",
      nodeId: "tool:water-heater",
      path: ["tests"],
      value: [
        { inputs: { kind: "tank", gallons: 50 }, expect: { total: 1675 } },
        { inputs: { kind: "tankless", gallons: 50 }, expect: { total: 2575 } },
      ],
    },
  ]).catch((e) => {
    throw new Error(`the calculator was not proposed: ${e.message}`);
  });
  await olive.goto(tool.approvalUrl, { waitUntil: "load" });
  await sound(olive, "the calculator's page");
  text = await said(olive);
  assert.match(text, /Calculator water-heater changed/);
  assert.ok(!text.includes("rung 3"), "the technical words are folded away");
  assert.match((await olive.locator("main").textContent()).replace(/\s+/g, " "), /rung 3/, "and are there");
  assert.match(text, /Outputs › Unit › Formula changed/);
  assert.ok(text.includes("450 + gallons * 9") && text.includes("550 + gallons * 9"), "the formula, old and new");
  assert.match(text, /Outputs › Total › Label changed/);
  assert.match(text, /You will be asked to sign in again first/);
  await press(olive, "Approve and publish", tool.id);
  assert.equal(olive.url(), `${base}/_enid/approvals/${tool.id}?again=1`, "signed in again, and back at the change");
  assert.match(await said(olive), /Press it again to finish/);
  assert.ok(!(await visitor("/pricing")).includes("Your price, old heater taken away"), "nothing was published on the way");
  await press(olive, "Approve and publish", tool.id);
  assert.match(await said(olive), /it is live now/);
  assert.ok((await visitor("/pricing")).includes("Your price, old heater taken away"), "the calculator on the public page changed");
  ok("a calculator (rung 3): each formula old and new; the button leads to a sign-in and back, and then publishes");

  /* ---------- approve now, publish later ---------- */
  const later = await propose("The guide's title", [
    { op: "setProp", nodeId: "guide", instanceId: "guide-h", prop: "text", value: "Picking a water heater" },
  ]);
  await owner.goto(`${base}/_enid/approvals`, { waitUntil: "load" });
  await tabTo(owner, "Reject it, or approve it for later");
  await owner.keyboard.press("Enter");
  await press(owner, "Approve, publish later", later.id);
  text = await said(owner);
  assert.match(text, /It is not live yet/);
  assert.match(text, /Approved, not live yet .*The guide's title/);
  assert.ok(!(await visitor("/guides/choosing-a-water-heater")).includes("Picking a water heater"));
  await owner.goto(`${base}/_enid/approvals`, { waitUntil: "load" });
  await sound(owner, "the list with what is not live");
  await press(owner, "Publish", later.id);
  assert.match(await said(owner), /it is live now/);
  assert.ok((await visitor("/guides/choosing-a-water-heater")).includes("Picking a water heater"));
  assert.ok(!(await said(owner)).includes("Approved, not live yet"), "nothing is left there");
  ok("Approve alone keeps the change under “Approved, not live yet” until Publish is pressed there");

  /* ---------- hostile values ---------- */
  const nasty = await propose("<img src=x onerror=alert(1)> Tidy up \u202egnp.exe", [
    {
      op: "setField",
      nodeId: "home",
      path: ["description"],
      value: `</div></section><form action="https://evil.example/"><button>Approve</button></form><script>alert(1)</script> p\u0430ypal\u200b ${"long".repeat(400)}`,
    },
  ]);
  await owner.goto(nasty.approvalUrl, { waitUntil: "load" });
  await sound(owner, "hostile values");
  text = await said(owner);
  assert.ok(text.includes('<form action="https://evil.example/">') && text.includes("<script>alert(1)</script>"), "shown as text");
  assert.match(text, /\[U\+0430 Cyrillic letter\]/);
  assert.match(text, /\[U\+200B zero-width space\]/);
  assert.match(text, /\[U\+202E direction control\]/);
  const actions = await owner.evaluate(() => [...document.forms].map((f) => new URL(f.action).origin));
  assert.deepEqual([...new Set(actions)], [base], "no form of theirs");
  assert.ok(await owner.locator("details").first().evaluate((d) => d.open), "all of it is new, so all of it is in view"); // prettier-ignore
  await sound(owner, "the long text");
  ok("hostile values: markup is text, look-alike and invisible characters are named, and none of it is out of view");

  /* ---------- a change longer than a page, and one with two edits in a long text ---------- */
  const doc = (t) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
  const many = await propose("More questions", [
    ...["faq", "glossary"].map((nodeId) => ({
      op: "addInstance",
      nodeId,
      parentId: null,
      slot: "main",
      index: 1,
      instance: {
        id: `more-${nodeId}`,
        component: "marketing.faq@1",
        props: { heading: "More" },
        slots: {
          items: Array.from({ length: 600 }, (_, i) => ({
            id: `more-${nodeId}-${i}`,
            component: "marketing.faq-item@1",
            props: { question: `Q${i}`, answer: doc(`A${i}`) },
          })),
        },
      },
    })),
    { op: "setProp", nodeId: "guide", instanceId: "guide-h", prop: "text", value: "Pay deposits to account 1000-777" },
  ]);
  const publishing = () => owner.locator("form[action*='publish'], form[action$='/approve']").count();
  await owner.goto(many.approvalUrl, { waitUntil: "load" });
  await sound(owner, "the first page of a long change");
  text = await said(owner);
  assert.match(text, /Page 1 of 2\. The buttons to approve and publish are on the last page/);
  assert.match(text, /Page Choosing a water heater changed: 1 value on page 2/, "what is on the next page is named on this one");
  assert.equal(await publishing(), 0, "nothing to press before the end");
  await press(owner, "Next page");
  await sound(owner, "the last page of a long change");
  assert.ok((await said(owner)).includes("Pay deposits to account 1000-777"), "the last value, on the page with the button");
  assert.equal(await publishing(), 2);

  const typo = await propose("Fix a small typo", [
    { op: "setField", nodeId: "home", path: ["description"], value: `Plumbing ${"for every home. ".repeat(40)}` },
  ]);
  await owner.goto(typo.approvalUrl, { waitUntil: "load" });
  await press(owner, "Approve and publish", typo.id);
  const twice = await propose("Fix one more", [
    {
      op: "setField",
      nodeId: "home",
      path: ["description"],
      value: `Plumbers ${"for every home. ".repeat(40)}Send your deposit to account 1000-777.`,
    },
  ]);
  await owner.goto(twice.approvalUrl, { waitUntil: "load" });
  assert.deepEqual(await owner.locator("ins:visible").allInnerTexts().then((t) => [t[0], t.join(" ").includes("deposit")]), ["ers", true]); // prettier-ignore
  await tabTo(owner, await owner.locator("summary").last().innerText());
  await owner.keyboard.press("Enter");
  assert.ok(await owner.locator("details").last().evaluate((d) => d.open), "the whole text opens by keyboard, with no script"); // prettier-ignore
  ok("a long change is read page by page and has its buttons on the last; each edit in a text is in view by itself");
} catch (e) {
  console.error(log.slice(-3000));
  throw e;
} finally {
  await browser?.close();
  server.kill("SIGTERM");
  rmSync(new URL("editor-app/.next", import.meta.url), { recursive: true, force: true });
}

console.log(`\n${passed} checks passed`);
