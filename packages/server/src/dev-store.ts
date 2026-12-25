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
  jsonEqual,
  AuditEvent,
  type ChangeSetRecord,
  type ChangeSetStatus,
  type ChangeSetStore,
  type ChangeSetUpdate,
  type ChangeSetPage,
  type ChangePublish,
  type ChangePublishResult,
  type Digest,
  applyAutonomy,
  type AutonomyEvent,
  type AutonomyStore,
  type Checks,
  type ClassAutonomy,
  type NewWatch,
  type Outcome,
  type Watch,
  type WatchEnv,
  type WatchStore,
  type WatchUpdate,
  caseProblems,
  decisionProblems,
  listLimit,
  type MaintenanceCase,
  type MemoryEntry,
  type MemoryQuery,
  type MemoryStore,
  type MemoryWrite,
  type NewMemory,
  MEMORY_LIMITS,
  memoryProblems,
  parseMemoryData,
  type MaintenanceStore,
  type NewMaintenanceCase,
  type OpenStatus,
  decodeCursor,
  encodeCursor,
  type CostEntry,
  type CostLedger,
  type DraftStore,
  type FormDraft,
  type BlobStore,
  type JobStatus,
  type StoredBlob,
  type TaskRun,
  type TaskRunClaim,
  type TaskRunOutcome,
  type TaskRunStatus,
  type TaskRunStore,
  FINAL_RUN_STATUSES,
  MAX_CHECKPOINT_BYTES,
  type NewRun,
  type RunQuery,
  type RunRecord,
  RunRetry,
  type RunSummary,
  type RunStatus,
  type RunStore,
  type AgentSwitch,
  type BudgetLimit,
  bucketOf,
  BUCKET_COUNT,
  hourOf,
  type ActionCall,
  type ActionMetric,
  type ActionMetricsStore,
  type MonitorRun,
  type MonitorStore,
  type CostTotal,
  type PublishEvent,
  type ReportSources,
  type ReportStore,
  type WeeklyReport,
  type AgentVisit,
  type VisitStats,
  type VisitStore,
  type BudgetLimitInput,
  type BudgetPeriodState,
  type BudgetStore,
  type SpendResult,
  type NewRecord,
  type OutboxJob,
  type OutboxStore,
  type RecordChange,
  type RecordMatch,
  type RecordQuery,
  type RecordStore,
  type StoredRecord,
  checkRecordQuery,
  RecordTakenError,
  type FieldValue,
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
  type AgentConnection,
  type NewAgentConnection,
  type AgentRefreshToken,
  type AgentSignInStore,
  type NewAgentTokens,
  type NewSignInCode,
  type SignInCode,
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
  /** Nodes whose revision in this version came from a tainted change set (M4-2, as node_revs.tainted). */
  tainted?: Id[];
}

const uuid = () => globalThis.crypto.randomUUID();

/** A memory entry as the store hands it out: without the dev store's own forgotten mark. */
function withoutForgotten(m: MemoryEntry & { forgotten?: boolean }): MemoryEntry {
  const copy: MemoryEntry & { forgotten?: boolean } = { ...m };
  delete copy.forgotten;
  return copy;
}

/** A copy of a stored row without the project it is kept under. */
function withoutProject<T extends { projectId: Id }>(row: T): Omit<T, "projectId"> {
  const copy: Partial<T> = { ...row };
  delete copy.projectId;
  return copy as Omit<T, "projectId">;
}
/** Base64 in chunks, so a large file does not overflow the call stack. */
/** A checkpoint's wait (R2-4), or null. */
const retryOf = (checkpoint: unknown) => RunRetry.safeParse((checkpoint as { retry?: unknown } | null)?.retry).data ?? null;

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
    AgentSignInStore,
    CostLedger,
    RecordStore,
    OutboxStore,
    DraftStore,
    BlobStore,
    TaskRunStore,
    BudgetStore,
    ActionMetricsStore,
    MonitorStore,
    ReportSources,
    ReportStore,
    VisitStore,
    RunStore,
    AgentSwitch,
    WatchStore,
    AutonomyStore,
    MaintenanceStore,
    MemoryStore
{
  readonly versions = new Map<VersionId, Version>();
  readonly envs = new Map<string, VersionId>();
  /** Every version an environment has served, as 0028 keeps it: added to when a pointer moves, and never otherwise. */
  readonly published = new Set<VersionId>();
  readonly sets = new Map<Id, ChangeSetRecord>();
  readonly audit: AuditEvent[] = [];
  /** Cost entries, each with when it was recorded (the weekly report reads them by week). */
  readonly costs: (CostEntry & { at?: string })[] = [];
  /** Weekly reports (M3-12), by project and week; saved in the snapshot. */
  readonly reports = new Map<string, WeeklyReport & { projectId: Id }>();
  /** Front-door visits (M3-13), oldest first; the last 5,000 are kept and saved. */
  readonly visits: (AgentVisit & { projectId: Id; at: string })[] = [];
  readonly frozen = new Set<Id>();
  readonly tokens = new Map<Id, OperatorToken & { hash: string }>();
  readonly connections = new Map<Id, AgentConnection>();
  readonly signInCodes = new Map<Id, SignInCode & { hash: string; ends: number }>();
  /** How many times a person's agents were ended at once, by project and person. */
  readonly endsOf = new Map<string, number>();
  readonly refreshTokens = new Map<Id, AgentRefreshToken & { hash: string; projectId: Id }>();
  /**
   * Form submissions (M3-2), their delivery jobs, and drafts (M3-3). Kept in memory only, so
   * records never reach the snapshot file; personal fields are sealed even here.
   */
  readonly records: (Omit<NewRecord, "jobs" | "ownerAccountId"> & {
    id: string;
    createdAt: string;
    ownerAccountId: string | null;
    updatedAt: string | null;
    archivedAt: string | null;
  })[] = [];
  readonly outbox: OutboxJob[] = [];
  readonly digests = new Map<string, { projectId: Id; digest: Digest }>();
  /** Post-publish watches (M4-6), by id; saved in the snapshot. */
  readonly watches = new Map<Id, Watch>();
  /** The API Maintenance agent's cases (M4-13), by id; saved in the snapshot. */
  readonly maintenanceCases = new Map<Id, MaintenanceCase>();
  /** Autonomy per change class (M4-6), by project, agent node, and class; saved in the snapshot. */
  readonly classLevels = new Map<string, ClassAutonomy & { projectId: Id }>();
  readonly drafts = new Map<string, FormDraft>();
  /** Uploaded files (M3-6), by project and SHA-256. Saved in the snapshot, so uploads survive a restart. */
  readonly blobs = new Map<string, StoredBlob>();
  /**
   * Scheduled runs (M3-8), by project, task, and slot. Saved in the snapshot, so next dev's
   * processes share the claims and each slot runs once among them.
   */
  readonly taskRuns = new Map<string, TaskRun & { projectId: Id }>();
  /** Budget limits (M3-10), by project, scope, and period; saved in the snapshot. */
  readonly limits = new Map<string, BudgetLimit & { projectId: Id }>();
  /** Per-action telemetry (M3-11), by project, action, and hour; saved in the snapshot. */
  readonly actionMetricRows = new Map<string, ActionMetric & { projectId: Id }>();
  /** API Monitor and SEO runs (M3-11), newest last; the last 200 per project are kept and saved. */
  readonly monitorRuns: (MonitorRun & { projectId: Id })[] = [];
  /** Open budget periods, by project, scope, period, and start; saved in the snapshot. */
  readonly budgetRows = new Map<string, BudgetPeriodState & { projectId: Id }>();
  /** Agent memory (M4-15), as 0025 keeps it: per install, one-way taint, forgotten entries wiped. */
  readonly memory = new Map<Id, MemoryEntry & { forgotten: boolean }>();
  /** Agent runs (M4-2), as 0016 keeps them: a lease, a checkpoint, one-way taint. */
  readonly agentRuns = new Map<Id, RunRecord & { leaseHolder: Id | null }>();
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
    this.published.add(id);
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
    const v = this.version(project, version);
    const n = v.graph.get(nodeId);
    return n ? { type: n.type, data: n.data, tainted: (v.tainted ?? []).includes(nodeId) } : null;
  }

  async now() {
    return this.clock();
  }

  async createToken(t: NewOperatorToken) {
    const created = this.clock();
    if (t.connection !== undefined) {
      // As migration 0029's trigger: a token is held to its connection.
      const c = this.connections.get(t.connection);
      const live = c && !c.revokedAt && Date.parse(c.expiresAt) > created.getTime();
      if (!live || c.projectId !== t.projectId || c.person.id !== t.actor.id || !t.scopes.every((s) => c.scopes.includes(s)))
        throw new Error("An agent's token must belong to a live connection of the same person, with no scope the connection lacks.");
    }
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
      ...(t.connection === undefined ? {} : { connection: t.connection }),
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
      .filter((t) => t.connection === undefined || this.connections.get(t.connection)?.clientId === undefined)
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

  async createConnection(c: NewAgentConnection) {
    if (c.ends !== (this.endsOf.get(this.person(c.projectId, c.person.id)) ?? 0)) return null;
    const created = this.clock();
    const connection: AgentConnection = {
      id: uuid(),
      projectId: c.projectId,
      person: { ...c.person },
      name: c.name,
      scopes: [...c.scopes],
      createdAt: created.toISOString(),
      expiresAt: new Date(created.getTime() + Math.min(c.ttlSeconds, 90 * 86_400) * 1000).toISOString(),
      revokedAt: null,
    };
    this.connections.set(connection.id, connection);
    this.changed();
    return structuredClone(connection);
  }

  private person = (project: Id, person: Id) => JSON.stringify([project, person]);

  async signInEnds(project: Id, person: Id) {
    return this.endsOf.get(this.person(project, person)) ?? 0;
  }

  /** Nothing here awaits, so it is one step, as redeemSignInCode is up to where the connection is kept. */
  async endAgentsOf(project: Id, person: Id) {
    const key = this.person(project, person);
    this.endsOf.set(key, (this.endsOf.get(key) ?? 0) + 1);
    const now = this.clock();
    const ended: Id[] = [];
    for (const c of this.connections.values())
      if (c.projectId === project && c.person.id === person && !c.revokedAt && Date.parse(c.expiresAt) > now.getTime()) {
        c.revokedAt = now.toISOString();
        ended.push(c.id);
      }
    this.changed();
    return ended;
  }

  async createSignInCode(c: NewSignInCode) {
    if (c.ends !== (this.endsOf.get(this.person(c.projectId, c.person.id)) ?? 0)) return false;
    const { hash, ttlSeconds, ...rest } = structuredClone(c);
    const id = uuid();
    const expiresAt = new Date(this.clock().getTime() + Math.min(ttlSeconds, 60) * 1000).toISOString();
    this.signInCodes.set(id, { ...rest, id, hash, expiresAt, usedAt: null, connection: null });
    this.changed();
    return true;
  }

  async findSignInCode(project: Id, hash: string): Promise<SignInCode | null> {
    const found = [...this.signInCodes.values()].find((c) => c.hash === hash && c.projectId === project);
    if (!found) return null;
    const code: SignInCode & { hash?: string; ends?: number } = structuredClone(found);
    delete code.hash;
    delete code.ends;
    return code;
  }

  /** A connection's next pair of tokens. Nothing here awaits before both are kept, so it is one step. */
  private async issue(c: AgentConnection, tokens: NewAgentTokens) {
    const until = Math.min(this.clock().getTime() + tokens.refresh.ttlSeconds * 1000, Date.parse(c.expiresAt));
    const id = uuid();
    this.refreshTokens.set(id, {
      id,
      projectId: c.projectId,
      hash: tokens.refresh.hash,
      connection: c.id,
      audience: tokens.audience,
      expiresAt: new Date(until).toISOString(),
      usedAt: null,
    });
    await this.createToken({
      projectId: c.projectId,
      actor: { ...c.person },
      scopes: [...c.scopes],
      audience: tokens.audience,
      label: c.name,
      ttlSeconds: tokens.access.ttlSeconds,
      hash: tokens.access.hash,
      connection: c.id,
    });
  }

  async redeemSignInCode(project: Id, id: Id, tokens: NewAgentTokens & { connectionTtlSeconds: number }) {
    const code = this.signInCodes.get(id);
    const now = this.clock();
    if (!code || code.projectId !== project || code.usedAt || Date.parse(code.expiresAt) <= now.getTime()) return null;
    if (code.ends !== (this.endsOf.get(this.person(project, code.person.id)) ?? 0)) return null;
    code.usedAt = now.toISOString();
    const connection: AgentConnection = {
      id: uuid(),
      projectId: project,
      person: { ...code.person },
      name: code.name,
      scopes: [...code.scopes],
      clientId: code.clientId,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + Math.min(tokens.connectionTtlSeconds, 90 * 86_400) * 1000).toISOString(),
      revokedAt: null,
    };
    code.connection = connection.id;
    this.connections.set(connection.id, connection);
    await this.issue(connection, tokens);
    return structuredClone(connection);
  }

  async findRefreshToken(project: Id, hash: string): Promise<AgentRefreshToken | null> {
    const t = [...this.refreshTokens.values()].find((r) => r.hash === hash && r.projectId === project);
    return t ? { id: t.id, connection: t.connection, audience: t.audience, expiresAt: t.expiresAt, usedAt: t.usedAt } : null;
  }

  async rotateRefreshToken(project: Id, id: Id, tokens: NewAgentTokens) {
    const t = this.refreshTokens.get(id);
    const now = this.clock();
    if (!t || t.projectId !== project || t.usedAt || Date.parse(t.expiresAt) <= now.getTime()) return null;
    const c = this.connections.get(t.connection);
    if (!c || c.revokedAt || Date.parse(c.expiresAt) <= now.getTime()) return null;
    t.usedAt = now.toISOString();
    await this.issue(c, tokens);
    return structuredClone(c);
  }

  async listConnections(project: Id, person: Id | null) {
    const now = this.clock().getTime();
    return [...this.connections.values()]
      .filter(
        (c) => c.projectId === project && !c.revokedAt && Date.parse(c.expiresAt) > now && (person === null || c.person.id === person),
      )
      .reverse()
      .slice(0, 200)
      .map((c) => structuredClone(c));
  }

  async getConnection(project: Id, id: Id) {
    const c = this.connections.get(id);
    return c && c.projectId === project ? structuredClone(c) : null;
  }

  async revokeConnection(project: Id, id: Id) {
    const c = this.connections.get(id);
    if (!c || c.projectId !== project || c.revokedAt) return false;
    c.revokedAt = this.clock().toISOString();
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

  /** Projects whose agents are stopped (M4-2). Saved in the snapshot, like freeze, so a restart keeps it. */
  readonly agentsStoppedIn = new Set<Id>();

  async agentsStopped(project: Id) {
    return this.agentsStoppedIn.has(project);
  }

  async setAgentsStopped(project: Id, stopped: boolean) {
    if (stopped) this.agentsStoppedIn.add(project);
    else this.agentsStoppedIn.delete(project);
    this.changed();
  }

  async listNodes(project: Id, version: VersionId, types: readonly NodeType[]) {
    return [...this.version(project, version).graph.entries()]
      .filter(([, n]) => types.includes(n.type))
      .map(([id, n]) => ({ id, type: n.type, data: structuredClone(n.data) as JsonObject }));
  }

  async commit(project: Id, base: VersionId, changeSetId: Id, ops: Operation[]) {
    const id = this.addVersion(project, base, changeSetId, ops);
    this.changed();
    return id;
  }

  private addVersion(project: Id, base: VersionId, changeSetId: Id, ops: Operation[]): VersionId {
    const cs = this.sets.get(changeSetId);
    if (!cs) throw new Error(`Change set ${changeSetId} is not recorded.`);
    const from = this.version(project, base);
    const r = applyOperations(from.graph, ops);
    if (!r.ok) throw new Error(r.finding.message);
    // As 0016: a node's new revision takes the change set's mark; an unchanged node keeps its own.
    const marked = new Set(from.tainted ?? []);
    for (const nodeId of new Set(ops.map((op) => (op as { nodeId?: unknown }).nodeId).filter((x): x is string => typeof x === "string"))) {
      const was = from.graph.get(nodeId);
      const now = r.graph.get(nodeId);
      if (!now) marked.delete(nodeId);
      else if (!was) {
        if (cs.tainted) marked.add(nodeId);
        else marked.delete(nodeId); // created anew: it starts clean
      } else if (was.type !== now.type || !jsonEqual(was.data, now.data)) {
        if (cs.tainted) marked.add(nodeId); // a changed node keeps its old mark, as 0016 does
      }
    }
    const id = uuid();
    this.versions.set(id, {
      project,
      parent: base,
      graph: r.graph,
      changeSetId,
      seq: this.seq++,
      createdAt: this.clock().toISOString(),
      tainted: [...marked].sort(),
    });
    this.commits++;
    return id;
  }

  async publishChange(p: ChangePublish): Promise<ChangePublishResult> {
    await this.beforePublish?.();
    // No await from here on: nothing else runs, and no snapshot is saved, between the steps.
    const cs = this.sets.get(p.changeSetId);
    if (!cs || cs.projectId !== p.projectId || cs.status !== "approved") return { status: "not_approved" };
    const key = `${p.projectId}:${p.env}`;
    if (this.frozen.has(p.projectId) || this.envs.get(key) !== p.base) return { status: "moved" };
    const audit = AuditEvent.parse(p.audit);
    const version = this.addVersion(p.projectId, p.base, p.changeSetId, p.ops);
    this.envs.set(key, version);
    this.published.add(version);
    Object.assign(cs, structuredClone({ ops: p.ops, classification: p.classification, checks: p.checks }), {
      status: "published",
      baseVersion: p.base,
      resultVersion: version,
    });
    this.keepAudit({ ...audit, versionId: version });
    this.changed();
    return { status: "published", version };
  }

  async publish(project: Id, env: string, next: VersionId, expected: VersionId | null) {
    await this.beforePublish?.();
    const key = `${project}:${env}`;
    if (this.frozen.has(project) || this.versions.get(next)?.project !== project) return false;
    if ((this.envs.get(key) ?? null) !== expected) return false;
    this.envs.set(key, next);
    this.published.add(next);
    this.changed();
    return true;
  }

  /** A version and every version before it, back to the project's first. */
  private line(id: VersionId): Map<VersionId, Version> {
    const out = new Map<VersionId, Version>();
    for (let at: VersionId | null = id; at && !out.has(at);) {
      const v = this.versions.get(at);
      if (!v) break;
      out.set(at, v);
      at = v.parent ?? null;
    }
    return out;
  }

  async changeSetsSince(project: Id, base: VersionId, current: VersionId) {
    this.version(project, base);
    this.version(project, current);
    const [from, to] = [this.line(base), this.line(current)];
    const ids = [...[...from].filter(([id]) => !to.has(id)), ...[...to].filter(([id]) => !from.has(id))]
      .map(([, v]) => v)
      .sort((a, b) => a.seq - b.seq)
      .flatMap((v) => (v.changeSetId ? [v.changeSetId] : []));
    return [...new Set(ids)].map((id) => ({ id, touched: this.sets.get(id)?.classification.touched ?? [] }));
  }

  async appendAudit(event: AuditEvent) {
    const e = AuditEvent.parse(event);
    if (e.actor.type === "delegate") {
      // As migration 0029's trigger: the connection says who its agent acts for, not the caller.
      const c = await this.getConnection(e.projectId, e.actor.id);
      if (!c) throw new Error(`There is no agent connection ${e.actor.id} to record this for.`);
      e.actor = { type: "delegate", id: e.actor.id, for: { ...c.person } };
    }
    this.keepAudit(e);
    this.changed();
  }

  private keepAudit(event: AuditEvent) {
    this.audit.push(event);
    if (this.audit.length > AUDIT_KEPT) this.audit.splice(0, this.audit.length - AUDIT_KEPT);
  }

  /** One scope, as the StorageAdapter contract has it: no budget means no spend. */
  async trySpend(project: Id, scope: string, amountUsd: number) {
    if (!(Number.isFinite(amountUsd) && amountUsd >= 0))
      throw new Error(`trySpend: amount must be a non-negative number, got ${amountUsd}.`);
    const rows = this.openPeriods(project, scope);
    if (rows.length === 0) return false;
    if (rows.some((r) => r.spentUsd + amountUsd > r.limitUsd + 1e-9)) return false;
    for (const r of rows) r.spentUsd = Math.round((r.spentUsd + amountUsd) * 1e6) / 1e6;
    this.changed();
    return true;
  }

  /* ---------- ReportSources and ReportStore (M3-12) ---------- */

  async publishEvents(project: Id, from: Date, to: Date): Promise<PublishEvent[]> {
    const inRange = (at: string) => at >= from.toISOString() && at < to.toISOString();
    return this.audit
      .filter((e) => e.projectId === project && e.decision === "allow" && inRange(e.at) && e.versionId)
      .filter((e) => e.action === "change.publish" || (e.action === "version.rollback" && e.reason === "rolled_back"))
      .map((e) => ({
        at: e.at,
        action: e.action as PublishEvent["action"],
        versionId: e.versionId as string,
        changeSetId: e.changeSetId ?? null,
        actor: `${e.actor.type}:${e.actor.id}`,
        env: e.target ?? null,
      }));
  }

  async recordCounts(project: Id, from: Date, to: Date) {
    const counts = new Map<string, number>();
    for (const r of this.records)
      if (r.projectId === project && r.createdAt >= from.toISOString() && r.createdAt < to.toISOString())
        counts.set(r.collection, (counts.get(r.collection) ?? 0) + 1);
    return [...counts].map(([collection, count]) => ({ collection, count }));
  }

  async costTotals(project: Id, from: Date, to: Date): Promise<CostTotal[]> {
    const totals = new Map<string, CostTotal>();
    for (const c of this.costs) {
      if (c.projectId !== project || !c.at || c.at < from.toISOString() || c.at >= to.toISOString()) continue;
      const key = `${c.scope} ${c.kind}`;
      const t = totals.get(key) ?? { scope: c.scope, kind: c.kind, quantity: 0, costUsd: 0 };
      t.quantity += c.quantity;
      t.costUsd = Math.round((t.costUsd + c.costUsd) * 1e6) / 1e6;
      totals.set(key, t);
    }
    return [...totals.values()];
  }

  async monitorRunsBetween(project: Id, from: Date, to: Date): Promise<MonitorRun[]> {
    return this.monitorRuns
      .filter((r) => r.projectId === project && r.at >= from.toISOString() && r.at < to.toISOString())
      .map((r) => withoutProject(r));
  }

  async actionMetricsBetween(project: Id, from: Date, to: Date) {
    return [...this.actionMetricRows.values()]
      .filter((r) => r.projectId === project && r.hour >= from.toISOString() && r.hour < to.toISOString())
      .map((r) => ({ ...withoutProject(r), buckets: [...r.buckets] }));
  }

  async saveReport(project: Id, report: WeeklyReport) {
    const key = `${project}:${report.week}`;
    if (this.reports.has(key)) return false;
    this.reports.set(key, { ...report, projectId: project });
    this.changed();
    return true;
  }

  async getReport(project: Id, week: string): Promise<WeeklyReport | null> {
    const r = this.reports.get(`${project}:${week}`);
    return r ? withoutProject(r) : null;
  }

  async listReports(project: Id, limit: number) {
    return [...this.reports.values()]
      .filter((r) => r.projectId === project)
      .sort((a, b) => (a.week < b.week ? 1 : -1))
      .slice(0, limit)
      .map((r) => ({ week: r.week, generatedAt: r.generatedAt }));
  }

  /* ---------- VisitStore (M3-13) ---------- */

  async recordVisit(project: Id, visit: AgentVisit) {
    this.visits.push({ ...visit, question: visit.question?.slice(0, 200) ?? null, projectId: project, at: this.clock().toISOString() });
    if (this.visits.length > 5_000) this.visits.splice(0, this.visits.length - 5_000);
    this.changed();
  }

  /* ---------- RunStore (M4-2) ---------- */

  async countEventRuns(project: Id, agentNode: string, since: Date) {
    const prefix = `event:${agentNode}:`;
    return [...this.agentRuns.values()].filter(
      (x) => x.projectId === project && x.idempotencyKey.startsWith(prefix) && Date.parse(x.createdAt) > since.getTime(),
    ).length;
  }

  async createRun(project: Id, r: NewRun) {
    const existing = [...this.agentRuns.values()].find((x) => x.projectId === project && x.idempotencyKey === r.idempotencyKey);
    if (existing) return { id: existing.id, created: false };
    const id = uuid();
    this.agentRuns.set(id, {
      id,
      projectId: project,
      agentNode: r.agentNode,
      agent: r.agent ?? null,
      trigger: structuredClone(r.trigger),
      idempotencyKey: r.idempotencyKey,
      status: "queued",
      tainted: false,
      checkpoint: null,
      costUsd: 0,
      error: null,
      leaseUntil: null,
      createdAt: this.clock().toISOString(),
      finishedAt: null,
      leaseHolder: null,
    });
    this.changed();
    return { id, created: true };
  }

  private runOf(project: Id, runId: Id) {
    const r = this.agentRuns.get(runId);
    return r && r.projectId === project ? r : null;
  }

  private leaseLive(r: { leaseUntil: string | null }) {
    return r.leaseUntil !== null && Date.parse(r.leaseUntil) > this.clock().getTime();
  }

  async getRun(project: Id, runId: Id): Promise<RunRecord | null> {
    const r = this.runOf(project, runId);
    if (!r) return null;
    const rest: RunRecord & { leaseHolder?: Id | null } = structuredClone(r);
    delete rest.leaseHolder;
    return rest;
  }

  async dueRuns(project: Id, limit: number): Promise<RunRecord[]> {
    const out: RunRecord[] = [];
    for (const r of [...this.agentRuns.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))) {
      if (r.projectId !== project || !(r.status === "queued" || r.status === "running") || this.leaseLive(r)) continue;
      const retry = retryOf(r.checkpoint);
      if (retry && Date.parse(retry.at) > this.clock().getTime()) continue;
      const rest: RunRecord & { leaseHolder?: Id | null } = structuredClone(r);
      delete rest.leaseHolder;
      out.push(rest);
      if (out.length >= limit) break;
    }
    return out;
  }

  async listRuns(project: Id, q: RunQuery): Promise<RunSummary[]> {
    return [...this.agentRuns.values()]
      .filter(
        (r) =>
          r.projectId === project &&
          (q.agentNode === undefined || r.agentNode === q.agentNode) &&
          (q.statuses === undefined || q.statuses.includes(r.status)) &&
          r.createdAt >= q.since.toISOString(),
      )
      .reverse() // written in order, so of two created at one moment the later one comes first
      .sort((a, b) => (a.createdAt > b.createdAt ? -1 : a.createdAt < b.createdAt ? 1 : 0))
      .slice(0, Math.max(1, Math.min(500, Math.floor(q.limit))))
      .map((r) => {
        const { leaseHolder: holder, checkpoint, ...rest } = structuredClone(r);
        void holder;
        return { ...rest, retry: retryOf(checkpoint) };
      });
  }

  async acquireLease(project: Id, runId: Id, lease: { holder: Id; until: Date; maxConcurrency: number }) {
    const r = this.runOf(project, runId);
    if (!r || !(r.status === "queued" || r.status === "running")) return false;
    if (this.leaseLive(r) && r.leaseHolder !== lease.holder) return false;
    const others = [...this.agentRuns.values()].filter(
      // Per agent, across its installs (as 0016 counts them).
      (x) => x.projectId === project && (x.agent ?? x.agentNode) === (r.agent ?? r.agentNode) && x.id !== runId && this.leaseLive(x),
    ).length;
    if (others >= lease.maxConcurrency) return false;
    Object.assign(r, { leaseHolder: lease.holder, leaseUntil: lease.until.toISOString(), status: "running" });
    this.changed();
    return true;
  }

  async checkpointRun(project: Id, runId: Id, holder: Id, state: { checkpoint: unknown; costUsd: number; until: Date }) {
    const json = JSON.stringify(state.checkpoint ?? null);
    if (new TextEncoder().encode(json).length > MAX_CHECKPOINT_BYTES)
      throw new Error(`checkpointRun: a checkpoint is at most ${MAX_CHECKPOINT_BYTES} bytes of JSON. Keep less of the transcript.`);
    const r = this.runOf(project, runId);
    if (!r || r.leaseHolder !== holder || r.status !== "running") return false;
    Object.assign(r, { checkpoint: JSON.parse(json), costUsd: state.costUsd, leaseUntil: state.until.toISOString() });
    this.changed();
    return true;
  }

  async taintRun(project: Id, runId: Id) {
    const r = this.runOf(project, runId);
    if (r && !r.tainted) {
      r.tainted = true; // one-way, as 0016's trigger
      this.changed();
    }
  }

  async runTainted(project: Id, runId: Id) {
    return this.runOf(project, runId)?.tainted ?? null;
  }

  async finishRun(project: Id, runId: Id, holder: Id, end: { status: RunStatus; error?: string; costUsd: number }) {
    if (!FINAL_RUN_STATUSES.includes(end.status)) throw new Error(`finishRun: "${end.status}" is not a final status.`);
    const r = this.runOf(project, runId);
    if (!r || r.leaseHolder !== holder || r.status !== "running") return false;
    Object.assign(r, {
      status: end.status,
      error: end.error?.slice(0, 2000) ?? null,
      costUsd: end.costUsd,
      finishedAt: this.clock().toISOString(),
      leaseHolder: null,
      leaseUntil: null,
    });
    this.changed();
    return true;
  }

  async visitStats(project: Id, from: Date, to: Date): Promise<VisitStats> {
    const mine = this.visits.filter((v) => v.projectId === project && v.at >= from.toISOString() && v.at < to.toISOString());
    const bySurface: Record<string, number> = {};
    const gaps = new Map<string, number>();
    for (const v of mine) {
      bySurface[v.surface] = (bySurface[v.surface] ?? 0) + 1;
      if (v.answered === false && v.question) gaps.set(v.question, (gaps.get(v.question) ?? 0) + 1);
    }
    return {
      total: mine.length,
      answered: mine.filter((v) => v.answered === true).length,
      usedModel: mine.filter((v) => v.usedModel).length,
      bySurface,
      unanswered: [...gaps]
        .map(([question, count]) => ({ question, count }))
        .sort((a, b) => b.count - a.count || (a.question < b.question ? -1 : 1))
        .slice(0, 20),
    };
  }

  /* ---------- ActionMetricsStore and MonitorStore (M3-11) ---------- */

  async recordActionCall(project: Id, action: string, at: Date, call: ActionCall) {
    const hour = hourOf(at);
    const key = `${project}:${action}:${hour}`;
    const row = this.actionMetricRows.get(key) ?? {
      projectId: project,
      action,
      hour,
      calls: 0,
      errors: 0,
      buckets: Array<number>(BUCKET_COUNT).fill(0),
      totalMs: 0,
      costUsd: 0,
    };
    row.calls++;
    if (!call.ok) row.errors++;
    const b = bucketOf(call.ms);
    row.buckets[b] = (row.buckets[b] ?? 0) + 1;
    row.totalMs += Math.max(0, Math.round(call.ms));
    row.costUsd = Math.round((row.costUsd + (call.costUsd ?? 0)) * 1e6) / 1e6;
    this.actionMetricRows.set(key, row);
    this.changed();
  }

  async actionMetrics(project: Id, hours: number): Promise<ActionMetric[]> {
    const since = hourOf(new Date(this.clock().getTime() - hours * 3_600_000));
    return [...this.actionMetricRows.values()]
      .filter((r) => r.projectId === project && r.hour >= since)
      .map((r) => ({ ...withoutProject(r), buckets: [...r.buckets] }))
      .sort((a, b) => (a.hour === b.hour ? (a.action < b.action ? -1 : 1) : a.hour < b.hour ? -1 : 1));
  }

  async saveMonitorRun(project: Id, run: MonitorRun) {
    this.monitorRuns.push({ ...run, projectId: project });
    const mine = this.monitorRuns.filter((r) => r.projectId === project);
    if (mine.length > 200) this.monitorRuns.splice(this.monitorRuns.indexOf(mine[0] as MonitorRun & { projectId: Id }), 1);
    this.changed();
  }

  async listMonitorRuns(project: Id, limit: number, source?: MonitorRun["source"]): Promise<MonitorRun[]> {
    return this.monitorRuns
      .filter((r) => r.projectId === project && (source === undefined || r.source === source))
      .slice(-limit)
      .reverse()
      .map((r) => withoutProject(r));
  }

  /* ---------- BudgetStore (M3-10): the same rules as migration 0008 ---------- */

  private periodStarts(): { hour: string; day: string; month: string } {
    const iso = this.clock().toISOString();
    const day = iso.slice(0, 10);
    return { hour: iso.slice(0, 13), day, month: `${day.slice(0, 7)}-01` };
  }

  /** Opens this hour's, today's and this month's rows of a scope from its limits (as 0025), and returns them. */
  private openPeriods(project: Id, scope: string): (BudgetPeriodState & { projectId: Id })[] {
    const starts = this.periodStarts();
    const out: (BudgetPeriodState & { projectId: Id })[] = [];
    for (const period of ["hour", "day", "month"] as const) {
      const key = `${project}:${scope}:${period}:${starts[period]}`;
      let row = this.budgetRows.get(key);
      const limit = this.limits.get(`${project}:${scope}:${period}`);
      if (!row && limit) {
        row = { projectId: project, scope, period, start: starts[period], limitUsd: limit.limitUsd, spentUsd: 0 };
        this.budgetRows.set(key, row);
      }
      if (row) out.push(row);
    }
    return out;
  }

  async spend(project: Id, scopes: readonly string[], amountUsd: number): Promise<SpendResult> {
    if (!(Number.isFinite(amountUsd) && amountUsd >= 0)) throw new Error(`spend: amount must be a non-negative number, got ${amountUsd}.`);
    const charged: (BudgetPeriodState & { projectId: Id })[] = [];
    for (const scope of new Set(scopes)) {
      const rows = this.openPeriods(project, scope);
      if (rows.length === 0 && scope === "project") return { ok: false, scope, reason: "no_budget" };
      const full = rows.find((r) => r.spentUsd + amountUsd > r.limitUsd + 1e-9);
      if (full) return { ok: false, scope, reason: "exhausted" };
      charged.push(...rows);
    }
    for (const r of charged) r.spentUsd = Math.round((r.spentUsd + amountUsd) * 1e6) / 1e6;
    this.changed();
    return { ok: true };
  }

  /** Open reservations: what each took, from which budget rows (as migration 0015 keeps them). */
  readonly reservations = new Map<
    string,
    { projectId: Id; rows: (BudgetPeriodState & { projectId: Id })[]; reservedUsd: number; settledUsd: number | null }
  >();

  async reserve(project: Id, scopes: readonly string[], amountUsd: number): Promise<SpendResult & { reservation?: string }> {
    if (!(Number.isFinite(amountUsd) && amountUsd >= 0))
      throw new Error(`reserve: amount must be a non-negative number, got ${amountUsd}.`);
    const charged: (BudgetPeriodState & { projectId: Id })[] = [];
    for (const scope of new Set(scopes)) {
      const rows = this.openPeriods(project, scope);
      if (rows.length === 0 && scope === "project") return { ok: false, scope, reason: "no_budget" };
      const full = rows.find((r) => r.spentUsd + amountUsd > r.limitUsd + 1e-9);
      if (full) return { ok: false, scope, reason: "exhausted" };
      charged.push(...rows);
    }
    for (const r of charged) r.spentUsd = Math.round((r.spentUsd + amountUsd) * 1e6) / 1e6;
    const reservation = uuid();
    this.reservations.set(reservation, { projectId: project, rows: charged, reservedUsd: amountUsd, settledUsd: null });
    this.changed();
    return { ok: true, reservation };
  }

  async settle(project: Id, reservation: string, actualUsd: number): Promise<number> {
    if (!(Number.isFinite(actualUsd) && actualUsd >= 0)) throw new Error(`settle: amount must be a non-negative number, got ${actualUsd}.`);
    const r = this.reservations.get(reservation);
    if (!r || r.projectId !== project || r.settledUsd !== null || actualUsd > r.reservedUsd + 1e-9)
      throw new Error(`settle: reservation ${reservation} does not exist, is settled already, or reserved less than ${actualUsd}.`);
    const refund = Math.round((r.reservedUsd - actualUsd) * 1e6) / 1e6;
    // As 0015: every row must hold the refund, or nothing is refunded.
    if (r.rows.some((row) => row.spentUsd + 1e-9 < refund))
      throw new Error(`settle: reservation ${reservation} names a budget that holds less than its refund.`);
    for (const row of r.rows) row.spentUsd = Math.max(0, Math.round((row.spentUsd - refund) * 1e6) / 1e6);
    // A settled reservation is done with: forgetting it keeps the map bounded, and a second
    // settle is still refused (it no longer exists).
    this.reservations.delete(reservation);
    this.changed();
    return refund;
  }

  async budgetLimits(project: Id): Promise<BudgetLimit[]> {
    return [...this.limits.values()]
      .filter((l) => l.projectId === project)
      .map((l) => withoutProject(l))
      .sort((a, b) => (a.scope + a.period < b.scope + b.period ? -1 : 1));
  }

  async budgetPeriods(project: Id): Promise<BudgetPeriodState[]> {
    const starts = this.periodStarts();
    for (const l of this.limits.values()) if (l.projectId === project && l.period !== "run") this.openPeriods(project, l.scope);
    return [...this.budgetRows.values()]
      .filter((r) => r.projectId === project && r.start === starts[r.period])
      .map((r) => withoutProject(r))
      .sort((a, b) => (a.scope + a.period < b.scope + b.period ? -1 : 1));
  }

  async setBudgetLimit(project: Id, limit: BudgetLimitInput, userId: string) {
    const at = this.clock().toISOString();
    this.limits.set(`${project}:${limit.scope}:${limit.period}`, { projectId: project, ...limit, setBy: `user:${userId}`, setAt: at });
    if (limit.period !== "run") {
      const starts = this.periodStarts();
      const row = this.budgetRows.get(`${project}:${limit.scope}:${limit.period}:${starts[limit.period]}`);
      if (row) row.limitUsd = Math.max(limit.limitUsd, row.spentUsd);
    }
    await this.appendAudit({
      at,
      projectId: project,
      actor: { type: "user", id: userId },
      action: "budget.set",
      target: `${limit.scope} ${limit.period} ${limit.limitUsd.toFixed(6)}`,
      decision: "allow",
      reason: "limit_set",
    });
  }

  /* ---------- MemoryStore (M4-15): the same rules as migration 0025 ---------- */

  private liveMemory(project: Id, agentNode?: string) {
    // Newest first: by start, then the later written (the map keeps insertion order; the sort is stable).
    return [...this.memory.values()]
      .filter((m) => m.projectId === project && m.validTo === null && (agentNode === undefined || m.agentNode === agentNode))
      .reverse()
      .sort((a, b) => (a.validFrom < b.validFrom ? 1 : a.validFrom > b.validFrom ? -1 : 0));
  }
  private closeMemory(m: MemoryEntry & { forgotten: boolean }, forget: boolean) {
    const at = this.clock().toISOString();
    m.validTo = at < m.validFrom ? m.validFrom : at;
    m.updatedAt = at;
    if (forget) {
      m.forgotten = true;
      m.note = null;
      m.data = {} as MemoryEntry["data"];
    }
  }

  async remember(project: Id, e: NewMemory): Promise<MemoryWrite> {
    const problems = memoryProblems(e.kind, e.data, e.note);
    if (problems.length) throw new Error(`The memory entry was not written. ${problems.join(" ")}`);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(e.agentNode))
      throw new Error(`"${e.agentNode.slice(0, 80)}" is not an agent node id.`);
    const data = parseMemoryData(e.kind, e.data) as Record<string, unknown>;
    const live = this.liveMemory(project, e.agentNode);
    let replace: (MemoryEntry & { forgotten: boolean }) | null = null;
    const copy = (m: MemoryEntry) => ({ ...m, data: structuredClone(m.data) });
    if (e.kind === "fact") {
      const old = live.find(
        (m) =>
          m.kind === "fact" &&
          (m.data as { subject: string }).subject === data.subject &&
          (m.data as { predicate: string }).predicate === data.predicate,
      );
      if (old) {
        const same = JSON.stringify((old.data as { value: unknown }).value) === JSON.stringify(data.value) && old.note === (e.note ?? null);
        // As in Postgres: a repeat keeps the old entry's taint, and a tainted write never closes a clean fact.
        if (same || (e.tainted && !old.tainted)) return { result: "ignored", entry: withoutForgotten(copy(old)) };
        replace = old;
      }
    } else if (e.kind === "preference") {
      const old = live.find(
        (m) =>
          m.kind === "preference" &&
          m.tainted === e.tainted &&
          (m.data as { topic: string }).topic === data.topic &&
          (m.data as { verdict: string }).verdict === data.verdict,
      );
      if (old) {
        const count = Math.min((old.data as { count: number }).count + Number(data.count ?? 1), 1_000_000);
        old.data = { ...data, count } as MemoryEntry["data"];
        if (e.note != null) old.note = e.note;
        old.updatedAt = this.clock().toISOString();
        this.changed();
        return { result: "updated", entry: withoutForgotten(copy(old)) };
      }
    } else {
      const episodes = live.filter((m) => m.kind === "episode").reverse();
      for (const old of episodes.slice(0, Math.max(0, episodes.length - MEMORY_LIMITS.episodes + 1))) this.closeMemory(old, true);
    }
    if (!replace) {
      const now = this.liveMemory(project, e.agentNode);
      if (e.tainted && e.kind !== "episode" && now.filter((m) => m.tainted && m.kind !== "episode").length >= MEMORY_LIMITS.tainted)
        return { result: "full" };
      if (now.length >= MEMORY_LIMITS.live) return { result: "full" };
    }
    if (replace) this.closeMemory(replace, false);
    const at = this.clock().toISOString();
    const entry: MemoryEntry & { forgotten: boolean } = {
      id: uuid(),
      projectId: project,
      agentNode: e.agentNode,
      kind: e.kind,
      data: data as MemoryEntry["data"],
      note: e.note ?? null,
      tainted: e.tainted,
      source: e.source,
      runId: e.runId ?? null,
      validFrom: at,
      validTo: null,
      updatedAt: at,
      forgotten: false,
    };
    this.memory.set(entry.id, entry);
    this.changed();
    return { result: replace ? "updated" : "added", entry: withoutForgotten(copy(entry)) };
  }

  async recall(project: Id, agentNode: string, query: MemoryQuery = {}): Promise<MemoryEntry[]> {
    const words = (query.text ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    const limit =
      Number.isInteger(query.limit) && (query.limit as number) >= 1
        ? Math.min(query.limit as number, MEMORY_LIMITS.read)
        : MEMORY_LIMITS.read;
    return this.liveMemory(project, agentNode)
      .filter((m) => !query.kinds?.length || query.kinds.includes(m.kind))
      .filter((m) => {
        if (!words.length) return true;
        const text = `${m.note ?? ""} ${JSON.stringify(m.data)}`.toLowerCase();
        return words.every((w) => text.split(/[^a-z0-9]+/).includes(w));
      })
      .slice(0, limit)
      .map((m) => withoutForgotten({ ...m, data: structuredClone(m.data) }));
  }

  async listMemory(project: Id, query: { agentNode?: string; limit?: number } = {}): Promise<MemoryEntry[]> {
    return this.liveMemory(project, query.agentNode)
      .sort((a, b) => (a.agentNode < b.agentNode ? -1 : a.agentNode > b.agentNode ? 1 : 0))
      .slice(0, Math.min(query.limit ?? 500, 500))
      .map((m) => withoutForgotten({ ...m, data: structuredClone(m.data) }));
  }

  async getMemory(project: Id, id: Id): Promise<MemoryEntry | null> {
    const m = this.memory.get(id);
    return m && m.projectId === project && !m.forgotten ? withoutForgotten({ ...m, data: structuredClone(m.data) }) : null;
  }

  async editMemory(project: Id, id: Id, change: { note?: string | null; data?: unknown }): Promise<MemoryEntry | null> {
    const m = this.memory.get(id);
    if (!m || m.projectId !== project || m.validTo !== null) return null;
    const data = change.data === undefined ? m.data : change.data;
    const note = change.note === undefined ? m.note : change.note;
    const problems = memoryProblems(m.kind, data, note);
    if (problems.length) throw new Error(`The memory entry was not changed. ${problems.join(" ")}`);
    m.data = parseMemoryData(m.kind, data);
    m.note = note ?? null;
    m.updatedAt = this.clock().toISOString();
    this.changed();
    return withoutForgotten({ ...m, data: structuredClone(m.data) });
  }

  async forgetMemory(project: Id, id: Id): Promise<boolean> {
    const m = this.memory.get(id);
    if (!m || m.projectId !== project || m.validTo !== null) return false;
    this.closeMemory(m, true);
    this.changed();
    return true;
  }

  async recordCost(entry: CostEntry) {
    if (!(entry.quantity >= 0 && entry.costUsd >= 0)) throw new Error("Cost quantity and amount must be non-negative.");
    this.costs.push({ ...entry, at: this.clock().toISOString() });
    this.changed();
  }

  async createChangeSet(cs: NewChangeSet) {
    const id = uuid();
    this.sets.set(id, {
      ...structuredClone(cs),
      id,
      resultVersion: null,
      decidedBy: null,
      createdAt: this.clock().toISOString(),
      rejection: null,
      evidence: structuredClone(cs.evidence ?? []),
      checks: cs.checks ? structuredClone(cs.checks) : null,
      costUsd: cs.costUsd ?? null,
      outcome: null,
    });
    this.changed();
    return id;
  }

  async getChangeSet(project: Id, id: Id) {
    const cs = this.sets.get(id);
    return cs && cs.projectId === project ? this.recorded(cs) : null;
  }

  /** A copy with resultVersion as `published` has it: an earlier release's snapshot may name a preview. */
  private recorded(cs: ChangeSetRecord): ChangeSetRecord {
    let v = cs.resultVersion ?? null;
    if (v !== null && !this.published.has(v))
      v = [...this.versions].find(([id, { changeSetId }]) => changeSetId === cs.id && this.published.has(id))?.[0] ?? null;
    return { ...structuredClone(cs), resultVersion: v };
  }

  async transitionChangeSet(project: Id, id: Id, from: readonly ChangeSetStatus[], to: ChangeSetStatus, update: ChangeSetUpdate = {}) {
    const cs = this.sets.get(id);
    if (!cs || cs.projectId !== project || !from.includes(cs.status)) return false;
    const { outcome, ...rest } = structuredClone(update);
    // An outcome is set once (0021's trigger): a later one never replaces it.
    Object.assign(cs, rest, { status: to }, outcome && !cs.outcome ? { outcome } : {});
    this.changed();
    return true;
  }

  async setOutcome(project: Id, id: Id, outcome: Outcome, checks?: Checks) {
    const cs = this.sets.get(id);
    if (!cs || cs.projectId !== project || cs.outcome) return false;
    cs.outcome = structuredClone(outcome);
    if (checks) cs.checks = structuredClone(checks);
    this.changed();
    return true;
  }

  async listAgentChanges(project: Id, since: string, limit: number): Promise<ChangeSetRecord[]> {
    return [...this.sets.values()]
      .filter((cs) => cs.projectId === project && cs.actor.type === "agent" && cs.createdAt >= since)
      .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1))
      .slice(0, Math.min(Math.max(Math.trunc(limit), 1), 500))
      .map((cs) => this.recorded(cs));
  }

  async createWatch(w: NewWatch) {
    const id = uuid();
    this.watches.set(id, { ...structuredClone(w), id, checksDone: 0, results: [], status: "watching", breach: null, closedAt: null });
    this.changed();
    return id;
  }

  async getWatch(project: Id, id: Id) {
    const w = this.watches.get(id);
    return w && w.projectId === project ? structuredClone(w) : null;
  }

  async dueWatches(project: Id, at: string, limit: number) {
    return [...this.watches.values()]
      .filter((w) => w.projectId === project && w.status === "watching" && w.nextCheckAt !== null && w.nextCheckAt <= at)
      .sort((a, b) => ((a.nextCheckAt ?? "") < (b.nextCheckAt ?? "") ? -1 : 1))
      .slice(0, limit)
      .map((w) => structuredClone(w));
  }

  async openWatches(project: Id, env: WatchEnv) {
    return [...this.watches.values()]
      .filter((w) => w.projectId === project && w.env === env && w.status === "watching")
      .map((w) => structuredClone(w));
  }

  async breachedWatches(project: Id, since: string, limit: number) {
    const t = Date.parse(since);
    return [...this.watches.values()]
      .filter((w) => w.projectId === project && w.status === "breached" && w.closedAt !== null && Date.parse(w.closedAt) >= t)
      .sort((a, b) =>
        (a.closedAt ?? "") === (b.closedAt ?? "") ? (a.id < b.id ? 1 : -1) : (a.closedAt ?? "") < (b.closedAt ?? "") ? 1 : -1,
      )
      .slice(0, listLimit(limit, 100))
      .map((w) => structuredClone(w));
  }

  async advanceWatch(project: Id, id: Id, checksDone: number, update: WatchUpdate) {
    const w = this.watches.get(id);
    if (!w || w.projectId !== project || w.status !== "watching" || w.checksDone !== checksDone || update.checksDone < checksDone)
      return false;
    Object.assign(w, structuredClone(update));
    this.changed();
    return true;
  }

  async createMaintenanceCase(c: NewMaintenanceCase) {
    // In the Postgres adapter's order: the checks of 0023, then the key (a duplicate writes nothing,
    // whatever else it names), then the versions and change set (0023's composite keys).
    const problems = caseProblems(c);
    if (problems.length) throw new Error(`The maintenance case was not written. ${problems.join(" ")}`);
    for (const x of this.maintenanceCases.values()) if (x.projectId === c.projectId && x.key === c.key) return null;
    for (const id of [c.failingVersion, c.goodVersion])
      if (this.versions.get(id)?.project !== c.projectId)
        throw new Error(`The maintenance case names version ${id}, which is not a version of project ${c.projectId}.`);
    if (c.changeSetId !== null && this.sets.get(c.changeSetId)?.projectId !== c.projectId)
      throw new Error(`The maintenance case names change set ${c.changeSetId}, which is not one of project ${c.projectId}.`);
    const id = uuid();
    this.maintenanceCases.set(id, {
      ...structuredClone(c),
      // numeric(12, 6), as PostgreSQL keeps it.
      costUsd: Math.round(c.costUsd * 1e6) / 1e6,
      id,
      decidedBy: null,
      pullRequest: null,
      createdAt: new Date().toISOString(),
    });
    this.changed();
    return id;
  }

  async getMaintenanceCase(project: Id, id: Id) {
    const c = this.maintenanceCases.get(id);
    return c && c.projectId === project ? structuredClone(c) : null;
  }

  async listMaintenanceCases(project: Id, limit: number) {
    return [...this.maintenanceCases.values()]
      .filter((c) => c.projectId === project)
      .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, listLimit(limit, 200))
      .map((c) => structuredClone(c));
  }

  async maintenanceKeys(project: Id, keys: readonly string[]) {
    const want = new Set(keys);
    return new Set([...this.maintenanceCases.values()].filter((c) => c.projectId === project && want.has(c.key)).map((c) => c.key));
  }

  async decideMaintenanceCase(
    project: Id,
    id: Id,
    to: { status: "approved" | "declined"; decidedBy: string } | { status: "pr_opened"; pullRequest: string },
  ) {
    const problems = decisionProblems(to);
    if (problems.length) throw new Error(`The decision was not recorded. ${problems.join(" ")}`);
    const c = this.maintenanceCases.get(id);
    if (!c || c.projectId !== project) return false;
    if (to.status === "pr_opened") {
      if (c.status !== "approved") return false;
      Object.assign(c, { status: "pr_opened", pullRequest: to.pullRequest });
    } else {
      if (c.status !== "code_waiting") return false;
      Object.assign(c, { status: to.status, decidedBy: to.decidedBy });
    }
    this.changed();
    return true;
  }

  async getClassAutonomy(project: Id, agentNode: string, changeClass: string) {
    const row = this.classLevels.get(`${project}|${agentNode}|${changeClass}`);
    return row ? structuredClone(withoutProject(row)) : null;
  }

  async listClassAutonomy(project: Id, agentNode?: string) {
    return [...this.classLevels.values()]
      .filter((r) => r.projectId === project && (!agentNode || r.agentNode === agentNode))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .map((r) => structuredClone(withoutProject(r)));
  }

  async stepClassAutonomy(project: Id, agentNode: string, changeClass: string, event: AutonomyEvent, at: string) {
    const k = `${project}|${agentNode}|${changeClass}`;
    // One step, nothing awaited in between: two events apply one after the other.
    const row = this.classLevels.get(k);
    const before = row ? structuredClone(withoutProject(row)) : null;
    const after = applyAutonomy(before, agentNode, changeClass, event, at);
    this.classLevels.set(k, { ...structuredClone(after), projectId: project });
    this.changed();
    return { before, after };
  }

  async listOpen(project: Id, query: { status: OpenStatus; limit: number; cursor?: string | null }): Promise<ChangeSetPage> {
    const limit = Math.min(Math.max(Math.trunc(query.limit), 1), 100);
    const after = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !after) throw new Error("That cursor is not one this list returned. Start again without it.");
    // Newest first: created_at, then id, both descending, as the Postgres index pages them.
    const rows = [...this.sets.values()]
      .filter((cs) => cs.projectId === project && cs.status === query.status)
      .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1))
      .filter((cs) => !after || cs.createdAt < after.createdAt || (cs.createdAt === after.createdAt && cs.id < after.id));
    const items = rows.slice(0, limit).map((cs) => structuredClone(cs));
    const last = items[items.length - 1];
    return { items, next: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null };
  }

  /** Throws RecordTakenError when another live record of the collection has all these values. */
  private checkTaken(project: Id, collection: string, values: Record<string, FieldValue> | null | undefined, self?: string) {
    if (!values) return;
    const held = Object.entries(values);
    if (
      this.records.some(
        (r) =>
          r.projectId === project &&
          r.collection === collection &&
          r.id !== self &&
          r.archivedAt === null &&
          held.every(([k, v]) => Object.hasOwn(r.data, k) && r.data[k] === v),
      )
    )
      throw new RecordTakenError();
  }

  async insertRecord(record: NewRecord) {
    const same = this.records.find(
      (r) => r.projectId === record.projectId && r.collection === record.collection && r.idempotencyKey === record.idempotencyKey,
    );
    if (same) {
      // A repeat is the same record only for the same owner, as in PostgreSQL.
      if (same.ownerAccountId !== (record.ownerAccountId ?? null))
        throw new Error("The record was neither stored nor found. Send it again.");
      return { id: same.id, created: false };
    }
    this.checkTaken(record.projectId, record.collection, record.oneFor);
    const id = uuid();
    const at = this.clock().toISOString();
    const { jobs, ownerAccountId, ...rest } = structuredClone(record);
    delete rest.oneFor; // checked above, not a part of the record
    // One step, nothing awaited in between: what it holds is checked, and the record and its jobs are stored together or not at all.
    this.records.push({ ...rest, id, createdAt: at, ownerAccountId: ownerAccountId ?? null, updatedAt: null, archivedAt: null });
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
      ownerAccountId: r.ownerAccountId,
      updatedAt: r.updatedAt,
      archivedAt: r.archivedAt,
    });
  }

  async listRecords(project: Id, query: RecordQuery) {
    checkRecordQuery(query);
    const where = Object.entries(query.where ?? {});
    const scoped = (r: (typeof this.records)[number]) =>
      r.projectId === project && r.collection === query.collection && (query.owner === undefined || r.ownerAccountId === query.owner);
    // Newest first, as PostgreSQL orders them by (created_at, id). This clock has only millisecond
    // resolution, so ties fall back to insertion order, which stands in for PostgreSQL's microseconds.
    const order = new Map(this.records.map((r, i) => [r, i]));
    const newerFirst = (x: (typeof this.records)[number], y: (typeof this.records)[number]) =>
      x.createdAt === y.createdAt ? (order.get(y) ?? 0) - (order.get(x) ?? 0) : x.createdAt < y.createdAt ? 1 : -1;
    let rows = this.records
      .filter(
        (r) =>
          scoped(r) &&
          (query.includeArchived || r.archivedAt === null) &&
          where.every(([k, v]) => Object.hasOwn(r.data, k) && r.data[k] === v),
      )
      .sort(newerFirst);
    if (query.cursor) {
      // The page starts after the cursor's record, wherever it is now (archived too), in the same
      // project, collection, and owner; a cursor from elsewhere gives an empty page.
      const at = this.records.find((r) => r.id === query.cursor && scoped(r));
      rows = at ? rows.filter((r) => newerFirst(r, at) > 0) : [];
    }
    return rows.slice(0, query.limit).map((r) => this.stored(r));
  }

  async getRecord(project: Id, id: string) {
    const r = this.records.find((x) => x.id === id && x.projectId === project);
    return r ? this.stored(r) : null;
  }

  private matching(project: Id, id: string, match: RecordMatch) {
    if (typeof match.owner !== "string" || !/^[0-9a-f-]{36}$/i.test(match.owner))
      throw new Error("A change or an archive must name the owner's account id (a UUID): records are changed only by their owner.");
    return this.records.find(
      (r) =>
        r.id === id &&
        r.projectId === project &&
        r.collection === match.collection &&
        r.archivedAt === null &&
        r.ownerAccountId === match.owner,
    );
  }

  async updateRecord(project: Id, id: string, match: RecordMatch, change: RecordChange) {
    const r = this.matching(project, id, match);
    if (!r) return null;
    if (change.was && !(jsonEqual(r.data, change.was.data) && r.pii?.ciphertext === change.was.pii?.ciphertext)) return null;
    this.checkTaken(project, r.collection, change.oneFor, r.id);
    r.data = structuredClone(change.data);
    r.pii = change.pii ? structuredClone(change.pii) : null;
    r.updatedAt = this.clock().toISOString();
    return this.stored(r);
  }

  async archiveRecord(project: Id, id: string, match: RecordMatch) {
    const r = this.matching(project, id, match);
    if (!r) return false;
    r.archivedAt = this.clock().toISOString();
    return true;
  }

  async enqueue(project: Id, kind: string, payload: Record<string, string>) {
    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(kind)) throw new Error(`Job kind "${kind.slice(0, 64)}" is not a valid kind.`);
    if (JSON.stringify(payload).length > 65_536) throw new Error("A job's payload is at most 64 KB.");
    const id = uuid();
    const at = this.clock().toISOString();
    this.outbox.push({
      id,
      projectId: project,
      recordId: null,
      kind,
      payload: structuredClone(payload),
      status: "pending",
      attempts: 0,
      nextAttemptAt: at,
      lastError: null,
      createdAt: at,
    });
    this.changed();
    return id;
  }

  async saveDigest(project: Id, digest: Digest) {
    const key = `${project}:${digest.day}`;
    if (this.digests.has(key)) return false;
    this.digests.set(key, { projectId: project, digest: structuredClone(digest) });
    this.changed();
    return true;
  }

  async getDigest(project: Id, day: string): Promise<Digest | null> {
    const d = this.digests.get(`${project}:${day}`);
    return d ? structuredClone(d.digest) : null;
  }

  async listDigests(project: Id, limit: number): Promise<Digest[]> {
    return [...this.digests.values()]
      .filter((d) => d.projectId === project)
      .map((d) => d.digest)
      .sort((a, b) => (a.day < b.day ? 1 : -1))
      .slice(0, limit)
      .map((d) => structuredClone(d));
  }

  async claimJobs(project: Id, query: { limit: number; leaseMs: number; count?: boolean }) {
    const now = this.clock();
    const due = this.outbox
      .filter(
        (j) => j.projectId === project && (j.status === "pending" || j.status === "failed") && Date.parse(j.nextAttemptAt) <= now.getTime(),
      )
      .sort((a, b) => Number(a.attempts > 0) - Number(b.attempts > 0) || a.createdAt.localeCompare(b.createdAt))
      .slice(0, query.limit);
    for (const j of due) {
      if (query.count !== false) j.attempts++;
      j.nextAttemptAt = new Date(now.getTime() + query.leaseMs).toISOString();
    }
    return structuredClone(due);
  }

  async startJob(project: Id, claimed: Pick<OutboxJob, "id" | "attempts" | "nextAttemptAt">, leaseMs: number) {
    const j = this.claimed(project, claimed.id, claimed.attempts);
    // Every claim and every start moves the next attempt, so it tells this claim from a later one.
    if (!j || j.nextAttemptAt !== claimed.nextAttemptAt) return null;
    j.attempts++;
    j.nextAttemptAt = new Date(this.clock().getTime() + leaseMs).toISOString();
    return structuredClone(j);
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

  async listJobs(project: Id, query: { status?: JobStatus; kind?: string; limit: number }) {
    return structuredClone(
      this.outbox
        .filter((j) => j.projectId === project && (!query.status || j.status === query.status) && (!query.kind || j.kind === query.kind))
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

  async claimTaskSlot(project: Id, task: string, slot: Date, claim: TaskRunClaim = {}) {
    const key = `${project}:${task}:${slot.toISOString()}`;
    if (this.taskRuns.has(key)) return false;
    this.taskRuns.set(key, {
      projectId: project,
      id: claim.id ?? uuid(),
      task,
      slot: slot.toISOString(),
      status: claim.waitForApproval ? "waiting_approval" : "running",
      startedAt: this.clock().toISOString(),
      finishedAt: null,
      error: null,
      estimateUsd: claim.estimateUsd ?? null,
      costUsd: 0,
      decidedBy: null,
    });
    this.changed();
    return true;
  }

  async finishTaskRun(project: Id, task: string, slot: Date, outcome: TaskRunOutcome) {
    const r = this.taskRuns.get(`${project}:${task}:${slot.toISOString()}`);
    if (!r || r.status !== "running") return;
    const o = outcome as { ok: boolean; error?: string; costUsd?: number; budgetStopped?: boolean };
    r.status = o.ok ? "succeeded" : o.budgetStopped ? "budget_stopped" : "failed";
    r.finishedAt = this.clock().toISOString();
    r.error = o.ok ? null : (o.error ?? "failed").slice(0, 2000);
    r.costUsd = Math.max(r.costUsd, o.costUsd ?? 0);
    this.changed();
  }

  async listTaskRuns(project: Id, limit: number, status?: TaskRunStatus): Promise<TaskRun[]> {
    return [...this.taskRuns.values()]
      .filter((r) => r.projectId === project && (status === undefined || r.status === status))
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
      .slice(0, limit)
      .map((r) => withoutProject(r));
  }

  async decideTaskRun(project: Id, runId: string, decision: "approved" | "cancelled", userId: string) {
    const r = [...this.taskRuns.values()].find((x) => x.projectId === project && x.id === runId);
    if (!r || r.status !== "waiting_approval") return false;
    r.status = decision;
    r.decidedBy = `user:${userId}`;
    if (decision === "cancelled") r.finishedAt = this.clock().toISOString();
    this.changed();
    return true;
  }

  async startApprovedRuns(project: Id, task: string): Promise<TaskRun[]> {
    const started: TaskRun[] = [];
    for (const r of this.taskRuns.values()) {
      if (r.projectId !== project || r.task !== task || r.status !== "approved") continue;
      r.status = "running";
      started.push(withoutProject(r));
    }
    if (started.length) this.changed();
    return started;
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

  async wasPublished(project: Id, version: VersionId) {
    return this.versions.get(version)?.project === project && this.published.has(version);
  }

  async versionEntry(project: Id, version: VersionId) {
    const v = this.versions.get(version);
    if (!v || v.project !== project) return null;
    return {
      id: version,
      parent: v.parent ?? null,
      changeSetId: v.changeSetId,
      intent: v.changeSetId ? (this.sets.get(v.changeSetId)?.intent ?? null) : null,
      createdAt: v.createdAt,
    };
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
      published: [...this.published],
      sets: [...this.sets],
      audit: this.audit,
      costs: this.costs,
      frozen: [...this.frozen],
      agentsStopped: [...this.agentsStoppedIn],
      tokens: [...this.tokens],
      connections: [...this.connections],
      signInCodes: [...this.signInCodes],
      endsOf: [...this.endsOf],
      refreshTokens: [...this.refreshTokens],
      blobs: [...this.blobs].map(([k, b]) => [k, { ...b, bytes: toBase64(b.bytes) }]),
      limits: [...this.limits],
      taskRuns: [...this.taskRuns],
      actionMetricRows: [...this.actionMetricRows],
      monitorRuns: this.monitorRuns,
      reports: [...this.reports],
      visits: this.visits,
      budgetRows: [...this.budgetRows],
      agentRuns: [...this.agentRuns],
      watches: [...this.watches],
      classLevels: [...this.classLevels],
      maintenanceCases: [...this.maintenanceCases],
      memory: [...this.memory],
    });
  }

  /**
   * What a snapshot saved before `published` was kept shows was served, by the rule 0028 uses: what
   * the environments serve, what the audit and the watches name, and every version those were made on.
   */
  private servedBefore(audit: readonly AuditEvent[]): Set<VersionId> {
    const named = [
      ...this.envs.values(),
      ...audit.flatMap((e) =>
        e.decision === "allow" && e.versionId && (e.action === "change.publish" || e.action === "version.rollback") ? [e.versionId] : [],
      ),
      ...[...this.watches.values()].flatMap((w) => [w.version, w.previousVersion]),
    ];
    return new Set(named.flatMap((v) => [...this.line(v).keys()]));
  }

  /** Replaces everything with a snapshot written by snapshot(). */
  restore(text: string): void {
    const s = JSON.parse(text) as {
      format: number;
      seq: number;
      versions: [VersionId, Omit<Version, "graph"> & { graph: [Id, GraphNode][] }][];
      envs: [string, VersionId][];
      published?: VersionId[];
      sets: [Id, ChangeSetRecord][];
      audit: AuditEvent[];
      costs?: CostEntry[];
      frozen: Id[];
      agentsStopped?: Id[];
      tokens: [Id, OperatorToken & { hash: string }][];
      connections?: [Id, AgentConnection][];
      signInCodes?: [Id, SignInCode & { hash: string; ends: number }][];
      endsOf?: [string, number][];
      refreshTokens?: [Id, AgentRefreshToken & { hash: string; projectId: Id }][];
      blobs?: [string, Omit<StoredBlob, "bytes"> & { bytes: string }][];
      limits?: [string, BudgetLimit & { projectId: Id }][];
      taskRuns?: [string, TaskRun & { projectId: Id }][];
      actionMetricRows?: [string, ActionMetric & { projectId: Id }][];
      monitorRuns?: (MonitorRun & { projectId: Id })[];
      reports?: [string, WeeklyReport & { projectId: Id }][];
      visits?: (AgentVisit & { projectId: Id; at: string })[];
      budgetRows?: [string, BudgetPeriodState & { projectId: Id }][];
      agentRuns?: [Id, RunRecord & { leaseHolder: Id | null }][];
      watches?: [Id, Watch][];
      classLevels?: [string, ClassAutonomy & { projectId: Id }][];
      maintenanceCases?: [Id, MaintenanceCase][];
      memory?: [Id, MemoryEntry & { forgotten: boolean }][];
    };
    if (s.format !== 1)
      throw new Error(`The dev store snapshot has format ${String(s.format)}; this version reads format 1. Delete it to start over.`);
    this.versions.clear();
    for (const [id, v] of s.versions) this.versions.set(id, { ...v, graph: new Map(v.graph) });
    this.envs.clear();
    for (const [k, v] of s.envs) this.envs.set(k, v);
    this.sets.clear();
    // Change sets saved before M4-5 and M4-6 have no rejection or history: they start empty.
    const blank = { rejection: null, evidence: [], checks: null, costUsd: null, outcome: null };
    for (const [k, v] of s.sets) this.sets.set(k, { ...blank, ...v });
    this.watches.clear();
    for (const [k, w] of s.watches ?? []) this.watches.set(k, w);
    this.published.clear();
    for (const v of s.published ?? this.servedBefore(s.audit)) this.published.add(v);
    this.classLevels.clear();
    for (const [k, r] of s.classLevels ?? []) this.classLevels.set(k, r);
    this.maintenanceCases.clear();
    for (const [k, c] of s.maintenanceCases ?? []) this.maintenanceCases.set(k, c);
    this.audit.splice(0, this.audit.length, ...s.audit);
    this.costs.splice(0, this.costs.length, ...(s.costs ?? []));
    this.frozen.clear();
    for (const p of s.frozen) this.frozen.add(p);
    this.agentsStoppedIn.clear();
    for (const p of s.agentsStopped ?? []) this.agentsStoppedIn.add(p);
    this.tokens.clear();
    for (const [k, v] of s.tokens) this.tokens.set(k, v);
    this.connections.clear();
    for (const [k, v] of s.connections ?? []) this.connections.set(k, v);
    this.signInCodes.clear();
    for (const [k, v] of s.signInCodes ?? []) this.signInCodes.set(k, v);
    this.endsOf.clear();
    for (const [k, v] of s.endsOf ?? []) this.endsOf.set(k, v);
    this.refreshTokens.clear();
    for (const [k, v] of s.refreshTokens ?? []) this.refreshTokens.set(k, v);
    this.blobs.clear();
    for (const [k, b] of s.blobs ?? []) this.blobs.set(k, { ...b, bytes: fromBase64(b.bytes) });
    this.actionMetricRows.clear();
    for (const [k, r] of s.actionMetricRows ?? []) this.actionMetricRows.set(k, r);
    this.monitorRuns.splice(0, this.monitorRuns.length, ...(s.monitorRuns ?? []));
    this.visits.splice(0, this.visits.length, ...(s.visits ?? []));
    this.reports.clear();
    for (const [k, r] of s.reports ?? []) this.reports.set(k, r);
    this.taskRuns.clear();
    for (const [k, r] of s.taskRuns ?? []) this.taskRuns.set(k, r);
    this.limits.clear();
    for (const [k, l] of s.limits ?? []) this.limits.set(k, l);
    this.budgetRows.clear();
    for (const [k, r] of s.budgetRows ?? []) this.budgetRows.set(k, r);
    this.agentRuns.clear();
    for (const [k, r] of s.agentRuns ?? []) this.agentRuns.set(k, r);
    this.memory.clear();
    for (const [k, m] of s.memory ?? []) this.memory.set(k, m);
    this.seq = s.seq;
  }
}

export interface DevStorePersistence {
  load(): string | null | Promise<string | null>;
  save(text: string): void | Promise<void>;
  /**
   * For a snapshot that several processes share (next dev runs the app in more than one): runs fn
   * while holding a lock every process respects. With it and stamp, each operation reloads the
   * snapshot when another process saved since, and saves its own change before letting go.
   */
  exclusive?<T>(fn: () => Promise<T>): Promise<T>;
  /** Changes whenever the saved snapshot does (the file's inode, mtime, and size), or null if none is saved. */
  stamp?(): Promise<string | null>;
}

/** Methods that stay synchronous when processes share a snapshot; every other method is locked and returns a promise. */
const SHARED_SYNC = new Set<PropertyKey>(["constructor", "live", "snapshot", "restore"]);

/**
 * A dev store for local development. Refuses production. With persistence, it loads the last
 * snapshot and saves a new one after each change (writes are serialized, latest wins).
 *
 * With persistence.exclusive and persistence.stamp, several processes can share one snapshot:
 * opening the store only reads it, and every operation (each method of the store, bootstrap
 * included, which then returns a promise) runs under the shared lock, reloads first if another
 * process saved since, and saves before the lock is let go.
 * So no process serves a stale graph or overwrites another's change, and a scheduled slot is claimed
 * once among them. Records, outbox jobs, and form drafts are not in the snapshot: they stay in the
 * process that made them.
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
  if (!persistence) return store;

  const { exclusive, stamp } = persistence;
  if (!exclusive || !stamp) {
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
    return store;
  }

  // Shared: the snapshot on disk is the truth; this process's copy is refreshed under the lock.
  let seen: string | null | undefined;
  let dirty = false;
  store.onChange = () => {
    dirty = true;
  };
  const refresh = async () => {
    const now = await stamp();
    if (now === seen) return;
    const text = await persistence.load();
    if (text) store.restore(text);
    seen = now;
  };
  let queue: Promise<unknown> = Promise.resolve();
  const run = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = queue.then(() =>
      exclusive(async () => {
        await refresh();
        try {
          return await fn();
        } finally {
          if (dirty) {
            dirty = false;
            seen = undefined; // if the save fails, the next operation reloads what is on disk
            await persistence.save(store.snapshot());
            seen = await stamp();
          }
        }
      }),
    );
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  // The first load takes no lock: a save replaces the file whole, and every operation refreshes again.
  await refresh();
  return new Proxy(store, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      const fn = value as (...args: unknown[]) => unknown;
      // Hooks set on the instance (clock, beforePublish) and the sync readers are not locked.
      if (Object.hasOwn(target, prop) || SHARED_SYNC.has(prop) || !Object.hasOwn(DevStore.prototype, prop)) return fn.bind(target);
      // A method runs on the store itself, so its own calls to other methods are not locked again.
      return (...args: unknown[]) => run(() => fn.apply(target, args));
    },
  });
}
