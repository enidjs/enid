/**
 * The post-publish watch and evolution history (BUILD_PLAN M4-6; SPEC §5.4 step 7, §19.7; design
 * E9; threat T-17).
 *
 * The watch: an agent's publish is followed by zero-token probes of the routes and forms it
 * touched, at 1, 5, and 15 minutes. Each probe is compared with itself on the version before the
 * publish (the baseline), so a site that was already failing does not trip it. A breach is any of:
 * - a probe that passed on the baseline (or did not exist there) and fails now;
 * - a page whose render time is above twice its baseline, and at least 200 ms more;
 * - the action error rate since the publish above twice the rate before it, with at least 5 errors.
 * On a breach, the system rolls back to the version before the watched publish, and to no other.
 * A person's publish is watched only when the owner turns that on, and is never rolled back.
 *
 * Evolution history: each change set records its evidence (what prompted it), its checks (what
 * covered it), the proposing run's cost, and its outcome, set once.
 */
import { z } from "zod";
import type { MonitorResult } from "./action-contracts";
import type { ActorRef, RejectionKind } from "./changeset-store";
import type { Finding, Id, VersionId } from "./contracts";

/* ------------------------------------------------------------------------------------------ */
/* Evidence, checks, outcome                                                                  */
/* ------------------------------------------------------------------------------------------ */

const Ref = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, "an id: letters, digits, and . _ : -, at most 128");

/** What prompted a change (SPEC §19.7). Ids and names only: no free text. */
export const Evidence = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("monitor_run"), runId: Ref }).strict(),
  z.object({ kind: z.literal("scanner_finding"), key: Ref }).strict(),
  z.object({ kind: z.literal("watch"), watchId: Ref }).strict(),
  z.object({ kind: z.literal("metric"), name: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/) }).strict(),
  z.object({ kind: z.literal("owner_request") }).strict(),
  /** A regression the API Maintenance agent is repairing (M4-13): its key. */
  z.object({ kind: z.literal("regression"), key: Ref }).strict(),
]);
export type Evidence = z.infer<typeof Evidence>;
export const EvidenceList = z.array(Evidence).max(20);

export type FindingStep = Finding["step"];
/** What covered a change: its findings by validation step, and its watch. */
export interface Checks {
  findings: Partial<Record<FindingStep, { errors: number; warnings: number }>>;
  watch?: { checks: number; probes: number; failed: number };
}

/** A change's findings, counted by step. */
export function checksOf(findings: readonly Finding[], watch?: Checks["watch"]): Checks {
  const out: Checks["findings"] = {};
  for (const f of findings) {
    const c = (out[f.step] ??= { errors: 0, warnings: 0 });
    if (f.level === "error") c.errors++;
    else c.warnings++;
  }
  return watch ? { findings: out, watch } : { findings: out };
}

export interface Breach {
  kind: "probe" | "slow" | "errors";
  /** The probe's target ("form:form:quote", "render:page:home"), or "actions". */
  target: string;
  /** What was measured, as a sentence. */
  detail: string;
}

/** How a change ended (set once). */
export type Outcome =
  | { kind: "kept"; at: string }
  | { kind: "rolled_back"; at: string; breach: Breach | null }
  | { kind: "rejected"; at: string; rejection: RejectionKind }
  | { kind: "superseded"; at: string; by: VersionId | null };
export const OUTCOME_KINDS = ["kept", "rolled_back", "rejected", "superseded"] as const;

/* ------------------------------------------------------------------------------------------ */
/* The watch                                                                                  */
/* ------------------------------------------------------------------------------------------ */

/** Minutes after the publish at which the probes run. */
export const WATCH_MINUTES = [1, 5, 15] as const;
/** A render-time breach needs at least this much more than the baseline, as well as twice it. */
export const SLOW_MARGIN_MS = 200;
/** Errors since the publish needed before the error rate can breach. */
export const MIN_ERRORS = 5;

export interface ErrorCounts {
  calls: number;
  errors: number;
}

export interface WatchBaseline {
  /** The probes on the version before the publish. */
  probes: MonitorResult[];
  /** Action calls and errors in the hour before the publish. */
  before: ErrorCounts;
  /** Action calls and errors already counted in the publish's hour at the start, subtracted later. */
  atStart: ErrorCounts;
}

export interface WatchCheck {
  at: string;
  probes: MonitorResult[];
  /** Action calls and errors from the publish's hour on, as counted at this check. */
  errors: ErrorCounts;
}

export type WatchStatus = "watching" | "kept" | "rolled_back" | "breached" | "superseded";
export type WatchEnv = "production" | "staging";

export interface Watch {
  id: Id;
  projectId: Id;
  changeSetId: Id;
  env: WatchEnv;
  /** The watched version, and the one it replaced: the only version a rollback may go to. */
  version: VersionId;
  previousVersion: VersionId;
  /** Who proposed the change. */
  author: ActorRef;
  /** True for an agent's change; a person's change is never rolled back automatically. */
  autoRollback: boolean;
  /** The probe targets: pages, routes, and forms the change touched. */
  targets: string[];
  startedAt: string;
  checksDone: number;
  nextCheckAt: string | null;
  baseline: WatchBaseline;
  results: WatchCheck[];
  status: WatchStatus;
  breach: Breach | null;
  closedAt: string | null;
}

export type NewWatch = Omit<Watch, "id" | "checksDone" | "results" | "status" | "breach" | "closedAt">;

export interface WatchUpdate {
  checksDone: number;
  nextCheckAt: string | null;
  results: WatchCheck[];
  status: WatchStatus;
  breach: Breach | null;
  closedAt: string | null;
}

export interface WatchStore {
  createWatch(w: NewWatch): Promise<Id>;
  getWatch(projectId: Id, id: Id): Promise<Watch | null>;
  /** Open watches whose next check is at or before `at`, oldest first. */
  dueWatches(projectId: Id, at: string, limit: number): Promise<Watch[]>;
  /** Open watches on one environment. */
  openWatches(projectId: Id, env: WatchEnv): Promise<Watch[]>;
  /**
   * Watches closed as breached at or after `since` (a person's change broke a probe and was not
   * rolled back), newest first, at most 100 (M4-13: the API Maintenance agent's second trigger).
   */
  breachedWatches(projectId: Id, since: string, limit: number): Promise<Watch[]>;
  /**
   * Applies `update` only while the watch is open and has done `checksDone` checks: two ticks
   * cannot both act on one check. False, changing nothing, otherwise.
   */
  advanceWatch(projectId: Id, id: Id, checksDone: number, update: WatchUpdate): Promise<boolean>;
}

const key = (r: MonitorResult) => `${r.kind}|${r.target}`;

/** A probe result as a watch keeps it: at most three problems of 300 characters. */
export const keptProbe = (r: MonitorResult): MonitorResult => ({
  kind: r.kind,
  target: r.target.slice(0, 200),
  ok: r.ok,
  problems: r.problems.slice(0, 3).map((p) => p.slice(0, 300)),
  ms: Math.max(0, Math.round(r.ms)),
});

/** The first breach in a check, measured against the baseline, or null. Pure. */
export function findBreach(baseline: WatchBaseline, check: Pick<WatchCheck, "probes" | "errors">): Breach | null {
  const before = new Map(baseline.probes.map((p) => [key(p), p]));
  for (const p of check.probes) {
    const b = before.get(key(p));
    // A probe that was failing before the publish is the site's state, not the change's doing.
    if (b && !b.ok) continue;
    if (!p.ok)
      return {
        kind: "probe",
        target: p.target,
        detail: `${p.target} ${b ? "passed before the publish and" : "is new and"} fails now: ${p.problems[0] ?? "failed"}`.slice(0, 500),
      };
    if (b && p.kind === "page" && p.ms > 2 * b.ms && p.ms - b.ms >= SLOW_MARGIN_MS)
      return { kind: "slow", target: p.target, detail: `${p.target} took ${p.ms} ms to render, against ${b.ms} ms before the publish.` };
  }
  const errors = check.errors.errors - baseline.atStart.errors;
  const calls = check.errors.calls - baseline.atStart.calls;
  if (errors >= MIN_ERRORS) {
    const rate = errors / Math.max(calls, errors, 1);
    const rateBefore = baseline.before.errors / Math.max(baseline.before.calls, 1);
    if (rate > 2 * rateBefore)
      return {
        kind: "errors",
        target: "actions",
        detail: `Actions failed ${errors} times in ${calls} calls since the publish (${(rate * 100).toFixed(1)}%), against ${(rateBefore * 100).toFixed(1)}% in the hour before.`,
      };
  }
  return null;
}
