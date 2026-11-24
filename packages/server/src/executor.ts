/**
 * The executor (BUILD_PLAN M3-8; SPEC §3.2, D11): runs a project's due work, once per tick.
 *
 * Due work is the outbox (a batch of deliveries) and the scheduled tasks declared in code:
 *
 *   createEnidApp({ schedules: { "report.weekly": { cron: "0 9 * * 1", run: async ({ slot }) => { ... } } } })
 *
 * - The same tick serves every executor: POST /_enid/tick from cron (`tick`), `enid worker`
 *   calling that route, and the in-process timer in development (`inline`).
 * - Each task runs its latest due slot (the newest minute its cron matches, up to a week back),
 *   at most once: the slot is claimed atomically (TaskRunStore), so overlapping ticks and several
 *   instances do not run it twice, and a tick that comes late runs the slot it missed once.
 * - A task has a time limit (default 60 s, at most 10 minutes); its signal is aborted when the
 *   limit passes, and the run is recorded as failed. A failed task does not stop the others.
 * - A run that stopped mid-way (a crash, a deploy) stays "running" for its slot; the next slot
 *   runs as usual. Tasks should be safe to run again for a later slot.
 *
 * Costs (M3-10). Each run has a meter: its time and its outbound bytes are recorded in the cost
 * ledger and charged to the "project" and "task:<name>" budgets, and a task charges outside fees
 * with meter.charge(usd) before incurring them. A run a budget refuses is stopped (its signal is
 * aborted) and recorded as budget_stopped. A task may give estimateUsd; when that is above its
 * run limit, the slot waits for a person (waiting_approval), and the next tick after an approval
 * runs it, with the approved estimate as its limit.
 *
 * Ticks call no model and spend no tokens unless a task does so through the ModelGateway.
 * Agents' own schedule triggers start runs with the M4 runner.
 */
import {
  latestSlot,
  MAX_LIMIT_USD,
  parseCron,
  runLimitOf,
  type BudgetLimit,
  type BudgetStore,
  type CostLedger,
  type CronSchedule,
  type Id,
  type Prices,
  type TaskRunStore,
} from "@enidjs/core";
import { noEgress, type EgressFetch } from "./egress";
import { BudgetStoppedError, meter, type Meter } from "./meter";
import type { OutboxWorker, RunResult } from "./outbox";

export interface TaskContext {
  projectId: Id;
  slot: Date;
  /** Aborted when the time limit passes or a budget stops the run. */
  signal: AbortSignal;
  /** Outbound requests, through the egress guard (M3-9), metered. */
  fetch: EgressFetch;
  /** This run's meter: charge(usd) before an outside fee. */
  meter: Meter;
}

export interface ScheduledTask {
  /** Five-field cron, UTC, e.g. "0 9 * * 1". */
  cron: string;
  run(ctx: TaskContext): Promise<void>;
  /** Default 60 000; at most 600 000. */
  timeoutMs?: number;
  /** What one run may cost, in USD. Above the task's run limit, each run waits for approval. */
  estimateUsd?: number;
}

export interface TaskOutcome {
  task: string;
  /** The slot considered, or null when the task is not due within the look-back. */
  slot: string | null;
  /**
   * ran: this tick ran it; claimed: another tick has it; failed: it ran and threw or timed out;
   * waiting_approval: its estimate is above its run limit; budget_stopped: a budget refused it.
   */
  status: "ran" | "failed" | "claimed" | "not_due" | "waiting_approval" | "budget_stopped";
  error?: string;
  /** The run, for approving it or reading its costs. */
  runId?: string;
  estimateUsd?: number;
  costUsd?: number;
}

export interface TickResult {
  at: string;
  outbox: RunResult | null;
  tasks: TaskOutcome[];
}

export interface ExecutorDeps {
  projectId: Id;
  runs: TaskRunStore;
  outbox?: OutboxWorker;
  tasks?: Readonly<Record<string, ScheduledTask>>;
  /** Deliveries per tick. Default 50. */
  outboxBatch?: number;
  now?: () => Date;
  /** The egress guard's fetch for a run, metered by its meter. Without it, every outbound request is refused. */
  fetch?: (meter: Meter) => EgressFetch;
  /** Removes secret values from an error before it is stored (the secret broker's redact). */
  redact?: (text: string) => string;
  /** Budgets and run limits (M3-10). Without them, a run that costs money is stopped. */
  budgets?: BudgetStore;
  ledger?: CostLedger;
  prices?: Prices;
}

const TASK_NAME = /^[a-z][a-z0-9._-]{0,63}$/;

/** Checks scheduled tasks as an app declares them; each problem is a sentence that says what to change. */
export function scheduleProblems(tasks: Readonly<Record<string, ScheduledTask>>): string[] {
  const out: string[] = [];
  for (const [name, t] of Object.entries(tasks)) {
    if (!TASK_NAME.test(name))
      out.push(`Schedule "${name}": a name is lowercase letters, digits, ".", "_" and "-", starting with a letter.`);
    const c = parseCron(t.cron);
    if (!c.ok) out.push(`Schedule "${name}": ${c.error}`);
    if (typeof t.run !== "function") out.push(`Schedule "${name}": give it a run function.`);
    if (t.timeoutMs !== undefined && !(Number.isInteger(t.timeoutMs) && t.timeoutMs >= 100 && t.timeoutMs <= 600_000))
      out.push(`Schedule "${name}": timeoutMs is a whole number of milliseconds from 100 to 600000.`);
    if (
      t.estimateUsd !== undefined &&
      !(typeof t.estimateUsd === "number" && Number.isFinite(t.estimateUsd) && t.estimateUsd >= 0 && t.estimateUsd <= MAX_LIMIT_USD)
    )
      out.push(`Schedule "${name}": estimateUsd is a number of dollars from 0 to ${MAX_LIMIT_USD}.`);
  }
  return out;
}

const describe = (e: unknown, redact: (text: string) => string = (t) => t) =>
  redact(e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 500);

export function executor(deps: ExecutorDeps) {
  const tasks = deps.tasks ?? {};
  const problems = scheduleProblems(tasks);
  if (problems.length) throw new Error(problems.join(" "));
  const schedules = new Map<string, { cron: CronSchedule; task: ScheduledTask }>(
    Object.entries(tasks).map(([name, task]) => [
      name,
      { cron: (parseCron(task.cron) as { ok: true; schedule: CronSchedule }).schedule, task },
    ]),
  );
  const now = deps.now ?? (() => new Date());

  async function runTask(name: string, task: ScheduledTask, slot: Date, runId: string, runLimitUsd: number | null): Promise<TaskOutcome> {
    const m = meter({
      projectId: deps.projectId,
      scope: `task:${name}`,
      runId,
      runLimitUsd,
      ...(deps.budgets ? { budgets: deps.budgets } : {}),
      ...(deps.ledger ? { ledger: deps.ledger } : {}),
      ...(deps.prices ? { prices: deps.prices } : {}),
    });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, m.signal]);
    const limit = task.timeoutMs ?? 60_000;
    const started = now().getTime();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let error: unknown = null;
    try {
      await Promise.race([
        task.run({ projectId: deps.projectId, slot, signal, fetch: deps.fetch ? deps.fetch(m) : noEgress, meter: m }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Schedule "${name}" took longer than ${limit} ms.`));
          }, limit);
        }),
      ]);
      if (controller.signal.aborted) throw new Error(`Schedule "${name}" took longer than ${limit} ms.`);
    } catch (e) {
      error = e;
    } finally {
      clearTimeout(timer);
    }
    await m.record("compute_ms", Math.max(0, now().getTime() - started));
    const costUsd = m.costUsd();
    const base = {
      task: name,
      slot: slot.toISOString(),
      runId,
      costUsd,
      ...(task.estimateUsd !== undefined ? { estimateUsd: task.estimateUsd } : {}),
    };
    const stopped = m.stopped() ?? (error instanceof BudgetStoppedError ? error : null);
    if (stopped) {
      const text = describe(stopped, deps.redact);
      await deps.runs.finishTaskRun(deps.projectId, name, slot, { ok: false, error: text, budgetStopped: true, costUsd });
      return { ...base, status: "budget_stopped", error: text };
    }
    if (error !== null) {
      const text = describe(error, deps.redact);
      await deps.runs.finishTaskRun(deps.projectId, name, slot, { ok: false, error: text, costUsd });
      return { ...base, status: "failed", error: text };
    }
    await deps.runs.finishTaskRun(deps.projectId, name, slot, { ok: true, costUsd });
    return { ...base, status: "ran" };
  }

  return {
    /** Runs what is due now: one batch of deliveries, then each task's approved runs and latest slot. */
    async tick(): Promise<TickResult> {
      const at = now();
      const outbox = deps.outbox ? await deps.outbox.runDue(deps.projectId, { limit: deps.outboxBatch ?? 50 }) : null;
      // Read on every tick, never kept: an owner's change applies to the next run.
      const limits: BudgetLimit[] = deps.budgets && schedules.size ? await deps.budgets.budgetLimits(deps.projectId) : [];
      const outcomes: TaskOutcome[] = [];
      for (const [name, { cron, task }] of schedules) {
        const runLimit = runLimitOf(limits, ["project", `task:${name}`]);
        for (const approved of await deps.runs.startApprovedRuns(deps.projectId, name)) {
          const cap = Math.max(runLimit ?? 0, approved.estimateUsd ?? 0);
          outcomes.push(await runTask(name, task, new Date(approved.slot), approved.id, cap));
        }
        const slot = latestSlot(cron, at);
        if (!slot) {
          outcomes.push({ task: name, slot: null, status: "not_due" });
          continue;
        }
        const runId = globalThis.crypto.randomUUID();
        const wait = runLimit !== null && task.estimateUsd !== undefined && task.estimateUsd > runLimit;
        const claim = { id: runId, waitForApproval: wait, ...(task.estimateUsd !== undefined ? { estimateUsd: task.estimateUsd } : {}) };
        if (!(await deps.runs.claimTaskSlot(deps.projectId, name, slot, claim))) {
          outcomes.push({ task: name, slot: slot.toISOString(), status: "claimed" });
          continue;
        }
        if (wait) {
          outcomes.push({
            task: name,
            slot: slot.toISOString(),
            status: "waiting_approval",
            runId,
            estimateUsd: task.estimateUsd as number,
          });
          continue;
        }
        outcomes.push(await runTask(name, task, slot, runId, runLimit));
      }
      return { at: at.toISOString(), outbox, tasks: outcomes };
    },
  };
}

export type Executor = ReturnType<typeof executor>;
