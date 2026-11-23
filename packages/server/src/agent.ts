/**
 * A scripted agent actor (BUILD_PLAN M1-10): proposes a fixed set of change sets, no model.
 *
 * Propose-only by construction: the agent is handed a propose function and nothing else, so it
 * cannot approve, publish, or roll back. Each proposal goes through the change-set service as the
 * agent, so decide() applies its grants and autonomy level (L1 means every change waits for a
 * person). A refused proposal is recorded and the run continues. With a ledger, the run's compute
 * time is recorded as a compute_ms cost entry charged to the agent (M1-12).
 */
import { AgentManifest, type CostLedger, type Id, type Operation } from "@enidjs/core";
import { PolicyDeniedError, type ChangeSetService, type ProposeResult } from "./changesets";

export interface AgentProposal {
  intent: string;
  ops: Operation[];
}

export interface ScriptedAgent {
  /** Agent id, as in an AgentManifest, e.g. "core.seo". */
  id: string;
  proposals: readonly AgentProposal[];
}

export type AgentOutcome = ProposeResult | { status: "refused"; reason: string };

export interface AgentRun {
  agentId: string;
  outcomes: AgentOutcome[];
  ms: number;
}

export async function runScriptedAgent(
  agent: ScriptedAgent,
  target: {
    projectId: Id;
    propose: ChangeSetService["propose"];
    /** Records the run's compute time (M1-12). */
    ledger?: CostLedger;
    /** USD per millisecond of compute; default 0 (no model calls in a scripted run). */
    usdPerMs?: number;
    now?: () => number;
  },
): Promise<AgentRun> {
  if (!AgentManifest.shape.id.safeParse(agent.id).success) {
    throw new Error(`Agent id "${agent.id}" is invalid. Use lowercase letters, digits, dots, and dashes, e.g. "core.seo".`);
  }
  const now = target.now ?? (() => Date.now());
  const started = now();
  const outcomes: AgentOutcome[] = [];
  for (const p of agent.proposals) {
    try {
      outcomes.push(await target.propose({ projectId: target.projectId, intent: p.intent, ops: p.ops }, { type: "agent", id: agent.id }));
    } catch (e) {
      if (!(e instanceof PolicyDeniedError)) throw e;
      outcomes.push({ status: "refused", reason: e.reason });
    }
  }
  const ms = now() - started;
  await target.ledger?.recordCost({
    projectId: target.projectId,
    scope: `agent:${agent.id}`,
    kind: "compute_ms",
    quantity: ms,
    costUsd: Math.round(ms * (target.usdPerMs ?? 0) * 1e6) / 1e6,
  });
  return { agentId: agent.id, outcomes, ms };
}
