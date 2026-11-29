/**
 * The post-publish watch (BUILD_PLAN M4-6; SPEC §5.4 step 7; design E9; threat T-17; acceptance
 * A4.3; security-critical).
 *
 * - published() is called after every publish. It first stops any open watch on that environment
 *   whose version is no longer live (superseded: never rolled back, and the owner is told). Then,
 *   for an agent's change (or a person's, when the owner turned that on), it runs the baseline
 *   probes on the version before the publish and writes the watch, due 1 minute later.
 * - tick() (the enid.watch task, every minute) runs the probes of each due watch at 1, 5, and 15
 *   minutes, against the watched version, and compares them with the baseline (findBreach).
 * - On a breach of an agent's change, the system rolls back to the watched publish's previous
 *   version, and only from the watched version (versionService.rollback with `expect`), so a later
 *   publish is never undone. The rollback marks the change set rolled_back; the class is demoted;
 *   an urgent notice goes out; all of it is audited.
 * - A person's change is never rolled back: on a breach the owner is told.
 * - A clean 15 minutes closes the watch as kept, records the outcome and the watch's checks on the
 *   change set, and tells autonomy (a kept approval counts toward the class's streak).
 * Zero tokens: the probes render, dry-run, and check, and nothing calls a model.
 */
import {
  checksOf,
  findBreach,
  hourOf,
  keptProbe,
  WATCH_MINUTES,
  type ActionMetricsStore,
  type AuditEvent,
  type Breach,
  type ChangeSetRecord,
  type ChangeSetStore,
  type ErrorCounts,
  type GraphScanner,
  type Id,
  type MonitorResult,
  type NodeType,
  type StorageAdapter,
  type UrgentNotice,
  type VersionId,
  type Watch,
  type WatchCheck,
  type WatchEnv,
  type WatchStore,
} from "@enidjs/core";
import { ChangeSetError } from "./changesets";
import { watchTargets } from "./monitor";

/** The in-process actor the watch rolls back as. No request authenticates as it. */
export const WATCH_ACTOR = { type: "system" as const, id: "enid.watch" };

const TARGET_TYPES: readonly NodeType[] = ["page", "route", "form", "collection", "component", "theme"];

export interface WatchDeps {
  projectId: Id;
  watches: WatchStore;
  changeSets: Pick<ChangeSetStore, "getChangeSet" | "setOutcome" | "transitionChangeSet">;
  storage: Pick<StorageAdapter, "getPublishedVersion" | "appendAudit"> & GraphScanner;
  /** Runs the named probes against a version (watchProbe in monitor.ts). */
  probe: (version: VersionId, targets: readonly string[]) => Promise<MonitorResult[]>;
  /** Action telemetry, for the error rate. Without it, the error rate is not watched. */
  metrics?: Pick<ActionMetricsStore, "actionMetrics">;
  /** The system rollback: versionService.rollback as WATCH_ACTOR. */
  rollback: (env: WatchEnv, to: VersionId, options: { expect: VersionId; breach: Breach }) => Promise<{ ms: number }>;
  /** Urgent notices (the digest service's urgent()). A failure here is audited, never thrown. */
  notify?: (notice: Omit<UrgentNotice, "at">) => Promise<void>;
  /** Told when an agent's change closes as kept (autonomy counts it). Demotion on a rollback goes through the version service's onRolledBack. */
  autonomy?: { kept: (cs: ChangeSetRecord) => Promise<void> };
  /** Watch people's publishes too (never rolled back; the owner is told of a breach). Default false. */
  watchPeople?: boolean;
  now?: () => Date;
}

const isAgent = (cs: Pick<ChangeSetRecord, "actor">) =>
  cs.actor.type === "agent" || cs.actor.type === "external-agent" || cs.actor.type === "app";

export function watchService(deps: WatchDeps) {
  const now = deps.now ?? (() => new Date());
  const P = deps.projectId;

  const audit = (action: string, decision: AuditEvent["decision"], reason: string, extra: Partial<AuditEvent> = {}) =>
    deps.storage.appendAudit({
      at: now().toISOString(),
      projectId: P,
      actor: WATCH_ACTOR,
      action,
      decision,
      reason: reason.slice(0, 500),
      ...extra,
    });
  const tell = async (notice: Omit<UrgentNotice, "at">) => {
    try {
      await deps.notify?.(notice);
    } catch (e) {
      await audit("watch.notify", "deny", `notify_failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** Action calls and errors in the hour rows from `fromHour` (and before `toHour`). */
  async function counts(fromHour: string, toHour?: string): Promise<ErrorCounts> {
    if (!deps.metrics) return { calls: 0, errors: 0 };
    const rows = await deps.metrics.actionMetrics(P, 3);
    return rows
      .filter((r) => r.hour >= fromHour && (toHour === undefined || r.hour < toHour))
      .reduce((a, r) => ({ calls: a.calls + r.calls, errors: a.errors + r.errors }), { calls: 0, errors: 0 });
  }

  const summaryOf = (w: Watch, last?: WatchCheck) => {
    const all = last ? [...w.results, last] : w.results;
    return {
      checks: all.length,
      probes: all.reduce((n, c) => n + c.probes.length, 0),
      failed: all.reduce((n, c) => n + c.probes.filter((p) => !p.ok).length, 0),
    };
  };

  /** Closes an open watch, only if no other tick moved it first. */
  async function close(w: Watch, status: Watch["status"], breach: Breach | null, check?: WatchCheck): Promise<boolean> {
    return deps.watches.advanceWatch(P, w.id, w.checksDone, {
      checksDone: Math.min(w.checksDone + (check ? 1 : 0), WATCH_MINUTES.length),
      nextCheckAt: null,
      results: check ? [...w.results, check] : w.results,
      status,
      breach,
      closedAt: now().toISOString(),
    });
  }

  /** A watch whose version is no longer live: stopped, never rolled back, and the owner is told. */
  async function supersede(w: Watch, by: VersionId | null): Promise<void> {
    if (!(await close(w, "superseded", null))) return;
    await deps.changeSets.setOutcome(P, w.changeSetId, { kind: "superseded", at: now().toISOString(), by });
    await audit("watch.superseded", "allow", `${w.env} moved to ${by ?? "nothing"} before the watch ended`, {
      changeSetId: w.changeSetId,
      target: w.env,
    });
    await tell({
      kind: "watch_stopped",
      summary: `The watch of change set ${w.changeSetId} stopped after ${w.checksDone} of ${WATCH_MINUTES.length} checks: a later publish replaced it on ${w.env}.`,
      changeSetId: w.changeSetId,
      watchId: w.id,
      link: "/_enid/approvals",
    });
  }

  type CheckResult = "kept" | "watching" | "rolled_back" | "breached" | "superseded" | "skipped";

  /**
   * The pointer is off the watched version. Back on the version before it, with the change set
   * rolled back after a breach: a rollback (another tick's, or one that stopped before closing the
   * watch) the watch closes as such. Anything else is a later publish, or a person's rollback.
   */
  async function moved(w: Watch, live: VersionId | null): Promise<CheckResult> {
    const cs = await deps.changeSets.getChangeSet(P, w.changeSetId);
    if (
      live === w.previousVersion &&
      w.autoRollback &&
      cs?.status === "rolled_back" &&
      cs.outcome?.kind === "rolled_back" &&
      cs.outcome.breach
    )
      return (await close(w, "rolled_back", cs.outcome.breach)) ? "rolled_back" : "skipped";
    await supersede(w, live);
    return "superseded";
  }

  async function check(w: Watch): Promise<CheckResult> {
    const live = await deps.storage.getPublishedVersion(P, w.env);
    if (live !== w.version) return moved(w, live);
    const at = now();
    const probes = (await deps.probe(w.version, w.targets)).map(keptProbe);
    const errors = await counts(hourOf(new Date(w.startedAt)));
    const result: WatchCheck = { at: at.toISOString(), probes, errors };
    const breach = findBreach(w.baseline, result);
    const cs = await deps.changeSets.getChangeSet(P, w.changeSetId);

    if (breach && w.autoRollback) {
      // Roll back first, from the watched version only, then close. A pointer that moved in the
      // meantime means a later publish: a supersede, and nothing is rolled back.
      let ms: number;
      try {
        ({ ms } = await deps.rollback(w.env, w.previousVersion, { expect: w.version, breach }));
      } catch (e) {
        if (e instanceof ChangeSetError && e.code === "rollback.moved") {
          const now2 = await deps.storage.getPublishedVersion(P, w.env);
          // Already on the version before it: another tick's rollback, which closes the watch.
          if (now2 === w.previousVersion) return "skipped";
          await supersede(w, now2);
          return "superseded";
        }
        const message = e instanceof Error ? e.message : String(e);
        if (!(await close(w, "breached", breach, result))) return "skipped";
        await audit("watch.breach", "deny", `rollback_failed: ${message}`, { changeSetId: w.changeSetId, target: w.env });
        await tell({
          kind: "watch_breach",
          summary: `Change set ${w.changeSetId} broke ${breach.target} on ${w.env}, and the automatic rollback failed. Roll back by hand: enid rollback.`,
          changeSetId: w.changeSetId,
          watchId: w.id,
          link: "/_enid/approvals",
        });
        return "breached";
      }
      if (!(await close(w, "rolled_back", breach, result))) return "skipped";
      await audit("watch.rollback", "allow", `${breach.kind}: ${breach.detail}`, {
        changeSetId: w.changeSetId,
        target: w.env,
        versionId: w.previousVersion,
      });
      // The rollback marked the change set rolled_back with this breach; the watch's checks join it.
      if (cs)
        await deps.changeSets.transitionChangeSet(P, cs.id, ["rolled_back"], "rolled_back", {
          checks: checksOf(cs.findings, summaryOf(w, result)),
        });
      await tell({
        kind: "rollback",
        summary: `Change set ${w.changeSetId} was rolled back on ${w.env} in ${ms} ms: ${breach.kind} at ${breach.target}.`,
        changeSetId: w.changeSetId,
        watchId: w.id,
        ...(w.author.type === "agent" ? { agent: w.author.id } : {}),
        link: "/_enid/approvals",
      });
      return "rolled_back";
    }

    if (breach) {
      // A person's change: never rolled back automatically. The owner is told at once.
      if (!(await close(w, "breached", breach, result))) return "skipped";
      await audit("watch.breach", "allow", `not_rolled_back: ${breach.kind}: ${breach.detail}`, {
        changeSetId: w.changeSetId,
        target: w.env,
      });
      await tell({
        kind: "watch_breach",
        summary: `A person's change set ${w.changeSetId} broke ${breach.target} on ${w.env}. It was not rolled back: check it, and roll back with enid rollback if needed.`,
        changeSetId: w.changeSetId,
        watchId: w.id,
        link: "/_enid/approvals",
      });
      return "breached";
    }

    const done = w.checksDone + 1;
    if (done < WATCH_MINUTES.length) {
      const next = new Date(Date.parse(w.startedAt) + (WATCH_MINUTES[done] as number) * 60_000).toISOString();
      const moved = await deps.watches.advanceWatch(P, w.id, w.checksDone, {
        checksDone: done,
        nextCheckAt: next,
        results: [...w.results, result],
        status: "watching",
        breach: null,
        closedAt: null,
      });
      return moved ? "watching" : "skipped";
    }
    if (!(await close(w, "kept", null, result))) return "skipped";
    if (cs) {
      await deps.changeSets.setOutcome(P, cs.id, { kind: "kept", at: at.toISOString() }, checksOf(cs.findings, summaryOf(w, result)));
      if (isAgent(cs) && deps.autonomy)
        await deps.autonomy.kept(cs).catch((e: unknown) => audit("autonomy.kept", "deny", `count_failed: ${String(e)}`));
    }
    await audit("watch.kept", "allow", `kept after ${WATCH_MINUTES.length} checks`, { changeSetId: w.changeSetId, target: w.env });
    return "kept";
  }

  return {
    /**
     * After a publish moved `env` from `previous` to `version`: stops the watches it replaced, and
     * starts one for this change set when it is an agent's (or people's are watched).
     */
    async published(cs: ChangeSetRecord, env: WatchEnv, version: VersionId, previous: VersionId): Promise<Id | null> {
      for (const w of await deps.watches.openWatches(P, env)) if (w.version !== version) await supersede(w, version);
      const agent = isAgent(cs);
      if ((!agent && !deps.watchPeople) || previous === version) return null;
      const started = now();
      const [after, before] = await Promise.all([
        deps.storage.listNodes(P, version, TARGET_TYPES),
        deps.storage.listNodes(P, previous, TARGET_TYPES),
      ]);
      const targets = watchTargets([after as never, before as never], cs.classification.touched);
      const hour = hourOf(started);
      const hourBefore = hourOf(new Date(started.getTime() - 3_600_000));
      const [probes, atStart, priorHour] = await Promise.all([deps.probe(previous, targets), counts(hour), counts(hourBefore, hour)]);
      const id = await deps.watches.createWatch({
        projectId: P,
        changeSetId: cs.id,
        env,
        version,
        previousVersion: previous,
        author: cs.actor,
        // A person's publish is never rolled back automatically (0020 refuses it too).
        autoRollback: agent,
        targets,
        startedAt: started.toISOString(),
        nextCheckAt: new Date(started.getTime() + (WATCH_MINUTES[0] as number) * 60_000).toISOString(),
        baseline: {
          probes: probes.map(keptProbe),
          before: { calls: priorHour.calls + atStart.calls, errors: priorHour.errors + atStart.errors },
          atStart,
        },
      });
      await audit("watch.start", "allow", `${targets.length} probes: ${targets.slice(0, 10).join(", ")}`, {
        changeSetId: cs.id,
        target: env,
        versionId: version,
      });
      return id;
    },

    /** Runs every due check (the enid.watch task, every minute; scheduled ticks of a project do not overlap). */
    async tick(): Promise<{ checked: number; rolledBack: number; kept: number; breached: number; superseded: number }> {
      const due = await deps.watches.dueWatches(P, now().toISOString(), 50);
      const out = { checked: 0, rolledBack: 0, kept: 0, breached: 0, superseded: 0 };
      for (const w of due) {
        const r = await check(w);
        out.checked++;
        if (r === "rolled_back") out.rolledBack++;
        else if (r === "kept") out.kept++;
        else if (r === "breached") out.breached++;
        else if (r === "superseded") out.superseded++;
      }
      return out;
    },
  };
}

export type WatchService = ReturnType<typeof watchService>;
