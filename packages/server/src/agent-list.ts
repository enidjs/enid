/**
 * The installed agents, listed (GET /_enid/api/agents, enid agents, the approvals page): each
 * install in the published version, with what it was granted, its autonomy, when it runs, and
 * whether it can work now. Beside them, the framework's own checks, which need no install and no
 * model: the API Monitor, the SEO scanner, and the weekly report.
 *
 * It reads; it changes nothing. Reading needs graph.read (the installs are agent nodes of the
 * published graph, which graph.read already shows), decided by decide() on every call.
 *
 * "Can it work now" is said in words for a person and never used to decide anything: decide()
 * and the runner check the install, its grants, the switch, and the freeze again on every run.
 */
import {
  AgentInstall,
  decide,
  type ActorRef,
  type AgentManifest,
  type AgentSwitch,
  type Capability,
  type Classification,
  type Id,
  type NodeType,
  type PolicyContextProvider,
  type ProjectControl,
  type VersionId,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { tokenGuard } from "./policy";

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

/** The most installs one listing returns (an install is a security change: a site has a handful). */
export const AGENT_LIST_LIMIT = 100;

/**
 * Whether an install can work now:
 *   ready            it runs on its triggers, with everything it needs
 *   checks_only      it runs, doing what needs no model; the rest waits for a model key
 *   needs_model      it does nothing until a model key is set
 *   stopped          agents are stopped (enid resume-agents)
 *   frozen           the project is frozen (enid unfreeze)
 *   unknown_agent    the install names an agent this deployment does not provide
 */
export type AgentStatus = "ready" | "checks_only" | "needs_model" | "stopped" | "frozen" | "unknown_agent";

export interface AgentListing {
  /** The install's node id, e.g. agent:seo-manager. */
  node: Id;
  /** The agent it runs, id@version. */
  agent: string;
  /** The manifest's description, when this deployment provides the agent. */
  description: string | null;
  /** What the owner granted. A run holds only those its manifest also asks for. */
  grants: Capability[];
  /** What the manifest asks for. */
  asks: Capability[];
  /** The install's ceiling (each change class starts at the manifest's start, usually L1). */
  autonomy: string;
  /** When it runs, in words. */
  runs: string[];
  memory: boolean;
  status: AgentStatus;
  /** What the status means for this agent, and what to do about it. */
  note: string;
}

/** A framework check: always on, no install, no model, no tokens. */
export interface FrameworkCheck {
  task: "enid.monitor" | "enid.seo" | "enid.report";
  name: string;
  schedule: string;
  what: string;
}

export const FRAMEWORK_CHECKS: readonly FrameworkCheck[] = [
  {
    task: "enid.monitor",
    name: "API Monitor",
    schedule: "every 15 minutes",
    what: "Pages, forms, calculators, and actions, checked against the published version. enid monitor run runs it now.",
  },
  {
    task: "enid.seo",
    name: "SEO scanner",
    schedule: "every day at 06:00 UTC",
    what: "Titles, descriptions, canonicals, internal links, and alt text on every indexed page. enid monitor run runs it now.",
  },
  {
    task: "enid.report",
    name: "Weekly report",
    schedule: "every Monday at 07:00 UTC",
    what: "Checks, changes, leads, agent visitors, spend, and actions for the week. enid report --preview builds it now.",
  },
];

/**
 * What each built-in agent does with no model (their ids are @enidjs/agents/builtin's; the server
 * does not import that package). Any other agent needs a model to run at all.
 */
const BUILTIN: Readonly<Record<string, { worksWithoutModel: boolean; runs: string; withoutModel: string; ready: string }>> = {
  "enid.site-manager": {
    worksWithoutModel: false,
    runs: "when you ask it (enid ask-site-manager, or the box on /_enid/approvals)",
    withoutModel: "Plans with a model: set a model key and a budget, then ask it for a change. Until then, asking it says what to set.",
    ready: "Ask it for a change. At L1 every change it proposes waits for a person.",
  },
  "enid.seo-manager": {
    worksWithoutModel: true,
    runs: "after the daily SEO scan",
    withoutModel:
      "Points broken internal links at the closest page with no model. Titles, descriptions, and alt text need a model key and a budget; until then those findings stay in the scan.",
    ready: "Proposes fixes for the scan's findings. At L1 every one waits for a person.",
  },
  "enid.api-maintenance": {
    worksWithoutModel: true,
    runs: "after an API Monitor run that finds a regression",
    withoutModel:
      "Diagnoses regressions and proposes restores with no model. One it cannot place, or a code fix, needs a model key and a budget; until then it goes to a person.",
    ready: "Proposes a restore or a fix for each regression. At L1 every one waits for a person.",
  },
};

export interface AgentListDeps {
  storage: {
    getPublishedVersion(projectId: Id, env: string): Promise<VersionId | null>;
    listNodes(projectId: Id, version: VersionId, types: readonly NodeType[]): Promise<{ id: Id; type: NodeType; data: unknown }[]>;
  };
  /** The agents this deployment provides, by id@version. */
  manifests: ReadonlyMap<string, AgentManifest>;
  /** Whether a model gateway is configured (a key, and a provider it may reach). */
  modelConfigured: boolean;
  agentSwitch: Pick<AgentSwitch, "agentsStopped">;
  control: Pick<ProjectControl, "isFrozen">;
  policy: PolicyContextProvider;
}

function runsOf(manifest: AgentManifest, builtinRuns: string | undefined, events: readonly string[]): string[] {
  const out: string[] = [];
  for (const t of manifest.triggers) {
    if (t.type === "manual") out.push(builtinRuns ?? "when started by hand");
    else if (t.type === "schedule") out.push(`on the schedule ${t.cron} (UTC)`);
    else if (t.type === "event") out.push(`on the event ${t.name}`);
    else out.push(`when ${t.metric} is ${t.op === "gt" ? "above" : "below"} ${t.value}`);
  }
  for (const e of events) out.push(`on the site event ${e}`);
  return [...new Set(out)];
}

export function agentListService(deps: AgentListDeps) {
  const policy = tokenGuard(deps.policy);
  return {
    async list(projectId: Id, by: ActorRef): Promise<{ agents: AgentListing[]; checks: readonly FrameworkCheck[]; model: boolean }> {
      const ctx = await policy.policyContext(projectId, by, READ);
      const d = ctx
        ? decide({ ...ctx, capability: "graph.read", classification: READ })
        : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      const live = await deps.storage.getPublishedVersion(projectId, "production");
      const nodes = live ? await deps.storage.listNodes(projectId, live, ["agent"]) : [];
      const [stopped, frozen] = await Promise.all([deps.agentSwitch.agentsStopped(projectId), deps.control.isFrozen(projectId)]);
      const agents: AgentListing[] = [];
      for (const n of [...nodes].sort((a, b) => a.id.localeCompare(b.id)).slice(0, AGENT_LIST_LIMIT)) {
        const parsed = AgentInstall.safeParse(n.data);
        // The published graph holds only valid installs (validation checks them): defence only.
        if (!parsed.success) continue;
        const install = parsed.data;
        const manifest = deps.manifests.get(install.agent);
        const builtin = BUILTIN[install.agent.slice(0, install.agent.lastIndexOf("@"))];
        let status: AgentStatus;
        let note: string;
        if (!manifest) {
          status = "unknown_agent";
          note = `This deployment provides no ${install.agent}. Deploy the code that declares it, or remove the install with a change set.`;
        } else if (frozen) {
          status = "frozen";
          note = "The project is frozen, so no agent runs. enid unfreeze reopens it.";
        } else if (stopped) {
          status = "stopped";
          note = "Agents are stopped, so none runs. enid resume-agents starts them again.";
        } else if (deps.modelConfigured) {
          status = "ready";
          note =
            builtin?.ready ??
            `Runs on its triggers. At ${install.autonomy}, what it may publish on its own is limited as Agents describes.`;
        } else if (builtin?.worksWithoutModel) {
          status = "checks_only";
          note = builtin.withoutModel;
        } else {
          status = "needs_model";
          note = builtin?.withoutModel ?? "Runs with a model: set a model key and a budget. Until then it does nothing, and costs nothing.";
        }
        // What a built-in agent would propose, it does not at L0.
        if (builtin && install.autonomy === "L0" && (status === "ready" || status === "checks_only"))
          note = "At L0 it only reads and reports, so it proposes nothing. An owner can raise its level.";
        agents.push({
          node: n.id,
          agent: install.agent,
          description: manifest?.description ?? null,
          grants: [...install.grants],
          asks: manifest ? [...manifest.capabilities] : [],
          autonomy: install.autonomy,
          runs: manifest ? runsOf(manifest, builtin?.runs, install.events ?? []) : [],
          memory: install.memory === true,
          status,
          note,
        });
      }
      return { agents, checks: FRAMEWORK_CHECKS, model: deps.modelConfigured };
    },
  };
}

export type AgentListService = ReturnType<typeof agentListService>;
