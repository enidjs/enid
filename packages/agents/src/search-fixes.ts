/**
 * Puts search fixes live with no person (R2-1; the owner's decision D11), for an agent whose owner
 * turned that on: its install grants `publish` at L2, which is a security change only an owner or
 * admin makes. Security-critical. Off for every install until then.
 *
 * - tick() runs after the watch's checks, every minute, with no model. It publishes at most one
 *   change, the oldest, and none while a watch is open, so a break has one cause and is rolled back.
 * - It takes only what publishesItself() says: an agent's search fix that no person decided on.
 * - It publishes as the change's own agent and run, so decide() rules again with the install's
 *   grants, its level for this kind of change, the run's taint, and the warnings as they are now. A
 *   change that is no longer allowed goes back to waiting for a person.
 * - Words with a number the live page does not show wait for a person: it could be a price or a fact.
 * - Agents stopped, or the site frozen: nothing is published.
 */
import {
  checksOf,
  newNumbers,
  publishesItself,
  visibleText,
  wordsOf,
  type AgentSwitch,
  type AuditEvent,
  type ChangeSetRecord,
  type ChangeSetStore,
  type Finding,
  type Id,
  type ProjectControl,
  type StorageAdapter,
  type WatchStore,
} from "@enidjs/core";

export interface SearchFixDeps {
  projectId: Id;
  storage: Pick<StorageAdapter, "getPublishedVersion" | "readNode">;
  changeSets: Pick<ChangeSetStore, "listOpen" | "transitionChangeSet">;
  /** The change-set service's publish: as the change's own agent, decided again. */
  publish: (projectId: Id, id: Id, env: "production") => Promise<{ status: string }>;
  watches: Pick<WatchStore, "openWatches">;
  agentSwitch: Pick<AgentSwitch, "agentsStopped">;
  control: Pick<ProjectControl, "isFrozen">;
  audit: (e: AuditEvent) => Promise<void>;
  now?: () => Date;
}

export interface SearchFixResult {
  /** The change put live, if one was. */
  published: Id | null;
  /** Changes sent to a person instead. */
  held: Id[];
  /** Changes that could not be published now, and are tried again on the next tick. */
  failed: number;
}

/** Pages of open changes read in one tick, 100 a page. */
const PAGES = 20;

export function searchFixes(deps: SearchFixDeps) {
  const now = deps.now ?? (() => new Date());
  const P = deps.projectId;
  const paused = async () => (await deps.agentSwitch.agentsStopped(P)) || (await deps.control.isFrozen(P));

  /** The changes that publish themselves, oldest first. */
  async function queue(): Promise<ChangeSetRecord[]> {
    const out: ChangeSetRecord[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < PAGES; i++) {
      const page = await deps.changeSets.listOpen(P, { status: "approved", limit: 100, cursor });
      out.push(...page.items.filter(publishesItself));
      cursor = page.next;
      if (!cursor) break;
    }
    return out.reverse();
  }

  /** The numbers a change writes that its page, as it is live, does not show. */
  async function unshown(cs: ChangeSetRecord): Promise<string[]> {
    const words = wordsOf(cs.ops);
    const live = words.length ? await deps.storage.getPublishedVersion(P, "production") : null;
    if (!live) return [];
    const shown: string[] = [];
    for (const id of new Set(cs.ops.map((op) => op.nodeId))) {
      const node = await deps.storage.readNode(P, live, id);
      if (node) shown.push(...visibleText(node.data).texts);
    }
    return newNumbers(words, shown);
  }

  async function hold(cs: ChangeSetRecord, numbers: string[]): Promise<boolean> {
    const finding: Finding = {
      level: "warning",
      step: "policy",
      code: "search_fix.new_number",
      message: `The new words say ${numbers.slice(0, 5).join(", ")}, which the page does not show. Check that it is right, then approve the change, or reject it.`,
    };
    const findings = [...cs.findings, finding];
    const moved = await deps.changeSets.transitionChangeSet(P, cs.id, ["approved"], "awaiting_approval", {
      findings,
      checks: checksOf(findings),
    });
    if (moved)
      await deps.audit({
        at: now().toISOString(),
        projectId: P,
        actor: cs.actor,
        action: "change.publish",
        decision: "require_approval",
        reason: "new_number",
        changeSetId: cs.id,
        target: "production",
      });
    return moved;
  }

  return {
    async tick(): Promise<SearchFixResult> {
      const result: SearchFixResult = { published: null, held: [], failed: 0 };
      if ((await paused()) || (await deps.watches.openWatches(P, "production")).length) return result;
      for (const cs of await queue()) {
        try {
          const numbers = await unshown(cs);
          if (numbers.length) {
            if (await hold(cs, numbers)) result.held.push(cs.id);
            continue;
          }
          // Read again just before: an owner who stops the agents stops this too.
          if (await paused()) return result;
          const r = await deps.publish(P, cs.id, "production");
          if (r.status === "published") {
            result.published = cs.id;
            return result;
          }
          // Still approved: another change is being watched, or is going live now. The next tick tries again.
          if (r.status === "approved") return result;
          // Anything else took it out of the queue (a person decides, a conflict): the next one has its turn.
        } catch {
          // A person decided on it meanwhile, or the storage failed: it never stops the others.
          result.failed++;
        }
      }
      return result;
    },
  };
}

export type SearchFixes = ReturnType<typeof searchFixes>;
