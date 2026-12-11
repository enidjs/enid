/**
 * Version history and rollback (BUILD_PLAN M1-9; SPEC §5.4; threat T-17; acceptance A1.2).
 *
 * Rollback is the same pointer move as publish, to an earlier version: a compare-and-swap on the
 * environment, retried if the pointer moves underneath. decide() must allow "rollback" for the
 * caller's current grants; while a project is frozen only the system may roll back. Every
 * attempt is audited, and the time it took is returned.
 *
 * A rollback to an ancestor of the live version (M4-6) marks every change set published on the
 * way down rolled_back, with its outcome, and tells onRolledBack (which demotes an agent's class).
 * A "rollback" to a version that is not an ancestor (back to a newer one) marks nothing. Every
 * pointer move a rollback makes is told to onMoved (the watch stops the watches it replaced).
 * The watch's system rollback passes `expect`: it moves the pointer only from the watched version,
 * and to the version before it, so it can never undo a later publish.
 *
 * Drift (BUILD_PLAN M2-6; threat T-33; acceptance A2.6). check() validates a whole version against
 * this deployment's registry. Rollback runs the same check on the target first: a version that
 * references a component this host no longer provides is refused at validation, before it is
 * served, instead of failing when a page renders.
 */
import {
  checkAgainstHost,
  decide,
  hostManifest,
  DRIFT_TYPES,
  type ActorRef,
  type Breach,
  type ChangeSetRecord,
  type ChangeSetStore,
  type Classification,
  type Finding,
  type GraphScanner,
  type HostProvides,
  type HostManifest,
  type Id,
  type PolicyContextProvider,
  type ProjectControl,
  type Registry,
  type StorageAdapter,
  type VersionEntry,
  type VersionHistory,
  type VersionId,
} from "@enidjs/core";
import { PolicyDeniedError, ChangeSetError, type Environment } from "./changesets";
import { frozenAware } from "./policy";

const NO_CLASSIFICATION: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const ENVIRONMENTS: Environment[] = ["production", "staging"];

export interface VersionServiceDeps {
  /** Storage that can also read a whole version (the drift check) and the freeze switch. */
  storage: StorageAdapter & GraphScanner & ProjectControl;
  history: VersionHistory;
  /** What this deployment provides. Versions are checked against it before they are served. */
  registry: Registry;
  /** Its actions and agents, from loadConventions().provides (BUILD_PLAN M2-3). Default: none. */
  provides?: HostProvides;
  policy: PolicyContextProvider;
  /** Change sets (M4-6): the one that published the version rolled back from is marked rolled_back. */
  changeSets?: Pick<ChangeSetStore, "getChangeSet" | "transitionChangeSet">;
  /** Called after a change set is marked rolled_back (the autonomy demotion). A failure is audited, never thrown. */
  /** `by` is who rolled back (the watch, a person, an agent), so an event names its cause. */
  onRolledBack?: (cs: ChangeSetRecord, breach: Breach | null, by: ActorRef) => Promise<void>;
  /** Told of every pointer move a rollback makes, with who made it. A failure is audited, never thrown. */
  onMoved?: (move: { env: Environment; from: VersionId | null; to: VersionId; by: ActorRef }) => Promise<void>;
  now?: () => Date;
}

export interface RollbackOptions {
  /** Move the pointer only from this version (the watch): if it serves another, nothing moves. */
  expect?: VersionId;
  /** What the watch measured, kept on the change set's outcome. */
  breach?: Breach;
}

export interface HistoryEntry extends VersionEntry {
  /** Environments currently serving this version. */
  liveIn: Environment[];
}

/** The result of checking a version against this deployment (GET /_enid/check, enid check --json). */
export interface CheckResult {
  version: VersionId;
  ok: boolean;
  findings: Finding[];
  host: HostManifest;
}

export function versionService(deps: VersionServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const policy = frozenAware(deps.policy, deps.storage);

  /** Every component tree in the version, checked against this host. Throws if the version is not in the project. */
  async function drift(projectId: Id, version: VersionId): Promise<Finding[]> {
    let nodes;
    try {
      nodes = await deps.storage.listNodes(projectId, version, DRIFT_TYPES);
    } catch {
      throw new ChangeSetError("version.missing", `Version ${version} is not in project ${projectId}. Pick one from the version history.`);
    }
    return checkAgainstHost(deps.registry, nodes, deps.provides);
  }

  /** Versions walked from the live one down to the target, at most this many. */
  const MAX_WALK = 1000;

  /**
   * Every change set published on the way from `from` down to its ancestor `to` becomes
   * rolled_back. When `to` is not an ancestor of `from` (a move forward again), nothing is marked.
   */
  async function markRolledBack(projectId: Id, from: VersionId, to: VersionId, breach: Breach | null, by: ActorRef) {
    if (!deps.changeSets) return;
    try {
      const path: { id: VersionId; changeSetId: Id | null }[] = [];
      let at: VersionId | null = from;
      let reached = false;
      for (let i = 0; at && i < MAX_WALK; i++) {
        if (at === to) {
          reached = true;
          break;
        }
        const entry = await deps.history.versionEntry(projectId, at);
        if (!entry) break;
        path.push({ id: entry.id, changeSetId: entry.changeSetId });
        at = entry.parent;
      }
      if (!reached) return;
      for (const step of path) {
        if (!step.changeSetId) continue;
        const cs = await deps.changeSets.getChangeSet(projectId, step.changeSetId);
        if (!cs || cs.status !== "published" || cs.resultVersion !== step.id) continue;
        const outcome = { kind: "rolled_back" as const, at: now().toISOString(), breach: step.id === from ? breach : null };
        if (!(await deps.changeSets.transitionChangeSet(projectId, cs.id, ["published"], "rolled_back", { outcome }))) continue;
        await deps.onRolledBack?.({ ...cs, status: "rolled_back", outcome }, outcome.breach, by);
      }
    } catch (e) {
      await deps.storage.appendAudit({
        at: now().toISOString(),
        projectId,
        actor: { type: "system", id: "enid.history" },
        action: "change.rolled_back",
        target: from,
        decision: "deny",
        reason: `mark_failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`,
      });
    }
  }

  async function authorize(projectId: Id, by: ActorRef, capability: "graph.read" | "rollback") {
    const ctx = await policy.policyContext(projectId, by, NO_CLASSIFICATION);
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

    /**
     * Checks a version (or the one an environment serves) against this deployment's components.
     * Needs graph.read. ok is false when the version references something this host lacks.
     */
    async check(projectId: Id, target: { version: VersionId } | { env: Environment }, by: ActorRef): Promise<CheckResult> {
      const { d } = await authorize(projectId, by, "graph.read");
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      const version = "version" in target ? target.version : await deps.storage.getPublishedVersion(projectId, target.env);
      if (!version)
        throw new ChangeSetError("version.missing", `Nothing is published to ${"env" in target ? target.env : "that environment"} yet.`);
      const findings = await drift(projectId, version);
      return { version, ok: findings.length === 0, findings, host: hostManifest(deps.registry, deps.provides) };
    },

    /** Points env at an earlier version. Needs rollback; a frozen project allows only the system. */
    async rollback(
      projectId: Id,
      env: Environment,
      to: VersionId,
      by: ActorRef,
      options: RollbackOptions = {},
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
      const findings = await drift(projectId, to);
      if (findings.length) {
        await audit("deny", "drift", { versionId: to });
        const shown = findings
          .slice(0, 3)
          .map((f) => `${f.nodeId ?? "?"}: ${f.message}`)
          .join(" ");
        throw new ChangeSetError(
          "version.drift",
          `Version ${to} does not validate against this deployment (${findings.length} finding${findings.length === 1 ? "" : "s"}). ${shown} Deploy a host that provides these components, or roll back to a version that passes GET /_enid/check?version=<id>.`,
        );
      }
      // Only to a version that was published: never a preview of a change set no one approved, or of
      // one refused (M4-2), so a rollback cannot go around approval, step-up, or the tainted rule.
      if (!(await deps.history.wasPublished(projectId, to))) {
        await audit("deny", "never_published", { versionId: to });
        throw new ChangeSetError(
          "version.unpublished",
          `Version ${to} was never published (it is a preview, or not in this project). Roll back to a version from the history: enid history.`,
        );
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const from = await deps.storage.getPublishedVersion(projectId, env);
        if (options.expect !== undefined && from !== options.expect) {
          await audit("deny", "pointer_moved", { versionId: to });
          throw new ChangeSetError(
            "rollback.moved",
            `${env} no longer serves ${options.expect} (it serves ${from ?? "nothing"}); nothing was rolled back.`,
          );
        }
        if (from === to || (await deps.storage.publish(projectId, env, to, from))) {
          await audit("allow", from === to ? "already_live" : "rolled_back", { versionId: to });
          if (from && from !== to) {
            await markRolledBack(projectId, from, to, options.breach ?? null, by);
            await deps
              .onMoved?.({ env, from, to, by })
              .catch((e: unknown) =>
                audit("deny", `on_moved_failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`, { versionId: to }),
              );
          }
          return { from, to, ms: now().getTime() - started };
        }
      }
      await audit("deny", "busy");
      throw new ChangeSetError("rollback.busy", `The ${env} pointer kept moving (or the project is frozen). Try the rollback again.`);
    },
  };
}

export type VersionService = ReturnType<typeof versionService>;
