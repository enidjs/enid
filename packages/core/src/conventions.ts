/**
 * File conventions (BUILD_PLAN M2-3; SPEC §13): what an app defines in code, collected from
 *   components/*.ts(x)          defineComponent  -> the component registry
 *   actions/*.ts                defineAction     -> the action runner
 *   agents/<name>/agent.ts      defineAgent      -> the agents this deployment provides
 *
 * Bundlers cannot scan folders at run time, so `enid generate` writes enid.gen.ts with a static
 * import of every file and one call to loadConventions. loadConventions checks everything at
 * once and reports every problem with its file, so a broken definition fails the build, not a
 * request.
 *
 * Agents are declared, not installed: the host says which agents (id@version) it provides, and
 * the drift check refuses an installed agent node that names one it does not. Installing an agent
 * (granting it capabilities) is an owner's decision, made later in a signed-in session.
 */
import { z } from "zod";
import { actionContractProblems } from "./action-contracts";
import { AgentManifest, type ActionDef, type ComponentDef } from "./contracts";

const AGENT = Symbol.for("enid.agent");

/** An agent definition: its validated manifest. */
export type AgentDef = AgentManifest & { readonly [AGENT]: true };

/** Declares an agent. The manifest is checked now, strictly, so a mistake fails at build time. */
export function defineAgent(manifest: AgentManifest): AgentDef {
  const parsed = AgentManifest.safeParse(manifest);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join(".") || "(manifest)";
    throw new ConventionError([`defineAgent: ${where}: ${issue?.message ?? "invalid"}. Fix the manifest; unknown keys are refused.`]);
  }
  return Object.freeze({ ...parsed.data, [AGENT]: true as const });
}

/** "id@version", how the graph names an agent this deployment provides. */
export const agentRef = (a: Pick<AgentManifest, "id" | "version">): string => `${a.id}@${a.version}`;

export class ConventionError extends Error {
  override name = "ConventionError";
  constructor(readonly problems: readonly string[]) {
    super(`The app's definitions have ${problems.length} problem${problems.length === 1 ? "" : "s"}:\n- ${problems.join("\n- ")}`);
  }
}

const isFn = (v: unknown) => typeof v === "function";
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export const isComponentDef = (v: unknown): v is ComponentDef<unknown> =>
  isObj(v) && typeof v.id === "string" && typeof v.version === "number" && v.props instanceof z.ZodType && isFn(v.render);

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
export const isActionDef = (v: unknown): v is ActionDef<any, any> =>
  isObj(v) && typeof v.id === "string" && typeof v.requires === "string" && v.input instanceof z.ZodType && isFn(v.run);

export const isAgentDef = (v: unknown): v is AgentDef => isObj(v) && (v as Record<symbol, unknown>)[AGENT] === true;

export interface ConventionSource {
  kind: "components" | "actions" | "agents";
  /** The file, relative to the app root, for messages. */
  file: string;
  module: Record<string, unknown>;
}

export interface Conventions {
  components: ComponentDef<unknown>[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
  actions: ActionDef<any, any>[];
  agents: AgentDef[];
  /** What this deployment provides, for the host manifest and the drift check. */
  provides: { components: string[]; actions: string[]; agents: string[] };
}

/** Collects the definitions from the convention folders, or throws one error listing every problem. */
export function loadConventions(sources: readonly ConventionSource[]): Conventions {
  const problems: string[] = [];
  const out: Conventions = { components: [], actions: [], agents: [], provides: { components: [], actions: [], agents: [] } };
  const seen = { components: new Map<string, string>(), actions: new Map<string, string>(), agents: new Map<string, string>() };
  const claim = (kind: keyof typeof seen, key: string, file: string, what: string) => {
    const first = seen[kind].get(key);
    if (first) {
      problems.push(
        `${file}: ${what} "${key}" is also defined in ${first}. Keep one, or give this one a new ${kind === "components" ? "version" : "id"}.`,
      );
      return false;
    }
    seen[kind].set(key, file);
    return true;
  };

  for (const { kind, file, module } of sources) {
    const values = Object.values(module);
    if (kind === "components") {
      const defs = values.filter(isComponentDef);
      if (!defs.length) problems.push(`${file} exports no component. Export defineComponent({ id, version, props, render }).`);
      for (const d of defs) if (claim("components", `${d.id}@${d.version}`, file, "component")) out.components.push(d);
    } else if (kind === "actions") {
      const defs = values.filter(isActionDef);
      if (!defs.length) problems.push(`${file} exports no action. Export defineAction({ id, description, input, requires, run }).`);
      for (const d of defs) {
        const contract = actionContractProblems(d);
        if (contract.length) problems.push(...contract.map((p) => `${file}: ${p}`));
        else if (claim("actions", d.id, file, "action")) out.actions.push(d);
      }
    } else {
      const defs = values.filter(isAgentDef);
      const folder = /agents\/([^/]+)\/agent\.[cm]?[jt]sx?$/.exec(file.replace(/\\/g, "/"))?.[1];
      if (defs.length !== 1) {
        problems.push(`${file} must export exactly one defineAgent(...); it exports ${defs.length}.`);
        continue;
      }
      const d = defs[0] as AgentDef;
      if (folder !== undefined && d.id !== folder)
        problems.push(`${file}: the agent's id is "${d.id}" but its folder is agents/${folder}. Rename one so they match.`);
      else if (claim("agents", d.id, file, "agent")) out.agents.push(d);
    }
  }
  if (problems.length) throw new ConventionError(problems);
  out.provides = {
    components: out.components.map((c) => `${c.id}@${c.version}`).sort(),
    actions: out.actions.map((a) => a.id).sort(),
    agents: out.agents.map(agentRef).sort(),
  };
  return out;
}
