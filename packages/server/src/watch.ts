/**
 * The post-publish watch (BUILD_PLAN M4-6; SPEC §5.4 step 7; design E9; threat T-17; acceptance
 * A4.3; security-critical).
 *
 * - published() is called after every publish. An open watch goes on when the new version was made
 *   from the one it watches (it is carried forward), and stops when it was not (superseded: never
 *   rolled back, and the owner is told). Then, for an agent's change (or a person's, when the owner
 *   turned that on), it runs the baseline probes on the version before the publish and writes the
 *   watch, due 1 minute later.
 * - A carried watch probes three versions: the live one, its own, and the one before its own. So a
 *   break from its change is found though something was published over it, and is told apart from
 *   a break the later publish made. It never rolls back: that would undo the later publish. What is
 *   carried is worked out from the versions' parents at each check, never remembered.
 * - holds() keeps a second agent's publish back while a watch is open (R2-2): one at a time.
 * - tick() (the enid.watch task, every minute) runs the probes of each due watch at 1, 5, and 15
 *   minutes, on the watched version and, at the same moment, on the version before it, and
 *   compares the two (findBreach). So the site's own state (a freeze, a missing records key) fails
 *   both alike and is never taken for the change's doing. The action error rate is compared with
 *   the hour before the publish, for production only (telemetry is not kept per environment).
 * - A watch whose check throws is audited and tried again a minute later; it never stops the
 *   others. A rollback someone else makes stops the watches it replaced (stop()).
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
  conflicts,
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
  type VersionHistory,
  type VersionId,
  type Watch,
  type WatchBaseline,
  type WatchCheck,
  type WatchEnv,
  type WatchStore,
} from "@enidjs/core";
import { ChangeSetError } from "./changesets";
import { watchTargets } from "./monitor";

/** The in-process actor the watch rolls back as. No request authenticates as it. */
export const WATCH_ACTOR = { type: "system" as const, id: "enid.watch" };

/** The most versions looked back through for a parent. Further back, a watch is not carried. */
const LINEAGE = 200;
/** How long after an agent's publish another waits for it, when its watch is not written yet or never was. */
const SETTLE_MS = 20 * 60_000;

const TARGET_TYPES: readonly NodeType[] = ["page", "route", "redirect", "asset", "form", "collection", "component", "theme"];

export interface WatchDeps {
  projectId: Id;
  watches: WatchStore;
  changeSets: Pick<ChangeSetStore, "getChangeSet" | "setOutcome" | "transitionChangeSet">;
  storage: Pick<StorageAdapter, "getPublishedVersion" | "appendAudit" | "changeSetsSince"> &
    Pick<VersionHistory, "versionEntry"> &
    GraphScanner;
  /** Runs the named probes against a version (watchProbe in monitor.ts). */
  probe: (version: VersionId, targets: readonly string[]) => Promise<MonitorResult[]>;
  /** Action telemetry, for the error rate. Without it, the error rate is not watched. */
  metrics?: Pick<ActionMetricsStore, "actionMetrics">;
  /** The system rollback: versionService.rollback as WATCH_ACTOR. */
  rollback: (env: WatchEnv, to: VersionId, options: { expect: VersionId; breach: Breach }) => Promise<{ ms: number }>;
  /** Urgent notices (the digest service's urgent()). A failure here is audited, never thrown. */
  notify?: (notice: Omit<UrgentNotice, "at">) => Promise<void>;
  /**
   * Told when an agent's change closes as kept (autonomy counts it), and when its breach could not
   * be rolled back, or the rollback did not mark it (autonomy demotes it). A rollback that marks
   * it demotes through the version service's onRolledBack.
   */
  autonomy?: { kept: (cs: ChangeSetRecord) => Promise<void>; demote?: (cs: ChangeSetRecord) => Promise<void> };
  /** Watch people's publishes too (never rolled back; the owner is told of a breach). Default false. */
  watchPeople?: boolean;
  now?: () => Date;
}

/** Whether software, not a person, wrote the change. A connected agent ("delegate") did, though it acts for a person. */
const isAgent = (cs: Pick<ChangeSetRecord, "actor">) =>
  cs.actor.type === "agent" || cs.actor.type === "external-agent" || cs.actor.type === "app" || cs.actor.type === "delegate";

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

  /** Whether `version` was made from `from`, by its parents. A rollback's version is not. */
  async function descends(version: VersionId, from: VersionId): Promise<boolean> {
    let at: VersionId | null = version;
    for (let i = 0; at && i < LINEAGE; i++) {
      at = (await deps.storage.versionEntry(P, at))?.parent ?? null;
      if (at === from) return true;
    }
    return false;
  }

  const demote = async (cs: ChangeSetRecord) => {
    await deps.autonomy?.demote?.(cs).catch((err: unknown) => audit("autonomy.demote", "deny", `demote_failed: ${String(err)}`));
  };

  /** A watch whose change is no longer what is live: stopped, never rolled back, and the owner is told. */
  async function supersede(w: Watch, by: VersionId | null, check?: WatchCheck): Promise<boolean> {
    if (!(await close(w, "superseded", null, check))) return false;
    await deps.changeSets.setOutcome(P, w.changeSetId, { kind: "superseded", at: now().toISOString(), by });
    await audit("watch.superseded", "allow", `${w.env} moved to ${by ?? "nothing"} before the watch ended`, {
      changeSetId: w.changeSetId,
      target: w.env,
    });
    await tell({
      kind: "watch_stopped",
      summary: `The watch of change set ${w.changeSetId} stopped after ${w.checksDone + (check ? 1 : 0)} of ${WATCH_MINUTES.length} checks: a later publish replaced it on ${w.env}.`,
      changeSetId: w.changeSetId,
      watchId: w.id,
      link: "/_enid/approvals",
    });
    return true;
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

  /**
   * Whether a break the watched change did not make is the live version's own watch to report, or it
   * already did, so the owner hears of it once. Not when it was broken before that version (then its
   * watch takes it for the site's state), and not at the last check: then this watch says it.
   */
  async function othersToReport(w: Watch, live: VersionId, baseline: WatchBaseline, breach: Breach): Promise<boolean> {
    const told = await deps.watches.breachedWatches(P, w.startedAt, 100);
    if (told.some((x) => x.env === w.env && x.version === live && x.breach?.target === breach.target)) return true;
    if (w.checksDone + 1 >= WATCH_MINUTES.length) return false;
    const next = (await deps.watches.openWatches(P, w.env)).find((x) => x.version === live);
    if (!next) return false;
    const under = await deps.probe(next.previousVersion, w.targets);
    return !findBreach(baseline, { probes: under.map(keptProbe), errors: baseline.atStart });
  }

  /**
   * A check with something published over the watched change: how it ends, or null when it goes on
   * as any other. Nothing is rolled back, since that would undo the later publish.
   */
  async function checkCarried(
    w: Watch,
    live: VersionId,
    cs: ChangeSetRecord | null,
    result: WatchCheck,
    baseline: WatchBaseline,
    breach: Breach | null,
    /** What the watched change breaks by itself. */
    mine: Breach | null,
  ): Promise<CheckResult | null> {
    if (breach && !mine && (await othersToReport(w, live, baseline, breach))) return null;
    if (breach) {
      if (!(await close(w, "breached", breach, result))) return "skipped";
      await audit("watch.breach", "allow", `not_rolled_back: published_over: ${breach.kind}: ${breach.detail}`, {
        changeSetId: w.changeSetId,
        target: w.env,
        versionId: live,
      });
      // Its own change broke something: its class is demoted, whatever was published since.
      if (mine && cs && isAgent(cs)) await demote(cs);
      await tell({
        kind: "watch_breach",
        summary:
          mine?.target === breach.target
            ? `Change set ${w.changeSetId} broke ${breach.target} on ${w.env}. Something else was published after it, so it was not rolled back: check it, and undo it with a new change, or roll back with enid rollback.`
            : `${breach.target} stopped working on ${w.env} after change set ${w.changeSetId} and what was published over it. Nothing was rolled back: check it, and roll back with enid rollback if needed.`,
        changeSetId: w.changeSetId,
        watchId: w.id,
        link: "/_enid/approvals",
      });
      return "breached";
    }
    // It broke something, and the later publish put it right: it earns nothing, and it is demoted.
    if (mine) {
      if (!(await supersede(w, live, result))) return "skipped";
      if (cs && isAgent(cs)) await demote(cs);
      return "superseded";
    }
    // At the end, a change whose part of the site was changed again since is not what was kept.
    if (cs && w.checksDone + 1 >= WATCH_MINUTES.length) {
      const since = await deps.storage.changeSetsSince(P, w.version, live);
      if (since.some((s) => s.id !== cs.id && conflicts(cs.classification.touched, s.touched)))
        return (await supersede(w, live, result)) ? "superseded" : "skipped";
    }
    return null;
  }

  async function check(w: Watch): Promise<CheckResult> {
    const live = await deps.storage.getPublishedVersion(P, w.env);
    const carried = live !== w.version;
    if (!live || (carried && !(await descends(live, w.version)))) return moved(w, live);
    const at = now();
    // The watched version and the one before it, probed now: a probe that fails on both is the
    // site's state (a freeze, a missing key), not the change's doing.
    // Carried: the live version is probed too, and the watched one tells whose doing a break is.
    const [probes, before, own] = await Promise.all([
      deps.probe(live, w.targets),
      deps.probe(w.previousVersion, w.targets),
      carried ? deps.probe(w.version, w.targets) : [],
    ]);
    const production = w.env === "production";
    const errors = production ? await counts(hourOf(new Date(w.startedAt))) : { calls: 0, errors: 0 };
    const result: WatchCheck = { at: at.toISOString(), probes: probes.map(keptProbe), errors };
    const baseline = { ...w.baseline, probes: before.map(keptProbe), ...(production ? {} : { atStart: { calls: 0, errors: 0 } }) };
    const found = findBreach(baseline, result);
    const cs = await deps.changeSets.getChangeSet(P, w.changeSetId);
    if (carried) {
      // By its probes alone: the error rate cannot say which of the two publishes it came from.
      const mine = findBreach(baseline, { probes: own.map(keptProbe), errors: baseline.atStart });
      const done = await checkCarried(w, live, cs, result, baseline, found, mine);
      if (done) return done;
    }
    // Only a change with nothing published over it is rolled back.
    const breach = carried ? null : found;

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
        // It broke something and is still live: its class is demoted all the same.
        if (cs) await demote(cs);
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
      // If marking it failed, the watch marks it, and demotes it, here.
      if (cs) {
        const checks = checksOf(cs.findings, summaryOf(w, result));
        const marked = await deps.changeSets.getChangeSet(P, cs.id);
        if (marked?.status === "published") {
          const outcome = { kind: "rolled_back" as const, at: at.toISOString(), breach };
          if (await deps.changeSets.transitionChangeSet(P, cs.id, ["published"], "rolled_back", { outcome, checks })) await demote(cs);
        } else await deps.changeSets.transitionChangeSet(P, cs.id, ["rolled_back"], "rolled_back", { checks });
      }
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
      const summary = summaryOf(w, result);
      const set = await deps.changeSets.setOutcome(P, cs.id, { kind: "kept", at: at.toISOString() }, checksOf(cs.findings, summary));
      // Counted only when this watch set the outcome, on a change still live, that it probed.
      if (set && cs.status === "published" && summary.probes > 0 && isAgent(cs) && deps.autonomy)
        await deps.autonomy
          .kept({ ...cs, outcome: { kind: "kept", at: at.toISOString() } })
          .catch((e: unknown) => audit("autonomy.kept", "deny", `count_failed: ${String(e)}`));
    }
    await audit("watch.kept", "allow", `kept after ${WATCH_MINUTES.length} checks`, { changeSetId: w.changeSetId, target: w.env });
    return "kept";
  }

  return {
    /**
     * After a publish moved `env` from `previous` to `version`: carries the open watches forward (or
     * stops those the new version was not made from), and starts one for this change set when it is
     * an agent's (or people's are watched).
     */
    async published(cs: ChangeSetRecord, env: WatchEnv, version: VersionId, previous: VersionId): Promise<Id | null> {
      for (const w of await deps.watches.openWatches(P, env)) {
        if (w.version === version) continue;
        if (await descends(version, w.version))
          await audit("watch.carried", "allow", `goes on over a later publish, after ${w.checksDone} of ${WATCH_MINUTES.length} checks`, {
            changeSetId: w.changeSetId,
            target: env,
            versionId: version,
          });
        else await supersede(w, version);
      }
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

    /**
     * Whether an agent's publish on `env` has to wait: a watch is open, or an agent's change that
     * `current` contains went live in the last 20 minutes and has not ended yet (its watch is still
     * being written, or never could be). Asked with the version the publish then swaps from, so of
     * two agents publishing at once the second finds the first. A watch that is never checked,
     * because nothing runs the tick, keeps holding: an unwatched site takes no agent publishes.
     */
    async holds(env: WatchEnv, current: VersionId): Promise<boolean> {
      if ((await deps.watches.openWatches(P, env)).length) return true;
      const since = now().getTime() - SETTLE_MS;
      let at: VersionId | null = current;
      for (let i = 0; at; i++) {
        if (i >= LINEAGE) return true;
        const v = await deps.storage.versionEntry(P, at);
        if (!v || Date.parse(v.createdAt) < since) return false;
        const cs = v.changeSetId ? await deps.changeSets.getChangeSet(P, v.changeSetId) : null;
        if (cs && isAgent(cs) && cs.status === "published" && !cs.outcome) return true;
        at = v.parent;
      }
      return false;
    },

    /**
     * A rollback someone other than the watch made (a person, or the API): every open watch on that
     * environment stops, so a version put back live by hand is never rolled back from under them.
     */
    async stop(env: WatchEnv, to: VersionId): Promise<number> {
      let n = 0;
      for (const w of await deps.watches.openWatches(P, env)) {
        await supersede(w, to);
        n++;
      }
      return n;
    },

    /** Runs every due check (the enid.watch task, every minute; scheduled ticks of a project do not overlap). */
    async tick(): Promise<{ checked: number; rolledBack: number; kept: number; breached: number; superseded: number; failed: number }> {
      const due = await deps.watches.dueWatches(P, now().toISOString(), 50);
      const out = { checked: 0, rolledBack: 0, kept: 0, breached: 0, superseded: 0, failed: 0 };
      for (const w of due) {
        let r: CheckResult;
        try {
          r = await check(w);
        } catch (e) {
          // One watch that throws never stops the others: audited, and tried again in a minute.
          out.failed++;
          await audit("watch.check", "deny", `check_failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`, {
            changeSetId: w.changeSetId,
            target: w.env,
          }).catch(() => undefined);
          await deps.watches
            .advanceWatch(P, w.id, w.checksDone, {
              checksDone: w.checksDone,
              nextCheckAt: new Date(now().getTime() + 60_000).toISOString(),
              results: w.results,
              status: "watching",
              breach: null,
              closedAt: null,
            })
            .catch(() => undefined);
          continue;
        }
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
