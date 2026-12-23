/**
 * The run meter (BUILD_PLAN M3-10; SPEC §10 and §19.12; threat T-16): what one run (a scheduled
 * task, a delivery attempt, an agent run) uses, recorded in the cost ledger and charged to its
 * budgets, with a hard stop. Security-critical: change only with tests.
 *
 * - charge(usd) is for an outside fee, before it is incurred: if a budget or the run limit
 *   refuses, nothing is charged, the run is stopped, and BudgetStoppedError is thrown.
 * - record(kind, quantity) is for what has been used (time, bytes through the egress guard),
 *   priced by the app's price table. It is always written to the ledger, since it happened; if a
 *   budget refuses it, the run is stopped. Overshoot is bounded by that one entry.
 * - A stopped run stays stopped: its signal is aborted, and every later charge and outbound
 *   request is refused. Its status becomes budget_stopped.
 * - A charge of zero touches no budget. Model tokens are charged the same way from M4-1.
 */
import { costOf, type BudgetStore, type CostEntry, type CostLedger, type Id, type MeteredKind, type Prices } from "@enidjs/core";

export class BudgetStoppedError extends Error {
  override name = "BudgetStoppedError";
  readonly code = "budget_stopped";
  constructor(
    message: string,
    readonly scope: string,
    /** The run's own limit refused it, not a budget: waiting never helps, so the run is not tried again (R2-4). */
    readonly perRun = false,
  ) {
    super(message);
  }
}

export interface Meter {
  readonly runId: string;
  /** The scopes this run's spending is charged to: "project" and the run's own. */
  readonly scopes: readonly string[];
  /** Aborted when the run is stopped by a budget. */
  readonly signal: AbortSignal;
  /** Charges an outside fee, in USD, before it is incurred. Throws BudgetStoppedError if refused. */
  charge(usd: number): Promise<void>;
  /** Records what was used. Returns false when a budget refused it (the run is then stopped). */
  record(kind: MeteredKind, quantity: number): Promise<boolean>;
  /**
   * Reserves a model call's worst case before the call (M4-1): against the run limit and, all or
   * nothing, every budget the run is charged to. Throws BudgetStoppedError if refused.
   */
  reserve(usd: number): Promise<Reservation>;
  /** Settles a reservation with what the call cost (at most what was reserved); the rest is refunded. */
  settle(reservation: Reservation, actualUsd: number): Promise<void>;
  /** Writes a settled model call to the cost ledger: its tokens, and its cost under its reservation. */
  chargeModel(call: { model: string; tokensIn: number; tokensOut: number; usd: number; overReservedUsd?: number }): Promise<void>;
  /** What the run has cost so far, in USD. */
  costUsd(): number;
  /** Why the run was stopped, or null. */
  stopped(): BudgetStoppedError | null;
}

/** A reservation the meter holds, settled once. */
export interface Reservation {
  readonly id: string;
  readonly usd: number;
}

export interface MeterDeps {
  projectId: Id;
  /** The run's own scope, e.g. "task:report.weekly", "delivery:lead.crm", "agent:core.seo". */
  scope: string;
  runId?: string;
  budgets?: BudgetStore;
  ledger?: CostLedger;
  prices?: Prices;
  /** The most this run may spend, in USD; null for no run limit. */
  runLimitUsd?: number | null;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const fix = (scope: string) =>
  scope === "project"
    ? "An owner sets one with enid budget set project month <usd> (or day)."
    : `An owner can raise it with enid budget set ${scope} day <usd> (or month).`;

export function meter(deps: MeterDeps): Meter {
  const runId = deps.runId ?? globalThis.crypto.randomUUID();
  const scopes = deps.scope === "project" ? ["project"] : ["project", deps.scope];
  const controller = new AbortController();
  let cost = 0;
  let stoppedBy: BudgetStoppedError | null = null;

  const stop = (e: BudgetStoppedError) => {
    stoppedBy ??= e;
    if (!controller.signal.aborted) controller.abort(stoppedBy);
    return stoppedBy;
  };

  /** Charges usd to the run limit and the budgets; returns the refusal, or null. */
  async function spend(usd: number): Promise<BudgetStoppedError | null> {
    const runLimit = deps.runLimitUsd ?? null;
    if (runLimit !== null && cost + usd > runLimit + 1e-9)
      return new BudgetStoppedError(
        `budget_stopped: this run would spend more than its run limit of $${runLimit}. An owner can raise it with enid budget set ${deps.scope} run <usd>.`,
        deps.scope,
        true,
      );
    if (!deps.budgets)
      return new BudgetStoppedError("budget_stopped: this app has no budget storage, so nothing that costs money runs.", "project");
    const r = await deps.budgets.spend(deps.projectId, scopes, usd);
    if (r.ok) return null;
    return new BudgetStoppedError(
      r.reason === "no_budget"
        ? `budget_stopped: the project has no budget, so nothing that costs money runs. ${fix("project")}`
        : `budget_stopped: the budget for ${r.scope} is spent. ${fix(r.scope)}`,
      r.scope,
    );
  }

  const ledger = async (kind: CostEntry["kind"], quantity: number, usd: number) =>
    deps.ledger?.recordCost({ projectId: deps.projectId, scope: deps.scope, kind, quantity, costUsd: usd, runId });

  return {
    runId,
    scopes,
    signal: controller.signal,
    async charge(usd: number) {
      if (!(typeof usd === "number" && Number.isFinite(usd) && usd >= 0))
        throw new TypeError("charge(usd): usd is a non-negative number of dollars.");
      if (stoppedBy) throw stoppedBy;
      const amount = round(usd);
      if (amount > 0) {
        const refused = await spend(amount);
        if (refused) throw stop(refused);
      }
      cost = round(cost + amount);
      await ledger("third_party", 1, amount);
    },
    async record(kind: MeteredKind, quantity: number) {
      if (!(typeof quantity === "number" && Number.isFinite(quantity) && quantity >= 0)) return stoppedBy === null;
      const usd = costOf(kind, quantity, deps.prices);
      const refused = usd > 0 && !stoppedBy ? await spend(usd) : null;
      cost = round(cost + usd);
      await ledger(kind, quantity, usd);
      if (refused) stop(refused);
      return stoppedBy === null;
    },
    async reserve(usd: number) {
      if (!(typeof usd === "number" && Number.isFinite(usd) && usd >= 0))
        throw new TypeError("reserve(usd): usd is a non-negative number of dollars.");
      if (stoppedBy) throw stoppedBy;
      const amount = round(usd);
      const runLimit = deps.runLimitUsd ?? null;
      if (runLimit !== null && cost + amount > runLimit + 1e-9)
        throw stop(
          new BudgetStoppedError(
            `budget_stopped: this call's worst case would take the run past its run limit of $${runLimit}. An owner can raise it with enid budget set ${deps.scope} run <usd>.`,
            deps.scope,
            true,
          ),
        );
      const store = deps.budgets;
      if (!store?.reserve || !store.settle)
        throw stop(new BudgetStoppedError("budget_stopped: this app's budget storage cannot reserve, so no model call runs.", "project"));
      const r = await store.reserve(deps.projectId, scopes, amount);
      if (!r.ok)
        throw stop(
          new BudgetStoppedError(
            r.reason === "no_budget"
              ? `budget_stopped: the project has no budget, so no model call runs. ${fix("project")}`
              : `budget_stopped: the budget for ${r.scope} cannot cover this call's worst case ($${amount}). ${fix(r.scope)}`,
            r.scope,
          ),
        );
      cost = round(cost + amount);
      return { id: r.reservation as string, usd: amount };
    },
    async settle(reservation: Reservation, actualUsd: number) {
      const actual = round(Math.min(Math.max(0, actualUsd), reservation.usd));
      await deps.budgets?.settle?.(deps.projectId, reservation.id, actual);
      cost = round(cost - (reservation.usd - actual));
    },
    async chargeModel(call) {
      await ledger("tokens_in", call.tokensIn, 0);
      await ledger("tokens_out", call.tokensOut, round(call.usd));
      // Beyond the reservation: it happened, so it is charged and recorded; a refusal stops the run.
      const over = round(Math.max(0, call.overReservedUsd ?? 0));
      if (over > 0) {
        const refused = stoppedBy ? null : await spend(over);
        cost = round(cost + over);
        if (refused) stop(refused);
      }
    },
    costUsd: () => cost,
    stopped: () => stoppedBy,
  };
}

/** A meter for code that has no run (tests, one-off calls): records nothing and refuses any fee. */
export const unmetered = (projectId: Id, scope = "project"): Meter => meter({ projectId, scope });
