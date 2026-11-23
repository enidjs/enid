/**
 * create-enid-app (BUILD_PLAN M2-2; SPEC §13): a new Next.js app with Enid in it.
 *
 *   npx create-enid-app my-site
 *
 * Writes a minimal App Router app (no page of its own, so Enid serves every path), then runs
 * enid init on it with the proxy (a new app has no inline scripts for the CSP to break). The
 * development setup needs nothing else: the dev store and development sign-in.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { init, InitError } from "@enidjs/cli/init";

export interface Io {
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CreateOptions {
  /** Version range for the @enidjs packages. */
  enidVersion?: string;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,213}$/;

/** Creates the app in dir (which must be new or empty). Returns the files written. */
export async function createApp(dir: string, options: CreateOptions = {}): Promise<string[]> {
  const name = basename(dir).toLowerCase();
  if (!NAME.test(name))
    throw new InitError(`"${basename(dir)}" is not a valid package name. Use lowercase letters, digits, dots, dashes, and underscores.`);
  const entries = await readdir(dir).catch(() => null);
  if (entries && entries.length) throw new InitError(`${dir} is not empty. Pick a new directory name.`);
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify(
      {
        name,
        version: "0.1.0",
        private: true,
        scripts: { dev: "enid dev", build: "next build", start: "next start" },
        dependencies: { next: "^16.4.5", react: "^19.3.1", "react-dom": "^19.3.1", zod: "^4.6.7" },
        devDependencies: { typescript: "^5.9.3", "@types/node": "^24.19.2", "@types/react": "^19.3.0", "@types/react-dom": "^19.3.0" },
      },
      null,
      2,
    )}\n`,
    "tsconfig.json": `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          lib: ["dom", "dom.iterable", "esnext"],
          allowJs: true,
          skipLibCheck: true,
          strict: true,
          noEmit: true,
          esModuleInterop: true,
          module: "esnext",
          moduleResolution: "bundler",
          resolveJsonModule: true,
          isolatedModules: true,
          jsx: "react-jsx",
          incremental: true,
          plugins: [{ name: "next" }],
        },
        include: ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
        exclude: ["node_modules"],
      },
      null,
      2,
    )}\n`,
    "next.config.ts": `import type { NextConfig } from "next";

const nextConfig: NextConfig = {};

export default nextConfig;
`,
    "app/layout.tsx": `import type { ReactNode } from "react";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    ".gitignore": "node_modules\n.next\nnext-env.d.ts\n*.tsbuildinfo\n",
    "README.md": `# ${name}

An Enid site. The pages are data, changed through typed, permissioned change sets.

\`\`\`bash
npm install
npm run dev                                       # http://localhost:3000
export ENID_TOKEN=$(npx enid token --dev-user owner)
npx enid pull graph                               # the site as files
# edit graph/page/home.json, then:
npx enid push graph --intent "My first change"    # prints the change set id
npx enid publish <change set id>
\`\`\`

Agents connect over MCP at http://localhost:3000/_enid/mcp with \`Authorization: Bearer $ENID_TOKEN\`.
Add components in components/, actions in actions/, and agents in agents/<name>/agent.ts.
`,
  };
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), content);
  }
  const report = await init(dir, { withProxy: true, ...(options.enidVersion ? { enidVersion: options.enidVersion } : {}) });
  return [...Object.keys(files), ...report.created].sort();
}

export async function main(argv: readonly string[], io: Io): Promise<number> {
  const args = argv.filter((a) => !a.startsWith("--"));
  const versionFlag = argv.find((a) => a.startsWith("--enid-version="));
  if (args.length !== 1 || argv.includes("--help")) {
    io.err("Usage: create-enid-app <directory> [--enid-version=<range>]");
    return argv.includes("--help") ? 0 : 2;
  }
  const dir = resolve(io.cwd, args[0] as string);
  try {
    const written = await createApp(dir, versionFlag ? { enidVersion: versionFlag.split("=")[1] as string } : {});
    io.out(`Created ${dir} (${written.length} files).\n`);
    io.out(`Next:\n  cd ${args[0]}\n  npm install\n  npm run dev\n  export ENID_TOKEN=$(npx enid token --dev-user owner)`);
    return 0;
  } catch (e) {
    if (e instanceof InitError) {
      io.err(e.message);
      return 2;
    }
    throw e;
  }
}
