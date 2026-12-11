/**
 * Agent runs (M4-2): the store the runner keeps its runs in, over the `runs` table (0001, 0016).
 *
 * - A run names the agent node that installs it, holds a lease while it runs (at most the
 *   manifest's maxConcurrency live leases per agent; an expired lease frees its place), and keeps
 *   a checkpoint of at most 1 MiB between ticks.
 * - Its taint is one-way (the database refuses to clear it) and is read fresh on every policy
 *   decision for an actor with that run id, never cached (AGENTS.md rule 3).
 */
import { z } from "zod";
import { AutonomyLevel, Capability, type Id } from "./contracts";
import { AgentEventName } from "./memory";

/**
 * An agent node's data: the install (M4-2). The agent it runs ("id@version"), the capabilities
 * the owner granted (a run gets only those its manifest also asks for), and its autonomy. Checked
 * strictly when a change set is validated; an agent node is a security-class change.
 */
export const AgentInstall = z
  .object({
    agent: z.string().regex(/^[a-z0-9][a-z0-9.-]*@\d+\.\d+\.\d+$/),
    // Deny by default: an install that grants nothing grants nothing, and starts at L1.
    grants: z.array(Capability).max(30).default([]),
    autonomy: AutonomyLevel.default("L1"),
    /**
     * Persistent features (M4-15), each off unless the owner turns it on in this node, which is a
     * security-class change set. memory: the install keeps memory (episodes, the owner's
     * preferences, and facts if it is granted memory.write); absent or false, nothing is written or read.
     */
    memory: z.boolean().optional(),
    /** The site's events that start a run of this install, at most one per event window (absent: none). */
    events: z.array(AgentEventName).max(8).optional(),
  })
  .strict()
  .refine((i) => new Set(i.events ?? []).size === (i.events ?? []).length, "List each event once.");
export type AgentInstall = z.infer<typeof AgentInstall>;

/** The most bytes of JSON a run's checkpoint may hold (0016 checks it too). */
export const MAX_CHECKPOINT_BYTES = 1024 * 1024;

export type RunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "budget_stopped"
  | "stopped"
  | "max_turns"
  | "max_tool_calls"
  | "max_seconds";

/** A run's last status: it holds no lease and never runs again. */
export const FINAL_RUN_STATUSES: readonly RunStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
  "budget_stopped",
  "stopped",
  "max_turns",
  "max_tool_calls",
  "max_seconds",
];

export interface RunRecord {
  id: Id;
  projectId: Id;
  /** The agent node that installs the agent, e.g. "agent:copy". */
  agentNode: string;
  /** The agent it runs (its manifest id): leases are counted per agent, across installs. */
  agent: string | null;
  trigger: Record<string, unknown>;
  idempotencyKey: string;
  status: RunStatus;
  tainted: boolean;
  checkpoint: unknown;
  costUsd: number;
  error: string | null;
  leaseUntil: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface NewRun {
  agentNode: string;
  /** The agent's manifest id. */
  agent?: string;
  trigger: Record<string, unknown>;
  /** One run per key: a repeated trigger finds the run it already started. */
  idempotencyKey: string;
}

/** The stop-agents switch (SECURITY-MODEL section 8), stored with the project, like freeze. */
export interface AgentSwitch {
  agentsStopped(projectId: Id): Promise<boolean>;
  setAgentsStopped(projectId: Id, stopped: boolean): Promise<void>;
}

export interface RunStore {
  /** Creates a queued run, or returns the one this key already created. */
  createRun(projectId: Id, run: NewRun): Promise<{ id: Id; created: boolean }>;
  getRun(projectId: Id, runId: Id): Promise<RunRecord | null>;
  /** Runs not yet finished, oldest first: queued ones, and running ones whose lease has expired. */
  dueRuns(projectId: Id, limit: number): Promise<RunRecord[]>;
  /**
   * Takes the run's lease for `holder` until `until`, as one step: only if the run is not
   * finished, its lease is free (or expired, or already this holder's), and fewer than
   * `maxConcurrency` other runs of the same agent hold a live lease. Sets it running.
   */
  acquireLease(projectId: Id, runId: Id, lease: { holder: Id; until: Date; maxConcurrency: number }): Promise<boolean>;
  /** Saves the checkpoint and cost, and extends the lease, only while `holder` holds it. Refuses more than 1 MiB. */
  checkpointRun(projectId: Id, runId: Id, holder: Id, state: { checkpoint: unknown; costUsd: number; until: Date }): Promise<boolean>;
  /** Marks the run tainted. One-way; marking it again is a no-op. */
  taintRun(projectId: Id, runId: Id): Promise<void>;
  /** The run's taint as stored now, or null when there is no such run. Never cached. */
  runTainted(projectId: Id, runId: Id): Promise<boolean | null>;
  /** Ends the run with a final status and releases its lease, only while `holder` holds it. */
  finishRun(projectId: Id, runId: Id, holder: Id, end: { status: RunStatus; error?: string; costUsd: number }): Promise<boolean>;
  /**
   * Runs of this install that a site event started (key event:<node>:...) since then: the hourly
   * cap on event runs (M4-15). A store without it leaves the cap to each process's own count.
   */
  countEventRuns?(projectId: Id, agentNode: string, since: Date): Promise<number>;
}
