/**
 * From nothing to an agent-authored change, live (BUILD_PLAN M2-2; a rehearsal of A2.1):
 * create-enid-app writes a new app (the website starter, its default), `next dev` runs it on the
 * dev store with development sign-in, the built-in agents are listed and ready with no setup and
 * no model key, the SEO scan finds nothing, `enid token --dev-user owner` mints a token, and an
 * agent proposes and publishes a change over MCP. The workspace packages stand in for an npm install (linked into the app's node_modules).
 * Run: node test/fresh.test.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { fetch, performance, setTimeout } = globalThis;
const here = fileURLToPath(new URL(".", import.meta.url));
const pkgs = fileURLToPath(new URL("../../", import.meta.url));
const port = 40000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${port}`;
let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Takes the lock of the dev store's file and exits at once, still holding it. */
const LEAVE_LOCK = `
  import { register } from "tsx/esm/api";
  register();
  const [source, file] = process.argv.slice(-2);
  const { snapshotFile } = await import(source);
  await snapshotFile(file).exclusive(async () => process.exit(0));
`;

const app = mkdtempSync(join(here, "tmp-fresh-"));
let server;
let log = "";
try {
  /* ---------- create-enid-app ---------- */
  const created = spawnSync(process.execPath, [join(pkgs, "create-enid-app/bin/create-enid-app.mjs"), app], { encoding: "utf8" });
  assert.equal(created.status, 0, created.stderr);
  for (const f of [
    "package.json",
    "app/layout.tsx",
    "app/[[...slug]]/page.tsx",
    "app/%5Fenid/[...path]/route.ts",
    "enid/site.ts",
    "enid/seed.ts",
    "enid/agents.ts",
    "enid/starter.json",
    "proxy.ts",
    "enid.gen.ts",
    ".mcp.json",
    ".claude/skills/change-an-enid-site/SKILL.md",
  ]) {
    assert.ok(existsSync(join(app, f)), `create-enid-app wrote ${f}`);
  }
  assert.match(readFileSync(join(app, "next.config.ts"), "utf8"), /export default withEnid\(nextConfig\);/);
  ok(
    "create-enid-app writes a Next.js app with Enid wired in: routes, page, proxy, conventions, config, the website starter and its agents",
  );

  // Stand-in for npm install: link the framework and the workspace's own next and react.
  const link = (name, target) => {
    mkdirSync(join(app, "node_modules", name, ".."), { recursive: true });
    symlinkSync(realpathSync(target), join(app, "node_modules", name), "dir");
  };
  for (const p of ["core", "react", "server", "next", "cli", "postgres"]) link(`@enidjs/${p}`, join(pkgs, p));
  for (const p of ["next", "react", "react-dom", "zod"]) link(p, join(pkgs, "next/node_modules", p));

  /* ---------- next dev: dev store, development sign-in ---------- */
  // ENID_DEV=1 as enid dev (npm run dev) sets it: development mode is explicit.
  // No model key: the built-in agents must still be ready, with their deterministic checks.
  const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ENID_RESOURCE: base, ENID_DEV: "1" };
  delete env.NODE_ENV;
  delete env.ENID_ANTHROPIC_API_KEY;
  server = spawn(join(pkgs, "next/node_modules/.bin/next"), ["dev", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: app,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/_enid/health`)).ok) break;
    } catch {
      /* compiling */
    }
    if (i > 300) throw new Error(`next dev did not come up:\n${log}`);
    await sleep(300);
  }
  // The first request can come while next dev compiles and the app seeds the starter; allow a
  // few seconds, then fail with what the dev store holds.
  let home = await fetch(`${base}/`);
  for (let i = 0; i < 20 && home.status !== 200; i++) {
    await sleep(300);
    home = await fetch(`${base}/`);
  }
  if (home.status !== 200) {
    // Say what the dev store holds, so a failure here shows whether the starter was seeded.
    let store = "(no .enid/dev-store.json)";
    try {
      const s = JSON.parse(readFileSync(join(app, ".enid/dev-store.json"), "utf8"));
      store = JSON.stringify({
        versions: s.versions?.length,
        envs: s.envs,
        changeSets: (s.sets ?? []).map(([, c]) => ({ intent: c.intent, status: c.status, findings: c.findings })),
      });
    } catch (e) {
      store = `(unreadable: ${e.message})`;
    }
    assert.fail(`GET / answered ${home.status}. Dev store: ${store}\n${log.slice(-2000)}`);
  }
  const homeHtml = await home.text();
  assert.match(homeHtml, /Good work, explained plainly/);
  assert.match(homeHtml, /\/_enid\/theme\.css/, "the site's own theme, not Enid's brand");
  for (const path of ["/services", "/about", "/contact"]) assert.equal((await fetch(`${base}${path}`)).status, 200, path);
  ok("next dev serves the website starter from the dev store; no database, no sign-in setup");

  /* ---------- it stays fast, whatever next dev's workers do ---------- */
  // A process of next dev that stopped while it held the dev store's lock: nobody waits for it.
  const lock = join(app, ".enid/dev-store.json.lock");
  const stopped = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", LEAVE_LOCK, join(here, "../src/dev-file.ts"), join(app, ".enid/dev-store.json")],
    { cwd: here, encoding: "utf8" },
  );
  assert.ok(existsSync(lock), `the stopped process left its lock: ${stopped.stderr}`);
  const loads = [];
  for (let i = 0; i < 20; i++) {
    const from = performance.now();
    assert.equal((await fetch(`${base}/`)).status, 200);
    loads.push(Math.round(performance.now() - from));
  }
  assert.ok(Math.max(...loads) < 2000, `a page load took over 2 s: ${loads.join(", ")} ms`);
  ok(`20 page loads, the slowest ${Math.max(...loads)} ms, though a process stopped with the dev store's lock`);

  /* ---------- a token for the agent ---------- */
  const cli = (args, extra = {}) =>
    spawnSync(process.execPath, [join(pkgs, "cli/bin/enid.mjs"), ...args], {
      cwd: app,
      encoding: "utf8",
      env: { ...process.env, ENID_URL: base, ...extra },
    });
  const minted = cli(["token", "--dev-user", "owner"]);
  assert.equal(minted.status, 0, minted.stderr);
  const token = minted.stdout.trim();
  assert.match(token, /^enid_[A-Za-z0-9_-]{43}$/);
  assert.match(minted.stderr, /Token for owner/);
  assert.notEqual(cli(["token", "--dev-user", "owner", "--url", "https://example.com"]).status, 0, "dev tokens only on this machine");
  ok("enid token --dev-user owner mints an operator token on the local dev site");

  /* ---------- the built-in agents: installed and ready, no setup, no model ---------- */
  const listed = cli(["agents"], { ENID_TOKEN: token });
  assert.equal(listed.status, 0, listed.stderr);
  for (const line of [
    /enid\.seo-manager@1\.0\.0\s+checks_only\s+L1/,
    /enid\.api-maintenance@1\.0\.0\s+checks_only\s+L1/,
    /enid\.site-manager@1\.0\.0\s+needs_model\s+L1/,
    /Always on, with no model:/,
  ]) {
    assert.match(listed.stdout, line);
  }
  ok("enid agents lists the built-in agents at L1, ready without a model key");

  // The SEO scan and the API Monitor: deterministic, zero tokens, no setup. A token with the scopes
  // they need runs them now (they also run on their own schedule).
  const checker = cli(["token", "--dev-user", "owner", "--scope", "graph.read", "--scope", "analytics.read", "--scope", "data.write"]);
  assert.equal(checker.status, 0, checker.stderr);
  const ran = cli(["monitor", "run"], { ENID_TOKEN: checker.stdout.trim() });
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
  assert.match(ran.stdout, /seo at \S+: [1-9]\d* passed, 0 failed/);
  ok("the SEO scan runs on the fresh site with no setup and finds nothing to fix");

  /* ---------- the agent: propose and publish over MCP ---------- */
  const call = async (name, args) => {
    const res = await fetch(`${base}/_enid/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
          name,
          arguments: args,
        },
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body.result;
  };
  // An agent that knows only the endpoint finds the page, its instances, and what it may use.
  const read = async (name, args = {}) => {
    const r = await call(name, args);
    assert.notEqual(r.isError, true, JSON.stringify(r));
    return r.structuredContent;
  };
  const front = (await read("enid.pages")).pages.find((p) => p.paths.includes("/"));
  const { node } = await read("enid.read_node", { id: front.id });
  const heading = (await read("enid.components", { component: "text@1" })).props.properties;
  assert.ok(heading.text, "the component's own schema");
  const added = await read("enid.propose", {
    intent: "A section added by an agent that had never seen the page",
    ops: [
      {
        op: "addInstance",
        nodeId: node.id,
        parentId: null,
        slot: "main",
        index: node.data.slots.main.length,
        instance: { id: "agent-section", component: "text@1", props: { text: "A section nobody described to it" } },
      },
    ],
  });
  assert.ok((await read("enid.waiting_changes", { status: "approved" })).changes.some((c) => c.id === added.id));
  await read("enid.publish", { changeSet: added.id });
  assert.match(await (await fetch(`${base}/`)).text(), /A section nobody described to it/);
  ok("with only the endpoint, an agent reads the site and adds a section to a page it had never seen (R1-1)");

  const proposed = await call("enid.propose", {
    intent: "A headline written by an agent",
    ops: [{ op: "setProp", nodeId: "home", instanceId: "home-headline", prop: "text", value: "Written by an agent" }],
  });
  assert.equal(proposed.isError, undefined, JSON.stringify(proposed));
  assert.equal(proposed.structuredContent.status, "approved");
  const published = await call("enid.publish", { changeSet: proposed.structuredContent.id });
  assert.equal(published.structuredContent.status, "published", JSON.stringify(published));
  assert.match(await (await fetch(`${base}/`)).text(), /Written by an agent/);
  await sleep(200);
  assert.match(readFileSync(join(app, ".enid/dev-store.json"), "utf8"), /A headline written by an agent/, "the dev store saved it");
  ok("an agent proposes and publishes a change over MCP, and it is live (A2.1 rehearsal)");
} finally {
  // Wait for next dev (and its workers) to exit before removing the app: a server still writing
  // .next/ makes the removal fail with ENOTEMPTY. Retry the removal for stragglers.
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    await Promise.race([exited, sleep(5000)]);
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
  }
  rmSync(app, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\n${passed} checks passed`);
