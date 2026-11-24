/**
 * The reference marketing site (BUILD_PLAN M3-14): the marketing starter's demo content, a
 * fictional plumbing business, on Enid.
 *
 * In development it runs on the dev store and development sign-in. In production it runs on
 * PostgreSQL (set up first with enid-postgres setup) and the token-only owner sign-in:
 *   ENID_DATABASE_URL   the app's own login (a member of enid_app)
 *   ENID_ORG_ID         the organization's id, ENID_PROJECT_ID the project's (UUIDs chosen once)
 *   ENID_OWNER_SECRET   for enid owner token; ENID_RECORDS_KEY for the forms' personal fields
 */
import { createEnidApp } from "@enidjs/next";
import { connectAsApp, postgresAdapter } from "@enidjs/postgres";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { conventions } from "../enid.gen";

const database = process.env.ENID_DATABASE_URL;
const orgId = process.env.ENID_ORG_ID;
const projectId = process.env.ENID_PROJECT_ID;
if (database && (!orgId || !projectId))
  throw new Error("ENID_DATABASE_URL is set, so ENID_ORG_ID and ENID_PROJECT_ID must be too: the ids enid-postgres setup was given.");

export const enid = createEnidApp({
  conventions,
  ...(database && orgId && projectId ? { projectId, storage: async () => postgresAdapter(await connectAsApp(database), orgId) } : {}),
  initialGraph: () => starterGraph({ demo: true }),
  embeds: STARTER_EMBEDS,
  seo: { siteName: "Riverside Plumbing", titleTemplate: "%s | Riverside Plumbing" },
});
