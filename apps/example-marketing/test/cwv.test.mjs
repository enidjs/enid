/**
 * A3.8 (BUILD_PLAN M3-14): the live-rendered starter's Core Web Vitals match the same pages
 * served statically. For home, a service page, and a state page:
 *   1. the site runs in production (production.mjs: PostgreSQL, next build, next start);
 *   2. a warm-up Lighthouse run lists every same-site request each page makes; each response
 *      (the HTML with its nonce, and the headers, CSP included) is saved;
 *   3. a static server replays the saved responses, gzipped only where next start gzipped them;
 *   4. Lighthouse (mobile, devtools throttling: the slow network and CPU applied to a real load,
 *      not estimated from a fast one, whose estimate of the home page's LCP fell into two
 *      clusters 600 ms apart on CI while the real paint never moved) runs five times per page on each server, with
 *      the pages' third-party hosts (the home page's video embed) blocked: both servers load
 *      them alike, and their timing on a shared CI runner moved the LCP by about 600 ms;
 *      alternating, and the medians are compared (with three, one fast outlier on either side
 *      moved a median by hundreds of milliseconds on unchanged code):
 *      live LCP <= static LCP x 1.1 + 100 ms, live TBT <= static TBT x 1.1 + 50 ms, CLS <= 0.1 on both.
 * Needs Chrome (chrome-launcher finds it; CHROME_PATH to choose one) and ENID_TEST_DB=postgres.
 * Run: ENID_TEST_DB=postgres node test/cwv.test.mjs
 */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as chromeLauncher from "chrome-launcher";
import lighthouse from "lighthouse";
import { startProduction } from "./production.mjs";

const { fetch } = globalThis;
const PAGES = ["/", "/services/water-heaters", "/plumbing/texas"];
const RUNS = 5;
// Not replayed: they describe the original transfer, not the content.
const DROP = new Set(["content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive", "date", "set-cookie"]);
const COMPRESSIBLE = /^(text\/|application\/(javascript|json|xml)|image\/svg)/;

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const site = await startProduction();
let chrome;
let staticServer;
try {
  chrome = await chromeLauncher.launch({ chromeFlags: ["--headless=new", ...(process.env.CI ? ["--no-sandbox"] : [])] });
  // A run whose browser session dropped (Chrome's protocol, not the page) is measured again once:
  // it says nothing about the page. A slow or failing page is never retried.
  // Third-party hosts seen in the warm-up runs, blocked in the measured ones (step 4).
  const blocked = new Set();
  const lighthouseOnce = (url) =>
    lighthouse(url, {
      port: chrome.port,
      output: "json",
      logLevel: "error",
      onlyCategories: ["performance"],
      throttlingMethod: "devtools",
      blockedUrlPatterns: [...blocked].map((h) => `*://${h}/*`),
    });
  // Only a dropped DevTools session is measured again ("Session closed"), never a page whose renderer
  // crashed ("Target closed") or that failed or was slow; and if it happens more than once, the run fails.
  const retried = [];
  const audit = async (url) => {
    const r = await lighthouseOnce(url).catch((e) => {
      if (!/Session closed\. Most likely the page has been closed/.test(String(e?.message))) throw e;
      retried.push(url);
      assert.ok(retried.length <= 1, `Chrome's session dropped more than once (${retried.join(", ")}): something is wrong beyond chance`);
      console.log(`(Chrome's session dropped on ${url}; measuring it again)`);
      return lighthouseOnce(url);
    });
    const a = r.lhr.audits;
    // CWV_REPORTS=<dir> keeps every report (CI uploads them), so a moved median can be traced to its phase.
    if (process.env.CWV_REPORTS) {
      const u = new URL(url);
      const side = url.startsWith(site.base) ? "live" : "static";
      mkdirSync(process.env.CWV_REPORTS, { recursive: true });
      writeFileSync(join(process.env.CWV_REPORTS, `${side}${u.pathname.replace(/\//g, "_")}-${Date.now()}.json`), JSON.stringify(r.lhr));
    }
    if (r.lhr.runtimeError) throw new Error(`Lighthouse failed on ${url}: ${r.lhr.runtimeError.message}`);
    // A run without the numbers it is compared on is a failed run, named as one, never an undefined median.
    for (const id of ["largest-contentful-paint", "total-blocking-time", "cumulative-layout-shift"]) {
      if (!Number.isFinite(a[id]?.numericValue))
        throw new Error(
          `Lighthouse measured no ${id} on ${url}: ${a[id]?.errorMessage ?? a[id]?.explanation ?? "the audit is missing"}. The page did not finish loading in this run; run the test again, and if it repeats, look at the report.`,
        );
    }
    return {
      lcp: a["largest-contentful-paint"].numericValue,
      tbt: a["total-blocking-time"].numericValue,
      ttfb: a["server-response-time"]?.numericValue ?? 0,
      cls: a["cumulative-layout-shift"].numericValue,
      // Which element was the LCP: when the medians move, this says why.
      lcpElement: a["lcp-breakdown-insight"]?.details?.items?.find((i) => i.type === "node")?.selector ?? "?",
      requests: (a["network-requests"].details?.items ?? []).map((i) => i.url),
    };
  };

  /* ---------- save each page and everything same-site it loads ---------- */
  const saved = new Map(); // path + query -> { status, headers, body }
  const save = async (url) => {
    const u = new URL(url);
    const key = u.pathname + u.search;
    if (saved.has(key) || u.searchParams.has("_rsc")) return; // prefetches need RSC headers; static simply lacks them
    const r = await fetch(site.base + key, { redirect: "manual" });
    const headers = [...r.headers].filter(([k]) => !DROP.has(k));
    // Like for like: compressed in the copy only if the live server sent it compressed.
    const encoded = r.headers.has("content-encoding");
    saved.set(key, { status: r.status, headers, encoded, body: Buffer.from(await r.arrayBuffer()) });
  };
  for (const path of PAGES) {
    const warm = await audit(site.base + path);
    for (const u of warm.requests) if (/^https?:/.test(u) && !u.startsWith(site.base)) blocked.add(new URL(u).host);
    await save(site.base + path);
    for (const url of warm.requests) if (url.startsWith(site.base)) await save(url);
  }
  // Other responses (a 404 for /favicon.ico, say) are replayed as they were, status and all.
  for (const p of PAGES) {
    const page = saved.get(p);
    assert.equal(page?.status, 200, `${p} is saved as served`);
    assert.ok(
      page.headers.some(([k, v]) => k === "content-type" && v.startsWith("text/html")),
      `${p} is an HTML page`,
    );
  }
  assert.ok(
    PAGES.every((p) => saved.get(p)?.headers.some(([k]) => k === "content-security-policy")),
    "the pages' CSP is saved with them",
  );

  /* ---------- the static copy ---------- */
  staticServer = createServer((req, res) => {
    const hit = saved.get(req.url ?? "/");
    if (!hit) {
      res.writeHead(404).end();
      return;
    }
    const type = hit.headers.find(([k]) => k === "content-type")?.[1] ?? "";
    const gzip = hit.encoded && COMPRESSIBLE.test(type) && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    const body = gzip ? gzipSync(hit.body) : hit.body;
    res.writeHead(
      hit.status,
      [...hit.headers, ...(gzip ? [["content-encoding", "gzip"]] : []), ["content-length", String(body.length)]].flat(),
    );
    res.end(body);
  });
  await new Promise((r) => staticServer.listen(0, "127.0.0.1", r));
  const staticBase = `http://127.0.0.1:${staticServer.address().port}`;
  console.log(`saved ${saved.size} responses; static copy on ${staticBase}`);
  console.log(`third-party hosts blocked while measuring: ${[...blocked].sort().join(", ") || "none"}`);

  /* ---------- measure, alternating ---------- */
  const rows = [];
  for (const path of PAGES) {
    const live = [];
    const fixed = [];
    for (let i = 0; i < RUNS; i++) {
      const order = i % 2 ? [fixed, live] : [live, fixed];
      for (const into of order) into.push(await audit((into === live ? site.base : staticBase) + path));
    }
    // Like for like: the static copy never fell back to the live server.
    for (const run of fixed) {
      const leaked = run.requests.filter((u) => u.startsWith(site.base));
      assert.deepEqual(leaked, [], `${path}: the static copy requested the live server`);
    }
    const each = (runs) => runs.map((r) => `${r.lcp.toFixed(0)}/${r.tbt.toFixed(0)}/${r.ttfb.toFixed(0)} [${r.lcpElement}]`).join(" ");
    console.log(`${path}: each run, LCP/TBT/TTFB ms: live ${each(live)}; static ${each(fixed)}`);
    const m = (runs, k) => median(runs.map((r) => r[k]));
    rows.push({
      path,
      live: { lcp: m(live, "lcp"), tbt: m(live, "tbt"), cls: m(live, "cls") },
      static: { lcp: m(fixed, "lcp"), tbt: m(fixed, "tbt"), cls: m(fixed, "cls") },
    });
  }
  for (const r of rows)
    console.log(
      `${r.path.padEnd(26)} LCP ${r.live.lcp.toFixed(0)} vs ${r.static.lcp.toFixed(0)} ms   TBT ${r.live.tbt.toFixed(0)} vs ${r.static.tbt.toFixed(0)} ms   CLS ${r.live.cls.toFixed(3)} vs ${r.static.cls.toFixed(3)}   (live vs static)`,
    );
  for (const r of rows) {
    assert.ok(
      r.live.lcp <= r.static.lcp * 1.1 + 100,
      `${r.path}: live LCP ${r.live.lcp.toFixed(0)} ms is more than static ${r.static.lcp.toFixed(0)} ms x 1.1 + 100. Profile the page; do not relax the bound.`,
    );
    assert.ok(
      r.live.tbt <= r.static.tbt * 1.1 + 50,
      `${r.path}: live TBT ${r.live.tbt.toFixed(0)} ms is more than static ${r.static.tbt.toFixed(0)} ms x 1.1 + 50.`,
    );
    assert.ok(
      r.live.cls <= 0.1 && r.static.cls <= 0.1,
      `${r.path}: CLS ${r.live.cls} live, ${r.static.cls} static; both must be 0.1 or less.`,
    );
  }
  console.log(`\nok  A3.8: live within 10% (+100 ms LCP, +50 ms TBT) of static on ${PAGES.length} pages, CLS 0.1 or less`);
} finally {
  staticServer?.close();
  chrome?.kill();
  await site.stop();
}
