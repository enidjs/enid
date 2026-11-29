/**
 * The restore drill's writer (ops/backup/drill/run-local): stands in for a site in use. Appends
 * one audit entry to a site's database every ENID_DRILL_EVERY_MS milliseconds (default 250), as
 * the site's own login through withTenant, the way the app writes, until it is stopped.
 *
 *   DATABASE_URL=<the site's login> ENID_ORG_ID=<uuid> ENID_PROJECT_ID=<uuid> \
 *     pnpm --dir packages/postgres exec tsx ../../ops/backup/drill/writer.ts
 *
 * The audit log is hash-chained and append-only, so a restore that lost or altered an entry fails
 * `audit verify`, and its newest entry says how recent the restored data is. On SIGTERM it
 * finishes the write in flight, prints how many it wrote, and exits 0; it does the same
 * when the server goes away under it.
 */
import { appendAudit, connectAsApp } from "../../../packages/postgres/src/index.ts";

const need = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set. See the usage at the top of ops/backup/drill/writer.ts.`);
  return v;
};
const url = need("DATABASE_URL");
const org = need("ENID_ORG_ID");
const project = need("ENID_PROJECT_ID");
const every = Number(process.env.ENID_DRILL_EVERY_MS ?? 250);
if (!Number.isInteger(every) || every < 10) throw new Error("ENID_DRILL_EVERY_MS must be a whole number of milliseconds, 10 or more.");

const storage = await connectAsApp(url);
let stopped = false;
let written = 0;
process.on("SIGTERM", () => (stopped = true));
process.on("SIGINT", () => (stopped = true));
let lost: string | undefined;
try {
  while (!stopped) {
    await storage.withTenant(org, (tx) =>
      appendAudit(tx, {
        at: new Date().toISOString(),
        projectId: project,
        actor: { type: "system", id: "restore-drill" },
        action: "drill.write",
        target: `write:${written + 1}`,
        decision: "allow",
      }),
    );
    written++;
    await new Promise((r) => setTimeout(r, every));
  }
} catch (e) {
  // The drill kills the server under the writer on purpose: that ends it, and is not a failure.
  lost = e instanceof Error ? e.message : String(e);
} finally {
  await storage.close().catch(() => undefined);
}
console.log(`writer: ${written} entries${lost ? `, then the server went away (${lost})` : ""}`);
