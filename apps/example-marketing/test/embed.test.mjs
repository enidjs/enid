/**
 * A3.8: the home page's video is click-to-load, in a real browser (the starter in production on
 * real PostgreSQL, Chrome driven over the DevTools protocol with Node's own WebSocket):
 *   - loaded and idle, the page has asked nothing of any other host, and has no frame;
 *   - the placeholder is a button reached with Tab, whose accessible name is the video's title;
 *   - Enter loads the player frame, with exactly the frame's attributes, and moves the focus into it;
 *   - so does a click, after a reload.
 * Needs Chrome (chrome-launcher finds it; CHROME_PATH to choose one) and ENID_TEST_DB=postgres.
 * Run: ENID_TEST_DB=postgres node test/embed.test.mjs
 */
import assert from "node:assert/strict";
import * as chromeLauncher from "chrome-launcher";
import { startProduction } from "./production.mjs";

const { fetch, setTimeout, WebSocket } = globalThis;
const PLAYER = "https://www.youtube-nocookie.com";
const TITLE = "An example video";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};

/** One page over the DevTools protocol: send(method, params), and every request the page sent. */
async function openPage(port) {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const waiting = new Map();
  const requests = [];
  const events = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method === "Network.requestWillBeSent") requests.push(msg.params.request.url);
    else if (msg.method) events.push(msg.method);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Page.enable");
  await send("Network.enable");
  await send("Runtime.enable");
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  const load = async (url) => {
    events.length = 0;
    requests.length = 0;
    await send("Page.navigate", { url });
    for (let i = 0; i < 300 && !events.includes("Page.loadEventFired"); i++) await sleep(50);
    assert.ok(events.includes("Page.loadEventFired"), `${url} loaded`);
    // Hydrated: React has attached its props to the placeholder (a key press before then is lost).
    let hydrated = false;
    for (let i = 0; i < 300 && !hydrated; i++) {
      hydrated = await evaluate(
        `(() => { const b = document.querySelector(".enid-embed-play"); return !!b && Object.keys(b).some((k) => k.startsWith("__reactProps")); })()`,
      );
      if (!hydrated) await sleep(50);
    }
    assert.ok(hydrated, "the placeholder is hydrated");
    // Idle: anything the page would fetch on its own has been asked for.
    await sleep(2000);
  };
  const key = async (k, code, keyCode) => {
    const text = k === "Enter" ? { text: "\r" } : {};
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: keyCode, ...text });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: keyCode });
  };
  return { send, evaluate, load, key, requests, close: () => ws.close() };
}

const frameState = `(() => {
  const f = document.querySelector(".enid-embed iframe");
  return f && {
    attrs: Object.fromEntries([...f.attributes].map((a) => [a.name, a.value])),
    focused: document.activeElement === f,
    button: !!document.querySelector(".enid-embed-play"),
  };
})()`;

async function frameAppears(page) {
  for (let i = 0; i < 100; i++) {
    const s = await page.evaluate(frameState);
    if (s) return s;
    await sleep(50);
  }
  return null;
}

function assertPlayerFrame(s, how) {
  assert.ok(s, `${how} loads the player frame`);
  assert.deepEqual(
    Object.keys(s.attrs).sort(),
    ["allow", "allowfullscreen", "loading", "referrerpolicy", "sandbox", "src", "title"],
    "exactly the frame's attributes",
  );
  assert.equal(s.attrs.src, `${PLAYER}/embed/aqz-KE-bpKQ`);
  assert.equal(s.attrs.title, TITLE);
  assert.equal(s.attrs.sandbox, "allow-scripts allow-same-origin allow-presentation");
  assert.equal(s.attrs.referrerpolicy, "strict-origin-when-cross-origin");
  assert.equal(s.attrs.loading, "lazy");
  assert.equal(s.button, false, "the placeholder is gone");
  assert.equal(s.focused, true, "the focus is in the player, so a keyboard user can go on");
}

const site = await startProduction();
let chrome;
let page;
try {
  chrome = await chromeLauncher.launch({ chromeFlags: ["--headless=new", ...(process.env.CI ? ["--no-sandbox"] : [])] });
  page = await openPage(chrome.port);

  await page.load(`${site.base}/`);
  const elsewhere = page.requests.filter((u) => /^https?:/.test(u) && !u.startsWith(site.base));
  assert.deepEqual(elsewhere, [], "nothing asked of another host before the video is played");
  assert.equal(await page.evaluate(`document.querySelectorAll("iframe").length`), 0);
  ok("loaded and idle, the home page has no frame and has asked nothing of any other host");

  // Tab until the placeholder has the focus (it is the page's only embed).
  let reached = false;
  for (let i = 0; i < 80 && !reached; i++) {
    await page.key("Tab", "Tab", 9);
    reached = await page.evaluate(`document.activeElement?.classList.contains("enid-embed-play") ?? false`);
  }
  assert.ok(reached, "the placeholder is reached with Tab");
  assert.equal(await page.evaluate(`document.activeElement.tagName + " " + document.activeElement.type`), "BUTTON button");
  const { nodes } = await page.send("Accessibility.getFullAXTree");
  const named = nodes.filter((n) => n.role?.value === "button" && n.name?.value === TITLE);
  assert.equal(named.length, 1, "a button whose accessible name is the video's title");
  ok("the placeholder is a button reached with Tab, named by the video's title");

  await page.key("Enter", "Enter", 13);
  assertPlayerFrame(await frameAppears(page), "Enter");
  for (let i = 0; i < 100 && !page.requests.some((u) => u.startsWith(`${PLAYER}/`)); i++) await sleep(50);
  assert.ok(
    page.requests.some((u) => u.startsWith(`${PLAYER}/embed/aqz-KE-bpKQ`)),
    "and only then is the player asked for",
  );
  ok("Enter loads the player frame, with exactly its attributes, and the focus moves into it");

  await page.load(`${site.base}/`);
  assert.equal(await page.evaluate(`document.querySelectorAll("iframe").length`), 0);
  await page.evaluate(`document.querySelector(".enid-embed-play").scrollIntoView({ block: "center" })`);
  const at = await page.evaluate(
    `(() => { const r = document.querySelector(".enid-embed-play").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
  );
  for (const type of ["mousePressed", "mouseReleased"])
    await page.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
  assertPlayerFrame(await frameAppears(page), "A click");
  ok("so does a click");
} finally {
  page?.close();
  await chrome?.kill();
  await site.stop();
}
console.log(`\n${passed} tests passed`);
