/**
 * Connecting an agent in a real browser (R1-3), against `next start` of test/editor-app: someone who
 * is not signed in opens the address their agent gave them, signs in, comes back, and says yes. The
 * browser itself must then follow the answer to the agent, which listens on this computer as real
 * ones do: the page's policy decides that, and only a browser enforces it.
 *
 * Every check runs with scripting off, on a phone's screen, and the buttons are pressed by keyboard.
 *
 * Run: next build test/editor-app && node test/connect-browser.test.mjs
 * Needs the browser once: npx playwright install chromium
 */
/* global document -- used only inside evaluate callbacks, which run in the browser */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const { fetch, setTimeout, URLSearchParams } = globalThis; // Node 24 web globals
const cwd = fileURLToPath(new URL("..", import.meta.url));
/** A free port, chosen by the system: the site must know its own address before it starts. */
const port = await new Promise((ok, no) => {
  const probe = createServer().once("error", no);
  probe.listen(0, "127.0.0.1", () => {
    const { port: free } = probe.address();
    probe.close(() => ok(free));
  });
});
const base = `http://127.0.0.1:${port}`;
const server = spawn("node_modules/.bin/next", ["start", "test/editor-app", "-p", String(port), "-H", "127.0.0.1"], {
  cwd,
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ENID_RESOURCE: base },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
/** The agent, waiting for the person's browser to bring the answer. */
const answers = [];
const agent = createServer((req, res) => {
  answers.push({ url: new URL(req.url, "http://localhost"), referer: req.headers.referer });
  res.setHeader("content-type", "text/html");
  res.end("<title>Agent</title><h1>You can close this window</h1>");
});
await new Promise((r) => agent.listen(0, "127.0.0.1", r));

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
let browser;
try {
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/`).then((r) => r.ok).catch(() => false)) break; // prettier-ignore
    if (i > 150) throw new Error(`the site did not come up:\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  const json = async (url, init) => (await fetch(url, init)).json();

  /* ---------- the agent: from the pasted address to one it can send its person to ---------- */
  const challenge = (await fetch(`${base}/_enid/mcp`, { method: "POST", body: "{}" })).headers.get("www-authenticate");
  const resource = await json(/resource_metadata="([^"]+)"/.exec(challenge)[1]);
  assert.deepEqual(resource.authorization_servers, [base]);
  const about = await json(`${base}/.well-known/oauth-authorization-server`);
  const redirect = `http://127.0.0.1:${agent.address().port}/callback`;
  const client = await json(about.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Desk helper", redirect_uris: ["http://127.0.0.1/callback"] }),
  });
  const verifier = randomBytes(32).toString("base64url");
  const authorize = `${about.authorization_endpoint}?${new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirect,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: randomBytes(24).toString("base64url"),
    scope: /scope="([^"]+)"/.exec(challenge)[1],
    resource: resource.resource,
  })}`;
  ok("the built site answers discovery at the addresses a client looks at");

  /* ---------- the person: a phone, no script, not signed in ---------- */
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, javaScriptEnabled: false });
  const page = await context.newPage();
  page.on("dialog", () => assert.fail("a dialog opened"));
  const said = async () => (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const press = async (text) => {
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press("Tab");
      if ((await page.evaluate(() => (document.activeElement?.textContent ?? "").trim())) === text) {
        await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.keyboard.press("Enter")]);
        return;
      }
    }
    assert.fail(`Tab never reached ${text} on ${page.url()}`);
  };
  const sound = async (name) => {
    const r = await page.evaluate(() => ({
      h1: document.querySelectorAll("h1").length,
      live: document.querySelectorAll("script, img, iframe, object, svg").length,
      wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      small: [...document.querySelectorAll("button")].filter((b) => b.getBoundingClientRect().height < 44).length,
    }));
    assert.deepEqual(r, { h1: 1, live: 0, wide: 0, small: 0 }, name);
  };
  await page.goto(authorize, { waitUntil: "load" });
  assert.equal(page.url(), authorize, "signed in on the way, and back at the same request");
  await sound("the page that asks");
  const text = await said();
  for (const part of [
    "Let Desk helper work on 127.0.0.1",
    "Go on only if you just started this yourself",
    "an app on this computer",
    "It cannot put anything live",
  ])
    assert.ok(text.includes(part), `${part} in: ${text}`);
  if (process.env.ENID_SHOTS) await page.screenshot({ path: `${process.env.ENID_SHOTS}/connect-ask.png`, fullPage: true });
  ok("someone not signed in signs in, comes back to what their agent asked, and reads it on a phone");

  await press("Don't allow");
  assert.equal(answers.at(-1)?.url.searchParams.get("error"), "access_denied");
  ok("no is an answer too: the agent hears it, and gets nothing");

  await page.goto(authorize, { waitUntil: "load" });
  await press("Allow");
  const back = answers.at(-1);
  assert.equal(page.url().split("?")[0], redirect, "the browser followed the answer to the agent");
  assert.equal(back.url.searchParams.get("iss"), base);
  assert.ok([undefined, `${base}/`].includes(back.referer), `the agent learns the site at most, not the page: ${back.referer}`);
  ok("yes brings the browser to the agent: the page's policy lets that one address through");

  /* ---------- the agent again ---------- */
  const token = await json(about.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: back.url.searchParams.get("code"),
      client_id: client.client_id,
      redirect_uri: redirect,
      code_verifier: verifier,
      resource: resource.resource,
    }),
  });
  const tools = async () =>
    fetch(resource.resource, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
  assert.ok((await (await tools()).json()).result.tools.length > 3, JSON.stringify(token));
  ok("the agent works with what it was given");

  await page.goto(`${base}/_enid/connect`, { waitUntil: "load" });
  await sound("connected agents");
  assert.match(await said(), /Desk helper/);
  if (process.env.ENID_SHOTS) await page.screenshot({ path: `${process.env.ENID_SHOTS}/connect-list.png`, fullPage: true });
  await press("Disconnect");
  assert.match(await said(), /Disconnected\. It can no longer see this site\..*No AI assistant is connected\./);
  assert.equal((await tools()).status, 401);
  ok("one press disconnects it, at once");
} catch (e) {
  console.error(log.slice(-3000));
  throw e;
} finally {
  await browser?.close();
  agent.close();
  server.kill();
}
console.log(`\n${passed} tests passed`);
