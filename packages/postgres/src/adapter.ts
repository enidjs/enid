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
 * set's row (every write is a change set, AGENTS.md rule 2) and records the new version and the
 * inverse operations on it. It does not publish.
 */
import {
  applyOperations,
  GRAPH_LIMITS,
  jsonEqual,
  type AuditEvent,
  type Finding,
  type Graph,
  type GraphNode,
  type Id,
  type JsonObject,
  type NodeType,
  type StorageAdapter,
  type VersionId,
} from "@enid/core";
import { appendAudit } from "./audit";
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

export interface PostgresStorageAdapter extends StorageAdapter {
  /**
   * Creates a project's first version (an empty graph) and points staging and production at it.
   * Runs once per project; this genesis version is the base of the first change set.
   */
  bootstrap(projectId: Id): Promise<VersionId>;
}

export function postgresAdapter(storage: Storage, orgId: string): PostgresStorageAdapter {
  const run = <T>(fn: (tx: Tx) => Promise<T>) => storage.withTenant(orgId, fn);

  return {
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
        const row = (await tx.query<{ type: NodeType; data: unknown }>(`select type, data from node_revs where id = $1`, [revId])).rows[0];
        if (!row)
          throw new StorageError(
            `Version ${v} lists node "${nodeId}" as revision ${revId}, which is missing. Restore the version from backup.`,
          );
        return { type: row.type, data: row.data };
      });
    },

    async commit(projectId, base, changeSetId, ops) {
      const project = uuid("projectId", projectId);
      const baseId = uuid("base", base);
      const changeSet = uuid("changeSetId", changeSetId);
      return run(async (tx) => {
        const manifest = await manifestOf(tx, project, baseId);
        const recorded = (await tx.query(`select 1 from change_sets where id = $1 and project_id = $2`, [changeSet, project])).rows.length;
        if (!recorded)
          throw new StorageError(`Change set ${changeSet} is not in project ${project}. Record the change set before committing it.`);

        // Load only the nodes the operations name; the engine needs nothing else.
        const named = [
          ...new Set(ops.map((op) => (op as { nodeId?: unknown }).nodeId).filter((id): id is string => typeof id === "string")),
        ];
        const revIds = named.map((id) => manifest[id]).filter((id): id is string => id !== undefined);
        const before = new Map<Id, GraphNode>();
        if (revIds.length) {
          const rows = await tx.query<{ node_id: string; type: NodeType; data: JsonObject }>(
            `select node_id, type, data from node_revs where id = any($1::uuid[])`,
            [revIds],
          );
          for (const r of rows.rows) before.set(r.node_id, { type: r.type, data: r.data });
        }
        const result = applyOperations(before as Graph, ops);
        if (!result.ok) throw new CommitRefusedError(result.finding);

        const next: Manifest = { ...manifest };
        const changed: { node_id: string; type: NodeType; data: JsonObject }[] = [];
        for (const id of named) {
          const was = before.get(id);
          const now = result.graph.get(id);
          if (!now) Reflect.deleteProperty(next, id);
          else if (!was || was.type !== now.type || !jsonEqual(was.data, now.data))
            changed.push({ node_id: id, type: now.type, data: now.data });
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
            `insert into node_revs (org_id, project_id, node_id, type, data, change_set_id)
             select $1, $2, x.node_id, x.type, x.data, $3
               from jsonb_to_recordset($4::jsonb) as x(node_id text, type text, data jsonb)
             returning node_id, id::text as id`,
            [tx.orgId, project, changeSet, JSON.stringify(changed)],
          );
          for (const r of revs.rows) next[r.node_id] = r.id;
        }
        const version = (
          await tx.query<{ id: string }>(
            `insert into versions (org_id, project_id, parent_id, change_set_id, manifest) values ($1, $2, $3, $4, $5) returning id::text as id`,
            [tx.orgId, project, baseId, changeSet, JSON.stringify(next)],
          )
        ).rows[0];
        if (!version) throw new StorageError("The new version was not written.");
        await tx.query(`update change_sets set result_version_id = $1, inverse_ops = $2 where id = $3`, [
          version.id,
          JSON.stringify(result.inverse),
          changeSet,
        ]);
        return version.id;
      });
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

    async changeSetsSince(projectId, base) {
      const project = uuid("projectId", projectId);
      const baseId = uuid("base", base);
      return run(async (tx) => {
        await manifestOf(tx, project, baseId);
        // Every change set with a version committed after base, published or not. This can only
        // over-report (an extra conflict), never miss one. Callers drop their own change set id.
        const rows = await tx.query<{ id: string; touched: string[] }>(
          `select cs.id::text as id, cs.touched
             from change_sets cs
             join (select change_set_id, min(created_at) as first_at
                     from versions
                    where project_id = $1 and id <> $2 and change_set_id is not null
                      and created_at >= (select created_at from versions where id = $2)
                    group by change_set_id) v on v.change_set_id = cs.id
            order by v.first_at, cs.id`,
          [project, baseId],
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
          // Today's and this month's budgets for the scope, in UTC. All must accept, or none is charged.
          const budgets = await tx.query<{ id: string }>(
            `select id::text as id from budgets
              where project_id = $1 and scope = $2
                and ((period = 'day' and period_start = (now() at time zone 'UTC')::date)
                  or (period = 'month' and period_start = date_trunc('month', now() at time zone 'UTC')::date))
              order by period desc`, // month first, so a refusing day budget must undo the month charge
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
  };
}
