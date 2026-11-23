/**
 * `enid preview <change set> --visual` (BUILD_PLAN M3-1; SPEC §5.3 step 2, §6 rung 2): the
 * visual-regression diff a design change is reviewed with before it is approved.
 *
 * In a headless Chromium (Playwright, from the app's own dependencies), each page is captured
 * twice: as visitors see it now, and at the change set's preview version. The preview is opened
 * with one request carrying the operator token in the Authorization header, to this site only
 * (never in a URL, threat T-07); the cookies it sets then show the preview version. Each pair is
 * compared pixel by pixel (png.ts), and the before, after, and diff images are written to
 * .enid/visual/<change set>/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { decodePng, diffImages, encodePng } from "./png";

export interface PageDiff {
  path: string;
  /** Percent of pixels that changed, 0 to 100. */
  changed: number;
  before: string;
  after: string;
  diff: string;
  /** HTTP status of the page before and after. */
  status: [number, number];
}

export interface VisualOptions {
  origin: string;
  token: string;
  /** The preview version from POST /_enid/api/change-sets/<id>/preview. */
  version: string;
  paths: readonly string[];
  /** Where the images go. */
  out: string;
  /** The app's directory, where Playwright is installed. */
  cwd: string;
  width?: number;
  height?: number;
}

interface Pw {
  chromium: {
    launch(o?: unknown): Promise<{
      newContext(o?: unknown): Promise<PwContext>;
      close(): Promise<void>;
    }>;
  };
}
interface PwContext {
  newPage(): Promise<{
    goto(url: string, o?: unknown): Promise<{ status(): number } | null>;
    evaluate(fn: () => unknown): Promise<unknown>;
    screenshot(o?: unknown): Promise<Uint8Array>;
    close(): Promise<void>;
  }>;
  request: { get(url: string, o?: unknown): Promise<{ status(): number; text(): Promise<string> }> };
}

export class VisualError extends Error {
  override name = "VisualError";
}

/** Playwright from the app's dependencies, or an instruction to install it. */
async function playwright(cwd: string): Promise<Pw> {
  let resolved: string;
  try {
    resolved = createRequire(join(cwd, "package.json")).resolve("playwright");
  } catch {
    throw new VisualError(
      "--visual takes screenshots with Playwright. Install it in this app: npm install --save-dev playwright, then npx playwright install chromium.",
    );
  }
  const mod = (await import(pathToFileURL(resolved).href)) as Pw & { default?: Pw };
  return mod.chromium ? mod : (mod.default as Pw);
}

/** "/" -> "home", "/a/b" -> "a-b": a file name for a path. */
const fileName = (path: string) => (path === "/" ? "home" : path.slice(1).replace(/[^A-Za-z0-9_-]+/g, "-")).slice(0, 80);

export async function visualDiff(o: VisualOptions): Promise<PageDiff[]> {
  const pw = await playwright(o.cwd);
  let browser;
  try {
    browser = await pw.chromium.launch();
  } catch (e) {
    throw new VisualError(`Chromium did not start (${(e as Error).message.split("\n")[0]}). Run npx playwright install chromium.`);
  }
  try {
    const viewport = { width: o.width ?? 1280, height: o.height ?? 800 };
    const live = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: "reduce" });
    const draft = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: "reduce" });
    const open = await draft.request.get(`${o.origin}/_enid/preview?version=${encodeURIComponent(o.version)}&path=/`, {
      headers: { authorization: `Bearer ${o.token}` },
      maxRedirects: 0,
    });
    if (open.status() !== 307) {
      throw new VisualError(`The site refused the preview (${open.status()}): ${(await open.text()).slice(0, 300)}`);
    }
    mkdirSync(o.out, { recursive: true });
    const shoot = async (ctx: PwContext, path: string) => {
      const page = await ctx.newPage();
      const res = await page.goto(o.origin + path, { waitUntil: "networkidle" });
      await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
      const png = await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
      await page.close();
      return { png, status: res?.status() ?? 0 };
    };
    const results: PageDiff[] = [];
    for (const path of o.paths) {
      const before = await shoot(live, path);
      const after = await shoot(draft, path);
      const d = diffImages(decodePng(before.png), decodePng(after.png));
      const name = fileName(path);
      const files = {
        before: join(o.out, `${name}-before.png`),
        after: join(o.out, `${name}-after.png`),
        diff: join(o.out, `${name}-diff.png`),
      };
      writeFileSync(files.before, before.png);
      writeFileSync(files.after, after.png);
      writeFileSync(files.diff, encodePng(d.image));
      results.push({ path, changed: Math.round(d.ratio * 10_000) / 100, ...files, status: [before.status, after.status] });
    }
    return results;
  } finally {
    await browser.close();
  }
}
