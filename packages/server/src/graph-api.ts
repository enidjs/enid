/**
 * Reading the graph for operators (BUILD_PLAN M2-1; SPEC routes /_enid/api/graph/*): inspect one
 * node, query nodes by type, and diff two versions. Backs `enid graph`, `enid pull`, and
 * `enid push`. Every call needs graph.read through decide(); the freeze switch does not stop reads.
 */
import {
  decide,
  diffGraphs,
  NodeType,
  type ActorRef,
  type Classification,
  type Graph,
  type GraphNode,
  type GraphScanner,
  type Id,
  type JsonObject,
  type Operation,
  type PolicyContextProvider,
  type ProjectControl,
  type StorageAdapter,
  type VersionId,
} from "@enidjs/core";
import { ChangeSetError, PolicyDeniedError, type Environment } from "./changesets";
import { frozenAware } from "./policy";

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const ALL_TYPES = NodeType.options;

export interface GraphNodeView {
  id: Id;
  type: NodeType;
  data: JsonObject;
}

export interface GraphServiceDeps {
  storage: StorageAdapter & GraphScanner;
  policy: PolicyContextProvider;
  control: ProjectControl;
}

export function graphService(deps: GraphServiceDeps) {
  const policy = frozenAware(deps.policy, deps.control);

  async function authorize(projectId: Id, by: ActorRef) {
    const ctx = await policy.policyContext(projectId, by, READ);
    const d = ctx ? decide({ ...ctx, capability: "graph.read" }) : { decision: "deny" as const, reason: "unknown_actor" };
    if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
  }

  async function resolve(projectId: Id, version: VersionId | undefined, env: Environment): Promise<VersionId> {
    const v = version ?? (await deps.storage.getPublishedVersion(projectId, env));
    if (!v) throw new ChangeSetError("version.missing", `Nothing is published to ${env} yet. Pass a version.`);
    return v;
  }

  async function load(projectId: Id, version: VersionId, types: readonly NodeType[]): Promise<GraphNodeView[]> {
    try {
      const nodes = await deps.storage.listNodes(projectId, version, types);
      return nodes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    } catch {
      throw new ChangeSetError("version.missing", `Version ${version} is not in project ${projectId}. Pick one from the version history.`);
    }
  }

  const asGraph = (nodes: readonly GraphNodeView[]): Graph =>
    new Map(nodes.map((n) => [n.id, { type: n.type, data: n.data } as GraphNode]));

  return {
    /** Every node of the given types (default: all) in a version (default: the published one). */
    async nodes(
      projectId: Id,
      by: ActorRef,
      options: { version?: VersionId; types?: readonly NodeType[]; env?: Environment } = {},
    ): Promise<{ version: VersionId; nodes: GraphNodeView[] }> {
      await authorize(projectId, by);
      const version = await resolve(projectId, options.version, options.env ?? "production");
      return { version, nodes: await load(projectId, version, options.types?.length ? options.types : ALL_TYPES) };
    },

    /**
     * One node, or null when the version has no node with that id. fromOutside: its latest revision
     * came from an outside caller, or from a run that had read untrusted text.
     */
    async node(projectId: Id, by: ActorRef, nodeId: Id, options: { version?: VersionId; env?: Environment } = {}) {
      await authorize(projectId, by);
      const version = await resolve(projectId, options.version, options.env ?? "production");
      let found;
      try {
        found = await deps.storage.readNode(projectId, version, nodeId);
      } catch {
        throw new ChangeSetError(
          "version.missing",
          `Version ${version} is not in project ${projectId}. Pick one from the version history.`,
        );
      }
      return {
        version,
        node: found ? { id: nodeId, type: found.type, data: found.data as JsonObject } : null,
        ...(found?.tainted ? { fromOutside: true as const } : {}),
      };
    },

    /** The operations that turn one version into another. */
    async diff(projectId: Id, by: ActorRef, from: VersionId, to: VersionId): Promise<{ from: VersionId; to: VersionId; ops: Operation[] }> {
      await authorize(projectId, by);
      const [a, b] = await Promise.all([load(projectId, from, ALL_TYPES), load(projectId, to, ALL_TYPES)]);
      return { from, to, ops: diffGraphs(asGraph(a), asGraph(b)) };
    },
  };
}

export type GraphService = ReturnType<typeof graphService>;
