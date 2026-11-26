/**
 * A load hook for the mutation test: rewrites a source file in memory, never on disk. MUTATE is a
 * JSON list of { file, from, to }; each `from` must occur in its file exactly once, or the process
 * exits 9, so a mutation that no longer applies fails loudly instead of testing nothing.
 */
import process from "node:process";
import { TextDecoder } from "node:util";

export async function load(url, context, next) {
  const r = await next(url, context);
  const spec = process.env.MUTATE ? JSON.parse(process.env.MUTATE) : [];
  for (const m of spec) {
    if (!url.endsWith(m.file)) continue;
    const src = typeof r.source === "string" ? r.source : new TextDecoder().decode(r.source);
    if (src.split(m.from).length !== 2) {
      process.stderr.write(`MUTATION NOT APPLIED: ${m.file} does not hold ${JSON.stringify(m.from)} exactly once\n`);
      process.exit(9);
    }
    r.source = src.replace(m.from, () => m.to);
    process.stderr.write(`mutated ${m.file}\n`);
  }
  return r;
}
