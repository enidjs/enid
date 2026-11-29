/**
 * The weekly report (BUILD_PLAN M3-12; SPEC §19.2, §19.7, and the operating loop). Pure code: the
 * week's bounds, the report built from what the stores hold, and its Markdown.
 *
 * A week runs Monday 00:00 to Monday 00:00 UTC, named by its Monday ("2026-11-16"). The report
 * covers the checks run and the problems found, fixed, and still open; the changes published and
 * what followed each; leads; agent visitors (the front door's visits, M3-13); spend
 * against budget, with model tokens; and each action's calls against its objectives.
 *
 * "What followed each change" is correlation, not proof: the monitor failures that first appeared
 * after it and those that cleared, and the actions' error rate and p95 in the 24 hours before and
 * after. For agents' changes (M4-6) the report also lists what was measured: each change's
 * evidence, what it cost, and its outcome (kept through its watch, rolled back with the breach,
 * rejected, or superseded).
 */
import { objectiveProblems, summarize, type ActionMetric, type ActionSummary, type MonitorRun } from "./action-contracts";
import type { BudgetPeriodState } from "./budgets";
import type { ChangeSetRecord, CostEntry } from "./changeset-store";
import { changeClass } from "./contracts";
import { payloadIntent } from "./digest";
import type { Evidence } from "./watch";
import type { ActionDef } from "./contracts";
import type { VisitStats } from "./frontdoor";

const DAY = 86_400_000;

/** The Monday (UTC) that starts the week holding `at`, as YYYY-MM-DD. */
export function weekOf(at: Date): string {
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const back = (day.getUTCDay() + 6) % 7; // Monday is 0
  return new Date(day.getTime() - back * DAY).toISOString().slice(0, 10);
}

/** The week before the one holding `at`: the one a report on Monday morning is about. */
export const lastWeekOf = (at: Date) => weekOf(new Date(at.getTime() - 7 * DAY));

/** Why a week name is not valid, or null. */
export function weekProblem(week: unknown): string | null {
  if (typeof week !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(week)) return "A week is named by its Monday, as YYYY-MM-DD.";
  const d = new Date(`${week}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== week) return `${week} is not a date.`;
  if (d.getUTCDay() !== 1) return `${week} is not a Monday. Name a week by its Monday, e.g. ${weekOf(d)}.`;
  return null;
}

export const weekBounds = (week: string) => {
  const from = new Date(`${week}T00:00:00Z`);
  return { from, to: new Date(from.getTime() + 7 * DAY) };
};

/* ------------------------------------------------------------------------------------------ */
/* Inputs                                                                                     */
/* ------------------------------------------------------------------------------------------ */

/** A publish or rollback, as the audit log records it. */
export interface PublishEvent {
  at: string;
  action: "change.publish" | "version.rollback";
  /** The version now live. */
  versionId: string;
  changeSetId: string | null;
  actor: string;
  /** "production", "staging", or null for entries written before M3-12 recorded it. */
  env: string | null;
}

export interface CostTotal {
  scope: string;
  kind: CostEntry["kind"];
  quantity: number;
  costUsd: number;
}

/** What the stores give the report about one week (and the day after its end, for outcomes). */
export interface ReportSources {
  publishEvents(projectId: string, from: Date, to: Date): Promise<PublishEvent[]>;
  recordCounts(projectId: string, from: Date, to: Date): Promise<{ collection: string; count: number }[]>;
  costTotals(projectId: string, from: Date, to: Date): Promise<CostTotal[]>;
  monitorRunsBetween(projectId: string, from: Date, to: Date): Promise<MonitorRun[]>;
  actionMetricsBetween(projectId: string, from: Date, to: Date): Promise<ActionMetric[]>;
}

export interface ReportStore {
  /** Stores a week's report once; false when that week already has one. */
  saveReport(projectId: string, report: WeeklyReport): Promise<boolean>;
  getReport(projectId: string, week: string): Promise<WeeklyReport | null>;
  /** The stored weeks, newest first. */
  listReports(projectId: string, limit: number): Promise<{ week: string; generatedAt: string }[]>;
}

/* ------------------------------------------------------------------------------------------ */
/* The report                                                                                 */
/* ------------------------------------------------------------------------------------------ */

export interface ReportProblem {
  kind: string;
  target: string;
  problem: string;
}

export interface ChangeOutcome {
  at: string;
  action: PublishEvent["action"];
  versionId: string;
  changeSetId: string | null;
  intent: string | null;
  actor: string;
  rung: number | null;
  riskClass: string | null;
  /** A later rollback in the week left this version, or a later publish rolled back past it. */
  rolledBack: boolean;
  /** Monitor targets failing in the first run after it that passed in the last run before. */
  introduced: string[];
  /** Monitor targets failing in the last run before it that pass in the first run after. */
  cleared: string[];
  before: { errorRate: number | null; p95Ms: number | null };
  after: { errorRate: number | null; p95Ms: number | null };
}

/** An agent's change and what was measured of it (M4-6). */
export interface AgentChange {
  id: string;
  at: string;
  /** Contacts removed, and marked when a tainted run wrote it. */
  intent: string;
  agent: string;
  changeClass: string;
  evidence: Evidence[];
  costUsd: number | null;
  /** kept, rolled_back, rejected, superseded, or open (no outcome yet). */
  outcome: "kept" | "rolled_back" | "rejected" | "superseded" | "open";
  /** The breach of a rollback, or the kind of a rejection. */
  detail: string | null;
}

export interface ActionReport extends ActionSummary {
  objectives: { p95Ms: number; errorRate: number } | null;
  /** What missed its objectives; empty when met, or when there were too few calls to judge. */
  missed: string[];
}

export interface WeeklyReport {
  week: string;
  from: string;
  to: string;
  generatedAt: string;
  checks: {
    monitorRuns: number;
    seoRuns: number;
    /** Problems seen in any run this week. */
    found: ReportProblem[];
    /** Targets that failed this week and pass in the last run. */
    fixed: string[];
    /** Problems in the last run of the week. */
    open: ReportProblem[];
  };
  changes: ChangeOutcome[];
  /** The agents' change sets proposed this week, with their evidence, cost, and outcome (M4-6). Absent in reports made before M4-6. */
  agentChanges?: AgentChange[];
  leads: { collection: string; count: number }[];
  /** The week's front-door visits (M3-13); null when the storage keeps none. */
  visitors: null | VisitStats;
  spend: {
    totalUsd: number;
    byScope: { scope: string; costUsd: number }[];
    tokensIn: number;
    tokensOut: number;
    /** The open budget periods when the report was made. */
    budgets: BudgetPeriodState[];
  };
  actions: ActionReport[];
}

export interface ChangeDetails {
  intent: string | null;
  rung: number | null;
  riskClass: string | null;
}

export interface ReportInputs {
  week: string;
  generatedAt: Date;
  events: PublishEvent[];
  changeDetails: (changeSetId: string) => Promise<ChangeDetails | null>;
  /** Monitor and SEO runs from the week, and the day after it, oldest first. */
  runs: MonitorRun[];
  leads: { collection: string; count: number }[];
  costs: CostTotal[];
  budgets: BudgetPeriodState[];
  /** Hourly rows from a day before the week to a day after it. */
  metrics: ActionMetric[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
  actions: readonly ActionDef<any, any>[];
  /** The week's front-door visits, when the storage keeps them. */
  visitors?: VisitStats | null;
  /** The agents' change sets proposed this week (M4-6). */
  agentChanges?: readonly ChangeSetRecord[];
}

const agentChange = (cs: ChangeSetRecord): AgentChange => ({
  id: cs.id,
  at: cs.createdAt,
  intent: payloadIntent(cs.intent, cs.tainted),
  agent: cs.actor.id,
  changeClass: changeClass({ ...cs.classification, routing: false }),
  evidence: cs.evidence,
  costUsd: cs.costUsd,
  outcome: cs.outcome?.kind ?? "open",
  detail:
    cs.outcome?.kind === "rolled_back"
      ? (cs.outcome.breach?.detail ?? "rolled back by hand")
      : cs.outcome?.kind === "rejected"
        ? cs.outcome.rejection
        : null,
});

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const failing = (run: MonitorRun | undefined) => new Set((run?.results ?? []).filter((r) => !r.ok).map((r) => `${r.kind} ${r.target}`));

function window(metrics: readonly ActionMetric[], from: number, to: number) {
  const rows = metrics.filter((m) => {
    const t = Date.parse(m.hour);
    return t >= from && t < to;
  });
  const all = summarize(rows.map((r) => ({ ...r, action: "*" })))[0];
  return { errorRate: all ? all.errorRate : null, p95Ms: all ? all.p95Ms : null };
}

export async function buildWeeklyReport(input: ReportInputs): Promise<WeeklyReport> {
  const { from, to } = weekBounds(input.week);
  const inWeek = (at: string) => {
    const t = Date.parse(at);
    return t >= from.getTime() && t < to.getTime();
  };
  const runs = [...input.runs].sort((a, b) => (a.at < b.at ? -1 : 1));
  const weekRuns = runs.filter((r) => inWeek(r.at));
  const monitorRuns = weekRuns.filter((r) => r.source === "monitor");
  const seoRuns = weekRuns.filter((r) => r.source === "seo");

  // Problems: everything seen this week, and what is still failing in each source's last run.
  const found = new Map<string, ReportProblem>();
  for (const run of weekRuns)
    for (const r of run.results)
      if (!r.ok) for (const p of r.problems) found.set(`${r.kind} ${r.target} ${p}`, { kind: r.kind, target: r.target, problem: p });
  const open: ReportProblem[] = [];
  const stillFailing = new Set<string>();
  for (const last of [monitorRuns.at(-1), seoRuns.at(-1)])
    for (const r of last?.results ?? [])
      if (!r.ok) {
        stillFailing.add(`${r.kind} ${r.target}`);
        for (const p of r.problems) open.push({ kind: r.kind, target: r.target, problem: p });
      }
  const fixed = [...new Set([...found.values()].map((p) => `${p.kind} ${p.target}`))].filter((t) => !stillFailing.has(t)).sort();

  // Changes, and what followed each.
  const events = input.events.filter((e) => inWeek(e.at) && e.env !== "staging").sort((a, b) => (a.at < b.at ? -1 : 1));
  const changes: ChangeOutcome[] = [];
  for (const [i, e] of events.entries()) {
    const t = Date.parse(e.at);
    const before = [...runs].reverse().find((r) => r.source === "monitor" && Date.parse(r.at) <= t);
    const after = runs.find((r) => r.source === "monitor" && Date.parse(r.at) > t);
    const was = failing(before);
    const now = failing(after);
    const details = e.changeSetId ? await input.changeDetails(e.changeSetId) : null;
    const later = events.slice(i + 1);
    changes.push({
      at: e.at,
      action: e.action,
      versionId: e.versionId,
      changeSetId: e.changeSetId,
      intent: details?.intent ?? null,
      actor: e.actor,
      rung: details?.rung ?? null,
      riskClass: details?.riskClass ?? null,
      rolledBack: e.action === "change.publish" && later.some((l) => l.action === "version.rollback"),
      introduced: after ? [...now].filter((x) => !was.has(x)).sort() : [],
      cleared: after ? [...was].filter((x) => !now.has(x)).sort() : [],
      before: window(input.metrics, t - DAY, t),
      after: window(input.metrics, t, t + DAY),
    });
  }

  // Actions against their objectives, over the week.
  const weekMetrics = input.metrics.filter((m) => inWeek(m.hour));
  const summaries = summarize(weekMetrics);
  const ids = [...new Set([...summaries.map((s) => s.action), ...input.actions.filter((a) => a.objectives).map((a) => a.id)])].sort();
  const actions: ActionReport[] = ids.map((id) => {
    const s = summaries.find((x) => x.action === id) ?? { action: id, calls: 0, errors: 0, errorRate: 0, p95Ms: null, costUsd: 0 };
    const def = input.actions.find((a) => a.id === id);
    return { ...s, objectives: def?.objectives ?? null, missed: def ? objectiveProblems(def, s) : [] };
  });

  const byScope = new Map<string, number>();
  let tokensIn = 0;
  let tokensOut = 0;
  for (const c of input.costs) {
    byScope.set(c.scope, round((byScope.get(c.scope) ?? 0) + c.costUsd));
    if (c.kind === "tokens_in") tokensIn += c.quantity;
    if (c.kind === "tokens_out") tokensOut += c.quantity;
  }
  return {
    week: input.week,
    from: from.toISOString(),
    to: to.toISOString(),
    generatedAt: input.generatedAt.toISOString(),
    checks: { monitorRuns: monitorRuns.length, seoRuns: seoRuns.length, found: [...found.values()], fixed, open },
    changes,
    agentChanges: (input.agentChanges ?? []).filter((cs) => inWeek(cs.createdAt)).map(agentChange),
    leads: [...input.leads].sort((a, b) => (a.collection < b.collection ? -1 : 1)),
    visitors: input.visitors ?? null,
    spend: {
      totalUsd: round([...byScope.values()].reduce((a, b) => a + b, 0)),
      byScope: [...byScope]
        .map(([scope, costUsd]) => ({ scope, costUsd }))
        .sort((a, b) => b.costUsd - a.costUsd || (a.scope < b.scope ? -1 : 1)),
      tokensIn,
      tokensOut,
      budgets: input.budgets,
    },
    actions,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Markdown                                                                                   */
/* ------------------------------------------------------------------------------------------ */

/** Text from the graph or a check goes into Markdown as data: no markup it could start. */
const md = (s: string) => s.replace(/[\\`*_[\]<>|#!]/g, (c) => `\\${c}`).replace(/[\r\n]+/g, " ");
const pct = (n: number | null) => (n === null ? "-" : `${(n * 100).toFixed(1)}%`);
const ms = (n: number | null) => (n === null ? "-" : n === Infinity ? "over 30000 ms" : `${n} ms`);
const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;

export function reportMarkdown(r: WeeklyReport): string {
  const out: string[] = [
    `# Week of ${r.week}`,
    "",
    `${r.from.slice(0, 10)} to ${r.to.slice(0, 10)} (UTC). Made ${r.generatedAt.slice(0, 16).replace("T", " ")} UTC.`,
    "",
  ];
  out.push("## Checks", "");
  out.push(
    `${r.checks.monitorRuns} monitor runs and ${r.checks.seoRuns} SEO runs. ${r.checks.found.length} problems found, ${r.checks.fixed.length} fixed, ${r.checks.open.length} open.`,
    "",
  );
  if (r.checks.open.length) {
    out.push("Open:", "");
    for (const p of r.checks.open) out.push(`- ${md(p.target)}: ${md(p.problem)}`);
    out.push("");
  }
  if (r.checks.fixed.length) out.push(`Fixed: ${r.checks.fixed.map(md).join(", ")}.`, "");
  out.push("## Changes", "");
  if (!r.changes.length) out.push("Nothing was published.", "");
  for (const c of r.changes) {
    const what = c.action === "version.rollback" ? "Rolled back" : `Published "${md(c.intent ?? "a change")}"`;
    const cls = c.rung === null ? "" : ` (rung ${c.rung}, ${md(c.riskClass ?? "")})`;
    out.push(`- ${c.at.slice(0, 16).replace("T", " ")} ${what}${cls} by ${md(c.actor)}${c.rolledBack ? ", later rolled back" : ""}.`);
    const follow: string[] = [];
    if (c.introduced.length) follow.push(`new failures: ${c.introduced.map(md).join(", ")}`);
    if (c.cleared.length) follow.push(`cleared: ${c.cleared.map(md).join(", ")}`);
    follow.push(
      `errors ${pct(c.before.errorRate)} to ${pct(c.after.errorRate)}, p95 ${ms(c.before.p95Ms)} to ${ms(c.after.p95Ms)} (24 hours before and after)`,
    );
    out.push(`  After it: ${follow.join("; ")}.`);
  }
  if (r.changes.length) out.push("", "What followed a change is correlation, not proof.", "");
  out.push("## Agent changes", "");
  const agentChanges = r.agentChanges ?? [];
  if (!agentChanges.length) out.push("No agent proposed a change.", "");
  for (const c of agentChanges) {
    const evidence = c.evidence.length ? c.evidence.map((e) => md(Object.values(e).join(" "))).join(", ") : "none given";
    const cost = c.costUsd === null ? "cost unknown" : `USD ${c.costUsd.toFixed(4)}`;
    out.push(
      `- ${c.at.slice(0, 16).replace("T", " ")} ${md(c.agent)}, ${md(c.changeClass)}: "${md(c.intent)}". Evidence: ${evidence}. ${cost}. Outcome: ${c.outcome.replace("_", " ")}${c.detail ? ` (${md(c.detail)})` : ""}.`,
    );
  }
  if (agentChanges.length) out.push("", "Outcomes are measured: kept means its watch found nothing broken in 15 minutes.", "");
  out.push("## Leads", "");
  out.push(r.leads.length ? r.leads.map((l) => `- ${md(l.collection)}: ${l.count}`).join("\n") : "No submissions.", "");
  out.push("## Agent visitors", "");
  out.push(
    r.visitors === null
      ? "Not recorded: this storage keeps no front-door visits."
      : `${r.visitors.total} visits, ${r.visitors.answered} questions answered, ${r.visitors.usedModel} used a model.`,
    "",
  );
  if (r.visitors && r.visitors.total) {
    const surfaces = Object.entries(r.visitors.bySurface).sort(([a], [b]) => (a < b ? -1 : 1));
    out.push(surfaces.map(([surface, n]) => `- ${md(surface)}: ${n}`).join("\n"), "");
    if (r.visitors.unanswered.length) {
      out.push("Questions the site did not answer (the gaps to fill):", "");
      out.push(r.visitors.unanswered.map((u) => `- ${md(u.question)} (${u.count})`).join("\n"), "");
    }
  }
  out.push("## Spend", "");
  out.push(`${usd(r.spend.totalUsd)} this week. Model tokens: ${r.spend.tokensIn} in, ${r.spend.tokensOut} out.`, "");
  for (const s of r.spend.byScope) out.push(`- ${md(s.scope)}: ${usd(s.costUsd)}`);
  if (r.spend.byScope.length) out.push("");
  if (r.spend.budgets.length) {
    out.push("| Budget | Period | Spent | Limit |", "|---|---|---|---|");
    for (const b of r.spend.budgets) out.push(`| ${md(b.scope)} | ${b.period} from ${b.start} | ${usd(b.spentUsd)} | ${usd(b.limitUsd)} |`);
    out.push("");
  } else out.push("No budget limits are set.", "");
  out.push("## Actions", "");
  if (!r.actions.length) out.push("No action calls.", "");
  else {
    out.push("| Action | Calls | Errors | p95 | Objectives | Met |", "|---|---|---|---|---|---|");
    for (const a of r.actions)
      out.push(
        `| ${md(a.action)} | ${a.calls} | ${pct(a.calls ? a.errorRate : null)} | ${ms(a.p95Ms)} | ${a.objectives ? `${a.objectives.p95Ms} ms, ${pct(a.objectives.errorRate)}` : "-"} | ${a.objectives ? (a.missed.length ? "no" : a.calls >= 20 ? "yes" : "too few calls") : "-"} |`,
      );
    out.push("");
    for (const a of r.actions) for (const m of a.missed) out.push(`- ${md(m)}`);
  }
  return `${out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`;
}
