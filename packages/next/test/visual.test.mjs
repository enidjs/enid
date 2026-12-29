/**
 * Visual baseline (BUILD_PLAN M3-1): every primitive, under the published (light) theme and a
 * dark one, screenshotted in Chromium and compared with committed baselines. A change to the
 * primitives, the base stylesheet, or theme handling that moves pixels fails here, with the
 * actual and diff images in test/visual/out/.
 *
 * Browsers draw text differently on each platform, so baselines are kept per platform in
 * test/visual/baselines/<platform>-<arch>/. A missing baseline is written and the test fails, so
 * a new one is always looked at before it is committed. After a deliberate visual change, run it
 * with --update and review the new images.
 *
 * Run: next build test/app && tsx test/visual.test.mjs [--update]
 * Needs the browser once: npx playwright install chromium
 */
/* global document -- used only inside page.evaluate callbacks, which run in the browser */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { decodePng, diffImages, encodePng } from "../../cli/src/png.ts";

const { fetch, setTimeout } = globalThis;
const update = process.argv.includes("--update");
const cwd = fileURLToPath(new URL("..", import.meta.url));
const baselines = fileURLToPath(new URL(`visual/baselines/${platform()}-${arch()}/`, import.meta.url));
const outDir = fileURLToPath(new URL("visual/out/", import.meta.url));
/** At most this share of pixels may differ (anti-aliasing noise), each channel by more than 24. */
const MAX_RATIO = 0.002;
const port = 40000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${port}`;
const server = spawn("node_modules/.bin/next", ["start", "test/app", "-p", String(port), "-H", "127.0.0.1"], {
  cwd,
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ENID_RESOURCE: base },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const problems = [];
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
  browser = await chromium.launch();
  const context = { viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1, reducedMotion: "reduce" };
  const shots = [
    { name: "gallery-light", open: async (page) => page.goto(`${base}/gallery`, { waitUntil: "networkidle" }) },
    {
      name: "gallery-dark",
      // The dark theme lives in its own version; the owner previews it (test sign-in header).
      headers: { "x-test-user": "owner" },
      open: async (page) => page.goto(`${base}/_enid/preview?version=v-gallery-dark&path=/gallery`, { waitUntil: "networkidle" }),
    },
    // Display text, eyebrows, pills, a bento grid, disclosures, and the two bundled fonts, at
    // desktop and phone widths (the phone shows the menu disclosure instead of the links).
    ...[
      ["marketing", undefined],
      ["marketing-mobile", { width: 390, height: 844 }],
    ].map(([name, viewport]) => ({
      name,
      viewport,
      headers: { "x-test-user": "owner" },
      open: async (page) => page.goto(`${base}/_enid/preview?version=v-marketing&path=/marketing`, { waitUntil: "networkidle" }),
      // The bundled fonts must have loaded, or the screenshot would be of the fallback.
      fonts: ["Open Runde", "Noto Serif Display"],
    })),
  ];
  mkdirSync(baselines, { recursive: true });
  for (const shot of shots) {
    const ctx = await browser.newContext({
      ...context,
      ...(shot.viewport ? { viewport: shot.viewport } : {}),
      ...(shot.headers ? { extraHTTPHeaders: shot.headers } : {}),
    });
    const page = await ctx.newPage();
    const res = await shot.open(page);
    assert.equal(res?.status(), 200, `${shot.name}: ${log.slice(-1500)}`);
    await page.evaluate(() => document.fonts.ready);
    for (const family of shot.fonts ?? []) {
      const loaded = await page.evaluate(
        (f) => [...document.fonts].some((face) => face.family.replace(/"/g, "") === f && face.status === "loaded"),
        family,
      );
      assert.ok(loaded, `${shot.name}: the bundled font ${family} loaded from /_enid/fonts/`);
    }
    // A person's preview has a bar saying so. The baselines are the pages as visitors get them, so
    // check that it is there, and take the picture without it.
    const bar = page.locator(".enid-preview-bar");
    assert.equal(await bar.count(), shot.headers ? 1 : 0, `${shot.name}: the preview bar is on a preview and nowhere else`);
    if (shot.headers) await bar.evaluate((el) => el.remove());
    const png = await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
    await ctx.close();
    const file = `${baselines}${shot.name}.png`;
    if (update || !existsSync(file)) {
      writeFileSync(file, png);
      if (!update) problems.push(`${shot.name}: no baseline for ${platform()}-${arch()}; wrote ${file}. Look at it, then commit it.`);
      else console.log(`updated ${file}`);
      continue;
    }
    const d = diffImages(decodePng(readFileSync(file)), decodePng(png));
    if (d.ratio > MAX_RATIO) {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(`${outDir}${shot.name}-actual.png`, png);
      writeFileSync(`${outDir}${shot.name}-diff.png`, encodePng(d.image));
      problems.push(
        `${shot.name}: ${(d.ratio * 100).toFixed(2)}% of pixels changed (allowed ${MAX_RATIO * 100}%). See ${outDir}${shot.name}-diff.png; if the change is intended, run with --update and commit the new baseline.`,
      );
      continue;
    }
    passed++;
    console.log(`ok  ${shot.name} matches its baseline (${(d.ratio * 100).toFixed(3)}% of pixels differ)`);
  }
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
if (!update) rmSync(new URL("app/.next", import.meta.url), { recursive: true, force: true });
assert.deepEqual(problems, [], problems.join("\n"));
console.log(`\n${passed} checks passed`);
