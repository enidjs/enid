/**
 * The dev store (BUILD_PLAN M2-2): every storage contract in memory, for development and tests.
 * Same contracts as packages/postgres, kept small and deterministic.
 *
 * devStore() is the supported entry point: it refuses to run in production, and saves a JSON
 * snapshot through the persistence hook after every change (the Next adapter writes it to
 * .enid/dev-store.json), so a restart keeps the graph. The class itself is also the fake the
 * service tests use; it has a few test hooks (beforePublish, clock).
 *
 * There is no tenant isolation, row-level security, or append-only enforcement here: those are
 * the database's job. Use PostgreSQL for anything shared or deployed.
 */
import {
  applyOperations,
  AuditEvent,
  type ChangeSetRecord,
  type ChangeSetStatus,
  type ChangeSetStore,
  type ChangeSetUpdate,
  type CostEntry,
  type CostLedger,
  type DraftStore,
  type FormDraft,
  type BlobStore,
  type JobStatus,
  type StoredBlob,
  type TaskRun,
  type TaskRunStore,
  type NewRecord,
  type OutboxJob,
  type OutboxStore,
  type RecordStore,
  type StoredRecord,
  type Graph,
  type GraphNode,
  type GraphScanner,
  type Id,
  type JsonObject,
  type NewChangeSet,
  type NewOperatorToken,
  type NodeType,
  type Operation,
  type OperatorToken,
  type ProjectControl,
  type StorageAdapter,
  type TokenStore,
  type VersionHistory,
  type VersionId,
} from "@enidjs/core";

interface Version {
  project: Id;
  /** The version it was committed on (M3-2: the grace window follows the published line). */
  parent?: VersionId | null;
  graph: Graph;
  changeSetId: Id | null;
  seq: number;
  createdAt: string;
}

const uuid = () => globalThis.crypto.randomUUID();
/** Base64 in chunks, so a large file does not overflow the call stack. */
const toBase64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const AUDIT_KEPT = 5_000;

export class DevStore
  implements
    StorageAdapter,
    ChangeSetStore,
    VersionHistory,
    GraphScanner,
    ProjectControl,
    TokenStore,
    CostLedger,
    RecordStore,
    OutboxStore,
    DraftStore,
    BlobStore,
    TaskRunStore
{
  readonly versions = new Map<VersionId, Version>();
  readonly envs = new Map<string, VersionId>();
  readonly sets = new Map<Id, ChangeSetRecord>();
  readonly audit: AuditEvent[] = [];
  readonly costs: CostEntry[] = [];
  readonly frozen = new Set<Id>();
  readonly tokens = new Map<Id, OperatorToken & { hash: string }>();
  /**
   * Form submissions (M3-2), their delivery jobs, and drafts (M3-3). Kept in memory only, so
   * records never reach the snapshot file; personal fields are sealed even here.
   */
  readonly records: (Omit<NewRecord, "jobs"> & { id: string; createdAt: string })[] = [];
  readonly outbox: OutboxJob[] = [];
  readonly drafts = new Map<string, FormDraft>();
  /** Uploaded files (M3-6), by project and SHA-256. Saved in the snapshot, so uploads survive a restart. */
  readonly blobs = new Map<string, StoredBlob>();
  /** Scheduled runs (M3-8), by project, task, and slot. */
  readonly taskRuns = new Map<string, TaskRun & { projectId: Id }>();
  commits = 0;
  private seq = 0;
  /** Runs just before each compare-and-swap; tests use it to publish something else first. */
  beforePublish?: () => Promise<void>;
  /** The store's clock; tests move it to expire tokens. */
  clock = () => new Date();
  /** Called after every change; devStore() saves the snapshot from here. */
  onChange?: () => void;

  private changed() {
    this.onChange?.();
  }

  /** Creates a project's first version (an empty graph) and points both environments at it. */
  bootstrap(project: Id): VersionId {
    const id = uuid();
    this.versions.set(id, { project, graph: new Map(), changeSetId: null, seq: this.seq++, createdAt: this.clock().toISOString() });
    this.envs.set(`${project}:production`, id);
    this.envs.set(`${project}:staging`, id);
    this.changed();
    return id;
  }

  private version(project: Id, id: VersionId): Version {
    const v = this.versions.get(id);
    if (!v || v.project !== project) throw new Error(`Version ${id} is not in project ${project}.`);
    return v;
  }

  async getPublishedVersion(project: Id, env: string) {
    return this.envs.get(`${project}:${env}`) ?? null;
  }

  async readNode(project: Id, version: VersionId, nodeId: Id) {
    const n = this.version(project, version).graph.get(nodeId);
    return n ? { type: n.type, data: n.data } : null;
  }

  async now() {
    return this.clock();
  }

  async createToken(t: NewOperatorToken) {
    const created = this.clock();
    const token = {
      id: uuid(),
      projectId: t.projectId,
      actor: { ...t.actor },
      scopes: [...t.scopes],
      audience: t.audience,
      label: t.label,
      createdAt: created.toISOString(),
      expiresAt: new Date(created.getTime() + Math.min(t.ttlSeconds, 86_400) * 1000).toISOString(),
      revokedAt: null,
    };
    this.tokens.set(token.id, { ...token, hash: t.hash });
    this.changed();
    return structuredClone(token);
  }

  private view(t: (OperatorToken & { hash: string }) | undefined): OperatorToken | null {
    if (!t) return null;
    const copy: Partial<typeof t> = structuredClone(t);
    delete copy.hash;
    return copy as OperatorToken;
  }

  async findTokenByHash(hash: string) {
    return this.view([...this.tokens.values()].find((t) => t.hash === hash));
  }

  async getToken(project: Id, id: Id) {
    const t = this.tokens.get(id);
    return t && t.projectId === project ? this.view(t) : null;
  }

  async listTokens(project: Id, actorId: Id) {
    return [...this.tokens.values()]
      .filter((t) => t.projectId === project && t.actor.id === actorId)
      .reverse()
      .map((t) => this.view(t) as OperatorToken);
  }

  async revokeToken(project: Id, id: Id) {
    const t = this.tokens.get(id);
    if (!t || t.projectId !== project || t.revokedAt) return false;
    t.revokedAt = this.clock().toISOString();
    this.changed();
    return true;
  }

  async isFrozen(project: Id) {
    return this.frozen.has(project);
  }

  async setFrozen(project: Id, frozen: boolean) {
    if (frozen) this.frozen.add(project);
    else this.frozen.delete(project);
    this.changed();
  }

  async listNodes(project: Id, version: VersionId, types: readonly NodeType[]) {
    return [...this.version(project, version).graph.entries()]
      .filter(([, n]) => types.includes(n.type))
      .map(([id, n]) => ({ id, type: n.type, data: structuredClone(n.data) as JsonObject }));
  }

  async commit(project: Id, base: VersionId, changeSetId: Id, ops: Operation[]) {
    if (!this.sets.has(changeSetId)) throw new Error(`Change set ${changeSetId} is not recorded.`);
    const r = applyOperations(this.version(project, base).graph, ops);
    if (!r.ok) throw new Error(r.finding.message);
    const id = uuid();
    this.versions.set(id, { project, parent: base, graph: r.graph, changeSetId, seq: this.seq++, createdAt: this.clock().toISOString() });
    this.commits++;
    this.changed();
    return id;
  }

  async publish(project: Id, env: string, next: VersionId, expected: VersionId | null) {
    await this.beforePublish?.();
    const key = `${project}:${env}`;
    if (this.frozen.has(project) || this.versions.get(next)?.project !== project) return false;
    if ((this.envs.get(key) ?? null) !== expected) return false;
    this.envs.set(key, next);
    this.changed();
    return true;
  }

  async changeSetsSince(project: Id, base: VersionId) {
    const from = this.version(project, base).seq;
    const ids = [...this.versions.values()]
      .filter((v) => v.project === project && v.seq > from && v.changeSetId)
      .sort((a, b) => a.seq - b.seq)
      .map((v) => v.changeSetId as Id);
    return [...new Set(ids)].map((id) => ({ id, touched: this.sets.get(id)?.classification.touched ?? [] }));
  }

  async appendAudit(event: AuditEvent) {
    this.audit.push(AuditEvent.parse(event));
    if (this.audit.length > AUDIT_KEPT) this.audit.splice(0, this.audit.length - AUDIT_KEPT);
    this.changed();
  }

  async trySpend() {
    return false;
  }

  async recordCost(entry: CostEntry) {
    if (!(entry.quantity >= 0 && entry.costUsd >= 0)) throw new Error("Cost quantity and amount must be non-negative.");
    this.costs.push({ ...entry });
    this.changed();
  }

  async createChangeSet(cs: NewChangeSet) {
    const id = uuid();
    this.sets.set(id, { ...structuredClone(cs), id, resultVersion: null, decidedBy: null, createdAt: this.clock().toISOString() });
    this.changed();
    return id;
  }

  async getChangeSet(project: Id, id: Id) {
    const cs = this.sets.get(id);
    return cs && cs.projectId === project ? structuredClone(cs) : null;
  }

  async transitionChangeSet(project: Id, id: Id, from: readonly ChangeSetStatus[], to: ChangeSetStatus, update: ChangeSetUpdate = {}) {
    const cs = this.sets.get(id);
    if (!cs || cs.projectId !== project || !from.includes(cs.status)) return false;
    Object.assign(cs, structuredClone(update), { status: to });
    this.changed();
    return true;
  }

  async insertRecord(record: NewRecord) {
    const same = this.records.find(
      (r) => r.projectId === record.projectId && r.collection === record.collection && r.idempotencyKey === record.idempotencyKey,
    );
    if (same) return { id: same.id, created: false };
    const id = uuid();
    const at = this.clock().toISOString();
    const { jobs, ...rest } = structuredClone(record);
    // One step, nothing awaited in between: the record and its jobs are stored together or not at all.
    this.records.push({ ...rest, id, createdAt: at });
    for (const job of jobs) {
      this.outbox.push({
        id: uuid(),
        projectId: record.projectId,
        recordId: id,
        kind: job.kind,
        payload: job.payload,
        status: "pending",
        attempts: 0,
        nextAttemptAt: at,
        lastError: null,
        createdAt: at,
      });
    }
    return { id, created: true };
  }

  private stored(r: (typeof this.records)[number]): StoredRecord {
    return structuredClone({
      id: r.id,
      collection: r.collection,
      data: r.data,
      pii: r.pii,
      consent: r.consent,
      source: r.source,
      idempotencyKey: r.idempotencyKey,
      createdAt: r.createdAt,
    });
  }

  async listRecords(project: Id, query: { collection: string; limit: number }) {
    return this.records
      .filter((r) => r.projectId === project && r.collection === query.collection)
      .reverse()
      .slice(0, query.limit)
      .map((r) => this.stored(r));
  }

  async getRecord(project: Id, id: string) {
    const r = this.records.find((x) => x.id === id && x.projectId === project);
    return r ? this.stored(r) : null;
  }

  async claimJobs(project: Id, query: { limit: number; leaseMs: number }) {
    const now = this.clock();
    const due = this.outbox
      .filter(
        (j) => j.projectId === project && (j.status === "pending" || j.status === "failed") && Date.parse(j.nextAttemptAt) <= now.getTime(),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, query.limit);
    for (const j of due) {
      j.attempts++;
      j.nextAttemptAt = new Date(now.getTime() + query.leaseMs).toISOString();
    }
    return structuredClone(due);
  }

  private claimed(project: Id, id: string, attempt: number) {
    const j = this.outbox.find((x) => x.id === id && x.projectId === project);
    return j && j.attempts === attempt && (j.status === "pending" || j.status === "failed") ? j : null;
  }

  async completeJob(project: Id, id: string, attempt: number) {
    const j = this.claimed(project, id, attempt);
    if (!j) return false;
    j.status = "sent";
    j.lastError = null;
    return true;
  }

  async failJob(project: Id, id: string, attempt: number, outcome: { dead: boolean; nextAttemptAt: Date; error: string }) {
    const j = this.claimed(project, id, attempt);
    if (!j) return false;
    j.status = outcome.dead ? "dead" : "failed";
    j.nextAttemptAt = outcome.nextAttemptAt.toISOString();
    j.lastError = outcome.error.slice(0, 2000);
    return true;
  }

  async listJobs(project: Id, query: { status?: JobStatus; limit: number }) {
    return structuredClone(
      this.outbox
        .filter((j) => j.projectId === project && (!query.status || j.status === query.status))
        .reverse()
        .slice(0, query.limit),
    );
  }

  async retryJob(project: Id, id: string) {
    const j = this.outbox.find((x) => x.id === id && x.projectId === project);
    if (!j || j.status !== "dead") return false;
    j.status = "pending";
    j.attempts = 0;
    j.nextAttemptAt = this.clock().toISOString();
    return true;
  }

  async claimTaskSlot(project: Id, task: string, slot: Date) {
    const key = `${project}:${task}:${slot.toISOString()}`;
    if (this.taskRuns.has(key)) return false;
    this.taskRuns.set(key, {
      projectId: project,
      task,
      slot: slot.toISOString(),
      status: "running",
      startedAt: this.clock().toISOString(),
      finishedAt: null,
      error: null,
    });
    this.changed();
    return true;
  }

  async finishTaskRun(project: Id, task: string, slot: Date, outcome: { ok: boolean; error?: string }) {
    const r = this.taskRuns.get(`${project}:${task}:${slot.toISOString()}`);
    if (!r || r.status !== "running") return;
    r.status = outcome.ok ? "succeeded" : "failed";
    r.finishedAt = this.clock().toISOString();
    r.error = outcome.ok ? null : (outcome.error ?? "failed").slice(0, 2000);
    this.changed();
  }

  async listTaskRuns(project: Id, limit: number) {
    return [...this.taskRuns.values()]
      .filter((r) => r.projectId === project)
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
      .slice(0, limit)
      .map((r) => ({ task: r.task, slot: r.slot, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt, error: r.error }));
  }

  async putBlob(project: Id, blob: StoredBlob) {
    const key = `${project}:${blob.sha256}`;
    if (this.blobs.has(key)) return { created: false };
    this.blobs.set(key, { ...blob, bytes: new Uint8Array(blob.bytes) });
    this.changed();
    return { created: true };
  }

  async getBlob(project: Id, sha256: string) {
    const b = this.blobs.get(`${project}:${sha256}`);
    return b ? { ...b, bytes: new Uint8Array(b.bytes) } : null;
  }

  async getDraft(project: Id, id: string) {
    const d = this.drafts.get(id);
    return d && d.projectId === project ? structuredClone(d) : null;
  }

  async putDraft(draft: FormDraft) {
    if (!this.drafts.has(draft.id) && this.drafts.size >= 10_000) this.drafts.delete(this.drafts.keys().next().value as string);
    this.drafts.set(draft.id, structuredClone(draft));
  }

  async deleteDraft(project: Id, id: string) {
    if (this.drafts.get(id)?.projectId === project) this.drafts.delete(id);
  }

  async listVersions(project: Id, limit: number) {
    return [...this.versions.entries()]
      .filter(([, v]) => v.project === project)
      .sort(([, a], [, b]) => b.seq - a.seq)
      .slice(0, limit)
      .map(([id, v]) => ({
        id,
        parent: v.parent ?? null,
        changeSetId: v.changeSetId,
        intent: v.changeSetId ? (this.sets.get(v.changeSetId)?.intent ?? null) : null,
        createdAt: v.createdAt,
      }));
  }

  /** The graph production is serving. */
  live(project: Id): Graph {
    const v = this.envs.get(`${project}:production`);
    if (!v) throw new Error("not bootstrapped");
    return this.version(project, v).graph;
  }

  /** Everything, as JSON text. */
  snapshot(): string {
    return JSON.stringify({
      format: 1,
      seq: this.seq,
      versions: [...this.versions].map(([id, v]) => [id, { ...v, graph: [...v.graph] }]),
      envs: [...this.envs],
      sets: [...this.sets],
      audit: this.audit,
      costs: this.costs,
      frozen: [...this.frozen],
      tokens: [...this.tokens],
      blobs: [...this.blobs].map(([k, b]) => [k, { ...b, bytes: toBase64(b.bytes) }]),
    });
  }

  /** Replaces everything with a snapshot written by snapshot(). */
  restore(text: string): void {
    const s = JSON.parse(text) as {
      format: number;
      seq: number;
      versions: [VersionId, Omit<Version, "graph"> & { graph: [Id, GraphNode][] }][];
      envs: [string, VersionId][];
      sets: [Id, ChangeSetRecord][];
      audit: AuditEvent[];
      costs?: CostEntry[];
      frozen: Id[];
      tokens: [Id, OperatorToken & { hash: string }][];
      blobs?: [string, Omit<StoredBlob, "bytes"> & { bytes: string }][];
    };
    if (s.format !== 1)
      throw new Error(`The dev store snapshot has format ${String(s.format)}; this version reads format 1. Delete it to start over.`);
    this.versions.clear();
    for (const [id, v] of s.versions) this.versions.set(id, { ...v, graph: new Map(v.graph) });
    this.envs.clear();
    for (const [k, v] of s.envs) this.envs.set(k, v);
    this.sets.clear();
    for (const [k, v] of s.sets) this.sets.set(k, v);
    this.audit.splice(0, this.audit.length, ...s.audit);
    this.costs.splice(0, this.costs.length, ...(s.costs ?? []));
    this.frozen.clear();
    for (const p of s.frozen) this.frozen.add(p);
    this.tokens.clear();
    for (const [k, v] of s.tokens) this.tokens.set(k, v);
    this.blobs.clear();
    for (const [k, b] of s.blobs ?? []) this.blobs.set(k, { ...b, bytes: fromBase64(b.bytes) });
    this.seq = s.seq;
  }
}

export interface DevStorePersistence {
  load(): string | null | Promise<string | null>;
  save(text: string): void | Promise<void>;
}

/**
 * A dev store for local development. Refuses production. With persistence, it loads the last
 * snapshot and saves a new one after each change (writes are serialized, latest wins).
 */
export async function devStore(options: { persistence?: DevStorePersistence; nodeEnv?: string } = {}): Promise<DevStore> {
  const mode = options.nodeEnv ?? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV;
  if (mode === "production") {
    throw new Error(
      "The dev store is for development only and refuses to run in production. Use PostgreSQL: set ENID_DATABASE_URL and pass postgresAdapter(...) as storage.",
    );
  }
  const store = new DevStore();
  const persistence = options.persistence;
  if (persistence) {
    const text = await persistence.load();
    if (text) store.restore(text);
    let pending = false;
    let chain: Promise<void> = Promise.resolve();
    store.onChange = () => {
      if (pending) return;
      pending = true;
      chain = chain.then(async () => {
        pending = false;
        await persistence.save(store.snapshot());
      });
    };
  }
  return store;
}
