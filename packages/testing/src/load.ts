/**
 * Reading an agent's golden tasks: agents/<name>/evals/*.json (one task each) and the recorded
 * replies beside them in evals/replies.json.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GoldenTask, Replies } from "./eval";

export const REPLIES_FILE = "replies.json";

export function loadEvals(agentDir: string): { tasks: GoldenTask[]; replies: Replies } {
  const dir = join(agentDir, "evals");
  if (!existsSync(dir)) throw new Error(`${dir} does not exist. Add golden tasks there, one JSON file each.`);
  const tasks: GoldenTask[] = [];
  for (const f of readdirSync(dir)
    .filter((x) => x.endsWith(".json") && x !== REPLIES_FILE)
    .sort()) {
    const parsed = GoldenTask.safeParse(JSON.parse(readFileSync(join(dir, f), "utf8")));
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      throw new Error(
        `${join(dir, f)}: ${i?.path.join(".") || "(task)"}: ${i?.message ?? "invalid"}. Fix the task; unknown keys are refused.`,
      );
    }
    tasks.push(parsed.data);
  }
  const repliesPath = join(dir, REPLIES_FILE);
  let replies: Replies = {};
  if (existsSync(repliesPath)) {
    const parsed = Replies.safeParse(JSON.parse(readFileSync(repliesPath, "utf8")));
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      throw new Error(
        `${repliesPath}: ${i?.path.join(".") || "(replies)"}: ${i?.message ?? "invalid"}. Record it again with enid eval <agent> --record; never edit it by hand.`,
      );
    }
    replies = parsed.data as Replies;
  }
  return { tasks, replies };
}

export function saveReplies(agentDir: string, replies: Replies): void {
  const sorted = Object.fromEntries(Object.entries(replies).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(join(agentDir, "evals", REPLIES_FILE), `${JSON.stringify(sorted, null, 2)}\n`);
}
