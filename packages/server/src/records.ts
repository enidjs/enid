/**
 * Reading form records and the outbox (BUILD_PLAN M3-3; threats T-14, T-15; rule 9).
 *
 * Operator routes: GET /_enid/api/records?collection=&limit=, GET /_enid/api/outbox?status=&limit=,
 * POST /_enid/api/outbox/<job id>/retry. Every call is decided through decide():
 * - Records: leads.read opens the personal fields; data.read alone shows only the non-personal
 *   ones; neither is refused. Every read that opens personal fields is audited (who, which
 *   collection, how many), never with the values. An agent (ours or an outside one) never gets
 *   them, whatever it is granted (M4-1): personal data never reaches a model.
 *   The email of the customer who owns a record follows the same rule.
 * - The outbox: leads.read lists jobs (their errors can mention a lead). Retrying a dead job
 *   sends a lead out again, so it needs data.write; it is audited.
 *
 * Records are visitor input: untrusted content (rule 9). They are returned as data, and a run
 * that reads them is tainted; nothing here puts them in an instruction position.
 */
import {
  decide,
  type ActorRef,
  type AuditEvent,
  type Capability,
  type Classification,
  type FieldValue,
  type Id,
  type JobStatus,
  type OutboxJob,
  type OutboxStore,
  type PolicyContextProvider,
  type RecordStore,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { KeyError, open, recordContext, type KeyProvider } from "./keys";
import { tokenGuard } from "./policy";

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

export interface RecordView {
  id: string;
  collection: string;
  /** Every field this caller may see. */
  fields: Record<string, FieldValue>;
  /**
   * The personal fields: "opened" (in fields), "withheld" (the caller lacks leads.read),
   * "unreadable" (the key that sealed them is not available), or "none".
   */
  personal: "opened" | "withheld" | "unreadable" | "none";
  /**
   * The email of the customer who owns the record, for a caller who may read personal fields. Null
   * when nobody signed in owns it, the account is gone, or the caller may not see it.
   */
  customer: string | null;
  consent: { text: string; version: string; acceptedAt: string } | null;
  source: string | null;
  createdAt: string;
}

export interface RecordsServiceDeps {
  records: RecordStore;
  outbox: OutboxStore;
  keys?: KeyProvider;
  /** A customer account's email, by its id. Absent: the site keeps no customer accounts. */
  customerEmail?: (accountId: string) => Promise<string | null>;
  policy: PolicyContextProvider;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => Date;
}

export class RecordsError extends Error {
  override name = "RecordsError";
}

const STATUSES: readonly JobStatus[] = ["pending", "sent", "failed", "dead"];
/**
 * Actors whose reads can reach a model: they see records without their personal fields. A linked
 * app is one, since decide() treats it like an outside agent and its side is not ours to check.
 */
const MODEL_FACING: ReadonlySet<string> = new Set(["agent", "external-agent", "app", "delegate"]);

export function recordsService(deps: RecordsServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const policy = tokenGuard(deps.policy);

  async function allowed(projectId: Id, by: ActorRef, capability: Capability, classification = READ) {
    const ctx = await policy.policyContext(projectId, by, classification);
    if (!ctx) return { ctx: null, decision: { decision: "deny" as const, reason: "unknown_actor" } };
    return { ctx, decision: decide({ ...ctx, capability, classification }) };
  }
  const limitOf = (n: number | undefined, max: number) => {
    const v = n ?? 50;
    if (!Number.isInteger(v) || v < 1 || v > max) throw new RecordsError(`limit must be a whole number from 1 to ${max}.`);
    return v;
  };

  return {
    /** Records of a collection, newest first. */
    async list(projectId: Id, by: ActorRef, query: { collection: string; limit?: number }): Promise<{ records: RecordView[] }> {
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(query.collection))
        throw new RecordsError("Pass ?collection=<collection name>: lowercase letters, digits, and dashes.");
      const limit = limitOf(query.limit, 200);
      const full = await allowed(projectId, by, "leads.read");
      const open_ = full.decision.decision === "allow" && !MODEL_FACING.has(full.ctx?.actor.type ?? "");
      if (full.decision.decision !== "allow") {
        const partial = await allowed(projectId, by, "data.read");
        if (partial.decision.decision !== "allow") throw new PolicyDeniedError(full.decision.reason);
      }
      const stored = await deps.records.listRecords(projectId, { collection: query.collection, limit });
      const records: RecordView[] = [];
      let opened = 0;
      // An email is personal, so it is looked up only for a caller who may open personal fields.
      const customers = new Map<string, string | null>();
      const { customerEmail } = deps;
      if (open_ && customerEmail) {
        const owners = [...new Set(stored.flatMap((r) => (r.ownerAccountId ? [r.ownerAccountId] : [])))];
        for (let i = 0; i < owners.length; i += 10)
          await Promise.all(owners.slice(i, i + 10).map(async (id) => customers.set(id, await customerEmail(id))));
      }
      let named = 0;
      for (const r of stored) {
        const customer = (r.ownerAccountId && customers.get(r.ownerAccountId)) || null;
        if (customer) named++;
        let fields: Record<string, FieldValue> = { ...r.data };
        let personal: RecordView["personal"] = r.pii ? "withheld" : "none";
        if (r.pii && open_) {
          try {
            if (!deps.keys) throw new KeyError("no key");
            const values = JSON.parse(await open(deps.keys, r.pii, recordContext(projectId, r.collection, r.idempotencyKey))) as Record<
              string,
              FieldValue
            >;
            fields = { ...fields, ...values };
            personal = "opened";
            opened++;
          } catch (e) {
            if (!(e instanceof KeyError)) throw e;
            personal = "unreadable";
          }
        }
        records.push({
          id: r.id,
          collection: r.collection,
          fields,
          personal,
          customer,
          consent: r.consent,
          source: r.source,
          createdAt: r.createdAt,
        });
      }
      if ((opened > 0 || named > 0) && full.ctx) {
        await deps.audit({
          at: now().toISOString(),
          projectId,
          actor: full.ctx.actor,
          action: "records.read",
          target: `collection:${query.collection}`,
          decision: "allow",
          reason: `${full.decision.reason}; personal fields of ${opened} record${opened === 1 ? "" : "s"} opened${named ? `; the customer of ${named} named` : ""}`,
        });
      }
      return { records };
    },

    /** Outbox jobs, newest first, optionally of one status (dead: the ones that need a person). */
    async jobs(projectId: Id, by: ActorRef, query: { status?: string; limit?: number }): Promise<{ jobs: OutboxJob[] }> {
      if (query.status !== undefined && !STATUSES.includes(query.status as JobStatus))
        throw new RecordsError(`status must be one of ${STATUSES.join(", ")}.`);
      const limit = limitOf(query.limit, 200);
      const { ctx, decision } = await allowed(projectId, by, "leads.read");
      if (decision.decision !== "allow") throw new PolicyDeniedError(decision.reason);
      // A job's error can quote a lead, so an agent does not list them (M4-1).
      if (MODEL_FACING.has(ctx?.actor.type ?? "")) throw new PolicyDeniedError("personal_data_never_reaches_a_model");
      const status = query.status as JobStatus | undefined;
      return { jobs: await deps.outbox.listJobs(projectId, { limit, ...(status ? { status } : {}) }) };
    },

    /** Puts a dead job back in the queue, due now. */
    async retry(projectId: Id, jobId: string, by: ActorRef): Promise<{ retried: boolean }> {
      const { ctx, decision } = await allowed(projectId, by, "data.write");
      const audit = (d: "allow" | "deny", reason: string) =>
        deps.audit({
          at: now().toISOString(),
          projectId,
          actor: ctx?.actor ?? { type: by.type, id: by.id },
          action: "outbox.retry",
          target: `job:${jobId.slice(0, 64)}`,
          decision: d,
          reason,
        });
      // require_approval counts as a refusal: there is no approval queue for a retry.
      if (decision.decision !== "allow") {
        await audit("deny", decision.reason);
        throw new PolicyDeniedError(decision.reason);
      }
      const retried = await deps.outbox.retryJob(projectId, jobId);
      await audit("allow", retried ? decision.reason : "not_dead");
      return { retried };
    },
  };
}

export type RecordsService = ReturnType<typeof recordsService>;
