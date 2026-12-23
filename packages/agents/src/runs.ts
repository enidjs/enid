/**
 * Runs (M4-2): what an agent install grants, a run's checkpoint, and the policy provider that
 * decides for a run.
 *
 * - An install is an `agent` node of the published version: the agent it runs ("id@version"),
 *   the capabilities the owner granted, and its autonomy. Creating or changing one is a
 *   security-class change set (owner, with step-up). A run's grants are that node's grants,
 *   intersected with what the agent's manifest asks for, read from the published version on
 *   every decision.
 * - The checkpoint is versioned JSON of at most 1 MiB: every turn (the provider's blocks
 *   verbatim), each tool call with its untrusted mark, the counters, and the taint.
 * - runPolicy reads the run's taint from the run store on every decision for an actor with that
 *   run id. Nothing is cached (AGENTS.md rule 3).
 * - Its autonomy (M4-6; security-critical) is the lowest of three levels: the change class's level
 *   for this install (starting at the manifest's `start`), the install's level, and the manifest's
 *   `max`. The class is computed from the classification decide() gets, never supplied.
 */
import { z } from "zod";
import {
  changeClass,
  effectiveLevel,
  levelOf,
  MAX_CHECKPOINT_BYTES,
  type AutonomyStore,
  ModelTurn,
  type AgentInstall,
  type AgentManifest,
  type Classification,
  type Id,
  type PolicyContext,
  type PolicyContextProvider,
  RunRetry,
  type RunStore,
} from "@enidjs/core";

/** An agent node's data: the install (defined in core, where change sets are validated). */
export { AgentInstall } from "@enidjs/core";

/** The most tool calls one model turn may ask for; a turn that asks for more ends the run. */
export const MAX_BATCH = 50;

/** A run's checkpoint, version 1. */
export const Checkpoint = z
  .object({
    v: z.literal(1),
    turns: z.array(ModelTurn).max(500),
    calls: z
      .array(
        z.object({ id: z.string().min(1).max(128), action: z.string().min(1).max(128), untrusted: z.boolean(), ok: z.boolean() }).strict(),
      )
      .max(1000),
    counters: z
      .object({
        turns: z.number().int().min(0),
        toolCalls: z.number().int().min(0),
        ms: z.number().int().min(0),
        costUsd: z.number().min(0),
      })
      .strict(),
    tainted: z.boolean(),
    /** The run's final answer, once it has one. */
    done: z.boolean().default(false),
    /** A dry run's proposals (M4-3): what each propose would have made, recorded by the runner, never echoed to the model. */
    proposals: z
      .array(
        z
          .object({
            intent: z.string().max(500),
            ops: z.array(z.unknown()).max(100),
            status: z.string().max(40),
            findings: z.array(z.object({ level: z.string(), code: z.string(), message: z.string() }).strict()).max(50),
          })
          .strict(),
      )
      .max(100)
      .default([]),
    /** The last turn's tool calls: a resumed run makes the ones that never started, under the same idempotency keys. */
    pending: z
      .array(
        z
          .object({
            id: z.string().min(1).max(128),
            action: z.string().min(1).max(128),
            input: z.unknown(),
            /**
             * Saved just before the action runs, and dropped once its result is saved (R2-5). A resumed
             * run that finds it does not run the call again: whether it did its work is not known.
             */
            started: z.literal(true).optional(),
            /** Saved as soon as the call returns, so a resumed run never runs it again. */
            result: z.object({ value: z.unknown(), untrusted: z.boolean(), ok: z.boolean() }).strict().optional(),
          })
          .strict(),
      )
      .max(MAX_BATCH)
      .default([]),
    /** Set while the run waits to be tried again, because its model call could not be tried (R2-4). */
    retry: RunRetry.optional(),
  })
  .strict();
export type Checkpoint = z.infer<typeof Checkpoint>;

export const emptyCheckpoint = (): Checkpoint => ({
  v: 1,
  turns: [],
  calls: [],
  counters: { turns: 0, toolCalls: 0, ms: 0, costUsd: 0 },
  tainted: false,
  done: false,
  proposals: [],
  pending: [],
});

export class CheckpointError extends Error {
  override name = "CheckpointError";
}

/** The checkpoint as stored: checked, and refused over 1 MiB with what to change. */
export function encodeCheckpoint(c: Checkpoint): Checkpoint {
  const parsed = Checkpoint.safeParse(c);
  if (!parsed.success) throw new CheckpointError(`The checkpoint is not valid: ${parsed.error.issues[0]?.message ?? "invalid"}.`);
  // Only a dry run has proposals; without them the checkpoint is written as before (readable by
  // workers that predate them, during a rolling deploy or a rollback).
  if (!parsed.data.proposals.length) delete (parsed.data as { proposals?: unknown }).proposals;
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data)).length;
  if (bytes > MAX_CHECKPOINT_BYTES)
    throw new CheckpointError(
      `The checkpoint is ${bytes} bytes; at most ${MAX_CHECKPOINT_BYTES} are kept. Lower the agent's maxTurns or the size of its tool results.`,
    );
  return parsed.data;
}

/** A stored checkpoint, read back. Anything that does not parse is refused, never guessed at. */
export function decodeCheckpoint(stored: unknown): Checkpoint {
  if (stored === null || stored === undefined) return emptyCheckpoint();
  const parsed = Checkpoint.safeParse(stored);
  if (!parsed.success) throw new CheckpointError(`The stored checkpoint is not valid: ${parsed.error.issues[0]?.message ?? "invalid"}.`);
  return parsed.data;
}

export interface InstallSource {
  /** The install node of the published version, with the manifest of the agent it runs; null when there is none. */
  install(projectId: Id, agentNode: string): Promise<{ install: AgentInstall; manifest: AgentManifest } | null>;
}

/**
 * What an install holds for a change of one class, read now: its grants within the manifest, and its
 * autonomy, with no run. runPolicy decides a run from it. A built-in agent also asks with it, before
 * it starts a run or calls a model, whether what it would write could be proposed at all. Null when
 * the node is not an install of this agent, at the version this deployment provides.
 */
export async function installContext(
  deps: { installs: InstallSource; autonomy?: Pick<AutonomyStore, "getClassAutonomy"> },
  projectId: Id,
  agentNode: string,
  agentId: string,
  classification: Classification,
): Promise<PolicyContext | null> {
  const found = await deps.installs.install(projectId, agentNode);
  if (!found || found.manifest.id !== agentId || `${found.manifest.id}@${found.manifest.version}` !== found.install.agent) return null;
  const asked = new Set(found.manifest.capabilities);
  // The class's level, read now; a class that never moved is at the manifest's start.
  const row = deps.autonomy ? await deps.autonomy.getClassAutonomy(projectId, agentNode, changeClass(classification)) : null;
  const classLevel = levelOf(row, found.manifest.autonomy.start);
  return {
    actor: { type: "agent", id: agentId },
    // memory.write only while the install keeps memory (M4-15): turning memory off takes it away at once.
    granted: found.install.grants.filter((c) => asked.has(c) && (c !== "memory.write" || found.install.memory)),
    // Never above the install's level or what the manifest says the agent may earn.
    autonomy: effectiveLevel(classLevel, found.install.autonomy, found.manifest.autonomy.max),
  };
}

/**
 * The policy provider for agent runs. An agent actor with a run id is decided from its run (which
 * must exist in this project), its install (grants intersected with its manifest), and the run's
 * taint, read now. Any other actor goes to `base`. An agent actor whose run, install, or agent id
 * does not match is unknown (null), so decide() refuses it.
 */
export function runPolicy(
  base: PolicyContextProvider,
  deps: { runs: Pick<RunStore, "getRun">; installs: InstallSource; autonomy?: Pick<AutonomyStore, "getClassAutonomy"> },
): PolicyContextProvider {
  return {
    async policyContext(projectId, actor, classification): Promise<PolicyContext | null> {
      if (actor.type !== "agent" || !actor.runId) return base.policyContext(projectId, actor, classification);
      const run = await deps.runs.getRun(projectId, actor.runId);
      if (!run) return null;
      const held = await installContext(deps, projectId, run.agentNode, actor.id, classification);
      if (!held) return null;
      // A clean run from a handoff holds at most the grants the handoff names.
      const handoff = (run.trigger as { handoff?: { grants?: unknown } }).handoff;
      const capped = handoff ? new Set(Array.isArray(handoff.grants) ? (handoff.grants as string[]) : []) : null;
      return {
        ...held,
        actor: { type: "agent", id: actor.id, runId: run.id },
        granted: held.granted.filter((c) => !capped || capped.has(c)),
        tainted: run.tainted,
      };
    },
  };
}
