/**
 * enid init (BUILD_PLAN M2-2; SPEC §13): adds Enid to an existing Next.js App Router app.
 *
 * It adds files and never overwrites one: an existing file is reported and left alone. It edits
 * only AGENTS.md (its own marked section), package.json (dependencies, the predev/prebuild scripts, and a
 * dev script that is plain `next dev`, which becomes `enid dev`: development mode is explicit), next.config (wrapping the
 * export in withEnid, when the export is a plain `export default name;` or
 * `module.exports = name;`), and .gitignore (.enid/). Everything else in the app is untouched,
 * so the app's own tests pass unchanged (acceptance A2.3). Running it again only fills gaps.
 *
 * Added:
 *   enid/site.ts                                    createEnidApp({ conventions })
 *   app/%5Fenid/[...path]/route.ts                  the /_enid handlers (API, preview, MCP)
 *   app/.well-known/oauth-protected-resource/...    MCP authorization metadata
 *   app/[[...slug]]/page.tsx                        Enid's pages (app/[...slug] when app/page.* exists)
 *   app/sitemap.ts, app/robots.ts                   the sitemap and robots.txt (unless the app has its own)
 *   app/error.tsx, app/global-error.tsx,            error and not-found screens in the site's design
 *   app/not-found.tsx                               (unless the app has its own)
 *   .mcp.json                                       the site's own tools and next-devtools-mcp, for coding
 *                                                   agents; no token in it (unless present)
 *   components/ actions/ agents/  and enid.gen.ts   the file conventions (enid generate)
 *   AGENTS.md                                       Enid's managed section for coding agents (only
 *                                                   between its markers; created if missing)
 *   .claude/skills/change-an-enid-site/SKILL.md     how an agent changes the site (unless the app's own)
 *   proxy.ts                                        only with --with-proxy: the CSP and per-session
 *                                                   token for every route, which can affect the
 *                                                   app's own inline scripts
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { SKILL_PATH, updateAgentsMd } from "./agents-md";
import { generate } from "./generate";

/** The version of Vercel's next-devtools-mcp that .mcp.json pins: exact, never @latest. */
export const NEXT_DEVTOOLS_MCP = "0.4.2";
/** The operator MCP endpoint of a site running on this machine, as `enid dev` starts it. */
export const SITE_MCP = "http://localhost:3000/_enid/mcp";

export class InitError extends Error {
  override name = "InitError";
}

export interface InitOptions {
  /** Version range for the @enidjs packages added to package.json. */
  enidVersion?: string;
  /** Also add proxy.ts (CSP, cross-site token) when the app has no proxy or middleware. */
  withProxy?: boolean;
}

export interface InitReport {
  created: string[];
  changed: string[];
  skipped: { file: string; why: string }[];
}

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );
const PACKAGES = ["@enidjs/core", "@enidjs/react", "@enidjs/server", "@enidjs/next"];
const PAGE = /^page\.(tsx|ts|jsx|js)$/;

/** A relative import specifier from one file to a module path (no extension). */
function importFrom(fromFile: string, target: string): string {
  const rel = relative(dirname(fromFile), target).split(sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

export async function init(root: string, options: InitOptions = {}): Promise<InitReport> {
  const report: InitReport = { created: [], changed: [], skipped: [] };
  const rel = (p: string) => relative(root, p).split(sep).join("/");

  /* ---------- is this a Next.js App Router app? ---------- */
  const pkgPath = join(root, "package.json");
  let pkgText: string;
  try {
    pkgText = await readFile(pkgPath, "utf8");
  } catch {
    throw new InitError(
      `There is no package.json in ${root}. Run enid init in your Next.js app's directory, or create one with npx create-enid-app.`,
    );
  }
  const pkg = JSON.parse(pkgText) as Record<string, Record<string, string> | undefined>;
  if (!pkg.dependencies?.next && !pkg.devDependencies?.next)
    throw new InitError("This is not a Next.js app: package.json does not depend on next. For a new app, run npx create-enid-app.");
  const appDir = (await exists(join(root, "app")))
    ? join(root, "app")
    : (await exists(join(root, "src", "app")))
      ? join(root, "src", "app")
      : null;
  if (!appDir) throw new InitError("Enid needs the App Router: there is no app/ or src/app/ directory.");

  const create = async (path: string, content: string) => {
    if (await exists(path)) {
      report.skipped.push({ file: rel(path), why: "already exists; left as it is" });
      return;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    report.created.push(rel(path));
  };

  /* ---------- enid/site.ts and the routes ---------- */
  const sitePath = join(root, "enid", "site.ts");
  await create(
    sitePath,
    `/**
 * Enid for this app (enid init). In development it uses the dev store (.enid/dev-store.json) and
 * development sign-in (owner, editor, viewer). For production, pass storage and auth.
 */
import { createEnidApp } from "@enidjs/next";
import { conventions } from "${importFrom(sitePath, join(root, "enid.gen"))}";

export const enid = createEnidApp({ conventions });
`,
  );
  const siteModule = join(root, "enid", "site");

  const handlers = join(appDir, "%5Fenid", "[...path]", "route.ts");
  await create(
    handlers,
    `import { enid } from "${importFrom(handlers, siteModule)}";

export const GET = enid.GET;
export const POST = enid.POST;
`,
  );
  const metadata = join(appDir, ".well-known", "oauth-protected-resource", "[...path]", "route.ts");
  await create(
    metadata,
    `import { enid } from "${importFrom(metadata, siteModule)}";

export const GET = enid.protectedResource;
`,
  );

  const entries = await readdir(appDir);
  // The sitemap and robots.txt (M3-7), unless the app already has its own, in any form.
  for (const [name, handler] of [
    ["sitemap", "sitemap"],
    ["robots", "robots"],
  ] as const) {
    const own = entries.find((e) => e.startsWith(`${name}.`));
    if (own) {
      report.skipped.push({ file: rel(join(appDir, own)), why: `the app has its own ${name}; Enid's (enid.${handler}) was not added` });
      continue;
    }
    const file = join(appDir, `${name}.ts`);
    await create(file, `import { enid } from "${importFrom(file, siteModule)}";\n\nexport default enid.${handler};\n`);
  }
  // Error and not-found screens in the site's own design (@enidjs/next/errors, enid.NotFound), unless
  // the app has its own. Error boundaries must be client components, hence "use client".
  for (const [name, body] of [
    ["error", `"use client";\nexport { EnidError as default } from "@enidjs/next/errors";\n`],
    ["global-error", `"use client";\nexport { EnidGlobalError as default } from "@enidjs/next/errors";\n`],
    ["not-found", null],
  ] as const) {
    const own = entries.find((e) => e.startsWith(`${name}.`));
    if (own) {
      report.skipped.push({ file: rel(join(appDir, own)), why: `the app has its own ${name} page; Enid's was not added` });
      continue;
    }
    const file = join(appDir, `${name}.tsx`);
    await create(file, body ?? `import { enid } from "${importFrom(file, siteModule)}";\n\nexport default enid.NotFound;\n`);
  }
  // Coding agents (Claude Code and others that read .mcp.json) get the dev server's own MCP: live
  // errors, routes, and compile checks (Next's /_next/mcp, through next-devtools-mcp, pinned).
  // The site's own tools need no token here: the agent sends its person to a page of the site to sign in.
  const mcp = {
    mcpServers: {
      enid: { type: "http", url: SITE_MCP },
      "next-devtools": { command: "npx", args: ["-y", `next-devtools-mcp@${NEXT_DEVTOOLS_MCP}`] },
    },
  };
  const mcpFile = join(root, ".mcp.json");
  const theirs = await readFile(mcpFile, "utf8").catch(() => null);
  if (theirs !== null && !theirs.includes("/_enid/mcp"))
    report.skipped.push({
      file: ".mcp.json",
      why: `the app has its own. To let a coding agent change the site, add this under mcpServers: "enid": ${JSON.stringify(mcp.mcpServers.enid)}`,
    });
  await create(mcpFile, `${JSON.stringify(mcp, null, 2)}\n`);
  const catchAll = entries.find((e) => /^\[\[?\.\.\./.test(e));
  if (catchAll) {
    report.skipped.push({
      file: rel(join(appDir, catchAll)),
      why: `the app already has a catch-all route, so Enid's pages were not added. Mount them under a segment instead, e.g. ${rel(join(appDir, "site", "[...slug]", "page.tsx"))} exporting enid.Page.`,
    });
  } else {
    const ownHome = entries.some((e) => PAGE.test(e));
    const page = join(appDir, ownHome ? "[...slug]" : "[[...slug]]", "page.tsx");
    await create(
      page,
      `import { enid } from "${importFrom(page, siteModule)}";

export default enid.Page;
export const generateMetadata = enid.generateMetadata;
`,
    );
  }

  /* ---------- proxy (opt-in for an existing app) ---------- */
  const base = appDir === join(root, "app") ? root : join(root, "src");
  const proxies = ["proxy.ts", "proxy.js", "middleware.ts", "middleware.js"];
  const existing = [];
  for (const f of proxies) if (await exists(join(base, f))) existing.push(f);
  if (!options.withProxy) {
    report.skipped.push({
      file: rel(join(base, "proxy.ts")),
      why: "not added: Enid's proxy sets a nonce Content-Security-Policy on every route, which can block the app's own inline scripts. Add it with enid init --with-proxy, or call enidProxy from your own proxy for Enid's routes.",
    });
  } else if (existing.length) {
    report.skipped.push({
      file: rel(join(base, existing[0] as string)),
      why: "the app already has a proxy or middleware; call enidProxy from it (see the Enid docs) instead of adding another.",
    });
  } else {
    await create(
      join(base, "proxy.ts"),
      `import { enidProxy } from "@enidjs/next";

export const proxy = enidProxy({ imageHosts: [] });
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
`,
    );
  }

  /* ---------- conventions ---------- */
  for (const dir of ["components", "actions", "agents"]) {
    const keep = join(root, dir, ".gitkeep");
    if (!(await exists(join(root, dir)))) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(keep, "");
      report.created.push(`${dir}/`);
    }
  }
  const gen = await generate(root);
  if (!gen.upToDate) report.created.push(rel(gen.path));

  /* ---------- AGENTS.md: the managed section for coding agents ---------- */
  const agents = await updateAgentsMd(root);
  if (!agents.upToDate) (agents.existed ? report.changed : report.created).push("AGENTS.md");
  if (!agents.skill.upToDate) (agents.skill.created ? report.created : report.changed).push(SKILL_PATH);

  /* ---------- package.json ---------- */
  const version = options.enidVersion ?? "^0.2.0";
  const indent = /^\{\n(\s+)"/.exec(pkgText)?.[1] ?? "  ";
  const next = JSON.parse(pkgText) as Record<string, unknown>;
  const deps = (next.dependencies ??= {}) as Record<string, string>;
  const devDeps = (next.devDependencies ??= {}) as Record<string, string>;
  const scripts = (next.scripts ??= {}) as Record<string, string>;
  for (const p of PACKAGES) if (!deps[p] && !devDeps[p]) deps[p] = version;
  if (!deps["@enidjs/cli"] && !devDeps["@enidjs/cli"]) devDeps["@enidjs/cli"] = version;
  for (const hook of ["predev", "prebuild"]) {
    const current = scripts[hook];
    if (!current) scripts[hook] = "enid generate";
    else if (!current.includes("enid generate")) scripts[hook] = `enid generate && ${current}`;
  }
  // Development mode is explicit (ENID_DEV=1, which enid dev sets): only then does the app fall
  // back to the dev store and development sign-in. A plain `next dev` becomes `enid dev`, its
  // options passed through; any other dev script is the app's own, and stays as it is.
  const dev = /^next dev(?:\s+(.*))?$/.exec(scripts.dev?.trim() ?? "");
  if (dev) scripts.dev = dev[1] ? `enid dev -- ${dev[1]}` : "enid dev";
  else if (scripts.dev && !scripts.dev.includes("enid dev"))
    report.skipped.push({
      file: "package.json",
      why: `the dev script ("${scripts.dev}") is the app's own, so it was left as it is. Enid's dev store and development sign-in run only in development mode: run enid dev, or set ENID_DEV=1 when you start it.`,
    });
  const pkgOut = `${JSON.stringify(next, null, indent)}\n`;
  if (pkgOut !== pkgText) {
    await writeFile(pkgPath, pkgOut);
    report.changed.push("package.json");
  }

  /* ---------- next.config ---------- */
  const configs = ["next.config.ts", "next.config.mjs", "next.config.js", "next.config.mts"];
  let configFile: string | undefined;
  for (const f of configs) if (await exists(join(root, f))) configFile = configFile ?? f;
  if (!configFile) {
    await create(
      join(root, "next.config.ts"),
      `import { withEnid } from "@enidjs/next/config";

export default withEnid({});
`,
    );
  } else {
    const path = join(root, configFile);
    const text = await readFile(path, "utf8");
    const esm = /^export default ([A-Za-z_$][\w$]*);?[ \t]*$/m;
    const cjs = /^module\.exports = ([A-Za-z_$][\w$]*);?[ \t]*$/m;
    if (text.includes("withEnid")) {
      report.skipped.push({ file: configFile, why: "already uses withEnid" });
    } else if (esm.test(text)) {
      await writeFile(path, `import { withEnid } from "@enidjs/next/config";\n${text.replace(esm, "export default withEnid($1);")}`);
      report.changed.push(configFile);
    } else if (cjs.test(text)) {
      await writeFile(path, `const { withEnid } = require("@enidjs/next/config");\n${text.replace(cjs, "module.exports = withEnid($1);")}`);
      report.changed.push(configFile);
    } else {
      report.skipped.push({
        file: configFile,
        why: 'not changed: its export is not a plain name. Wrap it yourself: import { withEnid } from "@enidjs/next/config" and export withEnid(yourConfig).',
      });
    }
  }

  /* ---------- .gitignore ---------- */
  const ignore = join(root, ".gitignore");
  const ignored = (await readFile(ignore, "utf8").catch(() => null)) ?? "";
  if (!ignored.split("\n").some((l) => l.trim() === ".enid/" || l.trim() === ".enid")) {
    await writeFile(ignore, `${ignored}${ignored && !ignored.endsWith("\n") ? "\n" : ""}# Enid's local dev store\n.enid/\n`);
    report.changed.push(".gitignore");
  }
  return report;
}
