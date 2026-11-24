#!/usr/bin/env node
// enid-postgres setup: sets up a production database (src/setup-cli.ts). The package ships
// TypeScript source, and tsx runs it.
import { register } from "tsx/esm/api";

register();
const [command] = process.argv.slice(2);
if (command !== "setup") {
  process.stderr.write(
    "usage: enid-postgres setup\n  Reads ENID_DATABASE_ADMIN_URL, ENID_DATABASE_URL, ENID_ORG_ID, and ENID_PROJECT_ID.\n",
  );
  process.exit(2);
}
const { main } = await import("../src/setup-cli.ts");
process.exitCode = await main(
  process.env,
  (l) => process.stdout.write(`${l}\n`),
  (l) => process.stderr.write(`${l}\n`),
);
