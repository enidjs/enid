/**
 * The weekly report, built and kept (BUILD_PLAN M3-12). Deterministic: no model, no tokens.
 *
 * The built-in schedule enid.report runs every Monday at 07:00 UTC and stores the report for the
 * week that just ended; a second builder for the same week stores nothing. Operators read stored
 * weeks, and can build any week on demand as a preview, which is not stored.
 *
 * Operator routes: GET /_enid/api/reports (stored weeks), GET /_enid/api/reports/<week>
 * (?format=md for Markdown), GET /_enid/api/reports/preview?week=<week>. Reading needs
 * analytics.read: the report holds counts and check messages, never record contents.
 */
import {
  buildWeeklyReport,
  decide,
  lastWeekOf,
  weekBounds,
  weekProblem,
  type ActionDef,
  type ActorRef,
  type BudgetStore,
  type ChangeSetStore,
  type Classification,
  type Id,
  type PolicyContextProvider,
  type ReportSources,
  type ReportStore,
  type VisitStats,
  type WeeklyReport,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { tokenGuard } from "./policy";

const DAY = 86_400_000;

export interface ReporterDeps {
  projectId: Id;
  sources: ReportSources;
  store: ReportStore;
  changeSets: Pick<ChangeSetStore, "getChangeSet"> & Partial<Pick<ChangeSetStore, "listAgentChanges">>;
  budgets?: Pick<BudgetStore, "budgetPeriods">;
  /** Front-door visits (M3-13); without it the report's visitors section is null. */
  visits?: { visitStats(projectId: Id, from: Date, to: Date): Promise<VisitStats | null> };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
  actions?: readonly ActionDef<any, any>[];
  now?: () => Date;
}

export class ReportError extends Error {
  override name = "ReportError";
}

export function weeklyReporter(deps: ReporterDeps) {
  const now = deps.now ?? (() => new Date());

  async function build(week: string): Promise<WeeklyReport> {
    const problem = weekProblem(week);
    if (problem) throw new ReportError(problem);
    const { from, to } = weekBounds(week);
    if (from.getTime() > now().getTime()) throw new ReportError(`The week of ${week} has not started yet.`);
    const p = deps.projectId;
    // A day either side: what came just before the first change and just after the last one.
    const [events, runs, leads, costs, metrics, budgets, visitors, agentChanges] = await Promise.all([
      deps.sources.publishEvents(p, from, to),
      deps.sources.monitorRunsBetween(p, new Date(from.getTime() - DAY), new Date(to.getTime() + DAY)),
      deps.sources.recordCounts(p, from, to),
      deps.sources.costTotals(p, from, to),
      deps.sources.actionMetricsBetween(p, new Date(from.getTime() - DAY), new Date(to.getTime() + DAY)),
      deps.budgets ? deps.budgets.budgetPeriods(p) : Promise.resolve([]),
      deps.visits ? deps.visits.visitStats(p, from, to) : Promise.resolve(null),
      deps.changeSets.listAgentChanges ? deps.changeSets.listAgentChanges(p, from.toISOString(), 500) : Promise.resolve([]),
    ]);
    return buildWeeklyReport({
      week,
      generatedAt: now(),
      events,
      runs,
      leads,
      costs,
      metrics,
      budgets,
      visitors,
      agentChanges,
      actions: deps.actions ?? [],
      changeDetails: async (id) => {
        const cs = await deps.changeSets.getChangeSet(p, id);
        return cs ? { intent: cs.intent, rung: cs.classification.rung, riskClass: cs.classification.riskClass } : null;
      },
    });
  }

  return {
    build,
    /** Builds and stores the week that ended most recently, unless it is stored already. */
    async buildAndStore(week = lastWeekOf(now())): Promise<{ week: string; stored: boolean }> {
      if (await deps.store.getReport(deps.projectId, week)) return { week, stored: false };
      return { week, stored: await deps.store.saveReport(deps.projectId, await build(week)) };
    },
  };
}

export type WeeklyReporter = ReturnType<typeof weeklyReporter>;

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

export function reportService(deps: { reporter: WeeklyReporter; store: ReportStore; policy: PolicyContextProvider }) {
  const policy = tokenGuard(deps.policy);
  async function reading(projectId: Id, by: ActorRef) {
    const ctx = await policy.policyContext(projectId, by, READ);
    const d = ctx
      ? decide({ ...ctx, capability: "analytics.read", classification: READ })
      : { decision: "deny" as const, reason: "unknown_actor" };
    if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
  }
  return {
    async list(projectId: Id, by: ActorRef, limit = 20) {
      await reading(projectId, by);
      return { reports: await deps.store.listReports(projectId, Math.min(Math.max(Number.isInteger(limit) ? limit : 20, 1), 200)) };
    },
    /** A stored week, or null when that week has none. */
    async get(projectId: Id, by: ActorRef, week: string): Promise<WeeklyReport | null> {
      const problem = weekProblem(week);
      if (problem) throw new ReportError(problem);
      await reading(projectId, by);
      return deps.store.getReport(projectId, week);
    },
    /** Any week built now, from the live data; not stored. */
    async preview(projectId: Id, by: ActorRef, week: string): Promise<WeeklyReport> {
      await reading(projectId, by);
      return deps.reporter.build(week);
    },
  };
}

export type ReportService = ReturnType<typeof reportService>;
