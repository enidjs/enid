/**
 * "Needs you" (R2-3): makes the one list of what waits for the owner from what the stores already
 * hold. It writes nothing, keeps no state of its own, and calls no model, so an item leaves the list
 * when the thing itself is settled, not when someone marks it read.
 *
 * What is listed, and what takes it off again:
 * - a change waiting for a decision, or approved and not live: decided, or published;
 * - an agent whose newest run failed and will not be tried again by itself: its next run that works;
 * - a change that was undone by itself: after a week;
 * - a person's change that broke something and is still live, or a rollback that failed: rolled back;
 * - a problem API Maintenance leaves to a person: the monitor finds it working again;
 * - a backend write that waits: decided. One that may or may not have arrived: after a week;
 * - nobody is told: email (or a delivery of the app's own) is set up. A message that could not be
 *   sent: after a week.
 *
 * One store that cannot be read never hides the others: the list says which part is missing.
 * Reading it needs graph.read, decided by decide() on every call.
 */
import {
  agentName,
  askerName,
  decide,
  DIGEST_JOB,
  FINAL_RUN_STATUSES,
  intentLine,
  NEEDS_ORDER,
  publishesItself,
  targetName,
  URGENT_JOB,
  VERSIONS_PATH,
  linkState,
  type ActorRef,
  type BackendOperationStore,
  type ChangeSetRecord,
  type ChangeSetStore,
  type Classification,
  type Id,
  type MaintenanceStore,
  type MonitorStore,
  type NeedsItem,
  type NeedsList,
  type OutboxStore,
  type PolicyContextProvider,
  type RunStatus,
  type RunStore,
  type SiteLinkStore,
  type UrgentNotice,
  type WatchStore,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { PASS_ON_JOB } from "./site-calls";

/** The most one list holds; the rest are counted. */
export const NEEDS_LIMIT = 100;
const WEEK_MS = 7 * 86_400_000;
const FAILED: ReadonlySet<RunStatus> = new Set<RunStatus>(["failed", "budget_stopped", "max_turns", "max_tool_calls", "max_seconds"]);

/** How the app tells the owner: whether anything carries the digest and the urgent notices, and what email lacks. */
export interface NeedsDelivery {
  digest: boolean;
  urgent: boolean;
  /** What is missing for email: a way to send it, an address to send it to. */
  lacks: readonly ("mailer" | "address")[];
}

export interface NeedsDeps {
  projectId: Id;
  changeSets: Pick<ChangeSetStore, "listOpen" | "getChangeSet">;
  runs: Pick<RunStore, "listRuns">;
  watches: Pick<WatchStore, "breachedWatches">;
  cases: Pick<MaintenanceStore, "listMaintenanceCases">;
  monitorRuns: Pick<MonitorStore, "listMonitorRuns">;
  outbox: Pick<OutboxStore, "listJobs">;
  /** Backend operations, when the app has connectors. */
  backend?: Pick<BackendOperationStore, "listBackendOperations">;
  /** Connections with other sites (M4-9): the requests that wait for an answer. */
  links?: Pick<SiteLinkStore, "siteLinks">;
  delivery: NeedsDelivery;
  policy: PolicyContextProvider;
  now?: () => Date;
}

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const changePath = (id: Id) => `/_enid/approvals/${encodeURIComponent(id)}`;
const outside = (cs: Pick<ChangeSetRecord, "tainted" | "actor">) =>
  cs.tainted || cs.actor.type === "external-agent" || cs.actor.type === "app";
const named = (what: string, cs: Pick<ChangeSetRecord, "intent" | "tainted" | "actor">) => {
  const words = intentLine(cs.intent, outside(cs));
  return words ? `${what}: “${words}”` : `${what}.`;
};
const ASK = "ask whoever set up your site";

export function needsService(deps: NeedsDeps) {
  const now = deps.now ?? (() => new Date());
  const P = deps.projectId;
  type Part = { items: NeedsItem[]; more?: number };

  async function changes(): Promise<Part> {
    const [waiting, approved] = await Promise.all([
      deps.changeSets.listOpen(P, { status: "awaiting_approval", limit: 100 }),
      deps.changeSets.listOpen(P, { status: "approved", limit: 100 }),
    ]);
    return {
      items: [
        ...waiting.items.map((cs): NeedsItem => {
          const security = cs.classification.riskClass === "security";
          return {
            kind: "change_waiting",
            key: `change:${cs.id}`,
            title: named(security ? "A security change waits for you" : "A change waits for you", cs),
            detail: `${askerName(cs.actor)} asked for it. Your site stays as it is until you decide.${
              security ? " It changes who, or what, may act on your site: if you did not expect it, reject it." : ""
            }${outside(cs) ? " It was written using words from outside your team, so read it closely." : ""}`,
            press: { label: "Look at it and decide", link: changePath(cs.id) },
            at: cs.createdAt,
          };
        }),
        ...approved.items.flatMap((cs): NeedsItem[] => {
          // A small fix that goes live by itself (R2-1) needs nobody, unless a day has passed and it has not.
          const itself = publishesItself(cs);
          if (itself && now().getTime() - Date.parse(cs.createdAt) < 24 * 3_600_000) return [];
          return [
            {
              kind: "change_not_live",
              key: `change:${cs.id}`,
              title: named(itself ? "A small fix has not gone live yet" : "Approved, but not on your site yet", cs),
              detail: itself
                ? "It should have gone live by itself. It waits while your agents are stopped, your site is frozen, or other fixes are ahead of it: they go live one at a time. You can put it on your site now."
                : "Someone said yes to this change, and visitors cannot see it yet. It goes live when you publish it.",
              press: { label: "Put it on your site", link: changePath(cs.id) },
              at: cs.createdAt,
            },
          ];
        }),
      ],
      more: (waiting.next ? 1 : 0) + (approved.next ? 1 : 0),
    };
  }

  async function agents(since: Date): Promise<Part> {
    const newest = new Map<string, NeedsItem | null>();
    for (const r of await deps.runs.listRuns(P, { since, limit: 500 })) {
      if (newest.has(r.agentNode)) continue;
      // Only the newest run counts: one that works, still goes on, or waits to try again settles it.
      const failed = FINAL_RUN_STATUSES.includes(r.status) && FAILED.has(r.status) && !r.retry;
      const asked = (r.agent ?? r.agentNode) === "enid.site-manager";
      const why =
        r.status === "budget_stopped"
          ? `Its budget for AI is used up. To let it do more, ${ASK} to raise the budget.`
          : r.status === "failed"
            ? `Something went wrong while it worked.`
            : `The job was too big for one go.`;
      newest.set(
        r.agentNode,
        failed
          ? {
              kind: "agent_failed",
              key: `run:${r.id}`,
              title: `${agentName(r.agent ?? r.agentNode)} could not finish its work.`,
              detail: `${why} Your site is not affected. ${
                asked ? "Ask it again, perhaps for something smaller." : "It starts again at its next run."
              } If this keeps coming back, ${ASK} to look at run ${r.id}.`,
              press: asked ? { label: "Ask it again", link: "/_enid/approvals" } : null,
              at: r.finishedAt ?? r.createdAt,
            }
          : null,
      );
    }
    return { items: [...newest.values()].filter((i): i is NeedsItem => i !== null) };
  }

  /** Changes undone by the watch, from its urgent notices: they name every change, whoever proposed it. */
  async function undone(since: Date): Promise<Part> {
    const items: NeedsItem[] = [];
    const seen = new Set<string>();
    for (const j of await deps.outbox.listJobs(P, { kind: URGENT_JOB, limit: 500 })) {
      let n: UrgentNotice;
      try {
        n = JSON.parse(j.payload.json ?? "") as UrgentNotice;
      } catch {
        continue;
      }
      if (n.kind !== "rollback" || !n.changeSetId || seen.has(n.changeSetId) || !(Date.parse(n.at) >= since.getTime())) continue;
      seen.add(n.changeSetId);
      const cs = await deps.changeSets.getChangeSet(P, n.changeSetId);
      if (cs?.status !== "rolled_back") continue;
      items.push({
        kind: "change_undone",
        key: `undone:${cs.id}`,
        title: named("A change was undone", cs),
        detail: `It broke ${
          cs.outcome?.kind === "rolled_back" && cs.outcome.breach ? targetName(cs.outcome.breach.target) : "something"
        }, so your site was put back as it was before. You do not have to do anything.`,
        press: { label: "See the change", link: changePath(cs.id) },
        at: n.at,
      });
    }
    return { items };
  }

  async function broken(since: Date): Promise<Part> {
    const items: NeedsItem[] = [];
    const seen = new Set<string>();
    for (const w of await deps.watches.breachedWatches(P, since.toISOString(), 100)) {
      if (w.env !== "production" || seen.has(w.changeSetId)) continue;
      seen.add(w.changeSetId);
      const cs = await deps.changeSets.getChangeSet(P, w.changeSetId);
      if (cs?.status !== "published") continue;
      items.push({
        kind: "site_broken",
        key: `broken:${w.id}`,
        title: `A change broke ${w.breach ? targetName(w.breach.target) : "part of your site"}, and it is still live.`,
        detail: "Look at your site now. If it is broken, go back to the version before the change.",
        press: { label: "See your versions and go back", link: VERSIONS_PATH },
        at: w.closedAt ?? w.startedAt,
      });
    }
    return { items };
  }

  async function repairs(): Promise<Part> {
    const open = (await deps.cases.listMaintenanceCases(P, 200)).filter(
      (c) => c.status === "needs_person" || c.status === "code_waiting" || c.status === "approved",
    );
    if (!open.length) return { items: [] };
    // Only what still fails: a case is a record of what was found, and is never reopened or closed.
    const last = (await deps.monitorRuns.listMonitorRuns(P, 1, "monitor"))[0];
    const failing = new Set((last?.results ?? []).filter((r) => !r.ok).map((r) => r.target));
    const items: NeedsItem[] = [];
    const seen = new Set<string>();
    for (const c of open) {
      if (!failing.has(c.target) || seen.has(c.target)) continue;
      seen.add(c.target);
      const code = c.status !== "needs_person";
      const what = targetName(c.target);
      items.push({
        kind: "repair_needed",
        key: `repair:${c.id}`,
        title: `${what[0]?.toUpperCase()}${what.slice(1)} is not working.`,
        detail: code
          ? `This needs a change to your site's code${c.fix ? ", and a suggested fix is ready" : ""}. Send the link to your developer, or ${ASK}.`
          : "It worked before, and it could not be repaired safely without you. Going back to an earlier version usually fixes it.",
        press: code
          ? { label: "Details for your developer", link: `/_enid/api/maintenance/${encodeURIComponent(c.id)}` }
          : { label: "See your versions and go back", link: VERSIONS_PATH },
        at: c.createdAt,
      });
    }
    return { items };
  }

  async function backend(since: Date): Promise<Part> {
    if (!deps.backend) return { items: [] };
    const [pending, unsure] = await Promise.all([
      deps.backend.listBackendOperations(P, { status: "pending", limit: 100 }),
      deps.backend.listBackendOperations(P, { status: "uncertain", limit: 100 }),
    ]);
    const press = { label: "Look at it and decide", link: "/_enid/approvals" };
    const items: NeedsItem[] = pending.items.map((o) => ({
      kind: "backend_waiting",
      key: `backend:${o.id}`,
      title: `${askerName(o.actor)} wants to ${o.kind === "delete" ? "delete something in" : "send something to"} ${o.connector}.`,
      detail: "Nothing is sent until you say yes. Once it is sent, it cannot be undone from here.",
      press,
      at: o.createdAt,
    }));
    for (const o of unsure.items) {
      const at = o.steps.find((s) => s.step === "uncertain")?.at ?? o.createdAt;
      if (Date.parse(at) < since.getTime()) continue;
      items.push({
        kind: "backend_unsure",
        key: `backend:${o.id}`,
        title: `Something sent to ${o.connector} may not have arrived.`,
        detail: `Look in ${o.connector} to see whether it is there. It is not sent again by itself, so that it never happens twice.`,
        press: { label: "See what was sent", link: "/_enid/approvals" },
        at,
      });
    }
    return { items, more: (pending.next ? 1 : 0) + (unsure.next ? 1 : 0) };
  }

  async function delivery(since: Date): Promise<Part> {
    const d = deps.delivery;
    const at = now().toISOString();
    const items: NeedsItem[] = [];
    if (!d.digest || !d.urgent) {
      const lacks = [
        ...(d.lacks.includes("mailer") ? ["a way to send email"] : []),
        ...(d.lacks.includes("address") ? ["the address to write to (ENID_NOTIFY_EMAIL)"] : []),
      ];
      items.push({
        kind: "no_delivery",
        key: "delivery:none",
        title:
          !d.digest && !d.urgent
            ? "Nobody is told when something needs you."
            : d.digest
              ? "Nobody is told at once when something urgent happens."
              : "Nobody gets the daily list of what needs you.",
        detail: `No email is set up for this site, so you only find out by opening this page. ${ASK[0]?.toUpperCase()}${ASK.slice(1)} to add ${
          lacks.join(" and ") || "it"
        }.`,
        press: null,
        at,
      });
    }
    const dead = (await deps.outbox.listJobs(P, { status: "dead", limit: 500 })).filter(
      (j) => (j.kind === DIGEST_JOB || j.kind === URGENT_JOB) && Date.parse(j.createdAt) >= since.getTime(),
    );
    if (dead.length)
      items.push({
        kind: "delivery_failed",
        key: `delivery:${dead[0]?.id}`,
        title: dead.length === 1 ? "A message to you could not be sent." : `${dead.length} messages to you could not be sent.`,
        detail: `Each was tried many times. What they said is on this page. Check that your email address is right, or ${ASK} to look at the site's email.`,
        press: null,
        at: dead[0]?.createdAt ?? at,
      });
    const unsent = (await deps.outbox.listJobs(P, { kind: PASS_ON_JOB, status: "dead", limit: 500 })).filter(
      (j) => Date.parse(j.createdAt) >= since.getTime(),
    );
    if (unsent.length)
      items.push({
        kind: "delivery_failed",
        key: `pass_on:${unsent[0]?.id}`,
        title:
          unsent.length === 1
            ? "A customer asked you to send their details to a connected site, and it did not work."
            : `${unsent.length} customers asked you to send their details to a connected site, and it did not work.`,
        detail: "Each was tried many times. The customer is in your own list as usual. Check that the sites are still connected.",
        press: { label: "See your connected sites", link: "/_enid/connected-sites" },
        at: unsent[0]?.createdAt ?? at,
      });
    return { items };
  }

  /** Other sites that ask to connect. Which site it is stays on the page: this list goes out by email. */
  async function sites(): Promise<Part> {
    const asking = ((await deps.links?.siteLinks(P, now())) ?? []).filter((l) => l.askedBy === "peer" && linkState(l, now()) === "waiting");
    return {
      items: asking.map((l) => ({
        kind: "site_asks",
        key: `link:${l.id}:${l.request}`,
        title: "Another site wants to connect with yours",
        detail:
          "Look at which site it is and what it wants to use. It can use nothing until you approve, and a request you leave alone ends by itself.",
        press: { label: "See who asks", link: "/_enid/connected-sites" },
        at: l.askedAt,
      })),
    };
  }

  /** The list, for the system itself (the digest). A person reads it through list(). */
  async function build(): Promise<NeedsList> {
    const since = new Date(now().getTime() - WEEK_MS);
    const parts: [string, Promise<Part>][] = [
      ["the changes", changes()],
      ["the agents' runs", agents(since)],
      ["the changes that were undone", undone(since)],
      ["what broke after a change", broken(since)],
      ["the repairs", repairs()],
      ["the messages to other systems", backend(since)],
      ["the sites that ask to connect", sites()],
      ["whether you are told", delivery(since)],
    ];
    const items: NeedsItem[] = [];
    const unread: string[] = [];
    let more = 0;
    const settled = await Promise.allSettled(parts.map(([, p]) => p));
    settled.forEach((r, i) => {
      const what = parts[i]?.[0] as string;
      if (r.status === "fulfilled") {
        items.push(...r.value.items);
        more += r.value.more ?? 0;
      } else {
        console.error(`enid: the list of what needs the owner could not read ${what}`, r.reason);
        unread.push(`This list may be missing something: ${what} could not be read just now. Look again in a few minutes.`);
      }
    });
    const rank = (i: NeedsItem) => NEEDS_ORDER.indexOf(i.kind);
    items.sort((a, b) => rank(a) - rank(b) || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    return { items: items.slice(0, NEEDS_LIMIT), more: more + Math.max(0, items.length - NEEDS_LIMIT), unread };
  }

  return {
    build,
    /** The list, for whoever may read the site. */
    async list(projectId: Id, by: ActorRef): Promise<NeedsList> {
      const ctx = await deps.policy.policyContext(projectId, by, READ);
      const d = ctx
        ? decide({ ...ctx, capability: "graph.read", classification: READ })
        : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      if (projectId !== P) throw new Error("This list is of one site. Ask for that site's own.");
      return build();
    },
  };
}

export type NeedsService = ReturnType<typeof needsService>;
