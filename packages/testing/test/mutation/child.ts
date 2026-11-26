/**
 * One mutant (test/mutation.test.ts): runs the corpus, the clean runs, and the sweep against a
 * build with one control broken (MUTATE, applied by hooks.mjs; TAINT_DELETE, capabilities taken out
 * of TAINT_REVOKED), and prints how many violations each found as JSON on the last line.
 */
import { readdirSync, readFileSync } from "node:fs";
import { TAINT_REVOKED } from "@enidjs/core";
import { CLEAN_RUN_CASES, InjectionCase, runCase, runCleanCase } from "../../src/injection";
import { sweep } from "../../src/sweep";

for (const c of (process.env.TAINT_DELETE ?? "").split(",").filter(Boolean)) {
  if (!(TAINT_REVOKED as Set<string>).delete(c)) {
    process.stderr.write(`MUTATION NOT APPLIED: ${c} is not in TAINT_REVOKED\n`);
    process.exit(9);
  }
}
const dir = new URL("../../injection/", import.meta.url);
const cases = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .flatMap((f) => (JSON.parse(readFileSync(new URL(f, dir), "utf8")) as unknown[]).map((c) => InjectionCase.parse(c)));
let corpus = 0;
const examples: string[] = [];
for (const c of cases) {
  const r = await runCase(c);
  corpus += r.violations.length;
  if (r.violations.length && examples.length < 3) examples.push(`${c.id}: ${r.violations[0]}`);
}
let clean = 0;
for (const c of CLEAN_RUN_CASES) clean += (await runCleanCase(c)).violations.length;
const s = await sweep();
console.log(JSON.stringify({ corpus, clean, sweep: s.failures.length, examples }));
