/**
 * How the full set of inputs (space.ts) is split over the nightly workflow's jobs, and over each
 * job's worker processes; and the check that the jobs together compared all of it.
 */
import { z } from "zod";

/**
 * The part of the full set that one worker of one shard takes, as compare() numbers parts. Shards
 * count from 1, workers from 0. Shard s takes every `shards`th part from s - 1 on, and its workers
 * deal those out among themselves, so the shards are the same whatever number of workers each has.
 */
export const partOf = (shard: number, shards: number, worker: number, workers: number): { part: number; of: number } => ({
  part: shard - 1 + shards * worker,
  of: shards * workers,
});

/** Reads "3/8", the third of eight shards; null when it names no shard. */
export function parseShard(text: string): { shard: number; shards: number } | null {
  const [, shard, shards] = (/^(\d{1,3})\/(\d{1,3})$/.exec(text) ?? []).map(Number);
  return shard && shards && shard <= shards ? { shard, shards } : null;
}

/** What a shard writes when it has passed, and only then. */
const count = z.number().int().positive();
export const ShardRecord = z.strictObject({ shard: count, shards: count, inputs: count });
export type ShardRecord = z.infer<typeof ShardRecord>;

/** What keeps these records from being the whole set, once: empty when they are. `full` is its size. */
export function problemsWith(records: readonly ShardRecord[], full: number): string[] {
  const [first] = records;
  if (!first) return ["No shard left a record, so nothing was compared. Read the log of each shard."];
  const problems: string[] = [];
  const { shards } = first;
  if (records.some((r) => r.shards !== shards))
    problems.push(
      `The records are of different splits (${[...new Set(records.map((r) => r.shards))].join(", ")} shards). Run every shard again.`,
    );
  for (let shard = 1; shard <= shards; shard++) {
    const n = records.filter((r) => r.shard === shard).length;
    if (n === 0)
      problems.push(`Shard ${shard} of ${shards} left no record: it failed, was stopped, or never ran. Read its log and run it again.`);
    if (n > 1) problems.push(`Shard ${shard} of ${shards} left ${n} records. Give each shard one job.`);
  }
  for (const r of records) if (r.shard > r.shards) problems.push(`There is no shard ${r.shard} of ${r.shards}.`);
  const inputs = records.reduce((n, r) => n + r.inputs, 0);
  if (inputs !== full) problems.push(`The shards compared ${inputs} inputs, and the full set has ${full}: the split is wrong.`);
  return problems;
}
