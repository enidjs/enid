/**
 * Writes to a backend Enid does not own (BUILD_PLAN B1-5; proposal §4.4; threats T-47, T-51).
 *
 * A connector write is not a change set: Enid cannot preview it or roll it back. It is a backend
 * operation, recorded once and never changed, followed by the steps that happen to it, each also
 * recorded once and never changed:
 *
 *   pending  -> approved -> started -> succeeded | failed | uncertain
 *            -> rejected
 *
 * - An operation has at most one decision (approved or rejected), one start, and one end. The store
 *   refuses a second one, so two workers or two clicks never send the same write twice: whoever
 *   records "started" first makes the call, and nobody else does.
 * - A write that timed out after it was sent ends "uncertain". It is never retried: the owner sees
 *   it and checks the backend. Double-sending an invoice is worse than asking.
 * - An operation that started and never ended (the process stopped mid-call) stays "started": it
 *   is not retried either.
 * - The sentence a person approves (`says`) is the operation's template filled from the validated
 *   input (fillSays), never text a model wrote.
 *
 * Allowances. The owner may let one agent run one write operation without asking, up to a number
 * a day ("enid allow site-manager to use billing.sendReminder without asking, up to 20 a day"). An
 * allowance:
 * - names one agent and one operation, exactly: there is no wildcard (T-54);
 * - never covers a delete, and never a tainted run (decide() refuses those first);
 * - counts the day's uses from the stored operations, in UTC days;
 * - ends by itself after any of its operations is rejected, fails, or ends uncertain, as autonomy
 *   is demoted after a rejection. Granting it again (a new `since`) starts it afresh.
 */
import { z } from "zod";
import type { ActorType, Classification, Id } from "./contracts";

export const BACKEND_STEPS = ["approved", "rejected", "started", "succeeded", "failed", "uncertain"] as const;
export type BackendStep = (typeof BACKEND_STEPS)[number];

/** Where an operation stands, from its steps. */
export type BackendStatus = "pending" | BackendStep;

/** A sealed value (AES-GCM), as personal fields are stored. */
export interface SealedValue {
  ciphertext: string;
  keyId: string;
}

export interface NewBackendOperation {
  id: Id;
  projectId: Id;
  /** The connector's name, as "billing". */
  connector: string;
  /** The operation's name within its connector, as "sendReminder". */
  operation: string;
  kind: "write" | "delete";
  /**
   * The validated input and the filled sentence, in the clear when the operation sends no personal
   * data. When it does, both are sealed together in `sealed`, and these are null.
   */
  input: Record<string, unknown> | null;
  says: string | null;
  sealed: SealedValue | null;
  actor: { type: ActorType; id: Id };
  runId: Id | null;
  /** The calling run had read untrusted content. (decide() refuses a tainted write; kept as evidence.) */
  tainted: boolean;
  /** The Idempotency-Key the call sends, when the operation declares one. */
  idempotencyKey: string | null;
  /** Set when an allowance approved it: counted against that allowance's day. */
  viaAllowance: boolean;
  createdAt: string;
}

export interface BackendStepRecord {
  operationId: Id;
  step: BackendStep;
  /** Who: a person's "user:<id>", "allowance", "caller" (the caller's own right), or "system:connector". */
  by: string;
  /** A short reason: the person's for a rejection, an error code for a failure. At most 500 characters. */
  reason: string | null;
  /** The backend's HTTP status, when it answered. */
  status: number | null;
  at: string;
}

export interface BackendOperation extends NewBackendOperation {
  status: BackendStatus;
  steps: BackendStepRecord[];
}

/** The status an operation's steps give it. */
export function backendStatus(steps: readonly Pick<BackendStepRecord, "step">[]): BackendStatus {
  const has = (s: BackendStep) => steps.some((x) => x.step === s);
  for (const end of ["succeeded", "failed", "uncertain"] as const) if (has(end)) return end;
  if (has("started")) return "started";
  if (has("rejected")) return "rejected";
  if (has("approved")) return "approved";
  return "pending";
}

/** The slot each step takes: a slot holds one step per operation. */
export const stepSlot = (step: BackendStep): "decision" | "start" | "end" =>
  step === "approved" || step === "rejected" ? "decision" : step === "started" ? "start" : "end";

/** The step that must already be there: a start needs an approval, an end needs a start. */
export const stepNeeds = (step: BackendStep): BackendStep | null =>
  step === "started" ? "approved" : stepSlot(step) === "end" ? "started" : null;

/**
 * How decide() sees a backend write, from its kind alone (never from a caller): a change to data
 * outside the app; a delete is destructive and rung 3, so a person needs step-up to run or approve
 * it, and no allowance covers it.
 */
export const backendClassification = (kind: "write" | "delete"): Classification =>
  kind === "delete"
    ? { rung: 3, riskClass: "data", destructive: true, routing: false, touched: [] }
    : { rung: 2, riskClass: "data", destructive: false, routing: false, touched: [] };

/* ------------------------------------------------------------------------------------------ */
/* Allowances                                                                                 */
/* ------------------------------------------------------------------------------------------ */

const OPERATION_ID = /^[a-z][a-z0-9-]{0,39}\.[A-Za-z][A-Za-z0-9_]{0,63}$/;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export const BackendAllowance = z
  .object({
    /** The agent's actor id, exactly. */
    agent: z.string().regex(AGENT_ID, "agent is an agent's id, as agent:site-manager"),
    /** The operation's id, exactly, as "billing.sendReminder". No wildcard. */
    operation: z.string().regex(OPERATION_ID, 'operation is one operation\'s id, as "billing.sendReminder"; there is no wildcard'),
    /** Uses a UTC day, 1 to 1000. */
    perDay: z.number().int().min(1).max(1000),
    /** When it was granted: uses and failures before this do not count. */
    since: z.iso.datetime(),
  })
  .strict();
export type BackendAllowance = z.infer<typeof BackendAllowance>;

/** The start of the UTC day a moment falls in, as an ISO string. */
export const utcDayStart = (at: Date): string =>
  new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())).toISOString();

/** How an allowance stands now, from the stored operations. */
export interface AllowanceUse {
  /** Operations it approved since the later of `since` and the start of today (UTC). */
  usedToday: number;
  /** One of its operations since `since` was rejected, failed, or ended uncertain: it has ended. */
  ended: boolean;
}

/* ------------------------------------------------------------------------------------------ */
/* The store                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export const BACKEND_LIST_LIMIT = 100;

/** An allowance as the store checks it when it records an operation. */
export interface AllowanceCheck {
  perDay: number;
  since: string;
  dayStart: string;
}

/** Where backend operations live: the site's own database, per project, under row-level security. */
export interface BackendOperationStore {
  /**
   * Records an operation. With `allowance`, it is recorded only if the allowance has not ended and
   * has a use left today, checked in the same step as the insert, so two calls at once never both
   * take the last use: false when it has none.
   */
  insertBackendOperation(op: NewBackendOperation, allowance?: AllowanceCheck): Promise<boolean>;
  /**
   * Records one step. False when its slot is already taken (the operation was already decided,
   * started, or ended), or the step it needs is missing. Nothing is ever changed or removed.
   */
  appendBackendStep(projectId: Id, step: BackendStepRecord): Promise<boolean>;
  getBackendOperation(projectId: Id, id: Id): Promise<BackendOperation | null>;
  /** Newest first, a page at a time, optionally in one status. */
  listBackendOperations(
    projectId: Id,
    query?: { status?: BackendStatus; limit?: number; cursor?: string | null },
  ): Promise<{ items: BackendOperation[]; next: string | null }>;
  /** How one allowance of an agent for one operation ("billing.sendReminder") stands. */
  allowanceUse(projectId: Id, agent: Id, connector: string, operation: string, since: string, dayStart: string): Promise<AllowanceUse>;
}
