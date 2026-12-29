/**
 * Delivering outbox jobs (BUILD_PLAN M3-3; acceptance A3.5; invariant I6; threat T-14).
 *
 * A record's delivery jobs are stored with it (RecordStore.insertRecord). This worker delivers
 * them, at least once each, through handlers written in the app's code, by job kind:
 *
 *   deliveries: { "lead.notify": async ({ record, idempotencyKey }) => { ... } }
 *
 * - Each run leases a batch of due jobs (OutboxStore.claimJobs). A worker that stops mid-delivery
 *   (a crash, a deploy, a killed process) leaves its jobs leased; once the lease runs out another
 *   run claims them again. Nothing is lost, and the record is never written twice.
 * - An attempt is counted when its delivery starts (OutboxStore.startJob), which also gives that
 *   delivery a whole lease of its own. A job that waited in the batch behind a slow or hanging
 *   receiver until the lease ran out has used no attempt, so it is never dead without being tried.
 * - Jobs never tried go before retries, so a receiver that hangs does not hold new deliveries up
 *   again each time its own are retried.
 * - A job may therefore be delivered more than once. Every delivery carries the job id as its
 *   idempotency key: pass it on (an Idempotency-Key header, a unique column) so the receiver
 *   drops a repeat. A late finish from a stopped worker's claim is ignored.
 * - A failed delivery is retried with exponential backoff (30 s, 1 min, 2 min, ... at most 1 h).
 *   After maxAttempts (default 8) the job is dead: it stays in the outbox, listed for an operator
 *   to read and retry (GET /_enid/api/outbox?status=dead).
 * - A job of a kind with no handler is dead at once, with what to add.
 * - The handler gets the record with its personal fields opened; last_error keeps the handler's
 *   error message, cut to 500 characters, so a handler should not put personal data in errors.
 *
 * Runs use no model and spend no tokens. Handlers call out through the egress guard (M3-9).
 *
 * Costs (M3-10): each attempt has a meter. Its time and outbound bytes are recorded in the cost
 * ledger and charged to the "project" and "delivery:<kind>" budgets; a handler charges outside
 * fees with meter.charge(usd) first. An attempt a budget refuses fails like any other, with a
 * budget_stopped error, and is retried later (a new day's budget, or a raised limit).
 */
import {
  runLimitOf,
  type BudgetStore,
  type ConnectedSites,
  type CostLedger,
  type FieldValue,
  type Id,
  type OutboxJob,
  type OutboxStore,
  type Prices,
  type RecordStore,
  type StoredRecord,
} from "@enidjs/core";
import { noEgress, type EgressFetch } from "./egress";
import { meter, type Meter } from "./meter";
import { KeyError, open, recordContext, type KeyProvider } from "./keys";

/** A record as a delivery handler gets it: personal fields opened. */
export interface DeliveredRecord {
  id: string;
  collection: string;
  /** Every field: the non-personal ones and the opened personal ones. */
  fields: Record<string, FieldValue>;
  consent: StoredRecord["consent"];
  source: string | null;
  createdAt: string;
}

export interface Delivery {
  job: OutboxJob;
  /** The job id. Pass it on, so the receiver can drop a repeat of the same delivery. */
  idempotencyKey: string;
  /** The record the job belongs to, or null if it has none. */
  record: DeliveredRecord | null;
  /** Aborted when the delivery runs past its time limit, or a budget stops it. */
  signal: AbortSignal;
  /** Outbound requests, through the egress guard (M3-9), metered. */
  fetch: EgressFetch;
  /** This attempt's meter: charge(usd) before an outside fee (M3-10). */
  meter: Meter;
  /** Asks the sites this one is connected with (M4-10). Pass idempotencyKey on as the key. */
  sites?: ConnectedSites;
}

export type DeliveryHandler = (delivery: Delivery) => Promise<void>;

export interface OutboxWorkerDeps {
  outbox: OutboxStore;
  records: RecordStore;
  /** Opens personal fields for handlers. Without it, a record with personal fields is not delivered. */
  keys?: KeyProvider;
  /** Handlers by job kind. */
  handlers: Readonly<Record<string, DeliveryHandler>>;
  /** Attempts before a job is dead. Default 8. */
  maxAttempts?: number;
  /** How long a claimed job is held before another run may claim it. Default 5 minutes. */
  leaseMs?: number;
  /** A delivery's time limit; it must be shorter than the lease. Default 30 seconds. */
  timeoutMs?: number;
  /** Delay before attempt n + 1, after attempt n failed. Default backoffMs. */
  backoff?: (attempt: number) => number;
  /** The worker's clock, for the next attempt's time. Default the system clock. */
  now?: () => Date;
  /** The egress guard's fetch for one attempt, metered by its meter. Without it, every outbound request is refused. */
  fetch?: (meter: Meter) => EgressFetch;
  /** Removes secret values from an error before it is stored (the secret broker's redact). */
  redact?: (text: string) => string;
  /** Budgets and run limits (M3-10). Without them, an attempt that costs money is stopped. */
  budgets?: BudgetStore;
  ledger?: CostLedger;
  prices?: Prices;
  /** For Delivery.sites: the connection service's sites(), as the system. */
  sites?: () => ConnectedSites;
}

export interface RunResult {
  sent: number;
  failed: number;
  dead: number;
  /**
   * Claims this run no longer held: its lease ran out before a job's turn (no attempt counted; the
   * job is claimed again), or another run took the job over first (a late finish, ignored).
   */
  stale: number;
}

/** 30 s after the first failure, doubling, at most an hour. */
export const backoffMs = (attempt: number) => Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 3_600_000);

const ERROR_KEPT = 500;
const describe = (e: unknown, redact: (text: string) => string = (t) => t) =>
  redact(e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, ERROR_KEPT);

export function outboxWorker(deps: OutboxWorkerDeps) {
  const maxAttempts = deps.maxAttempts ?? 8;
  const leaseMs = deps.leaseMs ?? 300_000;
  const timeoutMs = deps.timeoutMs ?? 30_000;
  const backoff = deps.backoff ?? backoffMs;
  const now = deps.now ?? (() => new Date());
  if (!(Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 50))
    throw new Error("maxAttempts must be a whole number from 1 to 50.");
  if (!(timeoutMs > 0 && timeoutMs < leaseMs))
    throw new Error(`timeoutMs (${timeoutMs}) must be shorter than leaseMs (${leaseMs}), or a slow delivery would be claimed twice.`);

  async function recordOf(projectId: Id, job: OutboxJob): Promise<DeliveredRecord | null> {
    if (!job.recordId) return null;
    const r = await deps.records.getRecord(projectId, job.recordId);
    if (!r) throw new Error(`Record ${job.recordId} was not found.`);
    let personal: Record<string, FieldValue> = {};
    if (r.pii) {
      if (!deps.keys) throw new KeyError("This record has personal fields and the worker has no records key. Set ENID_RECORDS_KEY.");
      personal = JSON.parse(await open(deps.keys, r.pii, recordContext(projectId, r.collection, r.idempotencyKey))) as typeof personal;
    }
    return {
      id: r.id,
      collection: r.collection,
      fields: { ...r.data, ...personal },
      consent: r.consent,
      source: r.source,
      createdAt: r.createdAt,
    };
  }

  async function deliver(projectId: Id, job: OutboxJob, handler: DeliveryHandler, runLimitUsd: number | null): Promise<void> {
    const record = await recordOf(projectId, job);
    const m = meter({
      projectId,
      scope: `delivery:${job.kind}`,
      runLimitUsd,
      ...(deps.budgets ? { budgets: deps.budgets } : {}),
      ...(deps.ledger ? { ledger: deps.ledger } : {}),
      ...(deps.prices ? { prices: deps.prices } : {}),
    });
    const started = now().getTime();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, m.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`The delivery took longer than ${timeoutMs} ms.`));
      }, timeoutMs);
    });
    try {
      await Promise.race([
        handler({
          job,
          idempotencyKey: job.id,
          record,
          signal,
          fetch: deps.fetch ? deps.fetch(m) : noEgress,
          meter: m,
          // A record another site sent wakes no call to a third one: a connection is not passed on (T-22).
          ...(deps.sites && !record?.source?.startsWith("site:") ? { sites: deps.sites() } : {}),
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
      // Recorded even when a budget refuses it: the time was used. A delivery that finished stands.
      await m.record("compute_ms", Math.max(0, now().getTime() - started));
    }
    // A handler that returns once it is aborted has not delivered: the time limit decides.
    if (controller.signal.aborted) throw new Error(`The delivery took longer than ${timeoutMs} ms.`);
  }

  return {
    /** Claims and delivers up to limit due jobs of a project, one at a time. */
    async runDue(projectId: Id, options: { limit?: number } = {}): Promise<RunResult> {
      const result: RunResult = { sent: 0, failed: 0, dead: 0, stale: 0 };
      const claimedAt = now().getTime();
      const jobs = await deps.outbox.claimJobs(projectId, { limit: options.limit ?? 20, leaseMs, count: false });
      // Read on every run, never kept: an owner's change applies to the next attempt.
      const limits = deps.budgets && jobs.length ? await deps.budgets.budgetLimits(projectId) : [];
      for (const claimed of jobs) {
        // A run ends with its batch's lease: the jobs left are due again then, with no attempt used.
        if (now().getTime() - claimedAt >= leaseMs) {
          result.stale++;
          continue;
        }
        const fail = async (job: OutboxJob, error: string, dead: boolean) => {
          const ok = await deps.outbox.failJob(projectId, job.id, job.attempts, {
            dead,
            nextAttemptAt: new Date(now().getTime() + backoff(job.attempts)),
            error,
          });
          if (!ok) result.stale++;
          else if (dead) result.dead++;
          else result.failed++;
        };
        const handler = Object.hasOwn(deps.handlers, claimed.kind) ? deps.handlers[claimed.kind] : undefined;
        if (!handler) {
          await fail(
            claimed,
            claimed.recordId === null && claimed.kind.startsWith("enid.")
              ? `Kept for the daily digest, not sent: the app has no "${claimed.kind}" handler. Add one to deliveries in createEnidApp to send these too.`
              : `No delivery handler for kind "${claimed.kind}". Add one to deliveries in createEnidApp, then retry the job.`,
            true,
          );
          continue;
        }
        if (claimed.attempts >= maxAttempts) {
          // Still open after its last attempt: that delivery was started, and its worker stopped.
          await fail(claimed, `Stopped after ${maxAttempts} attempts; the last ones ended without a result (the worker stopped).`, true);
          continue;
        }
        // Counts the attempt and renews the lease, if this claim still holds the job. If not, another
        // run has it, and delivering it here would send it twice.
        const job = await deps.outbox.startJob(projectId, claimed, leaseMs);
        if (!job) {
          result.stale++;
          continue;
        }
        try {
          await deliver(projectId, job, handler, runLimitOf(limits, ["project", `delivery:${job.kind}`]));
        } catch (e) {
          await fail(job, describe(e, deps.redact), job.attempts >= maxAttempts);
          continue;
        }
        if (await deps.outbox.completeJob(projectId, job.id, job.attempts)) result.sent++;
        else result.stale++;
      }
      return result;
    },
  };
}

export type OutboxWorker = ReturnType<typeof outboxWorker>;
