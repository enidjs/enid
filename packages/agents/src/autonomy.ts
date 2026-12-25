/**
 * Autonomy per change class, moved by outcomes (BUILD_PLAN M4-6; design E10, E11; security-critical).
 *
 * - kept(): an agent's change that a person approved, kept through its watch, adds one to its
 *   class's streak; at 20 the class moves up one level, never past the install's level or the
 *   manifest's max. Only the agent's own clean changes count: approved by a person (not published
 *   on its own), with no warning, and not tainted. A change counts once, when its watch keeps it,
 *   so one later rolled back, rejected, superseded, or re-proposed never counts twice.
 * - demote(): a rollback, or a rejection marked wrong, sets the class to L1 and its streak to 0.
 * - pin(): an owner pins a class at a level (agents.manage, decided by decide()); a pinned class
 *   never moves.
 * - Every move is audited, and kept on the class's row for the digest.
 * The agent and its install come from the change set's run, read now; the class is computed from
 * the stored classification. Nothing is taken from the caller.
 */
import {
  AUTONOMY_LEVELS,
  CHANGE_CLASS,
  changeClass,
  decide,
  levelOf,
  lowestLevel,
  type ActorRef,
  type AuditEvent,
  type AutonomyEvent,
  type AutonomyLevel,
  type AutonomyStore,
  type ChangeSetRecord,
  type Classification,
  type ClassAutonomy,
  type Id,
  type LevelChange,
  type PolicyContextProvider,
  type RunStore,
} from "@enidjs/core";
import type { InstallSource } from "./runs";

export interface ClassAutonomyDeps {
  store: AutonomyStore;
  runs: Pick<RunStore, "getRun">;
  installs: InstallSource;
  policy: PolicyContextProvider;
  audit: (e: AuditEvent) => Promise<void>;
  now?: () => Date;
}

export class AutonomyError extends Error {
  override name = "AutonomyError";
  constructor(
    readonly code: "autonomy.denied" | "autonomy.input",
    message: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}

const NO_CLASSIFICATION: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const SYSTEM = { type: "system" as const, id: "enid.autonomy" };
const classOf = (cs: ChangeSetRecord) => changeClass({ ...cs.classification, routing: false });

export function classAutonomy(deps: ClassAutonomyDeps) {
  const now = deps.now ?? (() => new Date());

  /** The agent install behind a change set's run, if the run, install, and agent all still match. */
  async function installOf(projectId: Id, cs: ChangeSetRecord) {
    if (cs.actor.type !== "agent" || !cs.actor.runId) return null;
    const run = await deps.runs.getRun(projectId, cs.actor.runId);
    if (!run) return null;
    const found = await deps.installs.install(projectId, run.agentNode);
    if (!found || found.manifest.id !== cs.actor.id) return null;
    return { agentNode: run.agentNode, ...found };
  }

  async function step(
    projectId: Id,
    agentNode: string,
    cls: string,
    ev: AutonomyEvent,
    by: ActorRef,
    changeSetId?: Id,
  ): Promise<ClassAutonomy> {
    const { before, after } = await deps.store.stepClassAutonomy(projectId, agentNode, cls, ev, now().toISOString());
    const from = levelOf(before, ev.start);
    if (from !== after.level || (before?.pinned ?? false) !== after.pinned)
      await deps.audit({
        at: now().toISOString(),
        projectId,
        actor: by,
        action: "autonomy.level",
        target: `${agentNode} ${cls}`,
        decision: "allow",
        reason: `${after.lastChange?.why ?? ev.kind}: ${from} to ${after.level}${after.pinned ? " (pinned)" : ""}`,
        ...(changeSetId ? { changeSetId } : {}),
      });
    return after;
  }

  const denied = (d: { reason: string }, what: string) => new AutonomyError("autonomy.denied", `${what} (${d.reason}).`, d.reason);

  return {
    /** A person approved this agent change, and its watch kept it. Returns the class's row, or null if it does not count. */
    async kept(projectId: Id, cs: ChangeSetRecord): Promise<ClassAutonomy | null> {
      // A signed-in person's approval: not one made through an operator token ("user:<id>#<token>"),
      // which automation holds.
      const approvedByPerson = /^user:[^#]+$/.test(cs.decidedBy ?? "");
      const clean = !cs.tainted && !cs.findings.some((f) => f.level === "warning" || f.level === "error");
      // Still live, and kept: never a change rolled back, rejected, or superseded.
      const kept = cs.status === "published" && cs.outcome?.kind === "kept";
      if (!approvedByPerson || !clean || !kept) return null;
      const found = await installOf(projectId, cs);
      if (!found) return null;
      const cap = lowestLevel(found.install.autonomy, found.manifest.autonomy.max);
      return step(projectId, found.agentNode, classOf(cs), { kind: "kept", start: found.manifest.autonomy.start, cap }, SYSTEM, cs.id);
    },

    /** A rollback, or a rejection marked wrong: the class goes to L1. */
    async demote(projectId: Id, cs: ChangeSetRecord, why: "rolled_back" | "rejected_wrong"): Promise<ClassAutonomy | null> {
      const found = await installOf(projectId, cs);
      if (!found) return null;
      return step(projectId, found.agentNode, classOf(cs), { kind: "demote", start: found.manifest.autonomy.start, why }, SYSTEM, cs.id);
    },

    /** An owner pins a class at a level, or unpins it (null). Needs agents.manage, decided by decide(). */
    async pin(projectId: Id, agentNode: string, cls: string, level: AutonomyLevel | null, by: ActorRef): Promise<ClassAutonomy> {
      if (
        !/^agent:[A-Za-z0-9._:-]{1,190}$/.test(agentNode) ||
        !CHANGE_CLASS.test(cls) ||
        (level !== null && !AUTONOMY_LEVELS.includes(level))
      )
        throw new AutonomyError(
          "autonomy.input",
          'Pin with an install node ("agent:<name>"), a change class ("content.r0.meta", "structure.r1"), and a level L0 to L3, or null to unpin.',
        );
      // Pinning changes what an agent may publish on its own: a security-class decision.
      const c: Classification = { ...NO_CLASSIFICATION, riskClass: "security" };
      const ctx = await deps.policy.policyContext(projectId, by, c);
      const d = ctx
        ? decide({ ...ctx, capability: "agents.manage", classification: c })
        : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") {
        await deps.audit({
          at: now().toISOString(),
          projectId,
          actor: ctx?.actor ?? by,
          action: "autonomy.pin",
          target: `${agentNode} ${cls}`,
          decision: "deny",
          reason: d.reason,
        });
        throw denied(d, "Pinning a level needs agents.manage");
      }
      const found = await deps.installs.install(projectId, agentNode);
      if (!found) throw new AutonomyError("autonomy.input", `${agentNode} is not an installed agent of the published site.`);
      return step(projectId, agentNode, cls, { kind: "pin", start: found.manifest.autonomy.start, level }, ctx?.actor ?? by);
    },

    /**
     * Every class level of the project, as it is in force, for anyone who may read the graph. A class
     * that never moved is at the start of the agent version installed now, whatever its row says.
     */
    async list(projectId: Id, by: ActorRef): Promise<ClassAutonomy[]> {
      const ctx = await deps.policy.policyContext(projectId, by, NO_CLASSIFICATION);
      const d = ctx
        ? decide({ ...ctx, capability: "graph.read", classification: NO_CLASSIFICATION })
        : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") throw denied(d, "Reading autonomy levels needs graph.read");
      const rows = await deps.store.listClassAutonomy(projectId);
      const starts = new Map<string, AutonomyLevel | undefined>();
      for (const node of new Set(rows.map((r) => r.agentNode)))
        starts.set(node, (await deps.installs.install(projectId, node))?.manifest.autonomy.start);
      return rows.map((r) => ({ ...r, level: levelOf(r, starts.get(r.agentNode) ?? r.level) }));
    },

    /** Level moves since a time, for the daily digest. */
    async changesSince(projectId: Id, since: string | null): Promise<LevelChange[]> {
      // Every move since then, oldest first: a promotion and a demotion on one day are both listed.
      return (await deps.store.listClassAutonomy(projectId))
        .flatMap((r) =>
          (r.moves ?? [])
            .filter((m) => !since || m.at > since)
            .map((m) => ({ agent: r.agentNode, changeClass: r.changeClass, from: m.from, to: m.to, why: m.why, at: m.at })),
        )
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    },
  };
}

export type ClassAutonomyService = ReturnType<typeof classAutonomy>;
