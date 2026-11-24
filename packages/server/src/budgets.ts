/**
 * Budgets and runs for operators (BUILD_PLAN M3-10; SPEC §10 and §19.12; threat T-16).
 * Security-critical: change only with tests.
 *
 * Operator routes: GET /_enid/api/budgets (limits and open periods), POST /_enid/api/budgets
 * (set a limit), GET /_enid/api/runs?status= (scheduled runs with their estimates and costs),
 * POST /_enid/api/runs/<id>/approve and /cancel (a run waiting for approval).
 *
 * Every call is decided by decide(). Reading needs analytics.read. Setting a limit and deciding a
 * run spend the owner's money, so they need policy.manage on a security-class decision: an owner
 * or admin, recently re-authenticated (step-up). Agents and outside callers are refused: budgets
 * come from the owner, never from an agent (SPEC §10). Each decision is audited; a limit change is
 * audited by the store in the same transaction (migration 0008).
 */
import {
  budgetLimitProblems,
  decide,
  TASK_RUN_STATUSES,
  type ActorRef,
  type AuditEvent,
  type BudgetLimit,
  type BudgetLimitInput,
  type BudgetPeriodState,
  type BudgetStore,
  type Capability,
  type Classification,
  type Id,
  type PolicyContextProvider,
  type TaskRun,
  type TaskRunStatus,
  type TaskRunStore,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { tokenGuard } from "./policy";

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
/** Spending decisions: computed here, never taken from the caller (rule 5). */
const SPENDING: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };

export class BudgetError extends Error {
  override name = "BudgetError";
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface BudgetServiceDeps {
  budgets: BudgetStore;
  runs: TaskRunStore;
  policy: PolicyContextProvider;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => Date;
}

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function budgetService(deps: BudgetServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const policy = tokenGuard(deps.policy);

  async function allowed(projectId: Id, by: ActorRef, capability: Capability, classification: Classification) {
    const ctx = await policy.policyContext(projectId, by, classification);
    if (!ctx) return { ctx: null, decision: { decision: "deny" as const, reason: "unknown_actor" } };
    return { ctx, decision: decide({ ...ctx, capability, classification }) };
  }

  /** Decides a spending action; refuses anything but allow (there is no approval queue for these). */
  async function spending(projectId: Id, by: ActorRef, action: string, target: string) {
    const { ctx, decision } = await allowed(projectId, by, "policy.manage", SPENDING);
    const actor = ctx?.actor ?? { type: by.type, id: by.id };
    const audit = (d: "allow" | "deny", reason: string) =>
      deps.audit({ at: now().toISOString(), projectId, actor, action, target: target.slice(0, 200), decision: d, reason });
    if (decision.decision !== "allow" || actor.type !== "user") {
      const reason = decision.decision === "allow" ? "not_a_person" : decision.reason;
      await audit("deny", reason);
      throw new PolicyDeniedError(reason);
    }
    return { actor, audit };
  }

  async function reading(projectId: Id, by: ActorRef) {
    const { decision } = await allowed(projectId, by, "analytics.read", READ);
    if (decision.decision !== "allow") throw new PolicyDeniedError(decision.reason);
  }

  return {
    /** The limits and the open periods, with what each has spent. */
    async status(projectId: Id, by: ActorRef): Promise<{ limits: BudgetLimit[]; periods: BudgetPeriodState[] }> {
      await reading(projectId, by);
      return { limits: await deps.budgets.budgetLimits(projectId), periods: await deps.budgets.budgetPeriods(projectId) };
    },

    /** Sets one limit. The store applies it to the open period at once and audits it. */
    async setLimit(projectId: Id, by: ActorRef, input: unknown): Promise<{ limits: BudgetLimit[]; periods: BudgetPeriodState[] }> {
      const problems = budgetLimitProblems(input);
      if (problems.length) throw new BudgetError(problems.join(" "));
      const limit = input as BudgetLimitInput;
      const { actor } = await spending(projectId, by, "budget.set", `${limit.scope} ${limit.period} ${limit.limitUsd}`);
      await deps.budgets.setBudgetLimit(projectId, limit, actor.id);
      return { limits: await deps.budgets.budgetLimits(projectId), periods: await deps.budgets.budgetPeriods(projectId) };
    },

    /** Scheduled runs, newest first, with their estimates, costs, and who decided them. */
    async runs(projectId: Id, by: ActorRef, query: { status?: string; limit?: number } = {}): Promise<{ runs: TaskRun[] }> {
      if (query.status !== undefined && !(TASK_RUN_STATUSES as readonly string[]).includes(query.status))
        throw new BudgetError(`status is one of ${TASK_RUN_STATUSES.join(", ")}.`);
      const limit = query.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new BudgetError("limit must be a whole number from 1 to 500.");
      await reading(projectId, by);
      return { runs: await deps.runs.listTaskRuns(projectId, limit, query.status as TaskRunStatus | undefined) };
    },

    /** Approves or cancels a run that is waiting for approval; an approved run starts on the next tick. */
    async decideRun(projectId: Id, by: ActorRef, runId: string, decision: "approved" | "cancelled"): Promise<{ decided: boolean }> {
      if (!RUN_ID.test(runId)) throw new BudgetError("A run id is a UUID, as GET /_enid/api/runs lists it.");
      const action = decision === "approved" ? "run.approve" : "run.cancel";
      const { actor, audit } = await spending(projectId, by, action, `run:${runId}`);
      const decided = await deps.runs.decideTaskRun(projectId, runId, decision, actor.id);
      await audit("allow", decided ? "owner_decided" : "not_waiting");
      return { decided };
    },
  };
}

export type BudgetService = ReturnType<typeof budgetService>;
