/**
 * The freeze switch (BUILD_PLAN M2-5; SPEC §9; SECURITY-MODEL "enid freeze"; threat T-18).
 *
 * A frozen project refuses every write except a system rollback. The flag lives in storage
 * (ProjectControl), and every service reads it through frozenAware on every decision, so a freeze
 * reaches the API, the CLI, and MCP on their next call, whatever the host's policy provider says.
 *
 * Who may flip it, through decide() for "policy.manage":
 * - Freezing is a kill switch and must be quick: no step-up. Owners, admins, and the system.
 * - Unfreezing reopens the project to writes, so it is classed as a security change: owners and
 *   admins need step-up; editors and agents are refused.
 * Both are decided as if the project were not frozen, since the frozen rule would otherwise refuse
 * the switch itself. Every attempt is audited.
 */
import {
  decide,
  type ActorRef,
  type AuditEvent,
  type Classification,
  type Id,
  type PolicyContextProvider,
  type ProjectControl,
  type AgentSwitch,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { tokenGuard } from "./policy";

const FREEZE: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const UNFREEZE: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };

export interface FreezeServiceDeps {
  control: ProjectControl;
  policy: PolicyContextProvider;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => Date;
}

export function freezeService(deps: FreezeServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const policy = tokenGuard(deps.policy);

  return {
    /** Whether the project is frozen. Needs graph.read. */
    async status(projectId: Id, by: ActorRef): Promise<{ frozen: boolean }> {
      const ctx = await policy.policyContext(projectId, by, FREEZE);
      const d = ctx ? decide({ ...ctx, capability: "graph.read" }) : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      return { frozen: await deps.control.isFrozen(projectId) };
    },

    /** Freezes or unfreezes the project. Returns whether anything changed. */
    async set(projectId: Id, frozen: boolean, by: ActorRef): Promise<{ frozen: boolean; changed: boolean }> {
      const classification = frozen ? FREEZE : UNFREEZE;
      const ctx = await policy.policyContext(projectId, by, classification);
      const d = ctx
        ? decide({ ...ctx, projectFrozen: false, capability: "policy.manage", classification })
        : { decision: "deny" as const, reason: "unknown_actor" };
      const action = frozen ? "project.freeze" : "project.unfreeze";
      const audit = (decision: "allow" | "deny", reason: string) =>
        deps.audit({ at: now().toISOString(), projectId, actor: ctx?.actor ?? { type: by.type, id: by.id }, action, decision, reason });
      // require_approval counts as a refusal: there is no approval queue for the kill switch.
      if (d.decision !== "allow") {
        await audit("deny", d.reason);
        throw new PolicyDeniedError(d.reason);
      }
      const was = await deps.control.isFrozen(projectId);
      if (was !== frozen) await deps.control.setFrozen(projectId, frozen);
      await audit("allow", was === frozen ? (frozen ? "already_frozen" : "already_open") : d.reason);
      return { frozen, changed: was !== frozen };
    },
  };
}

export type FreezeService = ReturnType<typeof freezeService>;

/**
 * The stop-agents switch (M4-2; SECURITY-MODEL section 8): every agent run of the project stops at
 * its next turn or tool call, with status "stopped", and no new run starts. It makes no other
 * change. Decided like freeze, through decide() for "policy.manage": stopping is a kill switch
 * (no step-up; owners, admins, the system), resuming is a security change (step-up; never an
 * agent). Every attempt is audited.
 */
export function agentSwitchService(deps: {
  control: AgentSwitch;
  policy: PolicyContextProvider;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => Date;
}) {
  const now = deps.now ?? (() => new Date());
  const policy = tokenGuard(deps.policy);
  return {
    async status(projectId: Id, by: ActorRef): Promise<{ stopped: boolean }> {
      const ctx = await policy.policyContext(projectId, by, FREEZE);
      const d = ctx ? decide({ ...ctx, capability: "graph.read" }) : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      return { stopped: await deps.control.agentsStopped(projectId) };
    },
    async set(projectId: Id, stopped: boolean, by: ActorRef): Promise<{ stopped: boolean; changed: boolean }> {
      const classification = stopped ? FREEZE : UNFREEZE;
      const ctx = await policy.policyContext(projectId, by, classification);
      const d = ctx
        ? decide({ ...ctx, projectFrozen: false, capability: "policy.manage", classification })
        : { decision: "deny" as const, reason: "unknown_actor" };
      const action = stopped ? "agents.stop" : "agents.resume";
      const audit = (decision: "allow" | "deny", reason: string) =>
        deps.audit({ at: now().toISOString(), projectId, actor: ctx?.actor ?? { type: by.type, id: by.id }, action, decision, reason });
      if (d.decision !== "allow") {
        await audit("deny", d.reason);
        throw new PolicyDeniedError(d.reason);
      }
      const was = await deps.control.agentsStopped(projectId);
      if (was !== stopped) await deps.control.setAgentsStopped(projectId, stopped);
      await audit("allow", was === stopped ? "unchanged" : d.reason);
      return { stopped, changed: was !== stopped };
    },
  };
}

export type AgentSwitchService = ReturnType<typeof agentSwitchService>;
