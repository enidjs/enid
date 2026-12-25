/**
 * The site editor in a real browser (docs/proposals/2026-12-03-site-editor-plan.md, part 5), against
 * `next start` of test/editor-app: the marketing starter's demo content through createEnidApp.
 *
 * Signed in as the owner, by keyboard only: open the editor, edit the home page's headline, preview
 * it, publish it, see it live, undo the publish, and see the old headline. Every editor screen runs no
 * script and reports no Content-Security-Policy violation, and each one puts its single h1 and the
 * focus where a keyboard user expects them.
 *
 * Run: next build test/editor-app && node test/editor-browser.test.mjs
 * Needs the browser once: npx playwright install chromium
 */
/* global window, document -- used only inside page.evaluate callbacks, which run in the browser */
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
    try {
      if ((await fetch(`${base}/_enid/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (i > 100) throw new Error(`next start did not come up:\n${log}`);
    await sleep(200);
  }
  // The first request publishes the starter (initialGraph); wait until the home page serves it.
  for (let i = 0; ; i++) {
    const res = await fetch(`${base}/`);
    if (res.ok && (await res.text()).includes(OLD)) break;
    if (i > 100) throw new Error(`the starter was not published:\n${log}`);
    await sleep(200);
  }

  browser = await chromium.launch();
  const context = await browser.newContext();
  await context.addCookies([{ name: "enid_test_user", value: "owner", url: base }]);
  // Before any page script: record every CSP violation, and count every script that runs.
  await context.addInitScript(() => {
    window.__violations = [];
    document.addEventListener("securitypolicyviolation", (e) =>
      window.__violations.push(`${e.violatedDirective} ${e.blockedURI} ${e.sample ?? ""}`.trim()),
    );
  });
  const page = await context.newPage();
  const dialogs = [];
  page.on("dialog", async (d) => {
    dialogs.push(`${d.type()}: ${d.message()}`);
    await d.dismiss();
  });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));

  /** What has the focus: its tag, name, visible text, accessible label, and href. */
  const focused = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      return {
        tag: el.tagName.toLowerCase(),
        name: el.getAttribute("name") ?? "",
        text: (el.textContent ?? "").trim(),
        label: el.getAttribute("aria-label") ?? "",
        href: el.getAttribute("href") ?? "",
      };
    });
  /** Presses Tab until the focused element matches, the way a keyboard user gets there. */
  async function tabTo(what, match) {
    for (let i = 0; i < 150; i++) {
      await page.keyboard.press("Tab");
      const f = await focused();
      if (f && match(f)) return f;
    }
    throw new Error(`Tab never reached ${what} on ${page.url()}`);
  }
  /** Presses Enter on the focused element and waits for the page it leads to. */
  async function enter() {
    await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.keyboard.press("Enter")]);
  }
  /** An editor screen: one h1, no script element, nothing the policy had to stop. */
  async function checkScreen(name) {
    const r = await page.evaluate(() => ({
      h1: document.querySelectorAll("h1").length,
      scripts: document.querySelectorAll("script").length,
      violations: window.__violations,
      skip: document.querySelector("a[href='#main']")?.textContent ?? null,
    }));
    assert.equal(r.h1, 1, `${name}: one h1`);
    assert.equal(r.scripts, 0, `${name}: no script element`);
    assert.deepEqual(r.violations, [], `${name}: no CSP violation`);
    assert.ok(r.skip, `${name}: a skip link to the main content`);
  }

  /* ---------- open the editor ---------- */
  const first = await page.goto(`${base}/_enid/edit`, { waitUntil: "load" });
  assert.equal(first.status(), 200);
  const csp = first.headers()["content-security-policy"] ?? "";
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /script-src/, "the editor allows no script at all");
  await checkScreen("home");
  assert.equal(await page.locator("h1").textContent(), "Your site");
  const skip = await tabTo("the skip link", (f) => f.href === "#main");
  assert.match(skip.text, /skip/i, "the first stop is the skip link");
  ok("the editor opens for the owner: one h1, a skip link first, a policy with no script, no violation");

  /* ---------- edit the home page's headline, by keyboard ---------- */
  await tabTo("the home page", (f) => f.tag === "a" && f.text === "Licensed plumbers");
  await enter();
  await checkScreen("page");
  await tabTo("the hero's Edit link", (f) => f.tag === "a" && f.text === "Edit" && f.label.startsWith("Edit Headline and photo"));
  await enter();
  await checkScreen("section");
  const field = await tabTo("the headline field", (f) => f.name === "p.headline");
  assert.equal(field.tag, "input");
  assert.equal(await page.inputValue("[name='p.headline']"), OLD);
  // The label is tied to the field.
  assert.equal(await page.locator("[name='p.headline']").evaluate((el) => el.labels?.length ?? 0), 1);
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(NEW);
  await tabTo("Save draft", (f) => f.tag === "button" && f.text === "Save draft");
  await enter();
  await checkScreen("section after save");
  assert.match(page.url(), /done=saved/);
  assert.match(
    await page.locator("[role='status'], .notice").first().textContent(),
    /Draft saved\. Visitors do not see it until you publish\./,
  );
  assert.equal(await page.inputValue("[name='p.headline']"), NEW);
  const live0 = await (await fetch(`${base}/`)).text();
  assert.ok(live0.includes(OLD) && !live0.includes(NEW), "a saved draft is not live");
  ok("by keyboard: home page, the hero's Edit link, the labelled headline field, Save draft; the draft is not live");

  /* ---------- preview ---------- */
  await tabTo("Review and publish", (f) => f.tag === "a" && f.text === "Review and publish");
  await enter();
  await checkScreen("publish");
  assert.match(
    await page.locator("main").textContent(),
    /Headline changed to “Plumbing done properly, start to finish”/,
    "the review lists the change in words",
  );
  const review = page.url();
  await tabTo("Preview", (f) => f.tag === "button" && f.text === "Preview");
  await enter();
  assert.equal(page.url(), `${base}/`, "Preview opens the home page");
  const preview = await page.locator("body").textContent();
  assert.ok(preview.includes(NEW), "the preview shows the new headline");
  assert.ok(!preview.includes(OLD), "and not the old one");
  // Back on the review, the link out of the preview.
  await page.goto(review, { waitUntil: "load" });
  await tabTo("leave the preview", (f) => f.tag === "a" && f.href === "/_enid/preview/exit");
  await enter();
  const left = await page.locator("body").textContent();
  assert.ok(left.includes(OLD) && !left.includes(NEW), "out of the preview, the live site again");
  ok("Preview shows the draft with the new headline, in this browser only, until you leave it");

  /* ---------- publish, and see it live ---------- */
  await page.goto(review, { waitUntil: "load" });
  await tabTo("Publish now", (f) => f.tag === "button" && f.text === "Publish now");
  await enter();
  await checkScreen("published");
  assert.match(await page.locator("main").textContent(), /Published\. Visitors see your changes now\./);
  await page.goto(`${base}/`, { waitUntil: "load" });
  const live1 = await page.locator("body").textContent();
  assert.ok(live1.includes(NEW) && !live1.includes(OLD), "the new headline is live");
  ok("Publish now makes it live: the home page shows the new headline");

  /* ---------- undo the publish, and see the old headline ---------- */
  await page.goto(`${base}/_enid/edit/publish`, { waitUntil: "load" });
  await checkScreen("versions");
  await tabTo("Undo this publish", (f) => f.tag === "a" && f.text === "Undo this publish");
  await enter();
  await checkScreen("confirm rollback");
  // The confirm screen puts the focus on its button.
  const confirm = await focused();
  assert.equal(confirm?.tag, "button", "the confirm button has the focus");
  await enter();
  await checkScreen("rolled back");
  assert.match(page.url(), /done=rolled-back/);
  await page.goto(`${base}/`, { waitUntil: "load" });
  const live2 = await page.locator("body").textContent();
  assert.ok(live2.includes(OLD) && !live2.includes(NEW), "the old headline is live again");
  ok("Undo this publish, confirmed by keyboard, serves the old headline again");

  assert.deepEqual(dialogs, []);
  assert.deepEqual(pageErrors, []);
} finally {
  await browser?.close();
  server.kill("SIGTERM");
  rmSync(new URL("editor-app/.next", import.meta.url), { recursive: true, force: true });
}

console.log(`\n${passed} checks passed`);
