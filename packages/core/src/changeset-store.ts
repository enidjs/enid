/**
 * Interfaces the change-set service (packages/server) needs beyond StorageAdapter.
 * Implemented outside core: packages/postgres for production, in-memory fakes for tests.
 */
import type {
  Actor,
  ActorType,
  AuditEvent,
  AutonomyLevel,
  Capability,
  ChangeSetStatus,
  Classification,
  Finding,
  Id,
  NodeType,
  Operation,
  RiskClass,
  Rung,
  VersionId,
} from "./contracts";
import type { JsonObject } from "./graph";
import type { Checks, Evidence, Outcome } from "./watch";

/** Who, without their grants. Grants are looked up fresh through PolicyContextProvider. */
export interface ActorRef {
  type: ActorType;
  id: Id;
  /**
   * The operator token this user is acting through, if any (BUILD_PLAN M2-4). Decisions for it
   * use the token's scopes as well as the user's grants, and stop when the token is revoked.
   * A connected agent ("delegate") always acts through one: its id is the connection's.
   */
  token?: Id;
  /**
   * The signed-in session this request came from, when the AuthAdapter names one (Enid Auth, plan
   * P6). A session-aware provider looks it up on every decision: a revoked or expired session is
   * refused, and step-up is read from it then, never from an earlier decision. Never stored with a
   * change set; a later decision for a stored principal has no session and so no step-up.
   */
  session?: Id;
  /** Agents only (M4-2): the run this action belongs to. Passed through to the policy context, which reads the run's taint. */
  runId?: Id;
}

/** The classification columns a change set row stores. Computed by the platform, never by the author. */
export interface StoredClassification {
  rung: Rung;
  riskClass: RiskClass;
  destructive: boolean;
  touched: string[];
  /** classify() found it low risk (M4-6): part of its change class. Absent means false. */
  lowRisk?: boolean;
}

export interface ChangeSetRecord {
  id: Id;
  projectId: Id;
  baseVersion: VersionId;
  actor: ActorRef;
  intent: string;
  ops: Operation[];
  status: ChangeSetStatus;
  classification: StoredClassification;
  findings: Finding[];
  /**
   * The version it went live as, by the store's record of what environments served (wasPublished),
   * whatever was last written on the change set. Null when that record has none.
   */
  resultVersion: VersionId | null;
  /** The approver or rejecter, as "type:id". */
  decidedBy: string | null;
  createdAt: string;
  /** Proposed by a tainted run (M4-2): only a person may approve or publish it. One-way. */
  tainted: boolean;
  /** Why it was rejected, and whether it was wrong or only not wanted now (M4-5, E12). Null until rejected. */
  rejection: Rejection | null;
  /** What prompted it (M4-6, SPEC §19.7): typed references, no free text. */
  evidence: Evidence[];
  /** What covered it: its findings by step, and its watch. Null until validated. */
  checks: Checks | null;
  /** The proposing run's cost when it proposed, from the ledger. Null for a person's change. */
  costUsd: number | null;
  /** How it ended: kept, rolled back, rejected, or superseded. Set once; null until then. */
  outcome: Outcome | null;
}

/** How a person rejected a change (M4-5, E12): only "wrong" demotes an agent and breaks its streak. */
export type RejectionKind = "wrong" | "not_now";
export const REJECTION_KINDS: readonly RejectionKind[] = ["wrong", "not_now"];
export interface Rejection {
  reason: string;
  kind: RejectionKind;
}

/** The open statuses a list can ask for (M4-5). */
export type OpenStatus = "awaiting_approval" | "approved";
export const OPEN_STATUSES: readonly OpenStatus[] = ["awaiting_approval", "approved"];

/** A page of change sets, newest first, and where the next page starts (null at the end). */
export interface ChangeSetPage {
  items: ChangeSetRecord[];
  next: string | null;
}

export interface NewChangeSet {
  projectId: Id;
  baseVersion: VersionId;
  actor: ActorRef;
  intent: string;
  ops: Operation[];
  status: ChangeSetStatus;
  classification: StoredClassification;
  findings: Finding[];
  /** Set by the change-set service from the proposer's run, never from input (rule 5). */
  tainted: boolean;
  evidence?: Evidence[];
  checks?: Checks;
  costUsd?: number | null;
}

export interface ChangeSetUpdate {
  baseVersion?: VersionId;
  /** The operations as they apply to baseVersion (rebaseOperations): never other operations. */
  ops?: Operation[];
  classification?: StoredClassification;
  findings?: Finding[];
  resultVersion?: VersionId;
  decidedBy?: string;
  rejection?: Rejection;
  checks?: Checks;
  /** Set only if the change set has no outcome yet: an outcome is never replaced. */
  outcome?: Outcome;
}

/** One approved change set, going live. */
export interface ChangePublish {
  projectId: Id;
  changeSetId: Id;
  env: string;
  /** The version env serves now, which the operations were validated against: the new version's parent. */
  base: VersionId;
  /** The change set's operations, as they apply to `base` (rebaseOperations). Stored with it. */
  ops: Operation[];
  classification: StoredClassification;
  checks: Checks;
  /** The decision that allowed it. The store adds the version it made. */
  audit: Omit<AuditEvent, "versionId">;
}

/**
 * moved: env no longer serves `base`, or the project is frozen. not_approved: the change set is no
 * longer approved (another publish finished first, or it was rejected). Nothing was written.
 */
export type ChangePublishResult = { status: "published"; version: VersionId } | { status: "moved" } | { status: "not_approved" };

export interface ChangeSetStore {
  createChangeSet(cs: NewChangeSet): Promise<Id>;
  getChangeSet(projectId: Id, id: Id): Promise<ChangeSetRecord | null>;
  /**
   * Moves a change set to `to` only if its current status is one of `from`, applying `update`
   * in the same step. Returns false, changing nothing, when the status was something else.
   * This compare-and-set is what stops two runners from publishing one change set twice.
   */
  transitionChangeSet(
    projectId: Id,
    id: Id,
    from: readonly ChangeSetStatus[],
    to: ChangeSetStatus,
    update?: ChangeSetUpdate,
  ): Promise<boolean>;
  /**
   * Publishes an approved change set in one step (SPEC §5.4): writes its version on `base`, moves
   * env from `base` to it, marks the change set published as that version, and writes the audit
   * entry. All of it happens or none of it, wherever the process stops, so a change set is never
   * live without being published, or published without having been live.
   */
  publishChange(change: ChangePublish): Promise<ChangePublishResult>;
  /**
   * The project's change sets in one open status, newest first (created_at, then id), a page at a
   * time (M4-5). `cursor` is the `next` of the page before; at most 100 a page. Tenant-scoped.
   */
  listOpen(projectId: Id, query: { status: OpenStatus; limit: number; cursor?: string | null }): Promise<ChangeSetPage>;
  /**
   * Records how a change set ended, once (M4-6): false, changing nothing, if it already has an
   * outcome. `checks`, when given, replaces its checks in the same step.
   */
  setOutcome(projectId: Id, id: Id, outcome: Outcome, checks?: Checks): Promise<boolean>;
  /** Agent-authored change sets created since a time, oldest first, for the weekly report. */
  listAgentChanges(projectId: Id, since: string, limit: number): Promise<ChangeSetRecord[]>;
}

/** A page cursor: the last row's created_at and id, in hex. Opaque to callers. */
export const encodeCursor = (createdAt: string, id: Id): string =>
  [...`${createdAt}|${id}`].map((c) => (c.charCodeAt(0) & 0xff).toString(16).padStart(2, "0")).join("");
/** The created_at and id a cursor names, or null if it is not one. */
export function decodeCursor(cursor: string): { createdAt: string; id: Id } | null {
  if (!/^(?:[0-9a-f]{2}){4,400}$/.test(cursor)) return null;
  const raw = (cursor.match(/../g) ?? []).map((h) => String.fromCharCode(parseInt(h, 16))).join("");
  const bar = raw.indexOf("|");
  if (bar < 1) return null;
  const createdAt = raw.slice(0, bar);
  const id = raw.slice(bar + 1);
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(createdAt) && realInstant(createdAt) && id ? { createdAt, id } : null;
}

/** Whether "YYYY-MM-DDTHH:MM:SS..." names a real moment (no month 13, no February 30, no year 0). */
function realInstant(iso: string): boolean {
  const [y = 0, mo = 0, d = 0, h = 0, mi = 0, se = 0] = iso.slice(0, 19).split(/[-T:]/).map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === mo - 1 &&
    t.getUTCDate() === d &&
    t.getUTCHours() === h &&
    t.getUTCMinutes() === mi &&
    t.getUTCSeconds() === se
  );
}

/** Everything decide() needs about an actor, as of now. */
export interface PolicyContext {
  actor: Actor;
  granted: Capability[];
  autonomy?: AutonomyLevel;
  stepUp?: boolean;
  tainted?: boolean;
  budgetRemainingUsd?: number;
  projectFrozen?: boolean;
}

export interface PolicyContextProvider {
  /**
   * The actor's current role, grants, and autonomy for this kind of change, or null if the actor
   * is unknown. Called at proposal, approval, and publish; never cache the answer between them
   * (AGENTS.md rule 3).
   */
  policyContext(projectId: Id, actor: ActorRef, classification: Classification): Promise<PolicyContext | null>;
}

/** The actor's identity; one user is the same actor with or without a token. */
export const actorKey = (a: ActorRef): string => `${a.type}:${a.id}`;

/** One version of a project, for history and rollback (BUILD_PLAN M1-9). */
export interface VersionEntry {
  id: VersionId;
  parent: VersionId | null;
  changeSetId: Id | null;
  /** The intent of the change set that made this version, if any. */
  intent: string | null;
  createdAt: string;
}

export interface VersionHistory {
  /** The project's versions, newest first. */
  listVersions(projectId: Id, limit: number): Promise<VersionEntry[]>;
  /** One version of the project, or null (M4-6: a rollback walks its parents). */
  versionEntry(projectId: Id, version: VersionId): Promise<VersionEntry | null>;
  /**
   * Whether an environment ever served this version, from the store's own record of every pointer
   * move, never from a change set's status. A preview never was served, so a rollback cannot make
   * it live (M4-2).
   */
  wasPublished(projectId: Id, version: VersionId): Promise<boolean>;
}

/** One cost entry (BUILD_PLAN M1-12). Kinds match the cost_ledger table in 0001_core.sql. */
export interface CostEntry {
  projectId: Id;
  /** What the cost is charged to: "project", "agent:<id>", "ask-endpoint", "link:<id>". */
  scope: string;
  kind: "tokens_in" | "tokens_out" | "compute_ms" | "browser_s" | "storage" | "egress" | "third_party";
  quantity: number;
  costUsd: number;
  runId?: Id;
}

export interface CostLedger {
  /** Appends one entry; the ledger is append-only. */
  recordCost(entry: CostEntry): Promise<void>;
}

/** Reads a whole version, for checks that must see every node (drift, BUILD_PLAN M2-6). */
export interface GraphScanner {
  /**
   * Every node of the given types in a version, in no particular order. Throws if the version is
   * not in the project.
   */
  listNodes(projectId: Id, version: VersionId, types: readonly NodeType[]): Promise<{ id: Id; type: NodeType; data: JsonObject }[]>;
}

/**
 * The project's kill switch (BUILD_PLAN M2-5; SPEC §9; threat T-18). Every
 * service reads it on every decision, so a freeze takes effect on the next call, on every surface.
 */
export interface ProjectControl {
  /** Whether the project is frozen. Throws if the project is not visible to this tenant. */
  isFrozen(projectId: Id): Promise<boolean>;
  setFrozen(projectId: Id, frozen: boolean): Promise<void>;
}

/** An operator token as stored, without its hash (BUILD_PLAN M2-4; threat T-07). */
export interface OperatorToken {
  id: Id;
  projectId: Id;
  /** The user the token acts for. */
  actor: { type: "user"; id: Id };
  /** Capabilities the token may use: a subset of the user's grants when it was minted. */
  scopes: Capability[];
  /** The deployment the token is for (RFC 8707 resource). Checked on every use. */
  audience: string;
  label: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  /** The connection this token is for: its bearer is that connected agent, not the user. */
  connection?: Id;
}

/**
 * An outside agent that one person lets act for them (R1-2). It never changes but by being
 * revoked, once, so an audit entry or a change set that names it always says who it acted for.
 */
export interface AgentConnection {
  id: Id;
  projectId: Id;
  /** The person it acts for. */
  person: { type: "user"; id: Id };
  /** What the agent calls itself. Nothing verifies it: show it as a claim. */
  name: string;
  /** What it may do at most: a subset of CONNECTION_CAPABILITIES. */
  scopes: Capability[];
  /** The OAuth client that signed in (R1-3): only it refreshes this connection's tokens. Absent for a token someone minted. */
  clientId?: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface NewAgentConnection {
  projectId: Id;
  person: { type: "user"; id: Id };
  name: string;
  scopes: Capability[];
  /** Lifetime in seconds, from the store's clock. At most 90 days. */
  ttlSeconds: number;
  /** The person's signInEnds, read before their session was checked for the last time. */
  ends: number;
}

export interface NewOperatorToken {
  projectId: Id;
  actor: { type: "user"; id: Id };
  scopes: Capability[];
  audience: string;
  label: string;
  /** Lifetime in seconds, from the store's clock. At most 24 hours. */
  ttlSeconds: number;
  /** SHA-256 of the token, lowercase hex. The token itself is never stored. */
  hash: string;
  /** For a connected agent: its connection, made by the same user, with at least these scopes. */
  connection?: Id;
}

/** What a person allowed, for one outside agent to exchange once for its tokens (R1-3). */
export interface SignInCode {
  id: Id;
  projectId: Id;
  /** The person who allowed it. */
  person: { type: "user"; id: Id };
  clientId: string;
  /** What the agent calls itself: a claim. */
  name: string;
  redirectUri: string;
  /** The PKCE S256 challenge. */
  codeChallenge: string;
  scopes: Capability[];
  /** The deployment the person allowed it on: only that one exchanges it. */
  audience: string;
  expiresAt: string;
  usedAt: string | null;
  /** The connection it was exchanged for. */
  connection: Id | null;
}

export type NewSignInCode = Omit<SignInCode, "id" | "expiresAt" | "usedAt" | "connection"> & {
  /** SHA-256 of the code, lowercase hex. */
  hash: string;
  /** Lifetime in seconds, from the store's clock. At most 60. */
  ttlSeconds: number;
  /** The person's signInEnds, read before their session was checked for the last time. */
  ends: number;
};

/** A refresh token as stored, without its hash. It is used once: using it gives the next one. */
export interface AgentRefreshToken {
  id: Id;
  connection: Id;
  /** The deployment that issued it: only that one takes it. */
  audience: string;
  expiresAt: string;
  usedAt: string | null;
}

/** The pair of tokens an exchange or a refresh issues, by their hashes. */
export interface NewAgentTokens {
  audience: string;
  access: { hash: string; ttlSeconds: number };
  /** Never outlives its connection, whatever the lifetime asked for. */
  refresh: { hash: string; ttlSeconds: number };
}

/** Sign-in for outside agents (R1-3). A store without it keeps minted tokens only. */
export interface AgentSignInStore {
  /** Stores a code. False, and nothing stored, when the person's agents were ended since `ends` was read. */
  createSignInCode(code: NewSignInCode): Promise<boolean>;
  /** A code, used or not, or null. */
  findSignInCode(projectId: Id, hash: string): Promise<SignInCode | null>;
  /**
   * Exchanges a live, unused code for a connection and its first tokens, in one transaction. Null
   * when it was used, has expired, or its person's agents were ended after they allowed it: of two
   * exchanges at once, one wins, and of an exchange and an endAgentsOf at once, no agent is left.
   */
  redeemSignInCode(projectId: Id, id: Id, tokens: NewAgentTokens & { connectionTtlSeconds: number }): Promise<AgentConnection | null>;
  findRefreshToken(projectId: Id, hash: string): Promise<AgentRefreshToken | null>;
  /** Uses a refresh token and issues the next pair, in one transaction. Null when it was used, has expired, or its connection ended. */
  rotateRefreshToken(projectId: Id, id: Id, tokens: NewAgentTokens): Promise<AgentConnection | null>;
  /**
   * Ends every live connection of a person and every code they allowed that is not used yet, in one
   * transaction. Returns the connections it ended.
   */
  endAgentsOf(projectId: Id, person: Id): Promise<Id[]>;
  /** Live connections, newest first (at most 200): one person's, or everyone's. */
  listConnections(projectId: Id, person: Id | null): Promise<AgentConnection[]>;
}

export interface TokenStore {
  createToken(token: NewOperatorToken): Promise<OperatorToken>;
  /** The token with this hash in the tenant, or null. */
  findTokenByHash(hash: string): Promise<OperatorToken | null>;
  getToken(projectId: Id, id: Id): Promise<OperatorToken | null>;
  /** One user's tokens in a project, newest first. An agent that signed in renews its own hourly: those are not listed. */
  listTokens(projectId: Id, actorId: Id): Promise<OperatorToken[]>;
  /** Revokes a live token. Returns false if it was already revoked or is not in the project. */
  revokeToken(projectId: Id, id: Id): Promise<boolean>;
  /** How many times this person's agents were ended at once (AgentSignInStore.endAgentsOf); 0 in a store that never does. */
  signInEnds(projectId: Id, person: Id): Promise<number>;
  /** Null, and nothing stored, when the person's agents were ended since `ends` was read. */
  createConnection(connection: NewAgentConnection): Promise<AgentConnection | null>;
  /** A connection, live or ended, or null if it is not in the project. */
  getConnection(projectId: Id, id: Id): Promise<AgentConnection | null>;
  /** Ends a connection, and every token of it. Returns false if it had ended or is not in the project. */
  revokeConnection(projectId: Id, id: Id): Promise<boolean>;
  /** The store's clock, so expiry is judged by the same clock that set it. */
  now(): Promise<Date>;
}
