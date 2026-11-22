/**
 * In-memory StorageAdapter, ChangeSetStore, and PolicyContextProvider for the service tests.
 * Same contracts as packages/postgres, kept small and deterministic.
 */
import { randomUUID } from "node:crypto";
import {
  actorKey,
  applyOperations,
  AuditEvent,
  type ActorRef,
  type ChangeSetRecord,
  type ChangeSetStatus,
  type ChangeSetStore,
  type ChangeSetUpdate,
  type GraphScanner,
  type JsonObject,
  type NodeType,
  type NewOperatorToken,
  type OperatorToken,
  type Graph,
  type Id,
  type NewChangeSet,
  type Operation,
  type PolicyContext,
  type PolicyContextProvider,
  type ProjectControl,
  type TokenStore,
  type StorageAdapter,
  type VersionId,
} from "@enid/core";

interface Version {
  project: Id;
  graph: Graph;
  changeSetId: Id | null;
  seq: number;
}

export class MemoryStore implements StorageAdapter, ChangeSetStore, GraphScanner, ProjectControl, TokenStore {
  readonly versions = new Map<VersionId, Version>();
  readonly envs = new Map<string, VersionId>();
  readonly sets = new Map<Id, ChangeSetRecord>();
  readonly audit: AuditEvent[] = [];
  readonly frozen = new Set<Id>();
  commits = 0;
  private seq = 0;
  /** Runs just before each compare-and-swap; tests use it to publish something else first. */
  beforePublish?: () => Promise<void>;

  bootstrap(project: Id): VersionId {
    const id = randomUUID();
    this.versions.set(id, { project, graph: new Map(), changeSetId: null, seq: this.seq++ });
    this.envs.set(`${project}:production`, id);
    this.envs.set(`${project}:staging`, id);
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

  readonly tokens = new Map<Id, OperatorToken & { hash: string }>();
  /** The store's clock; tests move it to expire tokens. */
  clock = () => new Date();

  async now() {
    return this.clock();
  }

  async createToken(t: NewOperatorToken) {
    const created = this.clock();
    const token = {
      id: randomUUID(),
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
    return true;
  }

  async isFrozen(project: Id) {
    return this.frozen.has(project);
  }

  async setFrozen(project: Id, frozen: boolean) {
    if (frozen) this.frozen.add(project);
    else this.frozen.delete(project);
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
    const id = randomUUID();
    this.versions.set(id, { project, graph: r.graph, changeSetId, seq: this.seq++ });
    this.commits++;
    return id;
  }

  async publish(project: Id, env: string, next: VersionId, expected: VersionId | null) {
    await this.beforePublish?.();
    const key = `${project}:${env}`;
    if (this.frozen.has(project) || this.versions.get(next)?.project !== project) return false;
    if ((this.envs.get(key) ?? null) !== expected) return false;
    this.envs.set(key, next);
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
  }

  async trySpend() {
    return false;
  }

  async createChangeSet(cs: NewChangeSet) {
    const id = randomUUID();
    this.sets.set(id, { ...structuredClone(cs), id, resultVersion: null, decidedBy: null, createdAt: new Date().toISOString() });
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
    return true;
  }

  async listVersions(project: Id, limit: number) {
    return [...this.versions.entries()]
      .filter(([, v]) => v.project === project)
      .sort(([, a], [, b]) => b.seq - a.seq)
      .slice(0, limit)
      .map(([id, v]) => ({
        id,
        parent: null,
        changeSetId: v.changeSetId,
        intent: v.changeSetId ? (this.sets.get(v.changeSetId)?.intent ?? null) : null,
        createdAt: new Date(v.seq * 1000).toISOString(),
      }));
  }

  /** The graph production is serving. */
  live(project: Id): Graph {
    const v = this.envs.get(`${project}:production`);
    if (!v) throw new Error("not bootstrapped");
    return this.version(project, v).graph;
  }
}

/** Who may do what, as of now. Tests change it between calls to check grants are never cached. */
export class Directory implements PolicyContextProvider {
  readonly people = new Map<string, PolicyContext>();
  frozen = false;

  add(ref: ActorRef, ctx: Omit<PolicyContext, "actor"> & { role?: "owner" | "admin" | "editor" | "viewer" }): ActorRef {
    const { role, ...rest } = ctx;
    this.people.set(actorKey(ref), { ...rest, actor: role ? { ...ref, role } : { ...ref } });
    return ref;
  }

  async policyContext(_project: Id, actor: ActorRef) {
    const ctx = this.people.get(actorKey(actor));
    return ctx ? { ...ctx, projectFrozen: this.frozen } : null;
  }
}
