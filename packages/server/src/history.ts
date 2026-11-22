/**
 * Version history and rollback (BUILD_PLAN M1-9; SPEC §5.4; threat T-17; acceptance A1.2).
 *
 * Rollback is the same pointer move as publish, to an earlier version: a compare-and-swap on the
 * environment, retried if the pointer moves underneath. decide() must allow "rollback" for the
 * caller's current grants; while a project is frozen only the system may roll back. Every
 * attempt is audited, and the time it took is returned.
 */
import {
  decide,
  type ActorRef,
  type Classification,
  type Id,
  type PolicyContextProvider,
  type StorageAdapter,
  type VersionEntry,
  type VersionHistory,
  type VersionId,
} from "@enid/core";
import { PolicyDeniedError, ChangeSetError, type Environment } from "./changesets";

const NO_CLASSIFICATION: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const ENVIRONMENTS: Environment[] = ["production", "staging"];

export interface VersionServiceDeps {
  storage: StorageAdapter;
  history: VersionHistory;
  policy: PolicyContextProvider;
  now?: () => Date;
}

export interface HistoryEntry extends VersionEntry {
  /** Environments currently serving this version. */
  liveIn: Environment[];
}

export function versionService(deps: VersionServiceDeps) {
  const now = deps.now ?? (() => new Date());

  async function authorize(projectId: Id, by: ActorRef, capability: "graph.read" | "rollback") {
    const ctx = await deps.policy.policyContext(projectId, by, NO_CLASSIFICATION);
    const d = ctx ? decide({ ...ctx, capability }) : { decision: "deny" as const, reason: "unknown_actor" };
    return { ctx, d };
  }

  return {
    /** The newest versions first, each marked with the environments serving it. Needs graph.read. */
    async history(projectId: Id, by: ActorRef, limit = 50): Promise<HistoryEntry[]> {
      const { d } = await authorize(projectId, by, "graph.read");
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      const live = new Map<VersionId, Environment[]>();
      for (const env of ENVIRONMENTS) {
        const v = await deps.storage.getPublishedVersion(projectId, env);
        if (v) live.set(v, [...(live.get(v) ?? []), env]);
      }
      const entries = await deps.history.listVersions(projectId, Math.min(Math.max(limit, 1), 200));
      return entries.map((e) => ({ ...e, liveIn: live.get(e.id) ?? [] }));
    },

    /** Points env at an earlier version. Needs rollback; a frozen project allows only the system. */
    async rollback(
      projectId: Id,
      env: Environment,
      to: VersionId,
      by: ActorRef,
    ): Promise<{ from: VersionId | null; to: VersionId; ms: number }> {
      const started = now().getTime();
      const { ctx, d } = await authorize(projectId, by, "rollback");
      const audit = (decision: "allow" | "deny", reason: string, extra: Record<string, string> = {}) =>
        deps.storage.appendAudit({
          at: now().toISOString(),
          projectId,
          actor: ctx?.actor ?? { type: by.type, id: by.id },
          action: "version.rollback",
          target: env,
          decision,
          reason,
          ...extra,
        });
      if (d.decision !== "allow") {
        await audit("deny", d.reason);
        throw new PolicyDeniedError(d.reason);
      }
      try {
        await deps.storage.readNode(projectId, to, "route:/");
      } catch {
        throw new ChangeSetError("version.missing", `Version ${to} is not in project ${projectId}. Pick one from the version history.`);
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const from = await deps.storage.getPublishedVersion(projectId, env);
        if (from === to || (await deps.storage.publish(projectId, env, to, from))) {
          await audit("allow", from === to ? "already_live" : "rolled_back", { versionId: to });
          return { from, to, ms: now().getTime() - started };
        }
      }
      await audit("deny", "busy");
      throw new ChangeSetError("rollback.busy", `The ${env} pointer kept moving (or the project is frozen). Try the rollback again.`);
    },
  };
}

export type VersionService = ReturnType<typeof versionService>;
