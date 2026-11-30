/**
 * Asking the Site Manager (M4-3): an owner's request starts a manual run of the installed
 * `enid.site-manager`, as a dry run or not; its result is read back by run id.
 *
 * - Starting a run spends the site's model budget and acts on its pages, so it needs
 *   agents.manage, decided by decide() (owners and admins). Reading a run's result needs graph.read.
 * - The request is the owner's own words: the run's task (trusted), never outside text.
 * - A dry run's result lists each change it would have proposed: its intent and operations, the
 *   status it would get, and its findings. Nothing was stored.
 */
import {
  decide,
  type ActorRef,
  type AuditEvent,
  type Classification,
  type GraphScanner,
  type Id,
  type PolicyContextProvider,
  type AgentSwitch,
  type RunStore,
  type StorageAdapter,
} from "@enidjs/core";
import { AgentInstall, decodeCheckpoint } from "../runs";
import { PROPOSE_ACTION, type AgentRunner } from "../runner";
import { SITE_MANAGER } from "./index";

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

export class AskError extends Error {
  override name = "AskError";
  constructor(
    readonly code: "ask.denied" | "ask.unavailable" | "ask.input" | "ask.missing",
    message: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}

export interface DryRunProposal {
  intent: string | null;
  ops: unknown[];
  status: string;
  findings: { level: string; code: string; message: string }[];
}

export interface AskDeps {
  projectId: Id;
  runner: () => AgentRunner | null;
  runs: Pick<RunStore, "getRun">;
  agentSwitch: Pick<AgentSwitch, "agentsStopped">;
  storage: Pick<StorageAdapter, "getPublishedVersion"> & GraphScanner;
  policy: PolicyContextProvider;
  audit: (e: AuditEvent) => Promise<void>;
  now?: () => Date;
}

export function siteManagerAsk(deps: AskDeps) {
  const now = deps.now ?? (() => new Date());
  const P = deps.projectId;
  const allowed = async (by: ActorRef, capability: "agents.manage" | "graph.read", action: string) => {
    const ctx = await deps.policy.policyContext(P, by, READ);
    const d = ctx ? decide({ ...ctx, capability, classification: READ }) : { decision: "deny" as const, reason: "unknown_actor" };
    if (d.decision !== "allow") {
      await deps.audit({ at: now().toISOString(), projectId: P, actor: ctx?.actor ?? by, action, decision: "deny", reason: d.reason });
      throw new AskError("ask.denied", `Not allowed (${d.reason}). Asking the Site Manager needs an owner or admin.`, d.reason);
    }
    return ctx;
  };

  return {
    /** Starts a run of the installed Site Manager with the owner's request. */
    async ask(by: ActorRef, input: { task: string; dryRun: boolean }): Promise<{ runId: Id; agentNode: string; dryRun: boolean }> {
      const task = input.task.trim();
      if (!task || task.length > 4000) throw new AskError("ask.input", "Ask in 1 to 4,000 characters.");
      const ctx = await allowed(by, "agents.manage", "agent.ask");
      const runner = deps.runner();
      if (!runner)
        throw new AskError(
          "ask.unavailable",
          "This site has no model configured, so the Site Manager cannot run. Set up the model gateway first.",
        );
      if (await deps.agentSwitch.agentsStopped(P))
        throw new AskError(
          "ask.unavailable",
          "Agents are stopped for this project. An owner resumes them (enid resume-agents); no run starts until then.",
        );
      const live = await deps.storage.getPublishedVersion(P, "production");
      const ref = `${SITE_MANAGER.id}@${SITE_MANAGER.version}`;
      const node = (live ? await deps.storage.listNodes(P, live, ["agent"]) : []).find(
        (n) => AgentInstall.safeParse(n.data).data?.agent === ref,
      );
      if (!node)
        throw new AskError(
          "ask.missing",
          `The Site Manager is not installed. Install it with a change set that creates an agent node running ${ref}.`,
        );
      const { id } = await runner
        .start(node.id, { type: "manual", task, ...(input.dryRun ? { dryRun: true } : {}) }, `ask:${globalThis.crypto.randomUUID()}`)
        .catch((e: unknown) => {
          throw new AskError("ask.unavailable", e instanceof Error ? e.message : "The run could not start.");
        });
      await deps.audit({
        at: now().toISOString(),
        projectId: P,
        actor: ctx?.actor ?? by,
        action: "agent.ask",
        target: node.id,
        decision: "allow",
        reason: input.dryRun ? "dry_run" : "run",
      });
      return { runId: id, agentNode: node.id, dryRun: input.dryRun };
    },

    /** A run's status and, for a dry run, what it would have proposed. */
    async result(by: ActorRef, runId: Id): Promise<{ runId: Id; status: string; dryRun: boolean; proposals: DryRunProposal[] }> {
      await allowed(by, "graph.read", "agent.result");
      const run = await deps.runs.getRun(P, runId);
      if (!run) throw new AskError("ask.missing", `There is no run ${runId} in this project.`);
      const dryRun = (run.trigger as { dryRun?: unknown }).dryRun === true;
      let cp;
      try {
        cp = decodeCheckpoint(run.checkpoint);
      } catch {
        throw new AskError("ask.unavailable", `Run ${runId}'s record cannot be read. Its status is ${run.status}; ask again.`);
      }
      const ofPropose = new Set(cp.calls.filter((c) => c.action === PROPOSE_ACTION).map((c) => c.id));
      const proposals: DryRunProposal[] = [];
      for (const turn of cp.turns)
        if (turn.role === "tool")
          for (const r of turn.results) {
            const v = r.value as Partial<DryRunProposal> & { dryRun?: unknown };
            if (ofPropose.has(r.callId) && v && v.dryRun === true)
              proposals.push({
                intent: v.intent ?? null,
                ops: Array.isArray(v.ops) ? v.ops : [],
                status: String(v.status),
                findings: v.findings ?? [],
              });
          }
      return { runId, status: run.status, dryRun, proposals };
    },
  };
}

export type SiteManagerAsk = ReturnType<typeof siteManagerAsk>;
