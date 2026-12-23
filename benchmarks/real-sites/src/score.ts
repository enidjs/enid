/**
 * The score: which checks passed, by step and by target. No browser and no server here, so the
 * arithmetic is tested on its own (test/score.test.ts).
 *
 * A check is something a customer, a member of staff, or an attacker would do, with one right
 * outcome. A step passes when every one of its checks passes. A security probe that has nothing to
 * probe, because the feature it protects does not exist, fails: it never passes for free.
 */
export type CheckKind = "feature" | "security";

export interface Check<World> {
  /** Stable, so results can be compared over time: "booking.2.staff-confirms". */
  id: string;
  step: 1 | 2 | 3;
  kind: CheckKind;
  /** A sentence that is true when the check passes. */
  title: string;
  run: (world: World) => Promise<void>;
}

export interface CheckResult {
  id: string;
  step: number;
  kind: CheckKind;
  title: string;
  passed: boolean;
  /** Why it failed, in one line. */
  why?: string;
}

/** Something the build needed and could not have, with the exact error where there was one. */
export interface Blocker {
  step: number;
  need: string;
  error: string;
}

export interface TargetResult {
  target: string;
  builder: string;
  passed: number;
  total: number;
  security: { passed: number; total: number };
  steps: { step: number; title: string; passed: number; total: number; done: boolean }[];
  /** Seconds to build it, without the scoring. */
  buildSeconds: number;
  /** Model cost of the build, in US dollars: 0 for the reference build, which uses no model. */
  costUsd: number;
  /** How often a person had to act during the build: each approval pressed. */
  personActions: number;
  blockers: Blocker[];
  checks: CheckResult[];
}

/** The first line of an error, short enough for a table. */
export function reason(e: unknown): string {
  const text = (e instanceof Error ? e.message : String(e)).trim();
  const line = text.split("\n").find((l) => l.trim()) ?? "failed";
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

export async function runChecks<World>(checks: readonly Check<World>[], world: World): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const seen = new Set<string>();
  for (const { run, ...about } of checks) {
    if (seen.has(about.id)) throw new Error(`Two checks are called "${about.id}". Give each its own id.`);
    seen.add(about.id);
    try {
      await run(world);
      out.push({ ...about, passed: true });
    } catch (e) {
      out.push({ ...about, passed: false, why: reason(e) });
    }
  }
  return out;
}

export function score(
  about: Pick<TargetResult, "target" | "builder" | "buildSeconds" | "costUsd" | "personActions" | "blockers">,
  stepTitles: readonly string[],
  checks: CheckResult[],
): TargetResult {
  const count = (list: CheckResult[]) => ({ passed: list.filter((c) => c.passed).length, total: list.length });
  return {
    ...about,
    ...count(checks),
    security: count(checks.filter((c) => c.kind === "security")),
    steps: stepTitles.map((title, i) => {
      const n = count(checks.filter((c) => c.step === i + 1));
      return { step: i + 1, title, ...n, done: n.total > 0 && n.passed === n.total };
    }),
    checks,
  };
}

/** The results as Markdown: a table of targets, then each target's steps, failed checks, and blockers. */
export function report(results: readonly TargetResult[]): string {
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");
  const lines = [
    "| Target | Checks passed | Security probes | Steps done | Build time | Model cost | A person acted |",
    "|---|---|---|---|---|---|---|",
    ...results.map(
      (r) =>
        `| ${cell(r.target)} | ${r.passed} of ${r.total} | ${r.security.passed} of ${r.security.total} | ${r.steps.filter((s) => s.done).length} of ${r.steps.length} | ${r.buildSeconds.toFixed(1)} s | $${r.costUsd.toFixed(2)} | ${r.personActions} times |`,
    ),
  ];
  for (const r of results) {
    lines.push("", `## ${r.target}`, "");
    for (const s of r.steps) lines.push(`- Step ${s.step}, ${s.title}: ${s.passed} of ${s.total}${s.done ? ", done" : ""}`);
    const failed = r.checks.filter((c) => !c.passed);
    if (failed.length) {
      lines.push("", "| Failed check | Step | Why |", "|---|---|---|");
      for (const c of failed)
        lines.push(`| ${cell(c.title)}${c.kind === "security" ? " (security)" : ""} | ${c.step} | ${cell(c.why ?? "")} |`);
    }
    if (r.blockers.length) {
      lines.push("", "| What blocked the build | Step | What Enid answered |", "|---|---|---|");
      for (const b of r.blockers) lines.push(`| ${cell(b.need)} | ${b.step} | ${cell(b.error)} |`);
    }
  }
  return `${lines.join("\n")}\n`;
}
