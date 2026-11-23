#!/usr/bin/env node
// create-enid-app. The packages ship TypeScript source, and tsx runs it; tools/pack-install.test.mjs
// checks this from a real npm install (M2-9).
import { register } from "tsx/esm/api";

register();
const { main } = await import("../src/main.ts");
process.exitCode = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
