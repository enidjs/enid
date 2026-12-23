/**
 * The daily digest and urgent notices (BUILD_PLAN M4-5; design E7, E8).
 *
 * - tick(), run every hour by the enid.digest task, builds the day's digest once the site's clock
 *   (its time zone) reaches 08:00. It stores it (one per day: a repeated tick, or a second worker,
 *   stores nothing) and only the tick that stored it enqueues the enid.digest job.
 * - urgent() enqueues an enid.urgent job at once: an automatic rollback, a security-class change
 *   waiting, a run stopped by its budget. The next digest lists them too.
 * - Payloads hold ids, intents with contacts removed (a tainted one marked), summaries, and links.
 * - Backend writes (B1-5b) waiting for a person are listed, and those that ended uncertain since
 *   the last digest, each by its operation's sentence; a sealed one (personal data) by its
 *   operation's id alone.
 * - Reading digests needs graph.read, decided by decide().
 * Zero tokens: nothing here calls a model.
 */
import {
  decide,
  DIGEST_JOB,
  digestPayload,
  fitDigest,
  payloadIntent,
  withoutContacts,
  URGENT_JOB,
  urgentPayload,
  type ActorRef,
  type BackendDigestItem,
  type BackendOperation,
  type BackendOperationStore,
  type ChangeSetStore,
  type Classification,
  type Digest,
  type DigestItem,
  type DigestStore,
  type LevelChange,
  type Id,
  type OutboxStore,
  type PolicyContextProvider,
  type UrgentNotice,
} from "@enidjs/core";
import { describeOp, PolicyDeniedError } from "./changesets";

export interface DigestDeps {
  projectId: Id;
  changeSets: Pick<ChangeSetStore, "listOpen">;
  digests: DigestStore;
  outbox: Pick<OutboxStore, "enqueue" | "listJobs">;
  /** The site's time zone (IANA, e.g. "Europe/London"). Default UTC. */
  timeZone?: string;
  /** The local hour the digest goes out. Default 8. */
  hour?: number;
  /**
   * Whether the app delivers digests (it has an enid.digest handler). When false, the digest is
   * only stored, to read at GET /_enid/api/digests and on the approvals page. Default true.
   */
  deliver?: boolean;
  /** Autonomy moves since a time (M4-6), for the digest's "Autonomy changes". */
  levels?: (since: string | null) => Promise<LevelChange[]>;
  /** Backend operations (B1-5b), when the app has connectors: the writes waiting for a person, and those that ended uncertain. */
  backend?: Pick<BackendOperationStore, "listBackendOperations">;
  now?: () => Date;
}

/** Whether a string names a time zone this runtime knows. */
export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The local day (YYYY-MM-DD) and hour of a moment in a time zone. */
export function localTime(at: Date, timeZone: string): { day: string; hour: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

const OPEN_LISTED = 50;
const BACKEND_LISTED = 50;
const SKEW_MS = 5 * 60_000;

/** A backend operation as the digest lists it: its sentence only when it is not sealed. */
function backendItem(o: BackendOperation, status: "pending" | "uncertain", at: string): BackendDigestItem {
  return {
    id: o.id,
    operation: `${o.connector}.${o.operation}`,
    kind: o.kind,
    status,
    says: o.sealed || o.says === null ? null : payloadIntent(o.says, o.tainted),
    tainted: o.tainted,
    actor: `${o.actor.type}:${o.actor.id}`,
    at,
    link: "/_enid/approvals",
  };
}

export function digestService(deps: DigestDeps) {
  const timeZone = deps.timeZone ?? "UTC";
  if (!validTimeZone(timeZone))
    throw new Error(`The time zone "${timeZone}" is not one this runtime knows. Use an IANA name, e.g. "Europe/London".`);
  const hour = deps.hour ?? 8;
  const now = deps.now ?? (() => new Date());
  const P = deps.projectId;

  /** Urgent notices since a time, from the outbox's enid.urgent jobs. */
  async function urgentSince(since: string | null): Promise<UrgentNotice[]> {
    const jobs = await deps.outbox.listJobs(P, { kind: URGENT_JOB, limit: 500 });
    // By the notice's own time, which the same clock as the digest's set (a job's createdAt is the
    // store's clock, which need not agree with it).
    return (
      jobs
        .filter((j) => j.kind === URGENT_JOB)
        .map((j) => {
          try {
            return JSON.parse(j.payload.json ?? "") as UrgentNotice;
          } catch {
            return null;
          }
        })
        // A waiting change is in the digest's own list of what waits.
        .filter((n): n is UrgentNotice => n !== null && n.kind !== "change_waiting" && typeof n.at === "string" && (!since || n.at > since))
        .reverse()
    );
  }

  async function build(day: string): Promise<Digest> {
    const page = await deps.changeSets.listOpen(P, { status: "awaiting_approval", limit: 100 });
    const open: DigestItem[] = page.items.slice(0, OPEN_LISTED).map((cs) => ({
      id: cs.id,
      intent: payloadIntent(cs.intent, cs.tainted),
      tainted: cs.tainted,
      actor: `${cs.actor.type}:${cs.actor.id}`,
      changes: cs.ops.slice(0, 5).map((op) => withoutContacts(describeOp(op))),
      warnings: cs.findings.filter((f) => f.level === "warning").length,
      link: "/_enid/approvals",
    }));
    const last = (await deps.digests.listDigests(P, 1))[0];
    const since = last?.generatedAt ?? null;
    let backend: BackendDigestItem[] | undefined;
    let backendMore = 0;
    if (deps.backend) {
      try {
        const pending = await deps.backend.listBackendOperations(P, { status: "pending", limit: 100 });
        const uncertain = await deps.backend.listBackendOperations(P, { status: "uncertain", limit: 100 });
        const ended = uncertain.items
          .map((o) => ({ o, at: o.steps.find((s) => s.step === "uncertain")?.at ?? o.createdAt }))
          // The step's time is the store's clock, not this one: overlap by a few minutes, so a skew
          // between them lists a write twice rather than never.
          .filter((x) => !since || Date.parse(x.at) > Date.parse(since) - SKEW_MS);
        // Uncertain ones first: each is listed in one digest only, so they are the last to be cut.
        const all = [
          ...ended.map((x) => backendItem(x.o, "uncertain", x.at)),
          ...pending.items.map((o) => backendItem(o, "pending", o.createdAt)),
        ];
        backend = all.slice(0, BACKEND_LISTED);
        backendMore = all.length - backend.length + (pending.next ? 1 : 0) + (uncertain.next ? 1 : 0);
      } catch (e) {
        // The digest still goes out with the change sets; the approvals page lists the backend writes.
        console.error("enid: the digest could not read backend writes", e);
        backend = undefined;
      }
    }
    // Cut to fit one outbox job, so a busy day's digest is still sent.
    return fitDigest({
      day,
      timeZone,
      generatedAt: now().toISOString(),
      open,
      openMore: page.items.length - open.length + (page.next ? 1 : 0),
      urgent: await urgentSince(since),
      urgentMore: 0,
      levels: deps.levels ? (await deps.levels(since)).slice(0, 50) : [],
      ...(backend ? { backend, backendMore } : {}),
    });
  }

  /** The least time between two notices that a connected agent's change waits. */
  const WAITING_EVERY_MS = 10 * 60_000;
  let lastWaiting: Promise<unknown> = Promise.resolve();
  /** Whether a notice that a connected agent's change waits was sent within WAITING_EVERY_MS. */
  async function toldLately(): Promise<boolean> {
    const recent = await deps.outbox.listJobs(P, { kind: URGENT_JOB, limit: 100 });
    const after = now().getTime() - WAITING_EVERY_MS;
    return recent.some((j) => {
      if (j.payload.kind !== "change_waiting") return false;
      try {
        return Date.parse((JSON.parse(j.payload.json ?? "") as UrgentNotice).at) > after;
      } catch {
        return false;
      }
    });
  }
  async function send(notice: Omit<UrgentNotice, "at">): Promise<void> {
    const { intent, tainted, ...rest } = notice;
    await deps.outbox.enqueue(
      P,
      URGENT_JOB,
      urgentPayload({
        ...rest,
        summary: withoutContacts(notice.summary).slice(0, 300),
        // The intent is an author's words: contacts removed, and marked when a tainted run or an outsider wrote it.
        ...(intent !== undefined ? { intent: payloadIntent(intent, tainted === true), tainted: tainted === true } : {}),
        at: now().toISOString(),
      }),
    );
  }
  const deliver = deps.deliver !== false;
  /** Whether the day's digest already has its outbox job. */
  const queued = async (day: string) =>
    (await deps.outbox.listJobs(P, { kind: DIGEST_JOB, limit: 50 })).some((j) => j.kind === DIGEST_JOB && j.payload.day === day);
  /** A stored digest whose job was never written (the enqueue failed) is sent again this long after it was built. */
  const RESEND_AFTER_MS = 10 * 60_000;

  return {
    timeZone,
    build,
    /** Builds, stores, and sends the day's digest once the site's clock reaches the hour. */
    async tick(): Promise<{ day: string; sent: boolean }> {
      const t = localTime(now(), timeZone);
      if (t.hour < hour) return { day: t.day, sent: false };
      const stored = await deps.digests.getDigest(P, t.day);
      if (stored) {
        // Stored but never queued (its enqueue failed): queue it now, once it is old enough that
        // the tick that stored it is not still queuing it.
        if (!deliver || now().getTime() - Date.parse(stored.generatedAt) < RESEND_AFTER_MS || (await queued(t.day)))
          return { day: t.day, sent: false };
        await deps.outbox.enqueue(P, DIGEST_JOB, digestPayload(fitDigest({ ...stored, urgentMore: stored.urgentMore ?? 0 })));
        return { day: t.day, sent: true };
      }
      const digest = await build(t.day);
      if (!(await deps.digests.saveDigest(P, digest)) || !deliver) return { day: t.day, sent: false };
      await deps.outbox.enqueue(P, DIGEST_JOB, digestPayload(digest));
      return { day: t.day, sent: true };
    },
    /**
     * Sends an urgent notice now. A waiting change is told of about once in ten minutes, however many
     * an agent proposes: this process sends one at a time, and reads what every other one sent.
     */
    urgent(notice: Omit<UrgentNotice, "at">): Promise<void> {
      if (notice.kind !== "change_waiting") return send(notice);
      const turn = lastWaiting.then(async () => {
        if (!(await toldLately())) await send(notice);
      });
      lastWaiting = turn.catch(() => undefined);
      return turn;
    },
  };
}

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

/** Reading stored digests, for anyone who may read the graph (GET /_enid/api/digests). */
export function digestReader(deps: { digests: DigestStore; policy: PolicyContextProvider }) {
  const allowed = async (projectId: Id, by: ActorRef) => {
    const ctx = await deps.policy.policyContext(projectId, by, READ);
    const d = ctx
      ? decide({ ...ctx, capability: "graph.read", classification: READ })
      : { decision: "deny" as const, reason: "unknown_actor" };
    if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
  };
  return {
    async list(projectId: Id, by: ActorRef, limit = 14): Promise<Digest[]> {
      await allowed(projectId, by);
      return deps.digests.listDigests(projectId, Math.min(Math.max(Math.trunc(limit), 1), 100));
    },
    async get(projectId: Id, by: ActorRef, day: string): Promise<Digest | null> {
      await allowed(projectId, by);
      return deps.digests.getDigest(projectId, day);
    },
  };
}
export type DigestReader = ReturnType<typeof digestReader>;
