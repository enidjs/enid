/**
 * decide() against the reference (policy/reference.ts) and the named properties on the full set of
 * inputs (policy/space.ts), split over worker processes. It takes about three hours of processor time,
 * so it runs nightly (.github/workflows/policy-nightly.yml), and by hand before a change to
 * decide() is merged. policy.test.ts runs a reduced set in every pull request.
 * Run: tsx test/policy-full.ts [--workers <n>]
 */
import { fork } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { decide } from "@enidjs/core";
import { reference } from "./policy/reference";
import { compare, FULL, report, sizeOf, type Difference, type Outcome } from "./policy/space";

const parts = process.env.ENID_POLICY_PART?.split("/").map(Number);
if (parts) {
  const [part = 0, of = 1] = parts;
  process.send?.(compare(decide, reference, FULL, part, of));
} else {
  const flag = process.argv.indexOf("--workers");
  const workers = flag === -1 ? availableParallelism() : Number(process.argv[flag + 1]);
  if (!Number.isInteger(workers) || workers < 1 || workers > 256) {
    console.error("Pass --workers a whole number from 1 to 256.");
    process.exit(2);
  }
  const started = Date.now();
  const outcomes = await Promise.all(
    Array.from(
      { length: workers },
      (_, k) =>
        new Promise<Outcome>((resolve, reject) => {
          let answer: Outcome | null = null;
          const child = fork(fileURLToPath(import.meta.url), [], { env: { ...process.env, ENID_POLICY_PART: `${k}/${workers}` } });
          child.on("message", (m) => (answer = m as Outcome));
          child.on("error", reject);
          child.on("exit", (code) =>
            code === 0 && answer
              ? resolve(answer)
              : reject(new Error(`Part ${k + 1} of ${workers} ended with code ${code} and no answer.`)),
          );
        }),
    ),
  );
  const merge = (lists: Difference[][]) => {
    const all = new Map<string, Difference>();
    for (const d of lists.flat()) {
      const seen = all.get(d.what);
      if (seen) seen.count += d.count;
      else all.set(d.what, { ...d });
    }
    return [...all.values()].sort((a, b) => b.count - a.count);
  };
  const inputs = outcomes.reduce((n, o) => n + o.inputs, 0);
  const differences = merge(outcomes.map((o) => o.differences));
  const broken = merge(outcomes.map((o) => o.broken));
  console.log(`${inputs.toLocaleString("en")} inputs on ${workers} workers in ${Math.round((Date.now() - started) / 1000)} s`);
  if (differences.length)
    console.error(
      `decide() and the reference differ. Settle each in SECURITY-MODEL.md §4 first, then fix the one that is wrong:\n${report(differences)}`,
    );
  if (broken.length) console.error(`decide() broke a property that must always hold (SECURITY-MODEL.md §4):\n${report(broken)}`);
  if (inputs !== sizeOf(FULL)) console.error(`Only ${inputs} of ${sizeOf(FULL)} inputs were compared: the split is wrong.`);
  if (differences.length || broken.length || inputs !== sizeOf(FULL)) process.exit(1);
  console.log("decide() and the reference agree, and every named property holds");
}
