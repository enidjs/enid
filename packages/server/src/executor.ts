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
 * Ticks call no model and spend no tokens unless a task does so through the ModelGateway.
 * Agents' own schedule triggers start runs with the M4 runner.
 */
import { latestSlot, parseCron, type CronSchedule, type Id, type TaskRunStore } from "@enidjs/core";
import { noEgress, type EgressFetch } from "./egress";
import type { OutboxWorker, RunResult } from "./outbox";

export interface ScheduledTask {
  /** Five-field cron, UTC, e.g. "0 9 * * 1". */
  cron: string;
  /** fetch sends outbound requests through the egress guard (M3-9). */
  run(ctx: { projectId: Id; slot: Date; signal: AbortSignal; fetch: EgressFetch }): Promise<void>;
  /** Default 60 000; at most 600 000. */
  timeoutMs?: number;
}

export interface TaskOutcome {
  task: string;
  /** The slot considered, or null when the task is not due within the look-back. */
  slot: string | null;
  /** ran: this tick ran it; claimed: another tick has it; failed: it ran and threw or timed out. */
  status: "ran" | "failed" | "claimed" | "not_due";
  error?: string;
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
  /** The egress guard's fetch for tasks. Without it, every outbound request is refused. */
  fetch?: EgressFetch;
  /** Removes secret values from an error before it is stored (the secret broker's redact). */
  redact?: (text: string) => string;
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

  async function runTask(name: string, task: ScheduledTask, slot: Date): Promise<TaskOutcome> {
    const controller = new AbortController();
    const limit = task.timeoutMs ?? 60_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        task.run({ projectId: deps.projectId, slot, signal: controller.signal, fetch: deps.fetch ?? noEgress }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Schedule "${name}" took longer than ${limit} ms.`));
          }, limit);
        }),
      ]);
      if (controller.signal.aborted) throw new Error(`Schedule "${name}" took longer than ${limit} ms.`);
      await deps.runs.finishTaskRun(deps.projectId, name, slot, { ok: true });
      return { task: name, slot: slot.toISOString(), status: "ran" };
    } catch (e) {
      const error = describe(e, deps.redact);
      await deps.runs.finishTaskRun(deps.projectId, name, slot, { ok: false, error });
      return { task: name, slot: slot.toISOString(), status: "failed", error };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    /** Runs what is due now: one batch of deliveries, then each task's latest slot if unclaimed. */
    async tick(): Promise<TickResult> {
      const at = now();
      const outbox = deps.outbox ? await deps.outbox.runDue(deps.projectId, { limit: deps.outboxBatch ?? 50 }) : null;
      const outcomes: TaskOutcome[] = [];
      for (const [name, { cron, task }] of schedules) {
        const slot = latestSlot(cron, at);
        if (!slot) {
          outcomes.push({ task: name, slot: null, status: "not_due" });
          continue;
        }
        if (!(await deps.runs.claimTaskSlot(deps.projectId, name, slot))) {
          outcomes.push({ task: name, slot: slot.toISOString(), status: "claimed" });
          continue;
        }
        outcomes.push(await runTask(name, task, slot));
      }
      return { at: at.toISOString(), outbox, tasks: outcomes };
    },
  };
}

export type Executor = ReturnType<typeof executor>;
