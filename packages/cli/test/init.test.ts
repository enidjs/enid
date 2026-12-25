/**
 * enid init on an existing Next.js app (BUILD_PLAN M2-2; acceptance A2.3: the app's own tests
 * pass unchanged after init).
 * Run: tsx test/init.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { init, InitError, NEXT_DEVTOOLS_MCP } from "../src/init";
import { main } from "../src/main";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const here = fileURLToPath(new URL(".", import.meta.url));
const roots: string[] = [];

/** An existing app: its own pages, config, a library, and its own tests. */
async function existingApp(extra: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(here, "tmp-app-init-"));
  roots.push(root);
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify(
      {
        name: "their-app",
        private: true,
        scripts: { dev: "next dev", test: "node --test" },
        dependencies: { next: "16.4.5", react: "19.3.1" },
      },
      null,
      2,
    )}\n`,
    "next.config.mjs": "/** their config */\nconst nextConfig = { poweredByHeader: false };\n\nexport default nextConfig;\n",
    "app/layout.tsx": "export default function Layout({ children }) { return <html><body>{children}</body></html>; }\n",
    "app/page.tsx": "export default function Home() { return <h1>Their home</h1>; }\n",
    "app/about/page.tsx": "export default function About() { return <p>About</p>; }\n",
    "lib/sum.mjs": "export const sum = (a, b) => a + b;\n",
    "test/sum.test.mjs":
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../lib/sum.mjs";\ntest("sum", () => assert.equal(sum(2, 3), 5));\ntest("sum again", () => assert.equal(sum(-1, 1), 0));\n',
    ".gitignore": "node_modules\n.next\n",
    ...extra,
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), content);
  }
  return root;
}

async function hashes(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else
        out.set(
          relative(root, p),
          createHash("sha256")
            .update(await readFile(p))
            .digest("hex"),
        );
    }
  };
  await walk(root);
  return out;
}

const theirTests = (root: string) => {
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], { cwd: root, encoding: "utf8" });
  return { code: r.status, pass: /# pass (\d+)/.exec(r.stdout)?.[1], fail: /# fail (\d+)/.exec(r.stdout)?.[1] };
};
const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

try {
  await test("A2.3: the app's own tests pass unchanged after init, and none of its files changed but the three init edits", async () => {
    const root = await existingApp();
    const before = theirTests(root);
    assert.deepEqual(before, { code: 0, pass: "2", fail: "0" });
    const original = await hashes(root);

    const report = await init(root);
    assert.deepEqual(theirTests(root), before, "the same tests, the same result");
    const after = await hashes(root);
    const edited = [...original.keys()].filter((f) => after.get(f) !== original.get(f)).sort();
    assert.deepEqual(edited, [".gitignore", "next.config.mjs", "package.json"]);
    assert.deepEqual(report.changed.sort(), [".gitignore", "next.config.mjs", "package.json"]);
    assert.deepEqual(report.created.sort(), [
      ".claude/skills/change-an-enid-site/SKILL.md",
      ".mcp.json",
      "AGENTS.md",
      "actions/",
      "agents/",
      "app/%5Fenid/[...path]/route.ts",
      "app/.well-known/oauth-protected-resource/[...path]/route.ts",
      "app/[...slug]/page.tsx",
      "app/error.tsx",
      "app/global-error.tsx",
      "app/not-found.tsx",
      "app/robots.ts",
      "app/sitemap.ts",
      "components/",
      "enid.gen.ts",
      "enid/site.ts",
    ]);
    assert.ok(!(await exists(join(root, "app/[[...slug]]"))), "the app's own home page keeps /: Enid's pages take the other paths");
    assert.equal(
      await readFile(join(root, "app/sitemap.ts"), "utf8"),
      'import { enid } from "../enid/site";\n\nexport default enid.sitemap;\n',
    );
    assert.ok(
      report.skipped.some((s) => s.file === "proxy.ts" && /Content-Security-Policy/.test(s.why)),
      "no proxy unless asked for",
    );
  });

  await test("the dev script: next dev becomes enid dev (options kept); the app's own script is left, with how to turn on development mode", async () => {
    const devScript = async (dev: string) => {
      const root = await existingApp({
        "package.json": `${JSON.stringify({ name: "their-app", private: true, scripts: { dev }, dependencies: { next: "16.4.5", react: "19.3.1" } }, null, 2)}\n`,
      });
      const report = await init(root, { enidVersion: "^0.1.0" });
      const again = await init(root, { enidVersion: "^0.1.0" });
      const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
      return { script: pkg.scripts.dev as string, report, again };
    };
    assert.equal((await devScript("next dev --turbopack -p 4000")).script, "enid dev -- --turbopack -p 4000");
    const plain = await devScript("next dev");
    assert.equal(plain.script, "enid dev");
    assert.ok(!plain.again.changed.includes("package.json"), "running it again changes nothing");
    const own = await devScript("node server.mjs");
    assert.equal(own.script, "node server.mjs");
    assert.ok(
      own.report.skipped.some((s) => s.file === "package.json" && /ENID_DEV=1/.test(s.why)),
      "the report says how to turn on development mode",
    );
  });

  await test("init edits only what it says: dependencies, the predev and prebuild hooks and a plain next dev script, the config export, and .gitignore", async () => {
    const root = await existingApp();
    await init(root, { enidVersion: "^0.1.0" });
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    // A plain `next dev` becomes `enid dev`, which sets ENID_DEV=1: development mode is explicit.
    assert.deepEqual(pkg.scripts, { dev: "enid dev", test: "node --test", predev: "enid generate", prebuild: "enid generate" });
    assert.deepEqual(Object.keys(pkg.dependencies), ["next", "react", "@enidjs/core", "@enidjs/react", "@enidjs/server", "@enidjs/next"]);
    assert.equal(pkg.devDependencies["@enidjs/cli"], "^0.1.0");
    assert.equal(
      await readFile(join(root, "next.config.mjs"), "utf8"),
      'import { withEnid } from "@enidjs/next/config";\n/** their config */\nconst nextConfig = { poweredByHeader: false };\n\nexport default withEnid(nextConfig);\n',
    );
    assert.equal(await readFile(join(root, ".gitignore"), "utf8"), "node_modules\n.next\n# Enid's local dev store\n.enid/\n");
    assert.match(await readFile(join(root, "enid/site.ts"), "utf8"), /import \{ conventions \} from "\.\.\/enid\.gen";/);
    assert.match(await readFile(join(root, "app/[...slug]/page.tsx"), "utf8"), /from "\.\.\/\.\.\/enid\/site"/);
    assert.match(await readFile(join(root, "app/%5Fenid/[...path]/route.ts"), "utf8"), /export const POST = enid\.POST;/);
  });

  await test("an app with its own sitemap or robots keeps it; Enid's is not added", async () => {
    const root = await existingApp({ "app/sitemap.xml": "<urlset/>\n" });
    const report = await init(root);
    assert.ok(!report.created.includes("app/sitemap.ts"));
    assert.ok(report.created.includes("app/robots.ts"));
    assert.match(report.skipped.find((s) => s.file === "app/sitemap.xml")?.why ?? "", /its own sitemap/);
    assert.equal(await readFile(join(root, "app/sitemap.xml"), "utf8"), "<urlset/>\n");
  });

  await test("error and not-found screens in the site's design, and next-devtools-mcp pinned for coding agents", async () => {
    const root = await existingApp();
    await init(root);
    assert.equal(
      await readFile(join(root, "app/error.tsx"), "utf8"),
      '"use client";\nexport { EnidError as default } from "@enidjs/next/errors";\n',
    );
    assert.equal(
      await readFile(join(root, "app/global-error.tsx"), "utf8"),
      '"use client";\nexport { EnidGlobalError as default } from "@enidjs/next/errors";\n',
    );
    assert.equal(
      await readFile(join(root, "app/not-found.tsx"), "utf8"),
      'import { enid } from "../enid/site";\n\nexport default enid.NotFound;\n',
    );
    const mcp = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"));
    assert.deepEqual(mcp, {
      mcpServers: {
        enid: { type: "http", url: "http://localhost:3000/_enid/mcp" },
        "next-devtools": { command: "npx", args: ["-y", `next-devtools-mcp@${NEXT_DEVTOOLS_MCP}`] },
      },
    });
    assert.doesNotMatch(JSON.stringify(mcp), /token|authorization|bearer|headers/i, "it signs in: nothing to copy, nothing to leak");
    assert.match(NEXT_DEVTOOLS_MCP, /^\d+\.\d+\.\d+$/, "an exact version, never a range or @latest");
  });

  await test("an app with its own error, global-error, not-found, or .mcp.json keeps it", async () => {
    const root = await existingApp({ "app/error.jsx": "// theirs\n", "app/not-found.tsx": "// theirs\n", ".mcp.json": "{}\n" });
    const report = await init(root);
    assert.ok(!report.created.includes("app/error.tsx") && !report.created.includes(".mcp.json"));
    assert.ok(report.created.includes("app/global-error.tsx"));
    assert.match(report.skipped.find((s) => s.file === "app/error.jsx")?.why ?? "", /its own error page/);
    assert.equal(await readFile(join(root, "app/not-found.tsx"), "utf8"), "// theirs\n");
    assert.equal(await readFile(join(root, ".mcp.json"), "utf8"), "{}\n");
    assert.match(report.skipped.find((s) => s.file === ".mcp.json")?.why ?? "", /"enid": \{"type":"http"/, "and is told what to add");
  });

  await test("running init again changes nothing; existing files are never overwritten", async () => {
    const root = await existingApp();
    await init(root);
    await writeFile(join(root, "enid/site.ts"), "// mine now\n");
    const snapshot = await hashes(root);
    const again = await init(root);
    assert.deepEqual([again.created, again.changed], [[], []]);
    assert.deepEqual(await hashes(root), snapshot);
    assert.ok(again.skipped.some((s) => s.file === "enid/site.ts" && /already exists/.test(s.why)));
    assert.ok(again.skipped.some((s) => s.file === "next.config.mjs" && /already uses withEnid/.test(s.why)));
  });

  await test("init refuses what it cannot handle safely, and says what to do", async () => {
    const notNext = await existingApp({ "package.json": '{ "name": "x", "dependencies": {} }\n' });
    await assert.rejects(init(notNext), (e: Error) => e instanceof InitError && /not a Next\.js app.*create-enid-app/.test(e.message));
    const pages = await existingApp();
    await rm(join(pages, "app"), { recursive: true });
    await assert.rejects(init(pages), (e: Error) => e instanceof InitError && /App Router/.test(e.message));

    const odd = await existingApp({
      "next.config.mjs": "export default { poweredByHeader: false };\n",
      "app/[...all]/page.tsx": "export default function All() { return null; }\n",
      "middleware.ts": "export function middleware() {}\n",
    });
    const r = await init(odd, { withProxy: true });
    assert.equal(await readFile(join(odd, "next.config.mjs"), "utf8"), "export default { poweredByHeader: false };\n", "left alone");
    assert.ok(r.skipped.some((s) => s.file === "next.config.mjs" && /Wrap it yourself/.test(s.why)));
    assert.ok(r.skipped.some((s) => s.file === "app/[...all]" && /already has a catch-all/.test(s.why)));
    assert.ok(r.skipped.some((s) => s.file === "middleware.ts" && /call enidProxy from it/.test(s.why)));
    assert.ok(!(await exists(join(odd, "proxy.ts"))));
  });

  await test("with --with-proxy and no proxy yet, init adds one; src/app layouts work too", async () => {
    const root = await existingApp();
    await rm(join(root, "app"), { recursive: true });
    await mkdir(join(root, "src", "app"), { recursive: true });
    await writeFile(join(root, "src/app/layout.tsx"), "export default function L({ children }) { return children; }\n");
    const out: string[] = [];
    const code = await main(["init", "--with-proxy"], { env: {}, cwd: root, out: (l) => out.push(l), err: () => undefined });
    assert.equal(code, 0);
    assert.match(out.join("\n"), /created {2}src\/proxy\.ts/);
    assert.match(await readFile(join(root, "src/app/[[...slug]]/page.tsx"), "utf8"), /from "\.\.\/\.\.\/\.\.\/enid\/site"/);
    assert.match(out.join("\n"), /enid token --dev-user owner/);
  });
} finally {
  for (const r of roots) await rm(r, { recursive: true, force: true });
}

console.log(`\n${passed} tests passed`);
