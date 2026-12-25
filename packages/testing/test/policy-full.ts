/**
 * decide() against the reference (policy/reference.ts) and the named properties on the full set of
 * inputs (policy/space.ts), split over worker processes. It takes many hours of processor time, so
 * it runs nightly, split over jobs too (.github/workflows/policy-nightly.yml), and by hand before a
 * change to decide() is merged. policy.test.ts runs a reduced set in every pull request.
 *
 * Run: tsx test/policy-full.ts [--workers <n>] [--shard <k>/<n>] [--record <file>]
 *      tsx test/policy-full.ts --check <folder>
 *
 * --shard compares one part of the set. --record writes, when it passed, which part and how many
 * inputs. --check reads such records and fails unless they are every shard, once, and the whole set.
 */
import { fork } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decide } from "@enidjs/core";
import { reference } from "./policy/reference";
import { parseShard, partOf, problemsWith, ShardRecord } from "./policy/shards";
import { compare, FULL, report, sizeOf, type Difference, type Outcome } from "./policy/space";

const fail = (message: string, code: 1 | 2): never => {
  console.error(message);
  process.exit(code);
};

const parts = process.env.ENID_POLICY_PART?.split("/").map(Number);
if (parts) {
  const [part = 0, of = 1] = parts;
  process.send?.(compare(decide, reference, FULL, part, of));
} else {
  const text = { type: "string" } as const;
  const { values: flags } = parseArgs({ options: { workers: text, shard: text, record: text, check: text } });
  if (flags.check === undefined) await run(flags);
  else check(flags.check);
}

/** Fails unless the records in `folder` are every shard's, and together the full set. */
function check(folder: string): void {
  const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".json"));
  const records = files.map((f) => ShardRecord.parse(JSON.parse(readFileSync(join(folder, f), "utf8"))));
  const problems = problemsWith(records, sizeOf(FULL));
  if (problems.length) fail(`The full set was not compared:\n  ${problems.join("\n  ")}`, 1);
  console.log(`${records.length} shards compared all ${sizeOf(FULL).toLocaleString("en")} inputs, each once, and every one passed`);
}

async function run(flags: { workers?: string; shard?: string; record?: string }): Promise<void> {
  const workers = flags.workers === undefined ? availableParallelism() : Number(flags.workers);
  if (!Number.isInteger(workers) || workers < 1 || workers > 256) fail("Pass --workers a whole number from 1 to 256.", 2);
  const { shard, shards } =
    parseShard(flags.shard ?? "1/1") ?? fail(`Pass --shard as <k>/<n>, k from 1 to n (such as 3/8), not "${flags.shard}".`, 2);
  const started = Date.now();
  const outcomes = await Promise.all(
    Array.from(
      { length: workers },
      (_, k) =>
        new Promise<Outcome>((resolve, reject) => {
          let answer: Outcome | null = null;
          const { part, of } = partOf(shard, shards, k, workers);
          const child = fork(fileURLToPath(import.meta.url), [], { env: { ...process.env, ENID_POLICY_PART: `${part}/${of}` } });
          child.on("message", (m) => (answer = m as Outcome));
          child.on("error", reject);
          child.on("exit", (code) =>
            code === 0 && answer
              ? resolve(answer)
              : reject(new Error(`Worker ${k + 1} of ${workers} ended with code ${code} and no answer.`)),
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
  const what = shards === 1 ? "" : `Shard ${shard} of ${shards}: `;
  console.log(`${what}${inputs.toLocaleString("en")} inputs on ${workers} workers in ${Math.round((Date.now() - started) / 1000)} s`);
  if (differences.length)
    console.error(
      `decide() and the reference differ. Settle each in SECURITY-MODEL.md §4 first, then fix the one that is wrong:\n${report(differences)}`,
    );
  if (broken.length) console.error(`decide() broke a property that must always hold (SECURITY-MODEL.md §4):\n${report(broken)}`);
  // One shard cannot tell whether the others ran: --check adds them up.
  const short = shards === 1 && inputs !== sizeOf(FULL);
  if (short) console.error(`Only ${inputs} of ${sizeOf(FULL)} inputs were compared: the split is wrong.`);
  if (differences.length || broken.length || short) process.exit(1);
  if (flags.record !== undefined) {
    mkdirSync(dirname(flags.record), { recursive: true });
    writeFileSync(flags.record, JSON.stringify(ShardRecord.parse({ shard, shards, inputs })));
  }
  console.log("decide() and the reference agree, and every named property holds");
}
