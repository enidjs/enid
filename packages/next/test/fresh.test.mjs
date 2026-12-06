/**
 * From nothing to an agent-authored change, live (BUILD_PLAN M2-2; a rehearsal of A2.1):
 * create-enid-app writes a new app, `next dev` runs it on the dev store with development sign-in,
 * `enid token --dev-user owner` mints a token, and an agent proposes and publishes a change over
 * MCP. The workspace packages stand in for an npm install (linked into the app's node_modules).
 * Run: node test/fresh.test.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { fetch, setTimeout } = globalThis;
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
    "proxy.ts",
    "enid.gen.ts",
  ]) {
    assert.ok(existsSync(join(app, f)), `create-enid-app wrote ${f}`);
  }
  assert.match(readFileSync(join(app, "next.config.ts"), "utf8"), /export default withEnid\(nextConfig\);/);
  ok("create-enid-app writes a Next.js app with Enid wired in: routes, page, proxy, conventions, config");

  // Stand-in for npm install: link the framework and the workspace's own next and react.
  const link = (name, target) => {
    mkdirSync(join(app, "node_modules", name, ".."), { recursive: true });
    symlinkSync(realpathSync(target), join(app, "node_modules", name), "dir");
  };
  for (const p of ["core", "react", "server", "next", "cli"]) link(`@enidjs/${p}`, join(pkgs, p));
  for (const p of ["next", "react", "react-dom", "zod"]) link(p, join(pkgs, "next/node_modules", p));

  /* ---------- next dev: dev store, development sign-in ---------- */
  // ENID_DEV=1 as enid dev (npm run dev) sets it: development mode is explicit.
  const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ENID_RESOURCE: base, ENID_DEV: "1" };
  delete env.NODE_ENV;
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
  // The first request can come while next dev compiles and the app seeds its welcome page; allow a
  // few seconds, then fail with what the dev store holds.
  let home = await fetch(`${base}/`);
  for (let i = 0; i < 20 && home.status !== 200; i++) {
    await sleep(300);
    home = await fetch(`${base}/`);
  }
  if (home.status !== 200) {
    // Say what the dev store holds, so a failure here shows whether the welcome page was seeded.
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
  assert.match(await home.text(), /Welcome to your Enid site/);
  ok("next dev serves the welcome page from the dev store; no database, no sign-in setup");

  /* ---------- a token for the agent ---------- */
  const cli = (...args) =>
    spawnSync(process.execPath, [join(pkgs, "cli/bin/enid.mjs"), ...args], {
      cwd: app,
      encoding: "utf8",
      env: { ...process.env, ENID_URL: base },
    });
  const minted = cli("token", "--dev-user", "owner");
  assert.equal(minted.status, 0, minted.stderr);
  const token = minted.stdout.trim();
  assert.match(token, /^enid_[A-Za-z0-9_-]{43}$/);
  assert.match(minted.stderr, /Token for owner/);
  assert.notEqual(cli("token", "--dev-user", "owner", "--url", "https://example.com").status, 0, "dev tokens only on this machine");
  ok("enid token --dev-user owner mints an operator token on the local dev site");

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
  const proposed = await call("enid.propose", {
    intent: "A headline written by an agent",
    ops: [{ op: "setProp", nodeId: "home", instanceId: "headline", prop: "text", value: "Written by an agent" }],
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
