/**
 * A scripted agent actor (BUILD_PLAN M1-10): proposes a fixed set of change sets, no model.
 *
 * Propose-only by construction: the agent is handed a propose function and nothing else, so it
 * cannot approve, publish, or roll back. Each proposal goes through the change-set service as the
 * agent, so decide() applies its grants and autonomy level (L1 means every change waits for a
 * person). A refused proposal is recorded and the run continues. With a ledger, the run's compute
 * time is recorded as a compute_ms cost entry charged to the agent (M1-12).
 *
 * With a meter (M3-10), each step's costUsd is charged before the step (it stands in for model
 * calls until the ModelGateway, M4-1), and the run's time is recorded through it. When a budget
 * refuses, the run stops there with status budget_stopped (A3.9).
 */
import { AgentManifest, type CostLedger, type Id, type Operation } from "@enidjs/core";
import { PolicyDeniedError, type ChangeSetService, type ProposeResult } from "./changesets";
import { BudgetStoppedError, type Meter } from "./meter";

export interface AgentProposal {
  intent: string;
  ops: Operation[];
  /** What this step costs, in USD, charged through the meter before the step. */
  costUsd?: number;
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
  /** budget_stopped: a budget refused a step; the steps after it did not run. */
  status: "succeeded" | "budget_stopped";
  error?: string;
  costUsd: number;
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
    /** Charges each step's cost and records the run's time (M3-10), scope agent:<id>. */
    meter?: Meter;
  },
): Promise<AgentRun> {
  if (!AgentManifest.shape.id.safeParse(agent.id).success) {
    throw new Error(`Agent id "${agent.id}" is invalid. Use lowercase letters, digits, dots, and dashes, e.g. "core.seo".`);
  }
  const now = target.now ?? (() => Date.now());
  const started = now();
  const outcomes: AgentOutcome[] = [];
  let stopped: BudgetStoppedError | null = null;
  for (const p of agent.proposals) {
    if (target.meter) {
      try {
        await target.meter.charge(p.costUsd ?? 0);
      } catch (e) {
        if (!(e instanceof BudgetStoppedError)) throw e;
        stopped = e;
        break;
      }
    }
    try {
      outcomes.push(await target.propose({ projectId: target.projectId, intent: p.intent, ops: p.ops }, { type: "agent", id: agent.id }));
    } catch (e) {
      if (!(e instanceof PolicyDeniedError)) throw e;
      outcomes.push({ status: "refused", reason: e.reason });
    }
  }
  const ms = now() - started;
  if (target.meter) {
    await target.meter.record("compute_ms", ms);
    stopped ??= target.meter.stopped();
    return {
      agentId: agent.id,
      outcomes,
      ms,
      status: stopped ? "budget_stopped" : "succeeded",
      ...(stopped ? { error: stopped.message } : {}),
      costUsd: target.meter.costUsd(),
    };
  }
  await target.ledger?.recordCost({
    projectId: target.projectId,
    scope: `agent:${agent.id}`,
    kind: "compute_ms",
    quantity: ms,
    costUsd: Math.round(ms * (target.usdPerMs ?? 0) * 1e6) / 1e6,
  });
  return { agentId: agent.id, outcomes, ms, status: "succeeded", costUsd: Math.round(ms * (target.usdPerMs ?? 0) * 1e6) / 1e6 };
}
