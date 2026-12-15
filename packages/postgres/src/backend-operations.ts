/**
 * Backend operations in PostgreSQL (BUILD_PLAN B1-5; migration 0027). Merged into postgresAdapter;
 * every method runs in one withTenant transaction, under row-level security. Security-critical.
 *
 * - Both tables are append-only: an operation is inserted once, and each step is one insert. The
 *   database keeps each slot (decision, start, end) to one step and refuses a step out of order;
 *   appendBackendStep checks the same first, so the usual "already decided" answer is false, not
 *   an error, and two racing inserts still meet the unique index.
 * - An insert under an allowance takes a transaction-scoped advisory lock per agent and operation,
 *   then counts the day's uses and looks for a rejected, failed or uncertain operation since the
 *   grant, so two calls at once never both take the last use.
 * - Times come from the database's clock.
 */
import {
  BACKEND_LIST_LIMIT,
  BACKEND_STEPS,
  backendStatus,
  decodeCursor,
  encodeCursor,
  stepNeeds,
  stepSlot,
  type AllowanceCheck,
  type BackendOperation,
  type BackendOperationStore,
  type BackendStatus,
  type BackendStepRecord,
  type NewBackendOperation,
} from "@enidjs/core";
import type { Tx } from "./connect";

export class BackendStorageError extends Error {
  override name = "BackendStorageError";
}

type Run = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_MS = (col: string) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const ISO_US = (col: string) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const STATUSES: readonly BackendStatus[] = ["pending", ...BACKEND_STEPS];

const STATUS_SQL = `(select case when bool_or(s.step = 'succeeded') then 'succeeded' when bool_or(s.step = 'failed') then 'failed'
  when bool_or(s.step = 'uncertain') then 'uncertain' when bool_or(s.step = 'started') then 'started'
  when bool_or(s.step = 'rejected') then 'rejected' when bool_or(s.step = 'approved') then 'approved' else 'pending' end
  from backend_operation_steps s where s.operation_id = o.id)`;
const COLUMNS = `o.id::text as id, o.project_id::text as project_id, o.connector, o.operation, o.kind, o.input, o.says, o.sealed,
  o.actor_type, o.actor_id, o.run_id, o.tainted, o.idempotency_key, o.via_allowance,
  ${ISO_MS("o.created_at")} as created_at, ${ISO_US("o.created_at")} as created_us`;

type OpRow = {
  id: string;
  project_id: string;
  connector: string;
  operation: string;
  kind: "write" | "delete";
  input: Record<string, unknown> | null;
  says: string | null;
  sealed: { ciphertext: string; keyId: string } | null;
  actor_type: NewBackendOperation["actor"]["type"];
  actor_id: string;
  run_id: string | null;
  tainted: boolean;
  idempotency_key: string | null;
  via_allowance: boolean;
  created_at: string;
  created_us: string;
};
type StepRow = {
  operation_id: string;
  step: BackendStepRecord["step"];
  by_whom: string;
  reason: string | null;
  status: number | null;
  at: string;
};

const toStep = (r: StepRow): BackendStepRecord => ({
  operationId: r.operation_id,
  step: r.step,
  by: r.by_whom,
  reason: r.reason,
  status: r.status,
  at: r.at,
});
const toOperation = (r: OpRow, steps: BackendStepRecord[]): BackendOperation => ({
  id: r.id,
  projectId: r.project_id,
  connector: r.connector,
  operation: r.operation,
  kind: r.kind,
  input: r.input,
  says: r.says,
  sealed: r.sealed ? { ciphertext: String(r.sealed.ciphertext), keyId: String(r.sealed.keyId) } : null,
  actor: { type: r.actor_type, id: r.actor_id },
  runId: r.run_id,
  tainted: r.tainted,
  idempotencyKey: r.idempotency_key,
  viaAllowance: r.via_allowance,
  createdAt: r.created_at,
  status: backendStatus(steps),
  steps,
});

function uuid(name: string, value: string): string {
  if (!UUID.test(value)) throw new BackendStorageError(`${name} must be a UUID, got "${String(value).slice(0, 40)}".`);
  return value.toLowerCase();
}

async function stepsOf(tx: Tx, ids: readonly string[]): Promise<Map<string, BackendStepRecord[]>> {
  const out = new Map<string, BackendStepRecord[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return out;
  const rows = (
    await tx.query<StepRow>(
      `select operation_id::text as operation_id, step, by_whom, reason, status, ${ISO_MS("at")} as at
         from backend_operation_steps where operation_id = any($1::uuid[]) order by id`,
      [ids],
    )
  ).rows;
  for (const r of rows) out.get(r.operation_id)?.push(toStep(r));
  return out;
}

async function allowanceUseIn(tx: Tx, project: string, agent: string, connector: string, operation: string, since: string, dayStart: string) {
  const r = (
    await tx.query<{ used: string; ended: boolean }>(
      `select
         (select count(*)::text from backend_operations o
           where o.project_id = $1 and o.actor_id = $2 and o.connector = $3 and o.operation = $4 and o.via_allowance
             and o.created_at >= greatest($5::timestamptz, $6::timestamptz)) as used,
         exists (select 1 from backend_operations o join backend_operation_steps s on s.operation_id = o.id
           where o.project_id = $1 and o.actor_id = $2 and o.connector = $3 and o.operation = $4
             and o.created_at >= $5::timestamptz and s.step in ('rejected', 'failed', 'uncertain')) as ended`,
      [project, agent, connector, operation, since, dayStart],
    )
  ).rows[0];
  return { usedToday: Number(r?.used ?? 0), ended: r?.ended === true };
}

export function backendOperationMethods(run: Run): BackendOperationStore {
  return {
    async insertBackendOperation(op, allowance?: AllowanceCheck) {
      const project = uuid("projectId", op.projectId);
      const id = uuid("id", op.id);
      if (!allowance && op.viaAllowance)
        throw new BackendStorageError("An operation an allowance approves is recorded with that allowance's check.");
      if (allowance && !op.viaAllowance) throw new BackendStorageError("An allowance check is for an operation an allowance approves.");
      return run(async (tx) => {
        if (allowance) {
          await tx.query(`select pg_advisory_xact_lock(hashtext($1 || ':' || $2 || ':' || $3 || '.' || $4))`, [
            project,
            op.actor.id,
            op.connector,
            op.operation,
          ]);
          const use = await allowanceUseIn(tx, project, op.actor.id, op.connector, op.operation, allowance.since, allowance.dayStart);
          if (use.ended || use.usedToday >= allowance.perDay) return false;
        }
        await tx.query(
          `insert into backend_operations (id, org_id, project_id, connector, operation, kind, input, says, sealed,
             actor_type, actor_id, run_id, tainted, idempotency_key, via_allowance)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [
            id,
            tx.orgId,
            project,
            op.connector,
            op.operation,
            op.kind,
            op.input === null ? null : JSON.stringify(op.input),
            op.says,
            op.sealed === null ? null : JSON.stringify(op.sealed),
            op.actor.type,
            op.actor.id,
            op.runId,
            op.tainted,
            op.idempotencyKey,
            op.viaAllowance,
          ],
        );
        return true;
      });
    },

    async appendBackendStep(projectId, step) {
      const project = uuid("projectId", projectId);
      const opId = uuid("operationId", step.operationId);
      if (!(BACKEND_STEPS as readonly string[]).includes(step.step)) throw new BackendStorageError(`"${step.step}" is not a step.`);
      return run(async (tx) => {
        const known = (await tx.query(`select 1 from backend_operations where id = $1 and project_id = $2`, [opId, project])).rows.length;
        if (!known) return false;
        const have = (
          await tx.query<{ step: BackendStepRecord["step"] }>(`select step from backend_operation_steps where operation_id = $1`, [opId])
        ).rows.map((r) => r.step);
        const need = stepNeeds(step.step);
        if (have.some((s) => stepSlot(s) === stepSlot(step.step)) || (need !== null && !have.includes(need))) return false;
        const r = await tx.query(
          `insert into backend_operation_steps (org_id, project_id, operation_id, step, by_whom, reason, status)
           values ($1, $2, $3, $4, $5, $6, $7) on conflict (operation_id, slot) do nothing`,
          [tx.orgId, project, opId, step.step, step.by.slice(0, 220), step.reason ? step.reason.slice(0, 500) : null, step.status],
        );
        return r.rowCount === 1;
      });
    },

    async getBackendOperation(projectId, id) {
      const project = uuid("projectId", projectId);
      if (!UUID.test(id)) return null;
      return run(async (tx) => {
        const row = (await tx.query<OpRow>(`select ${COLUMNS} from backend_operations o where o.id = $1 and o.project_id = $2`, [id, project]))
          .rows[0];
        if (!row) return null;
        return toOperation(row, (await stepsOf(tx, [row.id])).get(row.id) ?? []);
      });
    },

    async listBackendOperations(projectId, query = {}) {
      const project = uuid("projectId", projectId);
      if (query.status !== undefined && !STATUSES.includes(query.status))
        throw new BackendStorageError(`List backend operations by a status: ${STATUSES.join(", ")}.`);
      const limit = Number.isInteger(query.limit) && (query.limit as number) >= 1 ? Math.min(query.limit as number, BACKEND_LIST_LIMIT) : 50;
      const after = query.cursor ? decodeCursor(query.cursor) : null;
      if (query.cursor && (!after || !UUID.test(after.id)))
        throw new BackendStorageError("That cursor is not one this list returned. Start again without it.");
      return run(async (tx) => {
        const rows = (
          await tx.query<OpRow>(
            `select * from (select ${COLUMNS}, ${STATUS_SQL} as status, o.created_at as c_at, o.id as c_id
                from backend_operations o where o.project_id = $1
                  and ($2::timestamptz is null or (o.created_at, o.id) < ($2::timestamptz, $3::uuid))) x
              where ($4::text is null or x.status = $4)
              order by c_at desc, c_id desc limit $5`,
            [project, after?.createdAt ?? null, after?.id ?? null, query.status ?? null, limit + 1],
          )
        ).rows;
        const page = rows.slice(0, limit);
        const steps = await stepsOf(
          tx,
          page.map((r) => r.id),
        );
        const last = page[page.length - 1];
        return {
          items: page.map((r) => toOperation(r, steps.get(r.id) ?? [])),
          next: rows.length > limit && last ? encodeCursor(last.created_us, last.id) : null,
        };
      });
    },

    async allowanceUse(projectId, agent, connector, operation, since, dayStart) {
      const project = uuid("projectId", projectId);
      return run((tx) => allowanceUseIn(tx, project, agent, connector, operation, since, dayStart));
    },
  };
}
