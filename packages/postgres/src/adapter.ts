/**
 * StorageAdapter for PostgreSQL (BUILD_PLAN M1-2; contracts.ts StorageAdapter).
 *
 * One adapter serves one organization. Every method runs in its own withTenant transaction, so
 * row-level security confines it to that organization: another tenant's projects and versions
 * are simply not found.
 *
 * Model (0001_core.sql)
 *   - node_revs: one immutable revision of one node.
 *   - versions: an immutable manifest { nodeId: node_revs.id } with its parent version.
 *   - environments: staging and production, each pointing at a published version.
 *
 * commit(projectId, base, changeSetId, ops) applies the operations to the base version with the
 * graph engine (core/graph.ts), writes a revision for each node that actually changed, and
 * writes a new version whose manifest shares every unchanged revision. It requires the change
 * set's row (every write is a change set, AGENTS.md rule 2) and leaves it as it was: the version is
 * a preview. publishChange does the same write, moves the environment, and marks the change set
 * published with its version and inverse operations, in one transaction.
 */
import type { IdentityStore } from "@enidjs/identity";
import { postgresIdentityStore } from "./identity";
import {
  applyOperations,
  caseProblems,
  decisionProblems,
  listLimit,
  GRAPH_LIMITS,
  jsonEqual,
  type AuditEvent,
  type Finding,
  type Graph,
  type GraphNode,
  type Id,
  type JsonObject,
  type NodeType,
  type Operation,
  type ChangeSetRecord,
  type ChangeSetStatus,
  type RejectionKind,
  type Digest,
  type DigestStore,
  applyAutonomy,
  type AutonomyStore,
  type ClassAutonomy,
  type Checks,
  type Evidence,
  type Outcome,
  type NewWatch,
  type Watch,
  type WatchStore,
  type MaintenanceCase,
  type MaintenanceStore,
  type MemoryStore,
  type BackendOperationStore,
  type ExchangeStore,
  type SiteKeyStore,
  type SiteLinkStore,
  OPEN_STATUSES,
  decodeCursor,
  encodeCursor,
  type ChangeSetStore,
  type ChangeSetUpdate,
  type ChangePublish,
  type ChangePublishResult,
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
  type GraphScanner,
  type ProjectControl,
  type NewOperatorToken,
  type OperatorToken,
  type TokenStore,
  type AgentConnection,
  type NewAgentConnection,
  type AgentSignInStore,
  type NewAgentTokens,
  type NewSignInCode,
  type SignInCode,
  type NewChangeSet,
  type StorageAdapter,
  type VersionEntry,
  type VersionHistory,
  type CostEntry,
  type CostLedger,
  budgetLimitProblems,
  type BudgetLimit,
  type BudgetLimitInput,
  type BudgetPeriodState,
  type BudgetStore,
  type SpendResult,
  bucketOf,
  BUCKET_COUNT,
  hourOf,
  type ActionMetric,
  type ActionMetricsStore,
  type MonitorRun,
  type MonitorStore,
  weekProblem,
  type CostTotal,
  type PublishEvent,
  type ReportSources,
  type ReportStore,
  type WeeklyReport,
  type AgentVisit,
  type VisitStats,
  type VisitStore,
  type BlobStore,
  type TaskRunStore,
  type DraftStore,
  type OutboxStore,
  type RecordStore,
  type VersionId,
} from "@enidjs/core";
import { appendAudit } from "./audit";
import { recordMethods } from "./records";
import { memoryMethods } from "./memory";
import { backendOperationMethods } from "./backend-operations";
import { siteKeyMethods } from "./site-keys";
import { siteLinkMethods } from "./links";
import type { Storage, Tx } from "./connect";

export class StorageError extends Error {
  override name = "StorageError";
}

/** A commit whose operations the graph engine refused. finding.message is the fix instruction. */
export class CommitRefusedError extends StorageError {
  override name = "CommitRefusedError";
  constructor(readonly finding: Finding) {
    super(finding.message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENVIRONMENTS = ["staging", "production"] as const;
type Manifest = Record<string, string>;

function uuid(field: string, value: string): string {
  if (!UUID.test(value)) throw new StorageError(`${field} must be a UUID (the database id), got ${JSON.stringify(value)}.`);
  return value.toLowerCase();
}

function environment(env: string): (typeof ENVIRONMENTS)[number] {
  const e = ENVIRONMENTS.find((x) => x === env);
  if (!e) throw new StorageError(`Environment "${env}" is not supported. Use "staging" or "production".`);
  return e;
}

async function manifestOf(tx: Tx, projectId: string, versionId: string): Promise<Manifest> {
  const row = (
    await tx.query<{ manifest: Manifest }>(`select manifest from versions where id = $1 and project_id = $2`, [versionId, projectId])
  ).rows[0];
  if (!row) throw new StorageError(`Version ${versionId} is not in project ${projectId}. Use a version from this project's history.`);
  return row.manifest;
}

const MAX_CONNECTION_SECONDS = 90 * 24 * 60 * 60;

interface TokenRow {
  id: string;
  project_id: string;
  actor_id: string;
  scopes: OperatorToken["scopes"];
  audience: string;
  label: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  connection_id: string | null;
}
const TOKEN_COLUMNS = `id::text, connection_id::text, project_id::text, actor_id, scopes, audience, label,
  to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at,
  to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires_at,
  to_char(revoked_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as revoked_at`;
const toToken = (r: TokenRow): OperatorToken => ({
  id: r.id,
  projectId: r.project_id,
  actor: { type: "user", id: r.actor_id },
  scopes: r.scopes,
  audience: r.audience,
  label: r.label,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
  ...(r.connection_id ? { connection: r.connection_id } : {}),
});

interface ConnectionRow {
  id: string;
  project_id: string;
  actor_id: string;
  name: string;
  scopes: AgentConnection["scopes"];
  client_id: string | null;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}
const CONNECTION_COLUMNS = `id::text, project_id::text, actor_id, name, scopes, client_id,
  to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at,
  to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires_at,
  to_char(revoked_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as revoked_at`;
const toConnection = (r: ConnectionRow): AgentConnection => ({
  id: r.id,
  projectId: r.project_id,
  person: { type: "user", id: r.actor_id },
  name: r.name,
  scopes: r.scopes,
  ...(r.client_id === null ? {} : { clientId: r.client_id }),
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
});

interface SignInCodeRow {
  id: string;
  project_id: string;
  actor_id: string;
  client_id: string;
  name: string;
  redirect_uri: string;
  code_challenge: string;
  scopes: SignInCode["scopes"];
  audience: string;
  expires_at: string;
  used_at: string | null;
  connection_id: string | null;
}
const SIGN_IN_CODE_COLUMNS = `id::text, project_id::text, actor_id, client_id, name, redirect_uri, code_challenge, scopes, audience,
  to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires_at,
  to_char(used_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as used_at, connection_id::text`;

/** The person's row in agent_sign_in_people, which what they let an agent do is stored under. */
async function personRow(tx: Tx, projectId: string, person: string): Promise<void> {
  await tx.query(`insert into agent_sign_in_people (org_id, project_id, actor_id) values ($1, $2, $3) on conflict do nothing`, [
    tx.orgId,
    projectId,
    person,
  ]);
}

/**
 * A connection's next pair of tokens, in the caller's transaction. The refresh token ends with its
 * connection at the latest; migration 0031 refuses one that would not.
 */
async function issueAgentTokens(tx: Tx, connection: string, t: NewAgentTokens): Promise<void> {
  if (!SHA256_HEX.test(t.access.hash) || !SHA256_HEX.test(t.refresh.hash))
    throw new StorageError("A token hash is 64 lowercase hex characters (SHA-256).");
  await tx.query(
    `insert into agent_refresh_tokens (org_id, project_id, connection_id, token_hash, expires_at, audience)
     select c.org_id, c.project_id, c.id, $2, least(now() + make_interval(secs => $3), c.expires_at), $4
       from agent_connections c where c.id = $1`,
    [connection, t.refresh.hash, t.refresh.ttlSeconds, t.audience],
  );
  await tx.query(
    `insert into operator_tokens (org_id, project_id, actor_type, actor_id, token_hash, scopes, audience, label, expires_at, connection_id)
     select c.org_id, c.project_id, 'user', c.actor_id, $2, c.scopes, $3, c.name, now() + make_interval(secs => $4), c.id
       from agent_connections c where c.id = $1`,
    [connection, t.access.hash, t.audience, t.access.ttlSeconds],
  );
}
const SHA256_HEX = /^[0-9a-f]{64}$/;

interface ChangeSetRow {
  id: string;
  project_id: string;
  base_version_id: string;
  actor_type: ChangeSetRecord["actor"]["type"];
  actor_id: string;
  actor_token_id: string | null;
  intent: string;
  ops: ChangeSetRecord["ops"];
  status: ChangeSetStatus;
  rung: ChangeSetRecord["classification"]["rung"];
  risk_class: ChangeSetRecord["classification"]["riskClass"];
  destructive: boolean;
  touched: string[];
  findings: ChangeSetRecord["findings"];
  result_version_id: string | null;
  decided_by: string | null;
  created_at: string;
  tainted: boolean;
  actor_run_id: string | null;
  rejection_reason: string | null;
  rejection_kind: RejectionKind | null;
  low_risk: boolean;
  evidence: Evidence[];
  checks: Checks | null;
  cost_usd: string | null;
  outcome: Outcome | null;
  /** created_at as ISO 8601 with microseconds, for the page cursor. */
  created_iso: string;
}

/**
 * The version a change set went live as, from 0028's record. The column of that name is right for
 * what this release publishes; an earlier one, which may still run during an upgrade, sets it before
 * the version is live and again for every preview.
 */
const WENT_LIVE_AS = `(select p.version_id::text from published_versions p where p.change_set_id = change_sets.id
  order by p.version_id is distinct from change_sets.result_version_id, p.id limit 1)`;
const CHANGE_SET_COLUMNS = `id::text, project_id::text, base_version_id::text, actor_type, actor_id, actor_token_id::text, intent, ops, status, rung,
  risk_class, destructive, touched, findings, ${WENT_LIVE_AS} as result_version_id, decided_by, created_at::text, tainted, actor_run_id::text,
  rejection_reason, rejection_kind, low_risk, evidence, checks, cost_usd::text, outcome,
  to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_iso`;

const toRecord = (r: ChangeSetRow): ChangeSetRecord => ({
  id: r.id,
  projectId: r.project_id,
  baseVersion: r.base_version_id,
  actor: {
    type: r.actor_type,
    id: r.actor_id,
    ...(r.actor_token_id ? { token: r.actor_token_id } : {}),
    ...(r.actor_run_id ? { runId: r.actor_run_id } : {}),
  },
  intent: r.intent,
  ops: r.ops,
  status: r.status,
  classification: {
    rung: r.rung,
    riskClass: r.risk_class,
    destructive: r.destructive,
    touched: r.touched,
    ...(r.low_risk ? { lowRisk: true } : {}),
  },
  findings: r.findings,
  resultVersion: r.result_version_id,
  decidedBy: r.decided_by,
  createdAt: r.created_at,
  tainted: r.tainted,
  rejection: r.rejection_reason !== null && r.rejection_kind !== null ? { reason: r.rejection_reason, kind: r.rejection_kind } : null,
  evidence: r.evidence,
  checks: r.checks,
  costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
  outcome: r.outcome,
});

interface WatchRow {
  id: string;
  project_id: string;
  change_set_id: string;
  env: Watch["env"];
  version_id: string;
  previous_version_id: string;
  author_type: Watch["author"]["type"];
  author_id: string;
  author_run_id: string | null;
  auto_rollback: boolean;
  targets: string[];
  started_at: string;
  checks_done: number;
  next_check_at: string | null;
  baseline: Watch["baseline"];
  results: Watch["results"];
  status: Watch["status"];
  breach: Watch["breach"];
  closed_at: string | null;
}

const iso = (column: string) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const WATCH_COLUMNS = `id::text, project_id::text, change_set_id::text, env, version_id::text, previous_version_id::text, author_type,
  author_id, author_run_id, auto_rollback, targets, ${iso("started_at")} as started_at, checks_done, ${iso("next_check_at")} as next_check_at,
  baseline, results, status, breach, ${iso("closed_at")} as closed_at`;

interface CaseRow {
  id: string;
  project_id: string;
  key: string;
  source: MaintenanceCase["source"];
  kind: MaintenanceCase["kind"];
  target: string;
  found_by: string;
  failing_version_id: string;
  good_version_id: string;
  diagnosis: MaintenanceCase["diagnosis"];
  test: MaintenanceCase["test"];
  fix: MaintenanceCase["fix"];
  status: MaintenanceCase["status"];
  reason: string | null;
  change_set_id: string | null;
  pull_request: string | null;
  run_id: string | null;
  cost_usd: string;
  decided_by: string | null;
  created_at: string;
}
const CASE_COLUMNS = `id::text, project_id::text, key, source, kind, target, found_by, failing_version_id::text, good_version_id::text,
  diagnosis, test, fix, status, reason, change_set_id::text, pull_request, run_id, cost_usd::text, decided_by, ${iso("created_at")} as created_at`;
const toCase = (r: CaseRow): MaintenanceCase => ({
  id: r.id,
  projectId: r.project_id,
  key: r.key,
  source: r.source,
  kind: r.kind,
  target: r.target,
  foundBy: r.found_by,
  failingVersion: r.failing_version_id,
  goodVersion: r.good_version_id,
  diagnosis: r.diagnosis,
  test: r.test,
  fix: r.fix,
  status: r.status,
  reason: r.reason,
  changeSetId: r.change_set_id,
  pullRequest: r.pull_request,
  runId: r.run_id,
  costUsd: Number(r.cost_usd),
  decidedBy: r.decided_by,
  createdAt: r.created_at,
});

const toWatch = (r: WatchRow): Watch => ({
  id: r.id,
  projectId: r.project_id,
  changeSetId: r.change_set_id,
  env: r.env,
  version: r.version_id,
  previousVersion: r.previous_version_id,
  author: { type: r.author_type, id: r.author_id, ...(r.author_run_id ? { runId: r.author_run_id } : {}) },
  autoRollback: r.auto_rollback,
  targets: r.targets,
  startedAt: r.started_at,
  checksDone: r.checks_done,
  nextCheckAt: r.next_check_at,
  baseline: r.baseline,
  results: r.results,
  status: r.status,
  breach: r.breach,
  closedAt: r.closed_at,
});

interface ClassLevelRow {
  agent_node: string;
  change_class: string;
  level: ClassAutonomy["level"];
  clean_streak: number;
  pinned: boolean;
  updated_at: string;
  last_change: ClassAutonomy["lastChange"];
  moves: ClassAutonomy["moves"];
}
const CLASS_LEVEL_COLUMNS = `agent_node, change_class, level, clean_streak, pinned, ${iso("updated_at")} as updated_at, last_change, moves`;
const toClassLevel = (r: ClassLevelRow): ClassAutonomy => ({
  agentNode: r.agent_node,
  changeClass: r.change_class,
  level: r.level,
  cleanStreak: r.clean_streak,
  pinned: r.pinned,
  updatedAt: r.updated_at,
  lastChange: r.last_change,
  moves: r.moves ?? [],
});

type RunRow = {
  id: string;
  project_id: string;
  agent_node: string;
  agent: string | null;
  trigger: Record<string, unknown>;
  idempotency_key: string;
  status: RunStatus;
  tainted: boolean;
  checkpoint: unknown;
  cost_usd: string;
  error: string | null;
  lease_until: string | null;
  created_at: string;
  finished_at: string | null;
};

const RUN_COLUMNS = `id::text, project_id::text, agent_node, agent, trigger, idempotency_key, status, tainted, checkpoint, cost_usd::text, error,
  lease_until::text, created_at::text, finished_at::text`;

const toRun = (r: RunRow): RunRecord => ({
  id: r.id,
  projectId: r.project_id,
  agentNode: r.agent_node,
  agent: r.agent,
  trigger: r.trigger,
  idempotencyKey: r.idempotency_key,
  status: r.status,
  tainted: r.tainted,
  checkpoint: r.checkpoint,
  costUsd: Number(r.cost_usd),
  error: r.error,
  leaseUntil: r.lease_until,
  createdAt: r.created_at,
  finishedAt: r.finished_at,
});

const SCOPE = /^(project|ask-endpoint|(agent|task|delivery|link):[a-z0-9][a-z0-9._:-]{0,127})$/;
/** This hour's, today's and this month's rows, in UTC. An hour's row is period 'hour:HH' of the day (0025). */
const HOUR = `'hour:' || to_char(now() at time zone 'UTC', 'HH24')`;
const OPEN = `((period = 'day' and period_start = (now() at time zone 'UTC')::date) or (period = 'month' and period_start = date_trunc('month', now() at time zone 'UTC')::date) or (period = ${HOUR} and period_start = (now() at time zone 'UTC')::date))`;

/** Opens the current periods of a scope from its limits (migrations 0008 and 0025 write the owner's limit). */
async function openPeriods(
  tx: { orgId: string; query: (sql: string, params?: unknown[]) => Promise<unknown> },
  project: string,
  scope: string,
) {
  await tx.query(
    `insert into budgets (org_id, project_id, scope, period, period_start, limit_usd)
     select l.org_id, l.project_id, l.scope, case l.period when 'hour' then ${HOUR} else l.period end,
            case l.period when 'month' then date_trunc('month', now() at time zone 'UTC')::date else (now() at time zone 'UTC')::date end, l.limit_usd
       from budget_limits l where l.project_id = $1 and l.scope = $2 and l.period in ('hour', 'day', 'month')
     on conflict (project_id, scope, period, period_start) do nothing`,
    [project, scope],
  );
}

/**
 * Applies the operations to the base version and writes the revisions that changed and the new
 * version, inside the caller's transaction. Ids are checked UUIDs. Changes no other row.
 */
async function writeVersion(
  tx: Tx,
  project: string,
  base: string,
  changeSet: string,
  ops: readonly Operation[],
): Promise<{ id: string; inverse: Operation[] }> {
  const manifest = await manifestOf(tx, project, base);
  const recorded = (
    await tx.query<{ tainted: boolean }>(`select tainted from change_sets where id = $1 and project_id = $2`, [changeSet, project])
  ).rows;
  // The revisions take the change set's mark (M4-2): read here, never passed in.
  const tainted = recorded[0]?.tainted === true;
  if (!recorded.length)
    throw new StorageError(`Change set ${changeSet} is not in project ${project}. Record the change set before committing it.`);

  // Load only the nodes the operations name; the engine needs nothing else.
  const named = [...new Set(ops.map((op) => (op as { nodeId?: unknown }).nodeId).filter((id): id is string => typeof id === "string"))];
  const revIds = named.map((id) => manifest[id]).filter((id): id is string => id !== undefined);
  const before = new Map<Id, GraphNode>();
  const wasTainted = new Set<Id>();
  if (revIds.length) {
    const rows = await tx.query<{ node_id: string; type: NodeType; data: JsonObject; tainted: boolean }>(
      `select node_id, type, data, tainted from node_revs where id = any($1::uuid[])`,
      [revIds],
    );
    for (const r of rows.rows) {
      before.set(r.node_id, { type: r.type, data: r.data });
      if (r.tainted) wasTainted.add(r.node_id);
    }
  }
  const result = applyOperations(before as Graph, ops);
  if (!result.ok) throw new CommitRefusedError(result.finding);

  const next: Manifest = { ...manifest };
  const changed: { node_id: string; type: NodeType; data: JsonObject; tainted: boolean }[] = [];
  for (const id of named) {
    const was = before.get(id);
    const now = result.graph.get(id);
    if (!now) Reflect.deleteProperty(next, id);
    else if (!was || was.type !== now.type || !jsonEqual(was.data, now.data))
      // A changed node keeps its old mark: a clean edit of one field leaves the rest of the text
      // as it was. Only a node created anew (or deleted and created again) starts clean.
      changed.push({ node_id: id, type: now.type, data: now.data, tainted: tainted || (was !== undefined && wasTainted.has(id)) });
  }
  const total = Object.keys(next).length + changed.filter((c) => !(c.node_id in next)).length;
  if (total > GRAPH_LIMITS.maxNodes) {
    throw new CommitRefusedError({
      level: "error",
      step: "structural",
      code: "limit.nodes",
      message: `The graph would have ${total} nodes; the limit is ${GRAPH_LIMITS.maxNodes}. Remove unused nodes first.`,
    });
  }

  if (changed.length) {
    const revs = await tx.query<{ node_id: string; id: string }>(
      `insert into node_revs (org_id, project_id, node_id, type, data, change_set_id, tainted)
       select $1, $2, x.node_id, x.type, x.data, $3, x.tainted
         from jsonb_to_recordset($4::jsonb) as x(node_id text, type text, data jsonb, tainted boolean)
       returning node_id, id::text as id`,
      [tx.orgId, project, changeSet, JSON.stringify(changed)],
    );
    for (const r of revs.rows) next[r.node_id] = r.id;
  }
  const version = (
    await tx.query<{ id: string }>(
      `insert into versions (org_id, project_id, parent_id, change_set_id, manifest) values ($1, $2, $3, $4, $5) returning id::text as id`,
      [tx.orgId, project, base, changeSet, JSON.stringify(next)],
    )
  ).rows[0];
  if (!version) throw new StorageError("The new version was not written.");
  return { id: version.id, inverse: result.inverse };
}

export interface PostgresStorageAdapter
  extends
    StorageAdapter,
    ChangeSetStore,
    VersionHistory,
    CostLedger,
    GraphScanner,
    ProjectControl,
    TokenStore,
    AgentSignInStore,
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
    DigestStore,
    VisitStore,
    RunStore,
    AgentSwitch,
    WatchStore,
    AutonomyStore,
    MaintenanceStore,
    MemoryStore,
    BackendOperationStore,
    SiteKeyStore,
    ExchangeStore,
    SiteLinkStore {
  /** Enid Auth's records for one project of this organization (migration 0022). */
  identity(projectId: Id): IdentityStore;
  /**
   * Creates a project's first version (an empty graph) and points staging and production at it.
   * Runs once per project; this genesis version is the base of the first change set.
   */
  bootstrap(projectId: Id): Promise<VersionId>;
}

export function postgresAdapter(storage: Storage, orgId: string): PostgresStorageAdapter {
  const run = <T>(fn: (tx: Tx) => Promise<T>) => storage.withTenant(orgId, fn);

  return {
    // Form records, their outbox jobs, and drafts (M3-3): records.ts.
    ...recordMethods(run),
    // Agent memory (M4-15; migration 0025): memory.ts.
    ...memoryMethods(run),
    // Backend operations (B1-5; migration 0027): backend-operations.ts.
    ...backendOperationMethods(run),
    // The site's own keys, and its exchanges with other sites (M4-8): site-keys.ts.
    ...siteKeyMethods(run),
    // Connections with other sites (M4-9; migration 0032): links.ts.
    ...siteLinkMethods(run),

    identity: (projectId) => postgresIdentityStore(storage, orgId, projectId),

    async bootstrap(projectId) {
      const project = uuid("projectId", projectId);
      return run(async (tx) => {
        const existing = (await tx.query(`select 1 from versions where project_id = $1 limit 1`, [project])).rows.length;
        if (existing)
          throw new StorageError(`Project ${project} already has versions. bootstrap runs once; read the published version instead.`);
        const known = (await tx.query(`select 1 from projects where id = $1`, [project])).rows.length;
        if (!known) throw new StorageError(`Project ${project} was not found. Create the project first.`);
        const v = (
          await tx.query<{ id: string }>(
            `insert into versions (org_id, project_id, manifest) values ($1, $2, '{}') returning id::text as id`,
            [tx.orgId, project],
          )
        ).rows[0];
        if (!v) throw new StorageError("The genesis version was not written.");
        await tx.query(
          `insert into environments (org_id, project_id, name, published_version_id, published_at)
           select $1, $2, name, $3, now() from unnest($4::text[]) as name`,
          [tx.orgId, project, v.id, ENVIRONMENTS],
        );
        return v.id;
      });
    },

    async getPublishedVersion(projectId, env) {
      const project = uuid("projectId", projectId);
      const name = environment(env);
      const rows = await run((tx) =>
        tx.query<{ v: string | null }>(`select published_version_id::text as v from environments where project_id = $1 and name = $2`, [
          project,
          name,
        ]),
      );
      return rows.rows[0]?.v ?? null;
    },

    async readNode(projectId, version, nodeId) {
      const project = uuid("projectId", projectId);
      const v = uuid("version", version);
      return run(async (tx) => {
        const revId = (await manifestOf(tx, project, v))[nodeId];
        if (!revId) return null;
        const row = (
          await tx.query<{ type: NodeType; data: unknown; tainted: boolean }>(`select type, data, tainted from node_revs where id = $1`, [
            revId,
          ])
        ).rows[0];
        if (!row)
          throw new StorageError(
            `Version ${v} lists node "${nodeId}" as revision ${revId}, which is missing. Restore the version from backup.`,
          );
        return { type: row.type, data: row.data, tainted: row.tainted };
      });
    },

    async commit(projectId, base, changeSetId, ops) {
      const project = uuid("projectId", projectId);
      const baseId = uuid("base", base);
      const changeSet = uuid("changeSetId", changeSetId);
      return run(async (tx) => (await writeVersion(tx, project, baseId, changeSet, ops)).id);
    },

    async publishChange(p: ChangePublish): Promise<ChangePublishResult> {
      const project = uuid("projectId", p.projectId);
      const changeSet = uuid("changeSetId", p.changeSetId);
      const base = uuid("base", p.base);
      const name = environment(p.env);
      const moved = new Error("the environment moved");
      try {
        return await run(async (tx) => {
          // Both rows are locked first, the change set before the environment: a second publish of
          // this change set, or another one's to this environment, waits here and then sees this one's.
          const cs = (
            await tx.query<{ status: string }>(`select status from change_sets where id = $1 and project_id = $2 for update`, [
              changeSet,
              project,
            ])
          ).rows[0];
          if (cs?.status !== "approved") return { status: "not_approved" };
          const env = (
            await tx.query<{ id: string; v: string | null }>(
              `select id, published_version_id::text as v from environments where project_id = $1 and name = $2 for update`,
              [project, name],
            )
          ).rows[0];
          if (!env) throw new StorageError(`Project ${project} has no ${name} environment. Run bootstrap for the project first.`);
          if (env.v !== base) return { status: "moved" };
          const version = await writeVersion(tx, project, base, changeSet, p.ops);
          const r = (await tx.query<{ ok: boolean }>(`select enid.publish($1, $2, $3) as ok`, [env.id, version.id, base])).rows[0];
          if (r?.ok !== true) throw moved; // frozen: undoes the version just written
          await tx.query(
            `update change_sets
                set status = 'published', result_version_id = $2, base_version_id = $3, ops = $4, inverse_ops = $5,
                    rung = $6, risk_class = $7, destructive = $8, touched = $9, low_risk = $10, checks = $11
              where id = $1`,
            [
              changeSet,
              version.id,
              base,
              JSON.stringify(p.ops),
              JSON.stringify(version.inverse),
              p.classification.rung,
              p.classification.riskClass,
              p.classification.destructive,
              p.classification.touched,
              p.classification.lowRisk === true,
              JSON.stringify(p.checks),
            ],
          );
          // Last: it holds the organization's audit lock until the commit.
          await appendAudit(tx, { ...p.audit, versionId: version.id });
          return { status: "published", version: version.id };
        });
      } catch (e) {
        if (e === moved) return { status: "moved" };
        throw e;
      }
    },

    async publish(projectId, env, next, expectedCurrent) {
      const project = uuid("projectId", projectId);
      const name = environment(env);
      const nextId = uuid("next", next);
      const expected = expectedCurrent === null ? null : uuid("expectedCurrent", expectedCurrent);
      return run(async (tx) => {
        const e = (await tx.query<{ id: string }>(`select id from environments where project_id = $1 and name = $2`, [project, name]))
          .rows[0];
        if (!e) throw new StorageError(`Project ${project} has no ${name} environment. Run bootstrap for the project first.`);
        const r = (await tx.query<{ ok: boolean }>(`select enid.publish($1, $2, $3) as ok`, [e.id, nextId, expected])).rows[0];
        return r?.ok === true;
      });
    },

    async changeSetsSince(projectId, base, current) {
      const project = uuid("projectId", projectId);
      const baseId = uuid("base", base);
      const currentId = uuid("current", current);
      return run(async (tx) => {
        for (const v of [baseId, currentId]) await manifestOf(tx, project, v);
        // Each version's line back to the project's first; what is on one line and not the other is
        // what changed between them. Previews hang off a line and are never on it.
        const rows = await tx.query<{ id: string; touched: string[] }>(
          `with recursive line(side, id, parent_id, change_set_id, created_at) as (
               select s.side, v.id, v.parent_id, v.change_set_id, v.created_at
                 from (values (1, $2::uuid), (2, $3::uuid)) as s(side, id) join versions v on v.id = s.id
             union all
               -- One look-up by id for each step (offset 0 keeps it one): the planner cannot tell how
               -- long the line is, and would sometimes read the whole table at every step.
               select l.side, v.id, v.parent_id, v.change_set_id, v.created_at
                 from line l cross join lateral (
                   select p.id, p.parent_id, p.change_set_id, p.created_at from versions p where p.id = l.parent_id offset 0
                 ) v
           )
           select cs.id::text as id, cs.touched
             from (select change_set_id, min(created_at) as first_at
                     from (select id, change_set_id, created_at from line group by id, change_set_id, created_at having count(*) = 1) one_side
                    where change_set_id is not null
                    group by change_set_id) c
             join change_sets cs on cs.id = c.change_set_id and cs.project_id = $1
            order by c.first_at, cs.id`,
          [project, baseId, currentId],
        );
        return rows.rows;
      });
    },

    async appendAudit(event: AuditEvent) {
      await run((tx) => appendAudit(tx, event));
    },

    async trySpend(projectId, scope, amountUsd) {
      const project = uuid("projectId", projectId);
      if (!Number.isFinite(amountUsd) || amountUsd < 0)
        throw new StorageError(`trySpend: amount must be a non-negative number, got ${amountUsd}.`);
      const refused = new Error("budget refused");
      try {
        return await run(async (tx) => {
          await openPeriods(tx, project, scope);
          // This hour's, today's and this month's budgets for the scope, in UTC. All must accept, or none is charged.
          const budgets = await tx.query<{ id: string }>(
            `select id::text as id from budgets
              where project_id = $1 and scope = $2 and ${OPEN}
              order by period desc`, // a refusing budget undoes what the others were charged (one transaction)
            [project, scope],
          );
          if (budgets.rows.length === 0) return false; // no budget means no spend
          for (const b of budgets.rows) {
            const r = (await tx.query<{ ok: boolean }>(`select enid.try_spend($1, $2) as ok`, [b.id, amountUsd])).rows[0];
            if (r?.ok !== true) throw refused; // rolls back any budget already charged
          }
          return true;
        });
      } catch (e) {
        if (e === refused) return false;
        throw e;
      }
    },

    /* ---------- VisitStore (M3-13; agent_visits from 0001, bounded by 0011) ---------- */

    async recordVisit(projectId, v: AgentVisit) {
      const project = uuid("projectId", projectId);
      await run((tx) =>
        tx.query(
          `insert into agent_visits (org_id, project_id, tier, caller, surface, question, answered, used_model) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            tx.orgId,
            project,
            v.tier,
            v.caller?.slice(0, 200) ?? null,
            v.surface,
            v.question?.slice(0, 200) ?? null,
            v.answered,
            v.usedModel,
          ],
        ),
      );
    },

    async visitStats(projectId, from, to): Promise<VisitStats> {
      const project = uuid("projectId", projectId);
      return run(async (tx) => {
        const surfaces = (
          await tx.query<{ surface: string; n: string; answered: string; used_model: string }>(
            `select surface, count(*)::text as n, count(*) filter (where answered)::text as answered, count(*) filter (where used_model)::text as used_model
               from agent_visits where project_id = $1 and at >= $2 and at < $3 group by surface order by surface`,
            [project, from, to],
          )
        ).rows;
        const gaps = (
          await tx.query<{ question: string; n: string }>(
            `select question, count(*)::text as n from agent_visits
              where project_id = $1 and at >= $2 and at < $3 and answered = false and question is not null
              group by question order by count(*) desc, question limit 20`,
            [project, from, to],
          )
        ).rows;
        const sum = (k: "n" | "answered" | "used_model") => surfaces.reduce((t, r) => t + Number(r[k]), 0);
        return {
          total: sum("n"),
          answered: sum("answered"),
          usedModel: sum("used_model"),
          bySurface: Object.fromEntries(surfaces.map((r) => [r.surface, Number(r.n)])),
          unanswered: gaps.map((g) => ({ question: g.question, count: Number(g.n) })),
        };
      });
    },

    /* ---------- ReportSources and ReportStore (M3-12; migration 0010) ---------- */

    async publishEvents(projectId, from, to): Promise<PublishEvent[]> {
      const project = uuid("projectId", projectId);
      const rows = await run(
        async (tx) =>
          (
            await tx.query<{
              at: string;
              action: PublishEvent["action"];
              version_id: string;
              change_set_id: string | null;
              actor: string;
              target: string | null;
            }>(
              `select to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at, action, version_id::text as version_id, change_set_id::text as change_set_id,
                      actor_type || ':' || actor_id as actor, target
                 from audit_log
                where project_id = $1 and at >= $2 and at < $3 and decision = 'allow' and version_id is not null
                  and (action = 'change.publish' or (action = 'version.rollback' and reason = 'rolled_back'))
                order by at`,
              [project, from, to],
            )
          ).rows,
      );
      return rows.map((r) => ({
        at: r.at,
        action: r.action,
        versionId: r.version_id,
        changeSetId: r.change_set_id,
        actor: r.actor,
        env: r.target,
      }));
    },

    async recordCounts(projectId, from, to) {
      const project = uuid("projectId", projectId);
      const rows = await run(
        async (tx) =>
          (
            await tx.query<{ collection: string; count: string }>(
              `select collection, count(*)::text as count from records where project_id = $1 and created_at >= $2 and created_at < $3 group by collection`,
              [project, from, to],
            )
          ).rows,
      );
      return rows.map((r) => ({ collection: r.collection, count: Number(r.count) }));
    },

    async costTotals(projectId, from, to): Promise<CostTotal[]> {
      const project = uuid("projectId", projectId);
      const rows = await run(
        async (tx) =>
          (
            await tx.query<{ scope: string; kind: CostTotal["kind"]; quantity: string; cost_usd: string }>(
              `select scope, kind, sum(quantity)::text as quantity, sum(cost_usd)::text as cost_usd
                 from cost_ledger where project_id = $1 and at >= $2 and at < $3 group by scope, kind`,
              [project, from, to],
            )
          ).rows,
      );
      return rows.map((r) => ({ scope: r.scope, kind: r.kind, quantity: Number(r.quantity), costUsd: Number(r.cost_usd) }));
    },

    async monitorRunsBetween(projectId, from, to): Promise<MonitorRun[]> {
      const project = uuid("projectId", projectId);
      const rows = await run(
        async (tx) =>
          (
            await tx.query<{
              id: string;
              source: MonitorRun["source"];
              at: string;
              version_id: string | null;
              passed: number;
              failed: number;
              results: MonitorRun["results"];
            }>(
              `select id::text as id, source, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at, version_id::text as version_id, passed, failed, results
                 from monitor_runs where project_id = $1 and at >= $2 and at < $3 order by at limit 5000`,
              [project, from, to],
            )
          ).rows,
      );
      return rows.map((r) => ({
        id: r.id,
        source: r.source,
        at: r.at,
        version: r.version_id,
        passed: r.passed,
        failed: r.failed,
        results: r.results,
      }));
    },

    async actionMetricsBetween(projectId, from, to) {
      const project = uuid("projectId", projectId);
      const rows = await run(
        async (tx) =>
          (
            await tx.query<{
              action: string;
              hour: string;
              calls: string;
              errors: string;
              buckets: string[];
              total_ms: string;
              cost_usd: string;
            }>(
              `select action, to_char(hour at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as hour, calls::text as calls, errors::text as errors, buckets::text[] as buckets,
                      total_ms::text as total_ms, cost_usd::text as cost_usd
                 from action_metrics where project_id = $1 and hour >= $2 and hour < $3 order by hour, action`,
              [project, from, to],
            )
          ).rows,
      );
      return rows.map((r) => ({
        action: r.action,
        hour: r.hour,
        calls: Number(r.calls),
        errors: Number(r.errors),
        buckets: r.buckets.map(Number),
        totalMs: Number(r.total_ms),
        costUsd: Number(r.cost_usd),
      }));
    },

    async saveReport(projectId, report: WeeklyReport) {
      const project = uuid("projectId", projectId);
      const p = weekProblem(report.week);
      if (p) throw new StorageError(`saveReport: ${p}`);
      return run(async (tx) => {
        const r = await tx.query(
          `insert into weekly_reports (org_id, project_id, week, generated_at, report) values ($1, $2, $3, $4, $5)
           on conflict (project_id, week) do nothing returning week`,
          [tx.orgId, project, report.week, report.generatedAt, JSON.stringify(report)],
        );
        return r.rows.length === 1;
      });
    },

    async saveDigest(projectId, digest: Digest) {
      const project = uuid("projectId", projectId);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(digest.day)) throw new StorageError("saveDigest: day is YYYY-MM-DD.");
      return run(async (tx) => {
        const r = await tx.query(
          `insert into digests (org_id, project_id, day, generated_at, digest) values ($1, $2, $3, $4, $5)
           on conflict (project_id, day) do nothing returning day`,
          [tx.orgId, project, digest.day, digest.generatedAt, JSON.stringify(digest)],
        );
        return r.rows.length === 1;
      });
    },

    async getDigest(projectId, day) {
      const project = uuid("projectId", projectId);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
      const row = await run(
        async (tx) =>
          (await tx.query<{ digest: Digest }>(`select digest from digests where project_id = $1 and day = $2`, [project, day])).rows[0],
      );
      return row?.digest ?? null;
    },

    async listDigests(projectId, limit) {
      const project = uuid("projectId", projectId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        throw new StorageError("listDigests: limit is a whole number from 1 to 200.");
      const rows = await run(
        async (tx) =>
          (
            await tx.query<{ digest: Digest }>(`select digest from digests where project_id = $1 order by day desc limit $2`, [
              project,
              limit,
            ])
          ).rows,
      );
      return rows.map((r) => r.digest);
    },

    async getReport(projectId, week) {
      const project = uuid("projectId", projectId);
      if (weekProblem(week)) return null;
      const row = await run(
        async (tx) =>
          (
            await tx.query<{ report: WeeklyReport }>(`select report from weekly_reports where project_id = $1 and week = $2`, [
              project,
              week,
            ])
          ).rows[0],
      );
      return row?.report ?? null;
    },

    async listReports(projectId, limit) {
      const project = uuid("projectId", projectId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        throw new StorageError("listReports: limit is a whole number from 1 to 200.");
      const rows = await run(
        async (tx) =>
          (
            await tx.query<{ week: string; generated_at: string }>(
              `select to_char(week, 'YYYY-MM-DD') as week, to_char(generated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as generated_at from weekly_reports where project_id = $1 order by week desc limit $2`,
              [project, limit],
            )
          ).rows,
      );
      return rows.map((r) => ({ week: r.week, generatedAt: r.generated_at }));
    },

    /* ---------- ActionMetricsStore and MonitorStore (M3-11; migration 0009) ---------- */

    async recordActionCall(projectId, action, at, call) {
      const project = uuid("projectId", projectId);
      if (!/^[a-z0-9][a-z0-9.-]{0,127}$/.test(action))
        throw new StorageError(`recordActionCall: "${action.slice(0, 80)}" is not an action id.`);
      const buckets = Array<number>(BUCKET_COUNT).fill(0);
      buckets[bucketOf(call.ms)] = 1;
      await run((tx) =>
        tx.query(
          `insert into action_metrics (org_id, project_id, action, hour, calls, errors, buckets, total_ms, cost_usd)
           values ($1, $2, $3, $4, 1, $5, $6::bigint[], $7, $8)
           on conflict (project_id, action, hour) do update set
             calls = action_metrics.calls + 1,
             errors = action_metrics.errors + excluded.errors,
             buckets = (select array_agg(a + b order by i) from unnest(action_metrics.buckets, excluded.buckets) with ordinality as t(a, b, i)),
             total_ms = action_metrics.total_ms + excluded.total_ms,
             cost_usd = action_metrics.cost_usd + excluded.cost_usd`,
          [
            tx.orgId,
            project,
            action,
            hourOf(at),
            call.ok ? 0 : 1,
            buckets,
            Math.max(0, Math.round(call.ms)),
            Math.max(0, call.costUsd ?? 0),
          ],
        ),
      );
    },

    async actionMetrics(projectId, hours): Promise<ActionMetric[]> {
      const project = uuid("projectId", projectId);
      if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 400)
        throw new StorageError("actionMetrics: hours is a whole number from 1 to 9600.");
      const rows = await run(
        async (tx) =>
          (
            await tx.query<{
              action: string;
              hour: string;
              calls: string;
              errors: string;
              buckets: string[];
              total_ms: string;
              cost_usd: string;
            }>(
              `select action, to_char(hour at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as hour, calls::text as calls, errors::text as errors,
                      buckets::text[] as buckets, total_ms::text as total_ms, cost_usd::text as cost_usd
                 from action_metrics where project_id = $1 and hour >= date_trunc('hour', now() - make_interval(hours => $2))
                order by hour, action`,
              [project, hours],
            )
          ).rows,
      );
      return rows.map((r) => ({
        action: r.action,
        hour: r.hour,
        calls: Number(r.calls),
        errors: Number(r.errors),
        buckets: r.buckets.map(Number),
        totalMs: Number(r.total_ms),
        costUsd: Number(r.cost_usd),
      }));
    },

    async saveMonitorRun(projectId, r: MonitorRun) {
      const project = uuid("projectId", projectId);
      await run((tx) =>
        tx.query(
          `insert into monitor_runs (id, org_id, project_id, source, at, version_id, passed, failed, results) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            uuid("run id", r.id),
            tx.orgId,
            project,
            r.source,
            r.at,
            r.version === null ? null : uuid("version", r.version),
            r.passed,
            r.failed,
            JSON.stringify(r.results),
          ],
        ),
      );
    },

    async listMonitorRuns(projectId, limit, source): Promise<MonitorRun[]> {
      const project = uuid("projectId", projectId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        throw new StorageError("listMonitorRuns: limit is a whole number from 1 to 200.");
      const rows = await run(
        async (tx) =>
          (
            await tx.query<{
              id: string;
              source: MonitorRun["source"];
              at: string;
              version_id: string | null;
              passed: number;
              failed: number;
              results: MonitorRun["results"];
            }>(
              `select id::text as id, source, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at, version_id::text as version_id, passed, failed, results
                 from monitor_runs where project_id = $1 and ($3::text is null or source = $3) order by at desc limit $2`,
              [project, limit, source ?? null],
            )
          ).rows,
      );
      return rows.map((r) => ({
        id: r.id,
        source: r.source,
        at: r.at,
        version: r.version_id,
        passed: r.passed,
        failed: r.failed,
        results: r.results,
      }));
    },

    /* ---------- BudgetStore (M3-10; migration 0008) ---------- */

    async spend(projectId, scopes, amountUsd): Promise<SpendResult> {
      const project = uuid("projectId", projectId);
      if (!Number.isFinite(amountUsd) || amountUsd < 0)
        throw new StorageError(`spend: amount must be a non-negative number, got ${amountUsd}.`);
      const unique = [...new Set(scopes)];
      for (const scope of unique) if (!SCOPE.test(scope)) throw new StorageError(`spend: "${scope.slice(0, 80)}" is not a budget scope.`);
      let refusal: SpendResult | null = null;
      const refused = new Error("budget refused");
      try {
        await run(async (tx) => {
          for (const scope of unique) {
            await openPeriods(tx, project, scope);
            const rows = (
              await tx.query<{ id: string }>(
                `select id::text as id from budgets where project_id = $1 and scope = $2 and ${OPEN} order by period desc`,
                [project, scope],
              )
            ).rows;
            if (rows.length === 0 && scope === "project") {
              refusal = { ok: false, scope, reason: "no_budget" };
              throw refused;
            }
            for (const b of rows) {
              const r = (await tx.query<{ ok: boolean }>(`select enid.try_spend($1, $2) as ok`, [b.id, amountUsd])).rows[0];
              if (r?.ok !== true) {
                refusal = { ok: false, scope, reason: "exhausted" };
                throw refused; // rolls back what this charge already took from the other budgets
              }
            }
          }
        });
      } catch (e) {
        if (e === refused && refusal) return refusal;
        throw e;
      }
      return { ok: true };
    },

    async reserve(projectId, scopes, amountUsd): Promise<SpendResult & { reservation?: string }> {
      const project = uuid("projectId", projectId);
      if (!Number.isFinite(amountUsd) || amountUsd < 0)
        throw new StorageError(`reserve: amount must be a non-negative number, got ${amountUsd}.`);
      const unique = [...new Set(scopes)];
      for (const scope of unique) if (!SCOPE.test(scope)) throw new StorageError(`reserve: "${scope.slice(0, 80)}" is not a budget scope.`);
      let refusal: SpendResult | null = null;
      const refused = new Error("budget refused");
      try {
        const reservation = await run(async (tx) => {
          const taken: string[] = [];
          for (const scope of unique) {
            await openPeriods(tx, project, scope);
            const rows = (
              await tx.query<{ id: string }>(
                `select id::text as id from budgets where project_id = $1 and scope = $2 and ${OPEN} order by period desc`,
                [project, scope],
              )
            ).rows;
            if (rows.length === 0 && scope === "project") {
              refusal = { ok: false, scope, reason: "no_budget" };
              throw refused;
            }
            for (const b of rows) {
              const r = (await tx.query<{ ok: boolean }>(`select enid.try_spend($1, $2) as ok`, [b.id, amountUsd])).rows[0];
              if (r?.ok !== true) {
                refusal = { ok: false, scope, reason: "exhausted" };
                throw refused; // rolls back what this reservation already took
              }
              taken.push(b.id);
            }
          }
          const row = (
            await tx.query<{ id: string }>(
              `insert into budget_reservations (org_id, project_id, budget_ids, reserved_usd) values (enid.current_org(), $1, $2::uuid[], $3) returning id::text as id`,
              [project, taken, amountUsd],
            )
          ).rows[0];
          return row?.id as string;
        });
        return { ok: true, reservation };
      } catch (e) {
        if (e === refused && refusal) return refusal;
        throw e;
      }
    },

    async settle(projectId, reservation, actualUsd): Promise<number> {
      const project = uuid("projectId", projectId);
      const id = uuid("reservation", reservation);
      if (!Number.isFinite(actualUsd) || actualUsd < 0)
        throw new StorageError(`settle: amount must be a non-negative number, got ${actualUsd}.`);
      return run(async (tx) =>
        Number((await tx.query<{ r: string }>(`select enid.settle($1, $2, $3)::text as r`, [project, id, actualUsd])).rows[0]?.r ?? 0),
      );
    },

    /* ---------- RunStore (M4-2; 0016) ---------- */

    async countEventRuns(projectId, agentNode, since) {
      const project = uuid("projectId", projectId);
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(agentNode))
        throw new StorageError(`countEventRuns: "${agentNode.slice(0, 80)}" is not an agent node id.`);
      return run(async (tx) =>
        Number(
          (
            await tx.query<{ n: string }>(
              `select count(*)::text as n from runs where project_id = $1 and starts_with(idempotency_key, $2) and created_at > $3`,
              [project, `event:${agentNode}:`, since.toISOString()],
            )
          ).rows[0]?.n ?? 0,
        ),
      );
    },

    async createRun(projectId, r: NewRun) {
      const project = uuid("projectId", projectId);
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(r.agentNode))
        throw new StorageError(`createRun: "${r.agentNode.slice(0, 80)}" is not an agent node id.`);
      if (!/^[A-Za-z0-9_.:-]{16,128}$/.test(r.idempotencyKey))
        throw new StorageError("createRun: the idempotency key is 16 to 128 letters, digits, and _.:-.");
      return run(async (tx) => {
        const made = (
          await tx.query<{ id: string }>(
            `insert into runs (org_id, project_id, agent_node, agent, trigger, idempotency_key) values ($1, $2, $3, $4, $5, $6)
             on conflict (project_id, idempotency_key) do nothing returning id::text as id`,
            [tx.orgId, project, r.agentNode, r.agent ?? null, JSON.stringify(r.trigger), r.idempotencyKey],
          )
        ).rows[0];
        if (made) return { id: made.id, created: true };
        const found = (
          await tx.query<{ id: string }>(`select id::text as id from runs where project_id = $1 and idempotency_key = $2`, [
            project,
            r.idempotencyKey,
          ])
        ).rows[0];
        if (!found) throw new StorageError("createRun: the run was neither written nor found.");
        return { id: found.id, created: false };
      });
    },

    async getRun(projectId, runId) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(runId)) return null;
      const row = (
        await run((tx) => tx.query<RunRow>(`select ${RUN_COLUMNS} from runs where id = $1 and project_id = $2`, [runId, project]))
      ).rows[0];
      return row ? toRun(row) : null;
    },

    async dueRuns(projectId, limit) {
      const project = uuid("projectId", projectId);
      const n = Math.max(1, Math.min(100, Math.floor(limit)));
      const rows = await run((tx) =>
        tx.query<RunRow>(
          `select ${RUN_COLUMNS} from runs
            where project_id = $1 and status in ('queued', 'running') and (lease_until is null or lease_until < now())
              and coalesce((checkpoint->'retry'->>'at')::timestamptz <= now(), true)
            order by created_at limit $2`,
          [project, n],
        ),
      );
      return rows.rows.map(toRun);
    },

    async listRuns(projectId, q: RunQuery): Promise<RunSummary[]> {
      const project = uuid("projectId", projectId);
      const n = Math.max(1, Math.min(500, Math.floor(q.limit)));
      const rows = await run((tx) =>
        tx.query<Omit<RunRow, "checkpoint"> & { retry: unknown }>(
          `select ${RUN_COLUMNS.replace("checkpoint,", "checkpoint->'retry' as retry,")} from runs
            where project_id = $1 and agent_node is not null and created_at >= $2
              and ($3::text is null or agent_node = $3) and ($4::text[] is null or status = any($4))
            order by created_at desc, id desc limit $5`,
          [project, q.since.toISOString(), q.agentNode ?? null, q.statuses ? [...q.statuses] : null, n],
        ),
      );
      return rows.rows.map(({ retry, ...r }) => {
        const { checkpoint: none, ...rest } = toRun({ ...r, checkpoint: null });
        void none;
        return { ...rest, retry: RunRetry.safeParse(retry).data ?? null };
      });
    },

    async acquireLease(projectId, runId, lease) {
      const project = uuid("projectId", projectId);
      const id = uuid("runId", runId);
      const holder = uuid("holder", lease.holder);
      if (!Number.isInteger(lease.maxConcurrency) || lease.maxConcurrency < 1)
        throw new StorageError("acquireLease: maxConcurrency is a whole number of at least 1.");
      return run(async (tx) => {
        const row = (
          await tx.query<{ agent_node: string; status: string; lease_holder: string | null; live: boolean }>(
            `select coalesce(agent, agent_node) as agent_node, status, lease_holder::text, coalesce(lease_until > now(), false) as live
               from runs where id = $1 and project_id = $2 for update`,
            [id, project],
          )
        ).rows[0];
        if (!row || !["queued", "running"].includes(row.status)) return false;
        if (row.live && row.lease_holder !== holder) return false;
        // One agent's leases are counted and taken one at a time, so two runners cannot both pass the count.
        await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`enid.runs:${project}:${row.agent_node}`]);
        const others = Number(
          (
            await tx.query<{ n: string }>(
              `select count(*)::text as n from runs where project_id = $1 and coalesce(agent, agent_node) = $2 and id <> $3 and lease_until > now()`,
              [project, row.agent_node, id],
            )
          ).rows[0]?.n ?? 0,
        );
        if (others >= lease.maxConcurrency) return false;
        const r = await tx.query(
          `update runs set lease_holder = $3, lease_until = $4, status = 'running', started_at = coalesce(started_at, now())
            where id = $1 and project_id = $2`,
          [id, project, holder, lease.until.toISOString()],
        );
        return (r.rowCount ?? 0) === 1;
      });
    },

    async checkpointRun(projectId, runId, holder, state) {
      const project = uuid("projectId", projectId);
      const id = uuid("runId", runId);
      const json = JSON.stringify(state.checkpoint ?? null);
      if (new TextEncoder().encode(json).length > MAX_CHECKPOINT_BYTES)
        throw new StorageError(
          `checkpointRun: a checkpoint is at most ${MAX_CHECKPOINT_BYTES} bytes of JSON. Keep less of the transcript.`,
        );
      if (!(Number.isFinite(state.costUsd) && state.costUsd >= 0))
        throw new StorageError("checkpointRun: costUsd is a non-negative number.");
      const r = await run((tx) =>
        tx.query(
          `update runs set checkpoint = $4::jsonb, cost_usd = $5, lease_until = $6
            where id = $1 and project_id = $2 and lease_holder = $3 and status = 'running'`,
          [id, project, uuid("holder", holder), json, state.costUsd, state.until.toISOString()],
        ),
      );
      return (r.rowCount ?? 0) === 1;
    },

    async taintRun(projectId, runId) {
      const project = uuid("projectId", projectId);
      const id = uuid("runId", runId);
      await run((tx) => tx.query(`update runs set tainted = true where id = $1 and project_id = $2 and not tainted`, [id, project]));
    },

    async runTainted(projectId, runId) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(runId)) return null;
      const row = (
        await run((tx) => tx.query<{ tainted: boolean }>(`select tainted from runs where id = $1 and project_id = $2`, [runId, project]))
      ).rows[0];
      return row ? row.tainted : null;
    },

    async finishRun(projectId, runId, holder, end) {
      const project = uuid("projectId", projectId);
      const id = uuid("runId", runId);
      if (!FINAL_RUN_STATUSES.includes(end.status)) throw new StorageError(`finishRun: "${end.status}" is not a final status.`);
      const r = await run((tx) =>
        tx.query(
          `update runs set status = $4, error = $5, cost_usd = $6, finished_at = now(), lease_holder = null, lease_until = null
            where id = $1 and project_id = $2 and lease_holder = $3 and status = 'running'`,
          [id, project, uuid("holder", holder), end.status, end.error?.slice(0, 2000) ?? null, end.costUsd],
        ),
      );
      return (r.rowCount ?? 0) === 1;
    },

    async budgetLimits(projectId): Promise<BudgetLimit[]> {
      const project = uuid("projectId", projectId);
      const rows = await run(
        async (tx) =>
          (
            await tx.query<{ scope: string; period: BudgetLimit["period"]; limit_usd: string; set_by: string; set_at: string }>(
              `select scope, period, limit_usd::text as limit_usd, set_by, to_char(set_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as set_at
                 from budget_limits where project_id = $1 order by scope, period`,
              [project],
            )
          ).rows,
      );
      return rows.map((r) => ({ scope: r.scope, period: r.period, limitUsd: Number(r.limit_usd), setBy: r.set_by, setAt: r.set_at }));
    },

    async budgetPeriods(projectId): Promise<BudgetPeriodState[]> {
      const project = uuid("projectId", projectId);
      const rows = await run(async (tx) => {
        const scopes = (
          await tx.query<{ scope: string }>(`select distinct scope from budget_limits where project_id = $1 and period <> 'run'`, [project])
        ).rows;
        for (const s of scopes) await openPeriods(tx, project, s.scope);
        return (
          await tx.query<{ scope: string; period: string; start: string; limit_usd: string; spent_usd: string }>(
            `select scope, period, to_char(period_start, 'YYYY-MM-DD') as start, limit_usd::text as limit_usd, spent_usd::text as spent_usd
               from budgets where project_id = $1 and ${OPEN} order by scope, period`,
            [project],
          )
        ).rows;
      });
      return rows.map((r) => ({
        scope: r.scope,
        // An hour's row is "hour:HH" of its day: reported as the hour, starting YYYY-MM-DDTHH.
        period: r.period.startsWith("hour:") ? ("hour" as const) : (r.period as "day" | "month"),
        start: r.period.startsWith("hour:") ? `${r.start}T${r.period.slice(5)}` : r.start,
        limitUsd: Number(r.limit_usd),
        spentUsd: Number(r.spent_usd),
      }));
    },

    async setBudgetLimit(projectId, limit: BudgetLimitInput, userId) {
      const project = uuid("projectId", projectId);
      const problems = budgetLimitProblems(limit);
      if (problems.length) throw new StorageError(`setBudgetLimit: ${problems.join(" ")}`);
      // The audit entry and the open period's new limit are written by the budget_limits trigger (0008).
      await run(async (tx) => {
        await tx.query(
          `insert into budget_limits (org_id, project_id, scope, period, limit_usd, set_by) values ($1, $2, $3, $4, $5, $6)
           on conflict (project_id, scope, period) do update set limit_usd = excluded.limit_usd, set_by = excluded.set_by, set_at = now()`,
          [tx.orgId, project, limit.scope, limit.period, limit.limitUsd, `user:${userId}`],
        );
      });
    },

    /* ---------- CostLedger ---------- */

    async recordCost(entry: CostEntry) {
      const project = uuid("projectId", entry.projectId);
      if (!Number.isFinite(entry.quantity) || entry.quantity < 0 || !Number.isFinite(entry.costUsd) || entry.costUsd < 0) {
        throw new StorageError("recordCost: quantity and costUsd must be non-negative numbers.");
      }
      await run((tx) =>
        tx.query(
          `insert into cost_ledger (org_id, project_id, run_id, scope, kind, quantity, cost_usd) values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            tx.orgId,
            project,
            entry.runId === undefined ? null : uuid("runId", entry.runId),
            entry.scope,
            entry.kind,
            entry.quantity,
            entry.costUsd,
          ],
        ),
      );
    },

    /* ---------- TokenStore ---------- */

    async createToken(t: NewOperatorToken) {
      const project = uuid("projectId", t.projectId);
      if (!/^[0-9a-f]{64}$/.test(t.hash)) throw new StorageError("A token hash is 64 lowercase hex characters (SHA-256).");
      if (!Number.isInteger(t.ttlSeconds) || t.ttlSeconds < 1 || t.ttlSeconds > 86_400)
        throw new StorageError("ttlSeconds must be a whole number from 1 to 86400 (24 hours).");
      return run(async (tx) => {
        const row = (
          await tx.query<TokenRow & Record<string, unknown>>(
            `insert into operator_tokens (org_id, project_id, actor_type, actor_id, token_hash, scopes, audience, label, expires_at, connection_id)
             values ($1, $2, 'user', $3, $4, $5, $6, $7, now() + make_interval(secs => $8), $9)
             returning ${TOKEN_COLUMNS}`,
            [
              tx.orgId,
              project,
              t.actor.id,
              t.hash,
              t.scopes,
              t.audience,
              t.label,
              t.ttlSeconds,
              t.connection === undefined ? null : uuid("connection", t.connection),
            ],
          )
        ).rows[0];
        if (!row) throw new StorageError("The token was not stored. Try again.");
        return toToken(row);
      });
    },

    async findTokenByHash(hash) {
      if (!/^[0-9a-f]{64}$/.test(hash)) return null;
      const row = await run(
        async (tx) =>
          (await tx.query<TokenRow & Record<string, unknown>>(`select ${TOKEN_COLUMNS} from operator_tokens where token_hash = $1`, [hash]))
            .rows[0],
      );
      return row ? toToken(row) : null;
    },

    async getToken(projectId, id) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return null;
      const row = await run(
        async (tx) =>
          (
            await tx.query<TokenRow & Record<string, unknown>>(
              `select ${TOKEN_COLUMNS} from operator_tokens where id = $1 and project_id = $2`,
              [id, project],
            )
          ).rows[0],
      );
      return row ? toToken(row) : null;
    },

    async listTokens(projectId, actorId) {
      const project = uuid("projectId", projectId);
      const rows = await run(
        async (tx) =>
          (
            await tx.query<TokenRow & Record<string, unknown>>(
              `select ${TOKEN_COLUMNS} from operator_tokens t where project_id = $1 and actor_id = $2
                 and not exists (select 1 from agent_connections c where c.id = t.connection_id and c.client_id is not null)
               order by created_at desc limit 200`,
              [project, actorId],
            )
          ).rows,
      );
      return rows.map(toToken);
    },

    async revokeToken(projectId, id) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return false;
      const n = await run(
        async (tx) =>
          (
            await tx.query(
              `update operator_tokens set revoked_at = now() where id = $1 and project_id = $2 and revoked_at is null returning id`,
              [id, project],
            )
          ).rows.length,
      );
      return n === 1;
    },

    async createConnection(c: NewAgentConnection) {
      const project = uuid("projectId", c.projectId);
      if (!Number.isInteger(c.ttlSeconds) || c.ttlSeconds < 1 || c.ttlSeconds > MAX_CONNECTION_SECONDS)
        throw new StorageError(`ttlSeconds must be a whole number from 1 to ${MAX_CONNECTION_SECONDS} (90 days).`);
      return run(async (tx) => {
        await personRow(tx, project, c.person.id);
        // The share lock decides between this and an endAgentsOf at once, as for a code (createSignInCode).
        const row = (
          await tx.query<ConnectionRow & Record<string, unknown>>(
            `with person as (
               select org_id, project_id, actor_id from agent_sign_in_people
                where project_id = $1 and actor_id = $2 and ends = $3 for share
             )
             insert into agent_connections (org_id, project_id, actor_id, name, scopes, expires_at)
             select org_id, project_id, actor_id, $4, $5, now() + make_interval(secs => $6) from person
             returning ${CONNECTION_COLUMNS}`,
            [project, c.person.id, c.ends, c.name, c.scopes, c.ttlSeconds],
          )
        ).rows[0];
        return row ? toConnection(row) : null;
      });
    },

    async signInEnds(projectId, person) {
      const project = uuid("projectId", projectId);
      const row = await run(
        async (tx) =>
          (
            await tx.query<{ ends: number }>(`select ends from agent_sign_in_people where project_id = $1 and actor_id = $2`, [
              project,
              person,
            ])
          ).rows[0],
      );
      return row?.ends ?? 0;
    },

    async createSignInCode(c: NewSignInCode) {
      if (!SHA256_HEX.test(c.hash)) throw new StorageError("A code hash is 64 lowercase hex characters (SHA-256).");
      const project = uuid("projectId", c.projectId);
      return run(async (tx) => {
        await personRow(tx, project, c.person.id);
        const stored = await tx.query(
          `with person as (
             select org_id, project_id, actor_id, ends from agent_sign_in_people
              where project_id = $1 and actor_id = $2 and ends = $3 for share
           )
           insert into agent_sign_in_codes
             (org_id, project_id, actor_id, ends, client_id, name, redirect_uri, code_challenge, scopes, code_hash, expires_at, audience)
           select org_id, project_id, actor_id, ends, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10), $11 from person
           returning id`,
          [project, c.person.id, c.ends, c.clientId, c.name, c.redirectUri, c.codeChallenge, c.scopes, c.hash, c.ttlSeconds, c.audience],
        );
        return stored.rows.length === 1;
      });
    },

    async endAgentsOf(projectId, person) {
      const project = uuid("projectId", projectId);
      return run(async (tx) => {
        // First the count, and with it the person's row: an exchange under way finishes before this
        // goes on, and its connection is then among those ended; a later one finds the count changed.
        await tx.query(
          `insert into agent_sign_in_people as p (org_id, project_id, actor_id, ends) values ($1, $2, $3, 1)
             on conflict (project_id, org_id, actor_id) do update set ends = p.ends + 1`,
          [tx.orgId, project, person],
        );
        // That exchange may have started after this transaction, so its connection may be the younger.
        const ended = await tx.query<{ id: string }>(
          `update agent_connections set revoked_at = greatest(now(), created_at)
            where project_id = $1 and actor_id = $2 and revoked_at is null and expires_at > now() returning id::text`,
          [project, person],
        );
        return ended.rows.map((r) => r.id);
      });
    },

    async findSignInCode(projectId, hash) {
      const project = uuid("projectId", projectId);
      if (!SHA256_HEX.test(hash)) return null;
      const r = await run(
        async (tx) =>
          (
            await tx.query<SignInCodeRow & Record<string, unknown>>(
              `select ${SIGN_IN_CODE_COLUMNS} from agent_sign_in_codes where code_hash = $1 and project_id = $2`,
              [hash, project],
            )
          ).rows[0],
      );
      return r
        ? {
            id: r.id,
            projectId: r.project_id,
            person: { type: "user", id: r.actor_id },
            clientId: r.client_id,
            name: r.name,
            redirectUri: r.redirect_uri,
            codeChallenge: r.code_challenge,
            scopes: r.scopes,
            audience: r.audience,
            expiresAt: r.expires_at,
            usedAt: r.used_at,
            connection: r.connection_id,
          }
        : null;
    },

    async redeemSignInCode(projectId, id, t) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return null;
      if (!Number.isInteger(t.connectionTtlSeconds) || t.connectionTtlSeconds < 1 || t.connectionTtlSeconds > MAX_CONNECTION_SECONDS)
        throw new StorageError(`connectionTtlSeconds must be a whole number from 1 to ${MAX_CONNECTION_SECONDS} (90 days).`);
      return run(async (tx) => {
        // The code's lock makes one of two exchanges at once wait, and then find the code used. The
        // person's does the same for this and an endAgentsOf at once: whichever waits sees the other.
        const row = (
          await tx.query<ConnectionRow & Record<string, unknown>>(
            `with code as (
               select c.* from agent_sign_in_codes c
                 join agent_sign_in_people p
                   on p.project_id = c.project_id and p.org_id = c.org_id and p.actor_id = c.actor_id and p.ends = c.ends
                where c.id = $1 and c.project_id = $2 and c.used_at is null and c.expires_at > now()
                  for update of c for share of p
             )
             insert into agent_connections (org_id, project_id, actor_id, name, scopes, client_id, expires_at)
             select org_id, project_id, actor_id, name, scopes, client_id, now() + make_interval(secs => $3) from code
             returning ${CONNECTION_COLUMNS}`,
            [id, project, t.connectionTtlSeconds],
          )
        ).rows[0];
        if (!row) return null;
        await tx.query(`update agent_sign_in_codes set used_at = now(), connection_id = $2 where id = $1`, [id, row.id]);
        await issueAgentTokens(tx, row.id, t);
        return toConnection(row);
      });
    },

    async findRefreshToken(projectId, hash) {
      const project = uuid("projectId", projectId);
      if (!SHA256_HEX.test(hash)) return null;
      const r = await run(
        async (tx) =>
          (
            await tx.query<{ id: string; connection_id: string; audience: string; expires_at: string; used_at: string | null }>(
              `select id::text, connection_id::text, audience,
                      to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires_at,
                      to_char(used_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as used_at
                 from agent_refresh_tokens where token_hash = $1 and project_id = $2`,
              [hash, project],
            )
          ).rows[0],
      );
      return r ? { id: r.id, connection: r.connection_id, audience: r.audience, expiresAt: r.expires_at, usedAt: r.used_at } : null;
    },

    async rotateRefreshToken(projectId, id, t) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return null;
      return run(async (tx) => {
        const used = (
          await tx.query<{ connection_id: string }>(
            `update agent_refresh_tokens r set used_at = now()
              where r.id = $1 and r.project_id = $2 and r.used_at is null and r.expires_at > now()
                and exists (select 1 from agent_connections c where c.id = r.connection_id and c.revoked_at is null and c.expires_at > now())
              returning r.connection_id::text`,
            [id, project],
          )
        ).rows[0];
        if (!used) return null;
        await issueAgentTokens(tx, used.connection_id, t);
        const row = (
          await tx.query<ConnectionRow & Record<string, unknown>>(`select ${CONNECTION_COLUMNS} from agent_connections where id = $1`, [
            used.connection_id,
          ])
        ).rows[0];
        return row ? toConnection(row) : null;
      });
    },

    async listConnections(projectId, person) {
      const project = uuid("projectId", projectId);
      const rows = await run(
        async (tx) =>
          (
            await tx.query<ConnectionRow & Record<string, unknown>>(
              `select ${CONNECTION_COLUMNS} from agent_connections
                where project_id = $1 and ($2::text is null or actor_id = $2) and revoked_at is null and expires_at > now()
                order by created_at desc limit 200`,
              [project, person],
            )
          ).rows,
      );
      return rows.map(toConnection);
    },

    async getConnection(projectId, id) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return null;
      const row = await run(
        async (tx) =>
          (
            await tx.query<ConnectionRow & Record<string, unknown>>(
              `select ${CONNECTION_COLUMNS} from agent_connections where id = $1 and project_id = $2`,
              [id, project],
            )
          ).rows[0],
      );
      return row ? toConnection(row) : null;
    },

    async revokeConnection(projectId, id) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return false;
      const n = await run(
        async (tx) =>
          (
            await tx.query(
              `update agent_connections set revoked_at = now() where id = $1 and project_id = $2 and revoked_at is null returning id`,
              [id, project],
            )
          ).rows.length,
      );
      return n === 1;
    },

    async now() {
      const row = await run(async (tx) => (await tx.query<{ now: string }>(`select now()::text as now`)).rows[0]);
      return new Date(row?.now ?? Date.now());
    },

    /* ---------- ProjectControl ---------- */

    async isFrozen(projectId) {
      const project = uuid("projectId", projectId);
      const row = await run(
        async (tx) => (await tx.query<{ frozen: boolean }>(`select frozen from projects where id = $1`, [project])).rows[0],
      );
      if (!row) throw new StorageError(`Project ${project} was not found. Check the project id.`);
      return row.frozen;
    },

    async setFrozen(projectId, frozen) {
      const project = uuid("projectId", projectId);
      if (typeof frozen !== "boolean") throw new StorageError("frozen must be true or false.");
      const updated = await run(
        async (tx) => (await tx.query(`update projects set frozen = $2 where id = $1 returning id`, [project, frozen])).rows.length,
      );
      if (!updated) throw new StorageError(`Project ${project} was not found. Check the project id.`);
    },

    async agentsStopped(projectId) {
      const project = uuid("projectId", projectId);
      const row = await run(
        async (tx) => (await tx.query<{ s: boolean }>(`select agents_stopped as s from projects where id = $1`, [project])).rows[0],
      );
      if (!row) throw new StorageError(`Project ${project} was not found. Check the project id.`);
      return row.s;
    },

    async setAgentsStopped(projectId, stopped) {
      const project = uuid("projectId", projectId);
      if (typeof stopped !== "boolean") throw new StorageError("stopped must be true or false.");
      const updated = await run(
        async (tx) =>
          (await tx.query(`update projects set agents_stopped = $2 where id = $1 returning id`, [project, stopped])).rows.length,
      );
      if (!updated) throw new StorageError(`Project ${project} was not found. Check the project id.`);
    },

    /* ---------- GraphScanner ---------- */

    async listNodes(projectId, version, types) {
      const project = uuid("projectId", projectId);
      const v = uuid("version", version);
      return run(async (tx) => {
        const revs = Object.values(await manifestOf(tx, project, v));
        if (!revs.length || !types.length) return [];
        const found = (
          await tx.query<{ n: number }>(`select count(*)::int as n from node_revs where id = any($1::uuid[]) and project_id = $2`, [
            revs,
            project,
          ])
        ).rows[0]?.n;
        if (found !== revs.length)
          throw new StorageError(
            `Version ${v} lists ${revs.length} node revisions but ${found ?? 0} exist. Restore the version from backup.`,
          );
        const rows = await tx.query<{ node_id: string; type: NodeType; data: JsonObject }>(
          `select node_id, type, data from node_revs where id = any($1::uuid[]) and project_id = $2 and type = any($3::text[])`,
          [revs, project, [...new Set(types)]],
        );
        return rows.rows.map((r) => ({ id: r.node_id, type: r.type, data: r.data }));
      });
    },

    /* ---------- VersionHistory ---------- */

    async wasPublished(projectId, version) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(version)) return false;
      const row = (
        await run((tx) =>
          tx.query<{ ok: boolean }>(
            // 0028's record of every pointer move, which only the database writes.
            `select exists (select 1 from published_versions where version_id = $1 and project_id = $2) as ok`,
            [version, project],
          ),
        )
      ).rows[0];
      return row?.ok === true;
    },

    async versionEntry(projectId, version) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(version)) return null;
      const r = (
        await run((tx) =>
          tx.query<{ id: string; parent: string | null; change_set_id: string | null; intent: string | null; created_at: string }>(
            `select v.id::text, v.parent_id::text as parent, v.change_set_id::text, cs.intent, v.created_at::text
               from versions v left join change_sets cs on cs.id = v.change_set_id
              where v.project_id = $1 and v.id = $2`,
            [project, version],
          ),
        )
      ).rows[0];
      return r ? { id: r.id, parent: r.parent, changeSetId: r.change_set_id, intent: r.intent, createdAt: r.created_at } : null;
    },

    async listVersions(projectId, limit) {
      const project = uuid("projectId", projectId);
      const rows = await run((tx) =>
        tx.query<{ id: string; parent: string | null; change_set_id: string | null; intent: string | null; created_at: string }>(
          `select v.id::text, v.parent_id::text as parent, v.change_set_id::text, cs.intent, v.created_at::text
             from versions v left join change_sets cs on cs.id = v.change_set_id
            where v.project_id = $1
            order by v.created_at desc, v.id
            limit $2`,
          [project, Math.min(Math.max(Math.trunc(limit), 1), 200)],
        ),
      );
      return rows.rows.map((r): VersionEntry => ({
        id: r.id,
        parent: r.parent,
        changeSetId: r.change_set_id,
        intent: r.intent,
        createdAt: r.created_at,
      }));
    },

    /* ---------- ChangeSetStore ---------- */

    async createChangeSet(cs: NewChangeSet) {
      const project = uuid("projectId", cs.projectId);
      const base = uuid("baseVersion", cs.baseVersion);
      return run(async (tx) => {
        const row = (
          await tx.query<{ id: string }>(
            `insert into change_sets (org_id, project_id, base_version_id, actor_type, actor_id, intent, ops, rung, risk_class,
                                      destructive, touched, status, findings, actor_token_id, tainted, actor_run_id,
                                      evidence, checks, cost_usd, low_risk)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) returning id::text as id`,
            [
              tx.orgId,
              project,
              base,
              cs.actor.type,
              cs.actor.id,
              cs.intent,
              JSON.stringify(cs.ops),
              cs.classification.rung,
              cs.classification.riskClass,
              cs.classification.destructive,
              cs.classification.touched,
              cs.status,
              JSON.stringify(cs.findings),
              cs.actor.token ? uuid("actor.token", cs.actor.token) : null,
              cs.tainted === true,
              cs.actor.runId ? uuid("actor.runId", cs.actor.runId) : null,
              JSON.stringify(cs.evidence ?? []),
              cs.checks ? JSON.stringify(cs.checks) : null,
              cs.costUsd ?? null,
              cs.classification.lowRisk === true,
            ],
          )
        ).rows[0];
        if (!row) throw new StorageError("The change set was not written.");
        return row.id;
      });
    },

    async getChangeSet(projectId, id) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return null;
      const row = (
        await run((tx) =>
          tx.query<ChangeSetRow & Record<string, unknown>>(
            `select ${CHANGE_SET_COLUMNS} from change_sets where id = $1 and project_id = $2`,
            [id, project],
          ),
        )
      ).rows[0];
      return row ? toRecord(row) : null;
    },

    async transitionChangeSet(projectId, id, from: readonly ChangeSetStatus[], to: ChangeSetStatus, update: ChangeSetUpdate = {}) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return false;
      const c = update.classification;
      // One statement: the status check and the update happen together, so two callers cannot
      // both move the same change set out of the same status.
      const r = await run((tx) =>
        tx.query(
          `update change_sets
              set status = $4,
                  base_version_id = coalesce($5::uuid, base_version_id),
                  rung = coalesce($6::smallint, rung),
                  risk_class = coalesce($7::text, risk_class),
                  destructive = coalesce($8::boolean, destructive),
                  touched = coalesce($9::text[], touched),
                  findings = coalesce($10::jsonb, findings),
                  result_version_id = coalesce($11::uuid, result_version_id),
                  decided_by = coalesce($12::text, decided_by),
                  decided_at = case when $12::text is null then decided_at else now() end,
                  rejection_reason = coalesce($13::text, rejection_reason),
                  rejection_kind = coalesce($14::text, rejection_kind),
                  checks = coalesce($15::jsonb, checks),
                  outcome = coalesce(outcome, $16::jsonb),
                  low_risk = case when $6::smallint is null then low_risk else coalesce($17::boolean, false) end,
                  ops = coalesce($18::jsonb, ops)
            where id = $1 and project_id = $2 and status = any($3::text[])`,
          [
            id,
            project,
            [...from],
            to,
            update.baseVersion === undefined ? null : uuid("baseVersion", update.baseVersion),
            c?.rung ?? null,
            c?.riskClass ?? null,
            c?.destructive ?? null,
            c?.touched ?? null,
            update.findings === undefined ? null : JSON.stringify(update.findings),
            update.resultVersion === undefined ? null : uuid("resultVersion", update.resultVersion),
            update.decidedBy ?? null,
            update.rejection?.reason ?? null,
            update.rejection?.kind ?? null,
            update.checks === undefined ? null : JSON.stringify(update.checks),
            update.outcome === undefined ? null : JSON.stringify(update.outcome),
            c ? c.lowRisk === true : null,
            update.ops === undefined ? null : JSON.stringify(update.ops),
          ],
        ),
      );
      return r.rowCount === 1;
    },

    async listOpen(projectId, query) {
      const project = uuid("projectId", projectId);
      if (!OPEN_STATUSES.includes(query.status))
        throw new StorageError(`List change sets by an open status: ${OPEN_STATUSES.join(" or ")}.`);
      const limit = Math.min(Math.max(Math.trunc(query.limit), 1), 100);
      const after = query.cursor ? decodeCursor(query.cursor) : null;
      if (query.cursor && (!after || !UUID.test(after.id)))
        throw new StorageError("That cursor is not one this list returned. Start again without it.");
      // Newest first, by the change_sets_open index (project_id, status, created_at desc), then id.
      const rows = (
        await run((tx) =>
          tx.query<ChangeSetRow & Record<string, unknown>>(
            `select ${CHANGE_SET_COLUMNS} from change_sets
              where project_id = $1 and status = $2
                and ($3::timestamptz is null or (created_at, id) < ($3::timestamptz, $4::uuid))
              order by created_at desc, id desc
              limit $5`,
            [project, query.status, after?.createdAt ?? null, after?.id ?? null, limit + 1],
          ),
        )
      ).rows;
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      return { items: items.map(toRecord), next: rows.length > limit && last ? encodeCursor(last.created_iso, last.id) : null };
    },

    async setOutcome(projectId, id, outcome: Outcome, checks?: Checks) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return false;
      // Only while it has none: an outcome is set once (and 0021's trigger refuses a second).
      const r = await run((tx) =>
        tx.query(
          `update change_sets set outcome = $3::jsonb, checks = coalesce($4::jsonb, checks)
            where id = $1 and project_id = $2 and outcome is null`,
          [id, project, JSON.stringify(outcome), checks ? JSON.stringify(checks) : null],
        ),
      );
      return r.rowCount === 1;
    },

    async listAgentChanges(projectId, since, limit) {
      const project = uuid("projectId", projectId);
      const rows = (
        await run((tx) =>
          tx.query<ChangeSetRow & Record<string, unknown>>(
            `select ${CHANGE_SET_COLUMNS} from change_sets
              where project_id = $1 and actor_type = 'agent' and created_at >= $2::timestamptz
              order by created_at, id limit $3`,
            [project, since, Math.min(Math.max(Math.trunc(limit), 1), 500)],
          ),
        )
      ).rows;
      return rows.map(toRecord);
    },

    /* ---------- WatchStore (M4-6) ---------- */

    async createWatch(w: NewWatch) {
      const project = uuid("projectId", w.projectId);
      return run(async (tx) => {
        const row = (
          await tx.query<{ id: string }>(
            `insert into watches (org_id, project_id, change_set_id, env, version_id, previous_version_id, author_type, author_id,
                                  author_run_id, auto_rollback, targets, started_at, next_check_at, baseline)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) returning id::text as id`,
            [
              tx.orgId,
              project,
              uuid("changeSetId", w.changeSetId),
              w.env,
              uuid("version", w.version),
              uuid("previousVersion", w.previousVersion),
              w.author.type,
              w.author.id,
              w.author.runId ?? null,
              w.autoRollback,
              w.targets,
              w.startedAt,
              w.nextCheckAt,
              JSON.stringify(w.baseline),
            ],
          )
        ).rows[0];
        if (!row) throw new StorageError("The watch was not written.");
        return row.id;
      });
    },

    async getWatch(projectId, id) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return null;
      const row = (
        await run((tx) =>
          tx.query<WatchRow & Record<string, unknown>>(`select ${WATCH_COLUMNS} from watches where id = $1 and project_id = $2`, [
            id,
            project,
          ]),
        )
      ).rows[0];
      return row ? toWatch(row) : null;
    },

    async dueWatches(projectId, at, limit) {
      const project = uuid("projectId", projectId);
      const rows = (
        await run((tx) =>
          tx.query<WatchRow & Record<string, unknown>>(
            `select ${WATCH_COLUMNS} from watches
              where project_id = $1 and status = 'watching' and next_check_at <= $2::timestamptz
              order by next_check_at limit $3`,
            [project, at, Math.min(Math.max(Math.trunc(limit), 1), 100)],
          ),
        )
      ).rows;
      return rows.map(toWatch);
    },

    async openWatches(projectId, env) {
      const project = uuid("projectId", projectId);
      const rows = (
        await run((tx) =>
          tx.query<WatchRow & Record<string, unknown>>(
            `select ${WATCH_COLUMNS} from watches where project_id = $1 and env = $2 and status = 'watching' order by started_at`,
            [project, env],
          ),
        )
      ).rows;
      return rows.map(toWatch);
    },

    async breachedWatches(projectId, since, limit) {
      const project = uuid("projectId", projectId);
      const rows = (
        await run((tx) =>
          tx.query<WatchRow & Record<string, unknown>>(
            `select ${WATCH_COLUMNS} from watches
              where project_id = $1 and status = 'breached' and closed_at >= $2::timestamptz
              order by closed_at desc, id desc limit $3`,
            [project, since, listLimit(limit, 100)],
          ),
        )
      ).rows;
      return rows.map(toWatch);
    },

    async advanceWatch(projectId, id, checksDone, update) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return false;
      // One statement: only the tick that saw this many checks moves the watch on.
      const r = await run((tx) =>
        tx.query(
          `update watches
              set checks_done = $4, next_check_at = $5::timestamptz, results = $6::jsonb, status = $7,
                  breach = $8::jsonb, closed_at = $9::timestamptz
            where id = $1 and project_id = $2 and status = 'watching' and checks_done = $3`,
          [
            id,
            project,
            checksDone,
            update.checksDone,
            update.nextCheckAt,
            JSON.stringify(update.results),
            update.status,
            update.breach ? JSON.stringify(update.breach) : null,
            update.closedAt,
          ],
        ),
      );
      return r.rowCount === 1;
    },

    /* ---------- MaintenanceStore (M4-13) ---------- */

    async createMaintenanceCase(c) {
      // The same checks as the dev store, before anything is sent: one answer, in fix-it words.
      const problems = caseProblems(c);
      if (problems.length) throw new StorageError(`The maintenance case was not written. ${problems.join(" ")}`);
      const project = uuid("projectId", c.projectId);
      const row = (
        await run((tx) =>
          tx.query<{ id: string }>(
            `insert into maintenance_cases (org_id, project_id, key, source, kind, target, found_by, failing_version_id, good_version_id,
                                            diagnosis, test, fix, status, reason, change_set_id, run_id, cost_usd)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
             on conflict (org_id, project_id, key) do nothing returning id::text as id`,
            [
              tx.orgId,
              project,
              c.key,
              c.source,
              c.kind,
              c.target,
              c.foundBy,
              uuid("failingVersion", c.failingVersion),
              uuid("goodVersion", c.goodVersion),
              JSON.stringify(c.diagnosis),
              c.test ? JSON.stringify(c.test) : null,
              c.fix ? JSON.stringify(c.fix) : null,
              c.status,
              c.reason,
              c.changeSetId === null ? null : uuid("changeSetId", c.changeSetId),
              c.runId,
              c.costUsd,
            ],
          ),
        )
      ).rows[0];
      return row?.id ?? null;
    },

    async getMaintenanceCase(projectId, id) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return null;
      const row = (
        await run((tx) =>
          tx.query<CaseRow & Record<string, unknown>>(`select ${CASE_COLUMNS} from maintenance_cases where id = $1 and project_id = $2`, [
            id,
            project,
          ]),
        )
      ).rows[0];
      return row ? toCase(row) : null;
    },

    async listMaintenanceCases(projectId, limit) {
      const project = uuid("projectId", projectId);
      const rows = (
        await run((tx) =>
          tx.query<CaseRow & Record<string, unknown>>(
            `select ${CASE_COLUMNS} from maintenance_cases where project_id = $1 order by created_at desc, id desc limit $2`,
            [project, listLimit(limit, 200)],
          ),
        )
      ).rows;
      return rows.map(toCase);
    },

    async maintenanceKeys(projectId, keys) {
      const project = uuid("projectId", projectId);
      const want = keys.filter((k) => /^[0-9a-f]{32}$/.test(k));
      if (!want.length) return new Set<string>();
      const rows = (
        await run((tx) =>
          tx.query<{ key: string }>(`select key from maintenance_cases where project_id = $1 and key = any($2::text[])`, [project, want]),
        )
      ).rows;
      return new Set(rows.map((r) => r.key));
    },

    async decideMaintenanceCase(projectId, id, to) {
      const problems = decisionProblems(to);
      if (problems.length) throw new StorageError(`The decision was not recorded. ${problems.join(" ")}`);
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return false;
      // One statement each: only a case still in the status it leaves moves on.
      const r =
        to.status === "pr_opened"
          ? await run((tx) =>
              tx.query(
                `update maintenance_cases set status = 'pr_opened', pull_request = $3
                  where id = $1 and project_id = $2 and status = 'approved'`,
                [id, project, to.pullRequest],
              ),
            )
          : await run((tx) =>
              tx.query(
                `update maintenance_cases set status = $3, decided_by = $4
                  where id = $1 and project_id = $2 and status = 'code_waiting'`,
                [id, project, to.status, to.decidedBy],
              ),
            );
      return r.rowCount === 1;
    },

    /* ---------- AutonomyStore (M4-6) ---------- */

    async getClassAutonomy(projectId, agentNode, cls) {
      const project = uuid("projectId", projectId);
      const row = (
        await run((tx) =>
          tx.query<ClassLevelRow & Record<string, unknown>>(
            `select ${CLASS_LEVEL_COLUMNS} from autonomy_levels where project_id = $1 and agent_node = $2 and change_class = $3`,
            [project, agentNode, cls],
          ),
        )
      ).rows[0];
      return row ? toClassLevel(row) : null;
    },

    async listClassAutonomy(projectId, agentNode) {
      const project = uuid("projectId", projectId);
      const rows = (
        await run((tx) =>
          tx.query<ClassLevelRow & Record<string, unknown>>(
            `select ${CLASS_LEVEL_COLUMNS} from autonomy_levels
              where project_id = $1 and ($2::text is null or agent_node = $2) order by updated_at desc limit 500`,
            [project, agentNode ?? null],
          ),
        )
      ).rows;
      return rows.map(toClassLevel);
    },

    async stepClassAutonomy(projectId, agentNode, cls, event, at) {
      const project = uuid("projectId", projectId);
      // One transaction: the row is created if missing, locked, and updated, so two concurrent
      // events apply one after the other and neither is lost.
      return run(async (tx) => {
        const created = await tx.query(
          `insert into autonomy_levels (org_id, project_id, agent_node, change_class, level, updated_at)
           values ($1, $2, $3, $4, $5, $6::timestamptz) on conflict (project_id, agent_node, change_class) do nothing`,
          [tx.orgId, project, agentNode, cls, event.start, at],
        );
        const locked = (
          await tx.query<ClassLevelRow & Record<string, unknown>>(
            `select ${CLASS_LEVEL_COLUMNS} from autonomy_levels where project_id = $1 and agent_node = $2 and change_class = $3 for update`,
            [project, agentNode, cls],
          )
        ).rows[0];
        if (!locked) throw new StorageError("The autonomy row was not written.");
        // A row this event created is the class at its start: "before" is none, as in the dev store.
        const before = created.rowCount === 1 ? null : toClassLevel(locked);
        const after = applyAutonomy(before, agentNode, cls, event, at);
        await tx.query(
          `update autonomy_levels set level = $4, clean_streak = $5, pinned = $6, updated_at = $7::timestamptz, last_change = $8::jsonb,
                  moves = $9::jsonb
            where project_id = $1 and agent_node = $2 and change_class = $3`,
          [
            project,
            agentNode,
            cls,
            after.level,
            after.cleanStreak,
            after.pinned,
            at,
            after.lastChange ? JSON.stringify(after.lastChange) : null,
            JSON.stringify(after.moves ?? []),
          ],
        );
        return { before, after };
      });
    },
  };
}
