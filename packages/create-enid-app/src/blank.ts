/**
 * The blank template (Enid Cloud v1): create-enid-app my-site --template blank.
 *
 * The app as create-enid-app writes it, plus the blank starter's content (blankGraph(): one page
 * with a heading and a short text, and the theme, published on the first start in place of the
 * welcome page) and the same production setup as the marketing template: docker compose up with
 * PostgreSQL 17, the database setup, the app, and the tick (productionFiles in marketing.ts).
 *
 * Unlike the marketing template it embeds no video players, so enid init's own proxy.ts is the
 * one it uses.
 */
import { productionFiles } from "./marketing";

export function blankFiles(name: string): Record<string, string> {
  return {
    "enid/seed.ts": `/**
 * The site's first content (create-enid-app --template blank): one page with a heading and a
 * short text, and the theme, published once, on the first start, in place of the welcome page.
 * After that the site changes only through change sets (enid push, MCP, the operator API), and
 * editing this file changes nothing on a site that has content.
 */
import { blankGraph } from "@enidjs/starter-blank";

export const initialGraph = () => blankGraph();
`,
    "enid/site.ts": `/**
 * Enid for this site (create-enid-app --template blank).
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
  // Your site's name.
  seo: { siteName: ${JSON.stringify(name)}, titleTemplate: ${JSON.stringify(`%s | ${name}`)} },
});
`,
    ...productionFiles(name, "blank"),
  };
}

/** The blank template's README section, after the development steps. */
export const BLANK_README = `
## In production

\`\`\`bash
cp .env.example .env    # then fill in every value; each line says how to make it
docker compose up       # PostgreSQL, the database setup, the site on http://localhost:3000, and the tick
\`\`\`

Sign in as the owner with \`npx enid owner token --url http://localhost:3000\` (it reads \`ENID_OWNER_SECRET\` from the environment), then use the token with the CLI or MCP.

The site starts with one page, a heading and a short text, and the theme: add pages and sections, and choose your colours and fonts, with change sets.
`;
