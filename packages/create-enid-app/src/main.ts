/**
 * create-enid-app (BUILD_PLAN M2-2; SPEC §13): a new Next.js app with Enid in it.
 *
 *   npx create-enid-app my-site
 *
 * The website starter, the default (website.ts): a designed home, services, about, and contact
 * page styled by the theme tokens, a contact form, and Enid's built-in agents installed at L1,
 * as the first content; a production setup for docker compose up with PostgreSQL.
 *
 *   npx create-enid-app my-place --template restaurant
 *   npx create-enid-app my-salon --template salon
 *   npx create-enid-app my-firm --template trades
 *
 * The starters for a kind of business (starters.ts): each its own design, pages, pictures, and a
 * form that takes bookings or quote requests, on the website template's setup.
 *
 *   npx create-enid-app my-site --template marketing
 *
 * The marketing starter instead (marketing.ts): its pages, components, and forms as the first
 * content, and the same production setup (M3-14).
 *
 *   npx create-enid-app my-site --template blank
 *
 * The blank starter (blank.ts): one page with a heading and a short text, and the theme, as the
 * first content, with the same production setup.
 *
 *   npx create-enid-app my-app --template app
 *
 * The app starter (app.ts): a todo app as graph data, a collection visitors keep their own records
 * in, with pages to list, open, add, edit, and archive them, and visitor sign-up with Enid Auth.
 *
 *   npx create-enid-app my-site --template minimal
 *
 * Only the framework: a minimal App Router app (no page of its own, so Enid serves every path)
 * with the welcome page, for development; no production setup and no agents installed.
 *
 * Every template runs enid init on the app with the proxy (a new app has no inline scripts for the
 * CSP to break). The development setup needs nothing else: the dev store and development sign-in.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { init, InitError } from "@enidjs/cli/init";
import { APP_README, appFiles } from "./app";
import { BLANK_README, blankFiles } from "./blank";
import { MARKETING_README, marketingFiles } from "./marketing";
import { STARTER_IDS, starterFiles, starterOf, starterReadme } from "./starters";
import { WEBSITE_README, websiteFiles } from "./website";

export interface Io {
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CreateOptions {
  /** Version range for the @enidjs packages. */
  enidVersion?: string;
  /** The starter to begin from. Default: website. */
  template?: Template;
}

export const TEMPLATES = ["website", ...STARTER_IDS, "marketing", "blank", "app", "minimal"] as const;
/** What create-enid-app writes when no template is named. */
export const DEFAULT_TEMPLATE: Template = "website";
export type Template = (typeof TEMPLATES)[number];

const NAME = /^[a-z0-9][a-z0-9._-]{0,213}$/;

/** Creates the app in dir (which must be new or empty). Returns the files written. */
export async function createApp(dir: string, options: CreateOptions = {}): Promise<string[]> {
  const name = basename(dir).toLowerCase();
  if (!NAME.test(name))
    throw new InitError(`"${basename(dir)}" is not a valid package name. Use lowercase letters, digits, dots, dashes, and underscores.`);
  const entries = await readdir(dir).catch(() => null);
  if (entries && entries.length) throw new InitError(`${dir} is not empty. Pick a new directory name.`);
  const template = options.template ?? DEFAULT_TEMPLATE;
  const website = template === "website";
  /** A starter for a kind of business (starters.ts), or undefined. */
  const starter = starterOf(template);
  const marketing = template === "marketing";
  const blank = template === "blank";
  const app = template === "app";
  /** Every template but minimal runs in production with docker compose up and PostgreSQL. */
  const production = template !== "minimal";
  const version = options.enidVersion ?? "^0.5.0";
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify(
      {
        name,
        version: "0.1.0",
        private: true,
        scripts: { dev: "enid dev", build: "next build", start: "next start", ...(production ? { setup: "enid-postgres setup" } : {}) },
        dependencies: {
          next: "^16.4.5",
          react: "^19.3.1",
          "react-dom": "^19.3.1",
          zod: "^4.6.7",
          ...(production ? { "@enidjs/postgres": version } : {}),
          ...(marketing ? { "@enidjs/starter-marketing": version } : {}),
          ...(blank ? { "@enidjs/starter-blank": version } : {}),
        },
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
    // Development's visitor accounts (email addresses, session hashes) stay out of git.
    ".gitignore": `node_modules\n.next\nnext-env.d.ts\n*.tsbuildinfo\n.enid/*.identity.*.json\n${production ? ".env\n" : ""}`,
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

## Put it online on Nidlo

\`\`\`bash
npx enid login                                    # approve the code it prints in your Nidlo dashboard
npx enid deploy graph --site <name> --prod        # sends graph/ (from enid pull) and publishes it
npx enid history --site <name>                    # every published version
npx enid rollback <version> --site <name>         # put an earlier version back live
\`\`\`

The first deploy to a new name starts the site, after checkout. Nidlo runs sites built from pages and data with
the built-in components: a project with code in components/, actions/, or agents/ is refused there; host that one yourself
(it is a Next.js app).
${starter ? starterReadme(starter) : website ? WEBSITE_README : marketing ? MARKETING_README : blank ? BLANK_README : app ? APP_README : ""}`,
    // The template's own enid/site.ts and proxy.ts are written first, so enid init leaves them as they are.
    ...(website ? websiteFiles(name) : {}),
    ...(starter ? starterFiles(name, starter) : {}),
    ...(marketing ? marketingFiles(name) : {}),
    ...(blank ? blankFiles(name) : {}),
    ...(app ? appFiles(name) : {}),
  };
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), content);
  }
  const report = await init(dir, { withProxy: true, enidVersion: version });
  return [...new Set([...Object.keys(files), ...report.created])].sort();
}

const USAGE = `Usage: create-enid-app <directory> [--template ${TEMPLATES.join("|")}] [--enid-version=<range>]
Default template: ${DEFAULT_TEMPLATE}, a designed site with Enid's built-in agents installed.`;

export async function main(argv: readonly string[], io: Io): Promise<number> {
  const args: string[] = [];
  let template: string | undefined;
  let enidVersion: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--help") {
      io.err(USAGE);
      return 0;
    } else if (a === "--template") template = argv[++i] ?? "";
    else if (a.startsWith("--template=")) template = a.slice("--template=".length);
    else if (a.startsWith("--enid-version=")) enidVersion = a.slice("--enid-version=".length);
    else if (a.startsWith("--")) {
      io.err(`Unknown option ${a}. ${USAGE}`);
      return 2;
    } else args.push(a);
  }
  if (args.length !== 1) {
    io.err(USAGE);
    return 2;
  }
  if (template === "" || template?.startsWith("--")) {
    io.err(`--template needs a value: ${TEMPLATES.join(", ")}.`);
    return 2;
  }
  if (enidVersion === "") {
    io.err("--enid-version needs a range, e.g. --enid-version=^0.1.0.");
    return 2;
  }
  if (template !== undefined && !(TEMPLATES as readonly string[]).includes(template)) {
    io.err(`Unknown template "${template}". The templates are: ${TEMPLATES.join(", ")}.`);
    return 2;
  }
  const dir = resolve(io.cwd, args[0] as string);
  try {
    const written = await createApp(dir, {
      ...(enidVersion ? { enidVersion } : {}),
      ...(template ? { template: template as Template } : {}),
    });
    io.out(`Created ${dir} (${written.length} files).\n`);
    io.out(`Next:\n  cd ${args[0]}\n  npm install\n  npm run dev\n  export ENID_TOKEN=$(npx enid token --dev-user owner)`);
    if ((template ?? DEFAULT_TEMPLATE) === "website" || starterOf(template ?? ""))
      io.out(`  npx enid agents        # the built-in agents, installed and ready`);
    if (template !== "minimal") io.out(`\nIn production:\n  cp .env.example .env   # fill in every value\n  docker compose up`);
    return 0;
  } catch (e) {
    if (e instanceof InitError) {
      io.err(e.message);
      return 2;
    }
    throw e;
  }
}
