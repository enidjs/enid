/**
 * "Could not try" is not "tried and failed" (R2-4): when a model call fails because the model did
 * not answer, or because no budget covered it, nothing was asked, so nothing is known about the
 * work itself. The run is tried again later, a set number of times, and only then does it end.
 *
 * - The gateway still never retries. These are the runs' own waits: no call is made and no token is
 *   spent while one waits, and every try is reserved from the budgets like any other call.
 * - A refusal, an answer that cannot be read, and a run's own spending limit are not waits: the model
 *   was asked, or asking again would only pass the limit.
 */
import type { RunQuery, RunRetry, RunStore, RunSummary } from "@enidjs/core";
import { ModelError } from "./gateway";

const MINUTE = 60_000;

/** How long after each failed try the next one is made, while the model does not answer: five more tries, in under nine hours. */
export const OUTAGE_WAITS_MS: readonly number[] = [2 * MINUTE, 10 * MINUTE, 30 * MINUTE, 120 * MINUTE, 360 * MINUTE];
/** With no budget left: after an hour (an hour's limit is over, or the owner raised one), then once the next UTC day's budget is open. */
export const BUDGET_TRIES = 2;
/** The built-in agents look back this far for what waits: longer than any wait. */
export const RETRY_WINDOW_MS = 3 * 24 * 60 * MINUTE;

/** Whether a budget refused the call (the meter's BudgetStoppedError). */
export const isBudgetStop = (e: unknown): e is Error =>
  e instanceof Error && (e.name === "BudgetStoppedError" || (e as { code?: unknown }).code === "budget_stopped");

/** Why a model call could not be tried, or null when it was tried (or can never be). */
export function couldNotTry(e: unknown): RunRetry["why"] | null {
  if (isBudgetStop(e)) return (e as { perRun?: unknown }).perRun === true ? null : "budget";
  return e instanceof ModelError && e.code === "provider" ? "outage" : null;
}

/** When to try again after `count` failed tries in a row, or null when that was the last. */
export function nextTry(why: RunRetry["why"], count: number, now: Date): string | null {
  if (why === "outage") {
    const wait = OUTAGE_WAITS_MS[count - 1];
    return wait === undefined ? null : new Date(now.getTime() + wait).toISOString();
  }
  if (count > BUDGET_TRIES) return null;
  if (count === 1) return new Date(now.getTime() + 60 * MINUTE).toISOString();
  // Five minutes into the next UTC day, when a day's budget opens again (0008).
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 5)).toISOString();
}

/** The wait after one more failed try, or null when it was the last. `before` is the failed tries in a row until now. */
export function waitAfter(why: RunRetry["why"], before: number, now: Date, about?: readonly string[]): RunRetry | null {
  const at = nextTry(why, before + 1, now);
  return at ? { why, count: before + 1, at, ...(about?.length ? { about: about.slice(0, 50) } : {}) } : null;
}

/** What happened, for a run's error: read by the owner in the list of runs. */
export function waitText(why: RunRetry["why"], retry: RunRetry | null): string {
  const what = why === "budget" ? "The agent's budget is used up" : "The AI model did not answer";
  return retry ? `${what}. It tries again at ${retry.at}.` : `${what}, and it was tried as often as it may be.`;
}

/** An install's runs in the retry window, newest first. */
export async function recentRuns(
  runs: Pick<RunStore, "listRuns">,
  projectId: string,
  agentNode: string,
  now: Date,
  limit = 500,
): Promise<RunSummary[]> {
  const q: RunQuery = { agentNode, since: new Date(now.getTime() - RETRY_WINDOW_MS), limit };
  return runs.listRuns(projectId, q);
}
