/**
 * Budgets and prices (BUILD_PLAN M3-10; SPEC §10 and §19.12; invariant I5; threat T-16). Pure code:
 * the scopes and periods a limit can have, the store a host provides, and how a quantity is priced.
 *
 * - A limit is set by an owner per scope and period. "hour", "day" and "month" are hard caps:
 *   spending is charged to every open period of a scope at once, or to none. "hour" (UTC) is the
 *   circuit breaker for a run that loops: it stops within the hour, not the day. "run" is the most one run
 *   may spend; a run estimated above it waits for a person to approve it.
 * - A run's spending goes to "project" and to the run's own scope ("task:<name>",
 *   "delivery:<kind>", "agent:<id>"). The project must have a day or month limit before anything
 *   that costs money runs (deny by default); a run's own scope is capped only if it has one.
 * - A charge of zero touches no budget, so routine work with no priced units never needs one.
 */
import type { CostEntry } from "./changeset-store";

export const BUDGET_PERIODS = ["hour", "day", "month", "run"] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];

const SCOPE = /^(project|ask-endpoint|(agent|task|delivery|link):[a-z0-9][a-z0-9._:-]{0,127})$/;
export const MAX_LIMIT_USD = 1_000_000;

/** Why a scope cannot have a budget, or null. The same rule as the budget_limits table. */
export function budgetScopeProblem(scope: unknown): string | null {
  if (typeof scope === "string" && SCOPE.test(scope)) return null;
  return `"${String(scope).slice(0, 80)}" is not a budget scope. Use project, ask-endpoint, agent:<id>, task:<name>, delivery:<kind>, or link:<id>.`;
}

export interface BudgetLimitInput {
  scope: string;
  period: BudgetPeriod;
  limitUsd: number;
}

/** Problems with a limit someone wants to set, each a sentence that says what to change. */
export function budgetLimitProblems(input: unknown): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return ['Send { "scope": "project", "period": "month", "limitUsd": 20 }.'];
  const o = input as Record<string, unknown>;
  const out: string[] = [];
  for (const k of Object.keys(o))
    if (k !== "scope" && k !== "period" && k !== "limitUsd") out.push(`"${k}" is not a budget field. Use scope, period, and limitUsd.`);
  const scope = budgetScopeProblem(o.scope);
  if (scope) out.push(scope);
  if (!BUDGET_PERIODS.includes(o.period as BudgetPeriod)) out.push(`period is hour, day, month, or run.`);
  const n = o.limitUsd;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > MAX_LIMIT_USD || Math.round(n * 1e6) / 1e6 !== n)
    out.push(`limitUsd is a number of dollars from 0 to ${MAX_LIMIT_USD}, with at most 6 decimals.`);
  return out;
}

export interface BudgetLimit extends BudgetLimitInput {
  /** "user:<id>": who set it. */
  setBy: string;
  setAt: string;
}

/** One open period of a scope's budget. */
export interface BudgetPeriodState {
  scope: string;
  period: "hour" | "day" | "month";
  /** The period's first day, YYYY-MM-DD (UTC); for an hour, YYYY-MM-DDTHH (UTC). */
  start: string;
  limitUsd: number;
  spentUsd: number;
}

export type SpendResult = { ok: true } | { ok: false; scope: string; reason: "no_budget" | "exhausted" };

/** Where limits and open periods live. Spending is atomic and never exceeds a limit (I5). */
export interface BudgetStore {
  /**
   * Charges amountUsd to this hour's, today's and this month's budget of every listed scope that
   * has one, all or nothing. "project", when listed, must have one: without it nothing is charged.
   */
  spend(projectId: string, scopes: readonly string[], amountUsd: number): Promise<SpendResult>;
  /**
   * Reserves amountUsd as spend does (all or nothing, every listed scope's open periods), and
   * records which budget rows it took from, so settle can return the difference to the same rows
   * even after midnight (M4-1: a model call's worst case, before the call).
   */
  reserve?(projectId: string, scopes: readonly string[], amountUsd: number): Promise<SpendResult & { reservation?: string }>;
  /**
   * Settles a reservation with what was actually spent (at most what was reserved), and refunds
   * the difference. A reservation is settled once. Returns the refund in USD.
   */
  settle?(projectId: string, reservation: string, actualUsd: number): Promise<number>;
  budgetLimits(projectId: string): Promise<BudgetLimit[]>;
  /** The open periods (today's and this month's) of every scope that has one. */
  budgetPeriods(projectId: string): Promise<BudgetPeriodState[]>;
  /** Sets a limit and records who set it in the audit log. Callers decide who may first. */
  setBudgetLimit(projectId: string, limit: BudgetLimitInput, userId: string): Promise<void>;
}

/** The most one run in these scopes may spend: the lowest "run" limit among them, or null. */
export function runLimitOf(limits: readonly BudgetLimit[], scopes: readonly string[]): number | null {
  const runLimits = limits.filter((l) => l.period === "run" && scopes.includes(l.scope)).map((l) => l.limitUsd);
  return runLimits.length ? Math.min(...runLimits) : null;
}

/* ------------------------------------------------------------------------------------------ */
/* Prices                                                                                     */
/* ------------------------------------------------------------------------------------------ */

/** Prices for the units a run uses, in USD. Every price is 0 unless the app sets it. */
export interface Prices {
  /** Per millisecond of a run's time. */
  computeMsUsd?: number;
  /** Per gigabyte sent or received through the egress guard. */
  egressGbUsd?: number;
  /** Per gigabyte uploaded and stored. */
  storageGbUsd?: number;
}

const PRICE_KEYS = ["computeMsUsd", "egressGbUsd", "storageGbUsd"] as const;

/** Problems with a price table, each a sentence that says what to change. */
export function pricesProblems(prices: unknown): string[] {
  if (!prices || typeof prices !== "object" || Array.isArray(prices)) return ["prices is { computeMsUsd, egressGbUsd, storageGbUsd }."];
  const out: string[] = [];
  for (const [k, v] of Object.entries(prices)) {
    if (!(PRICE_KEYS as readonly string[]).includes(k)) out.push(`prices.${k} is not a price. Use ${PRICE_KEYS.join(", ")}.`);
    else if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1000)
      out.push(`prices.${k} is a number of dollars from 0 to 1000.`);
  }
  return out;
}

export type MeteredKind = Exclude<CostEntry["kind"], "third_party">;

/** The cost of a quantity of a unit, rounded to a millionth of a dollar. Units with no price cost 0. */
export function costOf(kind: MeteredKind, quantity: number, prices: Prices = {}): number {
  const per =
    kind === "compute_ms"
      ? (prices.computeMsUsd ?? 0)
      : kind === "egress"
        ? (prices.egressGbUsd ?? 0) / 1e9
        : kind === "storage"
          ? (prices.storageGbUsd ?? 0) / 1e9
          : 0;
  return Math.round(quantity * per * 1e6) / 1e6;
}
