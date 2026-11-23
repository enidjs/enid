/**
 * `audit verify` (BUILD_PLAN M0-9, acceptance A0.5): recomputes each organization's audit chain.
 *
 *   DATABASE_URL=<the application's login> pnpm --filter @enidjs/postgres audit verify <org-uuid> [...]
 *
 * Runs as the application role through withTenant, one organization at a time, so it needs no
 * privileged login. Exit codes: 0 every chain intact, 1 a chain was altered, 2 usage or connection error.
 * The `enid audit verify` command in packages/cli will call the same function.
 */
import { verifyAudit } from "./audit";
import { connectAsApp } from "./connect";

const USAGE = `usage: audit verify <org-uuid> [<org-uuid> ...]
  DATABASE_URL must be the application's login (a role in enid_app).`;

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...orgs] = argv;
  if (command !== "verify" || orgs.length === 0) {
    console.error(USAGE);
    return 2;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error(`DATABASE_URL is not set.\n${USAGE}`);
    return 2;
  }

  const storage = await connectAsApp(url);
  let altered = false;
  try {
    for (const org of orgs) {
      const report = await storage.withTenant(org, (tx) => verifyAudit(tx));
      const chain = report.chains[org.toLowerCase()];
      if (report.ok) {
        console.log(
          `ok    ${org}: ${chain ? `${chain.entries} entries, head position ${chain.headPosition} hash ${chain.headHash.slice(0, 16)}` : "no entries"}`,
        );
        continue;
      }
      altered = true;
      console.log(`FAIL  ${org}: ${report.problems.length} problem(s) in ${report.entries} entries`);
      for (const p of report.problems) console.log(`      position ${p.position} (seq ${p.seq}): ${p.problem}`);
    }
  } finally {
    await storage.close();
  }

  if (altered) {
    console.log(
      "\nThe audit log was altered. Treat this as an incident: freeze, preserve the audit log and run records, then investigate (SECURITY-MODEL.md, incident procedure).",
    );
  }
  return altered ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2)).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  return 2;
});
