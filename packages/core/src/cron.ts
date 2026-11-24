/**
 * Cron schedules (BUILD_PLAN M3-8): the five standard fields, in UTC.
 *
 *   minute hour day-of-month month day-of-week      e.g. "0 9 * * 1" is 09:00 UTC every Monday
 *
 * Each field is "*", a number, a range "a-b", a step on either ("*" or "a-b" followed by "/n"),
 * or a list of those, "1,15,30". Day of week is 0–7 (0 and 7 are Sunday). When both day fields
 * are restricted, a day matches either one, as in standard cron. Names (MON, JAN) and the
 * extensions @daily, L, W, and # are not accepted; the error says what to write.
 *
 * A schedule has slots: the minutes it matches. latestSlot gives the most recent slot up to now,
 * so an executor that ticks less often than the schedule runs each due slot once, catching up
 * only the latest one it missed.
 */

export interface CronSchedule {
  readonly source: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  /** Whether the day-of-month and day-of-week fields were restricted (not "*"). */
  readonly dayRestricted: boolean;
  readonly weekdayRestricted: boolean;
}

export type CronResult = { ok: true; schedule: CronSchedule } | { ok: false; error: string };

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;

function field(text: string, f: (typeof FIELDS)[number]): Set<number> | string {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) return `the ${f.name} field "${text}" is not valid: use *, a number, a range like 1-5, a step like */15, or a list like 1,15`;
    const step = m[4] === undefined ? 1 : Number(m[4]);
    const lo = m[1] === "*" ? f.min : Number(m[2]);
    const hi = m[1] === "*" ? f.max : m[3] === undefined ? (m[4] === undefined ? lo : f.max) : Number(m[3]);
    if (step < 1) return `the ${f.name} field "${text}" has a step of 0`;
    if (lo < f.min || hi > f.max || lo > hi) return `the ${f.name} field "${text}" is outside ${f.min}-${f.max}`;
    for (let v = lo; v <= hi; v += step) out.add(f.name === "day of week" && v === 7 ? 0 : v);
  }
  return out;
}

/** Parses a five-field cron expression, or says what is wrong with it. */
export function parseCron(source: string): CronResult {
  if (typeof source !== "string" || source.length > 100)
    return { ok: false, error: "A schedule is a cron expression of at most 100 characters." };
  const parts = source.trim().split(/\s+/);
  if (parts.length !== 5)
    return {
      ok: false,
      error: `"${source}" has ${parts.length} fields; a schedule has five: minute hour day-of-month month day-of-week, e.g. "0 9 * * 1".`,
    };
  const sets: Set<number>[] = [];
  for (const [i, f] of FIELDS.entries()) {
    const s = field(parts[i] as string, f);
    if (typeof s === "string") return { ok: false, error: `In "${source}", ${s}.` };
    sets.push(s);
  }
  return {
    ok: true,
    schedule: {
      source,
      minutes: sets[0] as Set<number>,
      hours: sets[1] as Set<number>,
      days: sets[2] as Set<number>,
      months: sets[3] as Set<number>,
      weekdays: sets[4] as Set<number>,
      dayRestricted: parts[2] !== "*",
      weekdayRestricted: parts[4] !== "*",
    },
  };
}

/** Whether a schedule matches a minute (UTC; seconds are ignored). */
export function cronMatches(s: CronSchedule, at: Date): boolean {
  if (!s.minutes.has(at.getUTCMinutes()) || !s.hours.has(at.getUTCHours()) || !s.months.has(at.getUTCMonth() + 1)) return false;
  const dom = s.days.has(at.getUTCDate());
  const dow = s.weekdays.has(at.getUTCDay());
  // Standard cron: with both day fields restricted, either may match.
  if (s.dayRestricted && s.weekdayRestricted) return dom || dow;
  return dom && dow;
}

/**
 * The most recent minute up to `now` that the schedule matches, looking back at most
 * `lookbackMinutes` (default a week), or null. This is the slot an executor runs once.
 */
export function latestSlot(s: CronSchedule, now: Date, lookbackMinutes = 7 * 24 * 60): Date | null {
  const t = new Date(now.getTime());
  t.setUTCSeconds(0, 0);
  for (let i = 0; i <= lookbackMinutes; i++) {
    if (cronMatches(s, t)) return new Date(t.getTime());
    t.setUTCMinutes(t.getUTCMinutes() - 1);
  }
  return null;
}

/* ------------------------------------------------------------------------------------------ */
/* Claiming slots                                                                             */
/* ------------------------------------------------------------------------------------------ */

/**
 * How a run stands. A run claimed with waitForApproval starts as waiting_approval (its estimate is
 * above its run limit, M3-10); a person approves or cancels it; an approved run is started by the
 * next tick. budget_stopped: a budget refused its spending.
 */
export const TASK_RUN_STATUSES = ["waiting_approval", "approved", "running", "succeeded", "failed", "cancelled", "budget_stopped"] as const;
export type TaskRunStatus = (typeof TASK_RUN_STATUSES)[number];

/** One run of a scheduled task, for one slot. */
export interface TaskRun {
  /** A UUID, for approving the run and for its cost entries. */
  id: string;
  task: string;
  /** The slot, as an ISO time (a whole minute, UTC). */
  slot: string;
  status: TaskRunStatus;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** What the task said the run would cost, if it said. */
  estimateUsd: number | null;
  /** What the run spent, as charged to its budgets. */
  costUsd: number;
  /** "user:<id>" for a run a person approved or cancelled. */
  decidedBy: string | null;
}

export interface TaskRunClaim {
  /** The run's id, a UUID the caller makes. Default: one the store makes. */
  id?: string;
  estimateUsd?: number;
  /** Claim the slot as waiting_approval instead of running. */
  waitForApproval?: boolean;
}

export type TaskRunOutcome =
  | { ok: true; costUsd?: number }
  | { ok: false; error: string; costUsd?: number; budgetStopped?: boolean }
  /** M3-8 callers. */
  | { ok: boolean; error?: string };

/**
 * Where scheduled runs are recorded. Claiming a slot is atomic: of any number of ticks or
 * workers that try at once, exactly one gets it, so a slot runs at most once.
 */
export interface TaskRunStore {
  /** True for the one caller that claims this task's slot. */
  claimTaskSlot(projectId: string, task: string, slot: Date, claim?: TaskRunClaim): Promise<boolean>;
  /** Records how a claimed run ended. Only a running run is finished. */
  finishTaskRun(projectId: string, task: string, slot: Date, outcome: TaskRunOutcome): Promise<void>;
  /** Recent runs, newest first; only those with this status when it is given. */
  listTaskRuns(projectId: string, limit: number, status?: TaskRunStatus): Promise<TaskRun[]>;
  /** Approves or cancels a waiting run. False when there is no such waiting run. */
  decideTaskRun(projectId: string, runId: string, decision: "approved" | "cancelled", userId: string): Promise<boolean>;
  /** Moves a task's approved runs to running and returns them; each is returned to one caller only. */
  startApprovedRuns(projectId: string, task: string): Promise<TaskRun[]>;
}
