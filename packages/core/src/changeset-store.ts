/**
 * Interfaces the change-set service (packages/server) needs beyond StorageAdapter.
 * Implemented outside core: packages/postgres for production, in-memory fakes for tests.
 */
import type {
  Actor,
  ActorType,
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

/** Who, without their grants. Grants are looked up fresh through PolicyContextProvider. */
export interface ActorRef {
  type: ActorType;
  id: Id;
  /**
   * The operator token this user is acting through, if any (BUILD_PLAN M2-4). Decisions for it
   * use the token's scopes as well as the user's grants, and stop when the token is revoked.
   */
  token?: Id;
  /** Agents only (M4-2): the run this action belongs to. Passed through to the policy context, which reads the run's taint. */
  runId?: Id;
}

/** The classification columns a change set row stores. Computed by the platform, never by the author. */
export interface StoredClassification {
  rung: Rung;
  riskClass: RiskClass;
  destructive: boolean;
  touched: string[];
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
  resultVersion: VersionId | null;
  /** The approver or rejecter, as "type:id". */
  decidedBy: string | null;
  createdAt: string;
  /** Proposed by a tainted run (M4-2): only a person may approve or publish it. One-way. */
  tainted: boolean;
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
}

export interface ChangeSetUpdate {
  baseVersion?: VersionId;
  classification?: StoredClassification;
  findings?: Finding[];
  resultVersion?: VersionId;
  decidedBy?: string;
}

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
  /**
   * Whether this version was ever published: the project's first version, or the version a change
   * set was published as. A preview of a change set awaiting approval (or one refused) never was,
   * so a rollback cannot make it live (M4-2).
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
}

export interface TokenStore {
  createToken(token: NewOperatorToken): Promise<OperatorToken>;
  /** The token with this hash in the tenant, or null. */
  findTokenByHash(hash: string): Promise<OperatorToken | null>;
  getToken(projectId: Id, id: Id): Promise<OperatorToken | null>;
  /** One user's tokens in a project, newest first. */
  listTokens(projectId: Id, actorId: Id): Promise<OperatorToken[]>;
  /** Revokes a live token. Returns false if it was already revoked or is not in the project. */
  revokeToken(projectId: Id, id: Id): Promise<boolean>;
  /** The store's clock, so expiry is judged by the same clock that set it. */
  now(): Promise<Date>;
}
