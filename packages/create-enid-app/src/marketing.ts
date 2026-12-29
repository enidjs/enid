/**
 * The marketing template (BUILD_PLAN M3-14): create-enid-app my-site --template marketing.
 *
 * The app as create-enid-app writes it, plus the marketing starter's content (starterGraph(),
 * published on the first start in place of the welcome page) and a production setup that runs
 * with docker compose up: PostgreSQL 17, the database setup, the app, and the tick.
 *
 * Services in compose.yaml, in the order they start:
 *   check  refuses to go on, listing every value still to set (or not valid) and how to make it
 *   db     PostgreSQL 17 on a named volume
 *   setup  enid-postgres setup: migrations, the app's own login, the organization and project.
 *          With db, the only service that holds the admin password.
 *   app    next start on port 3000, logged in as its own login
 *   tick   POST /_enid/tick every minute (form deliveries, schedules), over the compose network
 */

import { BUILTIN_INSTALLS, installEntry } from "./agents";

/** The one agent a marketing site starts with: the one its owner talks to. */
const SITE_MANAGER = BUILTIN_INSTALLS.find((a) => a.node === "agent:site-manager") as (typeof BUILTIN_INSTALLS)[number];

/** The reference site's hero image (apps/example-marketing/public/hero.svg; the template test checks they match). */
const HERO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="640" viewBox="0 0 960 640" role="img" aria-label="A water heater">
  <rect width="960" height="640" fill="#e0f2fe"/>
  <rect x="380" y="120" width="200" height="380" rx="40" fill="#0369a1"/>
  <rect x="420" y="170" width="120" height="40" rx="10" fill="#bae6fd"/>
  <rect x="455" y="500" width="50" height="60" fill="#075985"/>
  <path d="M300 560h360" stroke="#075985" stroke-width="16" stroke-linecap="round"/>
</svg>
`;

/**
 * marketing.testimonial.cite, the starter's action (apps/example-marketing/actions/testimonials.ts
 * holds the same file; the template test checks they match).
 */
const CITE_ACTION = `/**
 * marketing.testimonial.cite (the marketing starter): proposes showing a testimonial on a page, in
 * one change set: a testimonial node citing the record, and a testimonial@1 instance placing it.
 * The words stay in the record. The change set is proposed as the caller, who needs data.write to
 * call this and the write capability for what it changes; publishing it is a separate step
 * (enid publish <id>), checked again at publish (the record must still exist, with consent).
 */
import { defineAction } from "@enidjs/core";
import { citeTestimonial } from "@enidjs/starter-marketing";
import { z } from "zod";

const InstanceId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
  .max(128);

export const citeTestimonialAction = defineAction({
  id: "marketing.testimonial.cite",
  description:
    "Propose showing a testimonial from the testimonials collection on a page, cited from its record. Publish the change set to show it.",
  input: z.object({
    /** The record's id, from GET /_enid/api/records?collection=testimonials. */
    record: z.uuid(),
    /** Where it goes: the page, the instance whose slot holds it, and the slot. */
    page: InstanceId.default("home"),
    parent: InstanceId.default("reviews"),
    slot: z.string().min(1).max(64).default("items"),
    index: z.number().int().min(0).max(1000).default(0),
    /** The new instance's id. Default: t- and the record id. */
    instance: InstanceId.optional(),
  }),
  output: z.object({ changeSet: z.string(), status: z.string(), findings: z.array(z.string()) }),
  requires: "data.write",
  run: async ({ input, ctx }) => {
    if (!ctx.propose) throw new Error("This host gives actions no change-set service. Use createEnidApp, or cite with enid propose.");
    const node = \`testimonial:\${input.record}\`;
    const r = await ctx.propose({
      intent: \`Show testimonial \${input.record} on \${input.page}\`,
      ops: [
        // Approved in the node: the change set's own approval is the person's review of the words.
        ...citeTestimonial(input.record).map((op) => (op.op === "createNode" ? { ...op, data: { ...op.data, status: "approved" } } : op)),
        {
          op: "addInstance",
          nodeId: input.page,
          parentId: input.parent,
          slot: input.slot,
          index: input.index,
          instance: { id: input.instance ?? \`t-\${input.record}\`, component: "testimonial@1", props: { testimonial: node } },
        },
      ],
    });
    // An invalid change says why, with what to fix (a page or slot that does not exist, say).
    return { changeSet: r.id, status: r.status, findings: r.findings.map((f) => f.message) };
  },
});
`;

/**
 * The values the containers need. .env.example, the entrypoint's check, and compose.yaml are all
 * written from this one list.
 *   rule   what the check accepts (see need() in the entrypoint)
 *   setup  enid-postgres setup needs it; app: the running app needs it
 */
type Rule = "password" | "uuid" | "secret" | "any" | "url" | "hops";
const VALUES: { name: string; how: string; rule: Rule; setup: boolean; app: boolean }[] = [
  {
    name: "POSTGRES_PASSWORD",
    how: "openssl rand -hex 32   (the database's admin password; the database keeps the first one it was given)",
    rule: "password",
    setup: true,
    app: false,
  },
  { name: "ENID_DB_PASSWORD", how: "openssl rand -hex 32   (the app's own database login)", rule: "password", setup: true, app: true },
  { name: "ENID_ORG_ID", how: "uuidgen   (once, then keep it)", rule: "uuid", setup: true, app: true },
  { name: "ENID_PROJECT_ID", how: "uuidgen   (once, then keep it)", rule: "uuid", setup: true, app: true },
  {
    name: "ENID_RECORDS_KEY",
    how: "openssl rand -base64 32   (seals the forms' personal fields: keep it, or they cannot be read)",
    rule: "any",
    setup: false,
    app: true,
  },
  { name: "ENID_TICK_SECRET", how: "openssl rand -base64 32", rule: "secret", setup: false, app: true },
  {
    name: "ENID_OWNER_SECRET",
    how: "openssl rand -base64 32   (enid owner invite and enid owner token read it)",
    rule: "secret",
    setup: false,
    app: true,
  },
  {
    name: "ENID_PREVIEW_SECRET",
    how: "openssl rand -base64 32   (seals preview cookies, so a preview lasts across restarts)",
    rule: "secret",
    setup: false,
    app: true,
  },
  {
    name: "ENID_RESOURCE",
    how: "the site's public address, e.g. https://www.example.com (http://localhost:3000 to try it)",
    rule: "url",
    setup: false,
    app: true,
  },
  {
    name: "ENID_TRUSTED_PROXIES",
    how: "the number of proxies in front of the site that set X-Forwarded-For, usually 1 (Caddy or nginx ending TLS); the rate limits read the visitor's address from it",
    rule: "hops",
    setup: false,
    app: true,
  },
];

/** compose.yaml environment lines for these values, each blank when .env does not set it. */
const envLines = (names: string[]) => names.map((n) => `      ${n}: \${${n}:-}`).join("\n");
const names = (pick: (v: (typeof VALUES)[number]) => boolean) => VALUES.filter(pick).map((v) => v.name);

/** The entrypoint's check, one need line per value, each only in the scopes that need it. */
function checkLines(): string {
  return VALUES.map((v) => {
    const line = `need ${v.name} ${v.rule} "${v.how}"`;
    if (v.setup && v.app) return `  ${line}`;
    if (v.setup) return `  [ "$1" = app ] || ${line}`;
    return `  [ "$1" = setup ] || ${line}`;
  }).join("\n");
}

/** A Docker image name from the package name (which may hold characters an image name may not). */
const imageName = (name: string) => `${name.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "site"}-site`;

export function marketingFiles(name: string): Record<string, string> {
  return {
    "enid/agents.ts": `/**
 * The Site Manager, installed with the site's first content (create-enid-app --template marketing).
 *
 * Ask it for a change in your own words, in the site editor (/_enid/edit) or with enid agents. It
 * runs at autonomy L1: it proposes, and every change waits for a person at /_enid/approvals. It
 * calls no model until the site has a model key and a budget, so until then nothing spends tokens.
 *
 * This takes effect once, on the first start. To start without it, delete its line before then.
 * Afterwards an install changes only by a change set an owner approves (a security change). Enid's
 * other built-in agents are installed the same way. See the docs: agents.md.
 */
import type { EnidAppOptions } from "@enidjs/next";

type InitialGraph = ReturnType<NonNullable<EnidAppOptions["initialGraph"]>>;

export const siteAgents: InitialGraph = {
${installEntry(SITE_MANAGER)}
};
`,
    "enid/seed.ts": `/**
 * The site's first content (create-enid-app --template marketing): the marketing starter's pages,
 * components, forms, and calculator, and the Site Manager in agents.ts, published once, on the
 * first start, in place of the welcome page. After that the site changes only through change sets
 * (enid push, MCP, the operator API, the Site Manager).
 *
 * The copy is placeholder: replace the business, its prices, and its claims before going live.
 * The state pages start noindex, with draft facts and none placed. To index one, in one change
 * set: approve at least 3 of its facts (with a source and a reviewer), place them with fact@1,
 * and set noindex to false. See the docs: facts.md and starter.md.
 */
import { starterGraph } from "@enidjs/starter-marketing";
import { siteAgents } from "./agents";

export const initialGraph = () => ({ ...starterGraph(), ...siteAgents });
`,
    "enid/site.ts": `/**
 * Enid for this site (create-enid-app --template marketing).
 *
 * In development (npm run dev) it uses the dev store and development sign-in. In production
 * (docker compose up) it uses PostgreSQL, set up first by enid-postgres setup, and the token-only
 * owner sign-in (enid owner token). docker/entrypoint.sh checks the values before it starts:
 *   ENID_DATABASE_URL   the app's own login (a member of enid_app)
 *   ENID_ORG_ID         the organization's id, ENID_PROJECT_ID the project's (UUIDs chosen once)
 *   ENID_OWNER_SECRET   for enid owner token; ENID_RECORDS_KEY for the forms' personal fields
 */
import { createEnidApp } from "@enidjs/next";
import { connectAsApp, postgresAdapter } from "@enidjs/postgres";
import { STARTER_EMBEDS } from "@enidjs/starter-marketing";
import { conventions } from "../enid.gen";
import { initialGraph } from "./seed";

// next dev reads .env too: the database and the public address are used in production only.
const production = process.env.NODE_ENV === "production";
const database = production ? process.env.ENID_DATABASE_URL : undefined;
const orgId = process.env.ENID_ORG_ID;
const projectId = process.env.ENID_PROJECT_ID;
if (database && (!orgId || !projectId))
  throw new Error("ENID_DATABASE_URL is set, so ENID_ORG_ID and ENID_PROJECT_ID must be too: the ids enid-postgres setup was given.");

export const enid = createEnidApp({
  conventions,
  ...(database && orgId && projectId ? { projectId, storage: async () => postgresAdapter(await connectAsApp(database), orgId) } : {}),
  ...(production ? {} : { resource: \`http://localhost:\${process.env.PORT ?? "3000"}\` }),
  initialGraph,
  embeds: STARTER_EMBEDS,
  // Your business's name.
  seo: { siteName: "Riverside Plumbing", titleTemplate: "%s | Riverside Plumbing" },
});
`,
    "proxy.ts": `import { enidProxy } from "@enidjs/next";
import { STARTER_EMBEDS } from "@enidjs/starter-marketing";

// The same players as enid/site.ts, so the Content-Security-Policy allows exactly the frames the pages embed.
export const proxy = enidProxy({ imageHosts: [], embeds: STARTER_EMBEDS });
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
`,
    "public/hero.svg": HERO_SVG,
    "actions/testimonials.ts": CITE_ACTION,
    ...productionFiles(name, "marketing"),
  };
}

/**
 * The production setup the website, marketing, blank, and app templates share: docker compose up runs the site
 * on PostgreSQL 17, with the database setup and the tick. The template's own enid/site.ts uses the
 * database in production only, as the files here expect.
 */
export function productionFiles(
  name: string,
  template: "website" | "restaurant" | "salon" | "trades" | "marketing" | "blank" | "app",
): Record<string, string> {
  return {
    ".env.example": `# Copy this file to .env and fill in every value: docker compose up refuses to start until you do.
# .env holds secrets. It is in .gitignore and .dockerignore, so it stays out of git and the image.
# npm run dev reads it too, but keeps to the dev store and localhost.
${VALUES.map((v) => `\n# ${v.how}\n${v.name}=`).join("\n")}

# Optional: the port on this machine (default 3000), on 127.0.0.1 only: put a reverse proxy
# on this machine in front of it. Keep ENID_RESOURCE in step with it.
# ENID_PORT=3000
`,
    ".dockerignore": ["node_modules", ".next", ".enid", ".git", ".env", ".env.*", "!.env.example", ".npmrc", "*.tsbuildinfo", ""].join(
      "\n",
    ),
    // A checkout that turns line endings into CRLF would break the entrypoint under sh.
    ".gitattributes": "docker/entrypoint.sh text eol=lf\n",
    Dockerfile: `# The site in production (create-enid-app --template ${template}). docker compose up builds and runs it.
FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN --mount=type=cache,target=/root/.npm if [ -f package-lock.json ]; then npm ci; else npm install; fi
# next build loads the app in production mode, which refuses to start without storage and a
# sign-in. These stand-ins satisfy that check; nothing connects during the build, and the real
# values come from .env when the containers start.
RUN NODE_ENV=production \\
    ENID_DATABASE_URL=postgres://build:build@127.0.0.1:1/build \\
    ENID_ORG_ID=00000000-0000-4000-8000-000000000000 \\
    ENID_PROJECT_ID=00000000-0000-4000-8000-000000000000 \\
    ENID_OWNER_SECRET=build-time-stand-in-replaced-when-the-app-starts \\
    npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000
# The code belongs to root, so the server cannot change it; only Next's cache is the server's.
COPY --from=build /app ./
RUN rm -rf .next/cache && mkdir .next/cache && chown node:node .next/cache
USER node
EXPOSE 3000
ENTRYPOINT ["sh", "docker/entrypoint.sh"]
CMD ["start"]
`,
    "docker/entrypoint.sh": `#!/bin/sh
# The containers' entrypoint (create-enid-app --template ${template}). One image, four jobs:
#   check [all|setup|app]  list every value still to set, or not valid, and how to make it; exit 1
#                          if there is one (setup and app: only the values that job needs)
#   setup                  enid-postgres setup (migrations, the app's login, the organization and project)
#   start                  wait for the database, then next start on port 3000
#   tick                   POST /_enid/tick every 60 seconds
set -eu

# The database URLs, from the passwords (letters and digits only, so they need no escaping).
if [ -n "\${POSTGRES_PASSWORD:-}" ]; then
  export ENID_DATABASE_ADMIN_URL="postgres://postgres:\${POSTGRES_PASSWORD}@db:5432/enid"
fi
if [ -n "\${ENID_DB_PASSWORD:-}" ]; then
  export ENID_DATABASE_URL="postgres://enid_web:\${ENID_DB_PASSWORD}@db:5432/enid"
fi

# need NAME RULE HOW: adds NAME to the list when it is unset, or does not follow RULE.
problems=""
need() {
  eval "v=\\\${$1:-}"
  v=$(printf %s "$v" | tr -d ' ')
  why=""
  if [ -z "$v" ]; then
    why="$3"
  else
    case "$2" in
      password) printf %s "$v" | grep -Eq '^[A-Za-z0-9]{24,128}$' || why="must be 24 to 128 letters and digits. $3" ;;
      secret) [ "\${#v}" -ge 32 ] || why="is shorter than 32 characters. $3" ;;
      uuid) printf %s "$v" | grep -Eiq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' || why="is not a UUID. $3" ;;
      url) printf %s "$v" | grep -Eq '^https?://[^/]+$' || why="must be an address like https://www.example.com, with no path. $3" ;;
      hops) printf %s "$v" | grep -Eq '^([1-9]|1[0-6])$' || why="must be a number from 1 to 16. $3" ;;
    esac
  fi
  if [ -n "$why" ]; then problems="$problems\\n  $(printf '%-18s' "$1") $why"; fi
}

check() {
${checkLines()}
  if [ -n "$problems" ]; then
    printf 'These values are not set, or not valid:%b\\n\\nSet them in .env (cp .env.example .env), then run docker compose up again.\\n' "$problems" >&2
    exit 1
  fi
}

# After a restart the app may start before the database: wait for it (the container restarts after a minute).
wait_for_db() {
  node -e 'const net = require("node:net"); const end = Date.now() + 60000;
(function attempt() {
  const s = net.connect(5432, "db", () => { s.end(); process.exit(0); });
  s.on("error", () => { s.destroy(); if (Date.now() > end) { console.error("The database (db:5432) did not answer for a minute."); process.exit(1); } setTimeout(attempt, 1000); });
})();'
}

case "\${1:-start}" in
  check)
    check "\${2:-all}"
    echo "Every value is set."
    ;;
  setup)
    check setup
    exec node_modules/.bin/enid-postgres setup
    ;;
  start)
    check app
    # The running app holds only its own login.
    unset POSTGRES_PASSWORD ENID_DATABASE_ADMIN_URL
    wait_for_db
    exec node_modules/.bin/next start -H 0.0.0.0 -p "\${PORT:-3000}"
    ;;
  tick)
    : "\${ENID_TICK_SECRET:?Set ENID_TICK_SECRET in .env.}"
    while :; do
      node -e 'fetch(process.argv[1], { method: "POST", headers: { "x-enid-tick-secret": process.env.ENID_TICK_SECRET }, redirect: "error" }).then((r) => { if (!r.ok) console.error("tick:", r.status); }, (e) => console.error("tick:", e.message))' "\${ENID_TICK_URL:-http://app:3000/_enid/tick}"
      sleep 60
    done
    ;;
  *)
    echo "Usage: entrypoint.sh check [all|setup|app] | setup | start | tick" >&2
    exit 2
    ;;
esac
`,
    "compose.yaml": `# The site in production: docker compose up (create-enid-app --template ${template}).
# First cp .env.example .env and fill in every value; then the site is on http://localhost:3000.
# Values come from .env. One that is missing is blank here, and the check service lists it.

# One image for every service but db, built once (by check) and used by the rest.
x-site: &site
  image: ${imageName(name)}
  pull_policy: never

services:
  check:
    <<: *site
    build: .
    pull_policy: build
    command: ["check"]
    environment:
${envLines(names(() => true))}

  db:
    image: postgres:17
    environment:
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:-}
      POSTGRES_DB: enid
    volumes:
      - db:/var/lib/postgresql/data
    healthcheck:
      # Over TCP: while the image first initializes the database, its server listens on the socket only.
      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U postgres -d enid"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 60s
      start_interval: 1s
    depends_on:
      check:
        condition: service_completed_successfully
    restart: unless-stopped

  setup:
    <<: *site
    command: ["setup"]
    environment:
${envLines(names((v) => v.setup))}
    depends_on:
      db:
        condition: service_healthy

  app:
    <<: *site
    command: ["start"]
    # Published on this machine only: Docker's published ports go around host firewalls such as ufw,
    # and a client that reached the app directly could skip the proxy and write its own
    # X-Forwarded-For. Put the reverse proxy on this machine (or in this compose file).
    ports:
      - "127.0.0.1:\${ENID_PORT:-3000}:3000"
    # To give the app another value from .env, add it here the same way.
    environment:
${envLines([...names((v) => v.app), "ENID_RECORDS_OLD_KEYS"])}
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/_enid/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 120s
      start_interval: 2s
    depends_on:
      setup:
        condition: service_completed_successfully
    restart: unless-stopped

  tick:
    <<: *site
    command: ["tick"]
    environment:
      ENID_TICK_SECRET: \${ENID_TICK_SECRET:-}
    depends_on:
      app:
        condition: service_healthy
    restart: unless-stopped

volumes:
  db:
`,
  };
}

/** The marketing template's README section, after the development steps. */
export { CITE_ACTION };

export const MARKETING_README = `
## In production

\`\`\`bash
cp .env.example .env    # then fill in every value; each line says how to make it
docker compose up       # PostgreSQL, the database setup, the site on http://localhost:3000, and the tick
\`\`\`

Make the owner's passkey with \`npx enid owner invite --url http://localhost:3000\` (it reads \`ENID_OWNER_SECRET\` from the environment): open the one-time link it prints, create a passkey, and save the recovery codes. Then sign in at \`/_enid/sign-in\` and review changes at \`/_enid/approvals\`. For the CLI or MCP, mint a token with \`npx enid owner token --url http://localhost:3000\`.

The site starts with placeholder copy: replace the business, its prices, and its claims before going live. Its state pages start noindex. To index one, approve at least 3 of its facts, place them with \`fact@1\`, and set \`noindex\` to false, in one change set.
`;
