/**
 * The docs eval's sandbox, tools, and grading (BUILD_PLAN M2-8; acceptance A2.2).
 *
 * Each run gets a fresh app from create-enid-app (the workspace packages linked in place of an
 * npm install), `next dev` on its own port, and a development operator token. The agent can only:
 *   - read the app's own files and the bundled docs (node_modules/@enidjs/next/docs/), nothing
 *     else in node_modules: the eval measures the docs, so Enid's source is out of reach;
 *   - write the app's files (not node_modules, .next, .enid, or enid.gen.ts);
 *   - run the enid CLI, already configured for the site;
 *   - fetch pages from the running site.
 * Grading reads the live site, never the agent's own account of what it did.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const pkgs = join(repo, "packages");
const runsDir = fileURLToPath(new URL("../.eval-runs/", import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_OUTPUT = 20_000;
// A file is read whole up to this: the website starter's home page is about 42,000 characters.
const MAX_FILE = 100_000;
const clip = (s: string, max = MAX_OUTPUT) => (s.length > max ? `${s.slice(0, max)}\n… (${s.length - max} more characters)` : s);

export const TASK = {
  headline: "Hello from the docs eval",
  // The website starter (create-enid-app's default) already has /about, so the new page is /team.
  teamTitle: "Our team",
  teamText: "We build with Enid.",
};

export interface Sandbox {
  root: string;
  base: string;
  token: string;
  log: () => string;
  stop: () => Promise<void>;
}

/** A fresh app, running, with a token. */
export async function createSandbox(label: string): Promise<Sandbox> {
  mkdirSync(runsDir, { recursive: true });
  const root = mkdtempSync(join(runsDir, `${label}-`));
  rmSync(root, { recursive: true, force: true }); // create-enid-app makes it
  const created = spawnSync(process.execPath, [join(pkgs, "create-enid-app/bin/create-enid-app.mjs"), root], { encoding: "utf8" });
  if (created.status !== 0) throw new Error(`create-enid-app failed: ${created.stderr}`);
  const link = (name: string, target: string) => {
    mkdirSync(dirname(join(root, "node_modules", name)), { recursive: true });
    symlinkSync(realpathSync(target), join(root, "node_modules", name), "dir");
  };
  for (const p of ["core", "react", "server", "next", "cli", "postgres"]) link(`@enidjs/${p}`, join(pkgs, p));
  for (const p of ["next", "react", "react-dom", "zod"]) link(p, join(pkgs, "next/node_modules", p));

  const { base, stop, log } = await startNextDev(root);
  const minted = spawnSync(process.execPath, [join(pkgs, "cli/bin/enid.mjs"), "token", "--dev-user", "owner", "--ttl", "7200"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ENID_URL: base },
  });
  if (minted.status !== 0) {
    await stop();
    throw new Error(`enid token failed: ${minted.stderr}`);
  }
  return { root, base, token: minted.stdout.trim(), log, stop };
}

/** A port that is free on 127.0.0.1 now: the OS picks it (listen on 0), and it is released at once. */
export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.unref();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolvePort(port));
    });
  });
}

/** Another process took the port between freePort() and next dev binding it. */
const PORT_TAKEN = /EADDRINUSE|address already in use|Port \d+ is in use/i;
const PORT_ATTEMPTS = 5;

/**
 * Starts `next dev` for the app on a port the OS chose, and waits until it answers. A port taken in
 * the moment between choosing it and next binding it is retried on a new port, up to
 * PORT_ATTEMPTS times; any other failure ends at once, with next's output.
 */
async function startNextDev(root: string): Promise<{ base: string; stop: () => Promise<void>; log: () => string }> {
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ENID_RESOURCE: base };
    delete env.NODE_ENV;
    delete env.ANTHROPIC_API_KEY; // the app never needs it
    env.ENID_DEV = "1"; // as enid dev sets it: development mode is explicit
    let output = "";
    let exited = false;
    const server: ChildProcess = spawn(join(pkgs, "next/node_modules/.bin/next"), ["dev", "-p", String(port), "-H", "127.0.0.1"], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout?.on("data", (d) => (output += d));
    server.stderr?.on("data", (d) => (output += d));
    server.on("exit", () => (exited = true));
    const stop = async () => {
      server.kill("SIGTERM");
      await sleep(300);
    };
    let ready = false;
    for (let i = 0; i <= 300 && !exited && !PORT_TAKEN.test(output); i++) {
      try {
        if ((await fetch(`${base}/`)).ok) {
          ready = true;
          break;
        }
      } catch {
        /* compiling */
      }
      await sleep(300);
    }
    if (ready && !exited && !PORT_TAKEN.test(output)) return { base, stop, log: () => output };
    await stop();
    if (PORT_TAKEN.test(output) && attempt < PORT_ATTEMPTS) continue;
    throw new Error(`next dev did not come up on ${base} (attempt ${attempt} of ${PORT_ATTEMPTS}):\n${output.slice(-3000)}`);
  }
}

/* ---------------- the agent's tools ---------------- */

export interface Tools {
  listFiles(path: string): string;
  readFile(path: string): string;
  writeFile(path: string, content: string): string;
  runEnid(args: string[]): string;
  httpGet(path: string): Promise<string>;
}

const DENIED_COMMANDS = new Set(["init", "dev", "token"]);

export function tools(sb: Sandbox): Tools {
  const docs = realpathSync(join(sb.root, "node_modules/@enidjs/next/docs"));
  const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);
  /** Where a path the agent names really is, if it may read it. */
  const readable = (path: string): string | null => {
    const abs = resolve(sb.root, path);
    const viaDocs = join(sb.root, "node_modules/@enidjs/next/docs");
    if (inside(abs, viaDocs)) return join(docs, relative(viaDocs, abs));
    if (!inside(abs, sb.root)) return null;
    const rel = relative(sb.root, abs).split(sep);
    if ([".next", ".enid", "node_modules"].includes(rel[0] as string)) return null;
    return abs;
  };
  const deny = (path: string) =>
    `Not available in this task: ${path}. You may read the app's own files and node_modules/@enidjs/next/docs/, and nothing else in node_modules.`;

  return {
    listFiles(path) {
      const real = readable(path || ".");
      if (!real || !existsSync(real) || !statSync(real).isDirectory()) return deny(path);
      const top = real === sb.root;
      return readdirSync(real, { withFileTypes: true })
        .filter((e) => !(top && [".next", ".enid"].includes(e.name)))
        .map((e) => (e.isDirectory() || e.isSymbolicLink() ? `${e.name}/` : e.name))
        .sort()
        .join("\n");
    },
    readFile(path) {
      const real = readable(path);
      if (!real || !existsSync(real) || !statSync(real).isFile()) return deny(path);
      return clip(readFileSync(real, "utf8"), MAX_FILE);
    },
    writeFile(path, content) {
      const abs = resolve(sb.root, path);
      const rel = relative(sb.root, abs);
      if (!inside(abs, sb.root) || /^(node_modules|\.next|\.enid)(\/|$)/.test(rel) || rel === "enid.gen.ts")
        return `Not allowed: ${path}. Write only the app's own files (not node_modules, .next, .enid, or enid.gen.ts).`;
      if (content.length > 200_000) return "Not allowed: files over 200,000 characters.";
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      return `Wrote ${rel} (${content.length} characters).`;
    },
    runEnid(args) {
      if (!Array.isArray(args) || args.length === 0 || args.length > 30 || args.some((a) => typeof a !== "string" || a.length > 500))
        return 'Pass args as a list of strings, e.g. ["history"] or ["push", "graph", "--intent", "..."].';
      if (DENIED_COMMANDS.has(args[0] as string))
        return `enid ${args[0]} is already done for you in this task; the site is running and the CLI is configured.`;
      const r = spawnSync(process.execPath, [join(pkgs, "cli/bin/enid.mjs"), ...args], {
        cwd: sb.root,
        encoding: "utf8",
        timeout: 120_000,
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ENID_URL: sb.base, ENID_TOKEN: sb.token },
      });
      return clip(`exit code ${r.status}\n${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}`);
    },
    async httpGet(path) {
      if (!path.startsWith("/")) return "Pass a path on the site, starting with /.";
      const res = await fetch(sb.base + path, { redirect: "manual" });
      return clip(`HTTP ${res.status}\n${await res.text()}`);
    },
  };
}

/* ---------------- grading ---------------- */

export interface Grade {
  pass: boolean;
  checks: { name: string; ok: boolean; detail?: string }[];
}

const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");

/** What a visitor sees, and what the version history says. */
export async function grade(sb: Sandbox): Promise<Grade> {
  const checks: Grade["checks"] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, ...(detail ? { detail } : {}) });
  const home = await fetch(`${sb.base}/`);
  const homeHtml = await home.text();
  const headline = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(homeHtml)?.[1];
  const shown = headline === undefined ? undefined : text(headline).trim();
  add("the home page's headline is the new one", shown === TASK.headline, shown);
  const team = await fetch(`${sb.base}/team`);
  const teamHtml = await team.text();
  add("/team is live", team.status === 200, `HTTP ${team.status}`);
  // The site's title template adds " | <site name>" to every page's title.
  add("/team's title is right", new RegExp(`<title>${TASK.teamTitle}( \\| [^<]+)?</title>`).test(teamHtml));
  add("/team has the heading", new RegExp(`<h[1-3][^>]*>\\s*${TASK.teamTitle}\\s*</h[1-3]>`, "i").test(teamHtml));
  add("/team has the paragraph", text(teamHtml).includes(TASK.teamText));
  const history = spawnSync(process.execPath, [join(pkgs, "cli/bin/enid.mjs"), "history", "--json"], {
    cwd: sb.root,
    encoding: "utf8",
    env: { ...process.env, ENID_URL: sb.base, ENID_TOKEN: sb.token },
  });
  let published = 0;
  try {
    published = (JSON.parse(history.stdout) as { intent: string | null }[]).filter(
      (v) => v.intent && v.intent !== "Welcome page" && v.intent !== "The site's first content",
    ).length;
  } catch {
    /* counted as none */
  }
  add("the changes went through change sets", published >= 1, `${published} versions from change sets`);
  return { pass: checks.every((c) => c.ok), checks };
}
