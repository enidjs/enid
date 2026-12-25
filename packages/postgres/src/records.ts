/**
 * Form records, their delivery jobs, and form drafts in PostgreSQL (BUILD_PLAN M3-3; invariant
 * I6; threats T-14, T-15). Merged into postgresAdapter; every method runs in one withTenant
 * transaction.
 *
 * - insertRecord writes the record and its outbox rows in the same transaction, once per
 *   (project, collection, idempotency key): a repeat writes neither and returns the first id.
 * - Personal fields arrive sealed (the application encrypts them); this module stores and returns
 *   ciphertext and key ids, never anything it could read.
 * - claimJobs leases due jobs with FOR UPDATE SKIP LOCKED, so concurrent workers never claim
 *   the same job, and a worker that stops mid-delivery leaves its jobs to be claimed again when
 *   the lease runs out. startJob counts an attempt as its delivery starts, in one conditional
 *   update, so only the claim that still holds the job starts it. A completion or failure counts
 *   only for the latest attempt.
 * - Drafts store their answers only sealed. Deleting closes a draft (no delete grant): its state
 *   and ciphertext are cleared and it is never read again.
 */
import type {
  BlobStore,
  DraftStore,
  FieldValue,
  FormDraft,
  JobStatus,
  NewRecord,
  OutboxJob,
  OutboxStore,
  RecordStore,
  Sealed,
  StoredBlob,
  StoredRecord,
  TaskRun,
  TaskRunStore,
} from "@enidjs/core";
import { RecordTakenError, TASK_RUN_STATUSES, checkRecordQuery } from "@enidjs/core";
import type { Tx } from "./connect";

export class RecordStorageError extends Error {
  override name = "RecordStorageError";
}

type Run = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

/**
 * Refuses a project this organization does not own. Row-level security checks the org_id of a
 * new row, and the foreign key to projects is checked without it, so a row naming another
 * organization's project would otherwise be accepted. projects is itself confined by row-level
 * security, so another tenant's project is simply not found here.
 */
async function ownProject(tx: Tx, projectId: string): Promise<void> {
  const found = (await tx.query(`select 1 from projects where id = $1`, [projectId])).rows.length;
  if (!found)
    throw new RecordStorageError(
      `Project ${projectId} was not found in this organization. Use a project this adapter's organization owns.`,
    );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9_-]{16,64}$/;
const KEY_ID = /^k_[0-9a-f]{16}$/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const KIND = /^[a-z][a-z0-9._-]{0,63}$/;
/**
 * Collection names as the core schema allows them (lowercase letters, digits, dashes), and "_",
 * which this check allowed before (it refused dashes), so a record stored under such a name still reads.
 */
const COLLECTION = /^[a-z][a-z0-9_-]{0,63}$/;
const STATUSES: readonly JobStatus[] = ["pending", "sent", "failed", "dead"];

const iso = (column: string) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const b64 = (column: string) => `translate(encode(${column}, 'base64'), E'\\n', '')`;

function project(id: string): string {
  if (!UUID.test(id)) throw new RecordStorageError(`projectId must be a UUID (the database id), got ${JSON.stringify(id)}.`);
  return id.toLowerCase();
}
function sealed(s: Sealed | null | undefined, what: string): Sealed | null {
  if (!s) return null;
  if (!B64.test(s.ciphertext) || !KEY_ID.test(s.keyId))
    throw new RecordStorageError(
      `${what} must be sealed with the records key (seal() from @enidjs/server): base64 ciphertext and a k_ key id.`,
    );
  return s;
}
function limit(n: number, max: number): number {
  if (!Number.isInteger(n) || n < 1 || n > max) throw new RecordStorageError(`limit must be a whole number from 1 to ${max}, got ${n}.`);
  return n;
}

interface RecordRow {
  id: string;
  collection: string;
  data: StoredRecord["data"];
  pii: string | null;
  pii_key_id: string | null;
  consent: StoredRecord["consent"];
  source: string | null;
  idempotency_key: string;
  created_at: string;
  owner_account_id: string | null;
  updated_at: string | null;
  archived_at: string | null;
}
const RECORD_COLUMNS = `id::text, collection, data, ${b64("pii_ciphertext")} as pii, pii_key_id, consent, source, idempotency_key,
  ${iso("created_at")} as created_at, owner_account_id::text as owner_account_id, ${iso("updated_at")} as updated_at,
  ${iso("archived_at")} as archived_at`;
const toStored = (r: RecordRow): StoredRecord => ({
  id: r.id,
  collection: r.collection,
  data: r.data,
  pii: r.pii && r.pii_key_id ? { ciphertext: r.pii, keyId: r.pii_key_id } : null,
  consent: r.consent,
  source: r.source,
  idempotencyKey: r.idempotency_key,
  createdAt: r.created_at,
  ownerAccountId: r.owner_account_id,
  updatedAt: r.updated_at,
  archivedAt: r.archived_at,
});

/** A record match's owner: absent (any), or an account id (a UUID). */
/** The owner a change or an archive must name: never absent, so no change reaches every owner's records. */
function requiredOwner(owner: unknown): string {
  if (typeof owner !== "string" || !UUID.test(owner))
    throw new RecordStorageError(
      "A change or an archive must name the owner's account id (a UUID): records are changed only by their owner.",
    );
  return owner.toLowerCase();
}
function ownerOf(owner: string | undefined): string | null {
  if (owner === undefined) return null;
  if (typeof owner !== "string" || !UUID.test(owner)) throw new RecordStorageError("owner must be an account id (a UUID).");
  return owner.toLowerCase();
}
/** The non-personal fields to store: a plain object of strings, finite numbers, and booleans. */
function fieldsOf(data: unknown): Record<string, string | number | boolean> {
  if (data === null || typeof data !== "object" || Array.isArray(data))
    throw new RecordStorageError("A record's data is an object of field values.");
  for (const [k, v] of Object.entries(data))
    if (!(typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))))
      throw new RecordStorageError(`Field "${k.slice(0, 40)}" must be a string, a finite number, or true/false.`);
  return data as Record<string, string | number | boolean>;
}

interface JobRow {
  id: string;
  project_id: string;
  record_id: string | null;
  kind: string;
  payload: Record<string, string>;
  status: JobStatus;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
}
/** The job columns, from a table alias (an update ... from needs them qualified). */
const jobColumns = (t: string) => `${t}.id::text as id, ${t}.project_id::text as project_id, ${t}.record_id::text as record_id,
  ${t}.kind, ${t}.payload, ${t}.status, ${t}.attempts, ${iso(`${t}.next_attempt_at`)} as next_attempt_at, ${t}.last_error,
  ${iso(`${t}.created_at`)} as created_at`;
const toJob = (r: JobRow): OutboxJob => ({
  id: r.id,
  projectId: r.project_id,
  recordId: r.record_id,
  kind: r.kind,
  payload: r.payload,
  status: r.status,
  attempts: r.attempts,
  nextAttemptAt: r.next_attempt_at,
  lastError: r.last_error,
  createdAt: r.created_at,
});

const leaseSeconds = (ms: number) => {
  if (!Number.isInteger(ms) || ms < 1000 || ms > 3_600_000)
    throw new RecordStorageError("leaseMs must be a whole number of milliseconds from 1000 to 3600000.");
  return ms / 1000;
};

/** What a draft keeps besides its sealed answers. Never an answer. */
type DraftState = Pick<FormDraft, "version" | "step" | "history" | "errors" | "notice" | "idempotencyKey">;

/** Base64 in chunks, so a large file does not overflow the call stack. */
const toBase64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const BLOB_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

const TASK = /^[a-z][a-z0-9._-]{0,63}$/;

type TaskRunRow = {
  id: string;
  task: string;
  slot: string;
  status: TaskRun["status"];
  started_at: string;
  finished_at: string | null;
  error: string | null;
  estimate_usd: string | null;
  cost_usd: string;
  decided_by: string | null;
};
const TASK_RUN_COLUMNS = `id::text as id, task, ${iso("slot")} as slot, status, ${iso("started_at")} as started_at,
  ${iso("finished_at")} as finished_at, error, estimate_usd::text as estimate_usd, cost_usd::text as cost_usd, decided_by`;
const taskRunOf = (r: TaskRunRow): TaskRun => ({
  id: r.id,
  task: r.task,
  slot: r.slot,
  status: r.status,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  error: r.error,
  estimateUsd: r.estimate_usd === null ? null : Number(r.estimate_usd),
  costUsd: Number(r.cost_usd),
  decidedBy: r.decided_by,
});
const wholeMinute = (d: Date) => {
  if (!(d instanceof Date) || Number.isNaN(d.getTime()) || d.getUTCSeconds() !== 0 || d.getUTCMilliseconds() !== 0)
    throw new RecordStorageError("A slot is a whole minute (UTC), as latestSlot gives it.");
  return d.toISOString();
};

/**
 * Holds these values for this transaction, and throws RecordTakenError when another live record of
 * the collection has them all. Two transactions for the same values take turns on the lock, and the
 * second one's query, a new statement, sees what the first committed (read committed).
 */
async function holdValues(
  tx: Tx,
  p: string,
  collection: string,
  values: Record<string, FieldValue> | null | undefined,
  self: { id?: string; key?: string },
): Promise<void> {
  if (!values) return;
  const held = JSON.stringify(Object.fromEntries(Object.entries(fieldsOf(values)).sort(([a], [b]) => (a < b ? -1 : 1))));
  await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`enid.records:${p}:${collection}:${held}`]);
  const other = await tx.query(
    `select 1 from records where project_id = $1 and collection = $2 and archived_at is null and data @> $3::jsonb
        and ($4::uuid is null or id <> $4::uuid) and ($5::text is null or idempotency_key <> $5) limit 1`,
    [p, collection, held, self.id ?? null, self.key ?? null],
  );
  if (other.rows.length) throw new RecordTakenError();
}

export function recordMethods(run: Run): RecordStore & OutboxStore & DraftStore & BlobStore & TaskRunStore {
  return {
    /* ---------- RecordStore ---------- */

    async insertRecord(r: NewRecord) {
      const p = project(r.projectId);
      if (!COLLECTION.test(r.collection)) throw new RecordStorageError(`Collection name ${JSON.stringify(r.collection)} is not valid.`);
      if (!KEY.test(r.idempotencyKey))
        throw new RecordStorageError("idempotencyKey must be 16 to 64 characters of A-Z, a-z, 0-9, _ and -.");
      if (r.jobs.length > 16) throw new RecordStorageError("A record has at most 16 delivery jobs.");
      for (const j of r.jobs)
        if (!KIND.test(j.kind))
          throw new RecordStorageError(`Job kind ${JSON.stringify(j.kind)} is not valid: use lowercase letters, digits, ".", "_" and "-".`);
      const pii = sealed(r.pii, "Personal fields");
      const owner = r.ownerAccountId == null ? null : ownerOf(r.ownerAccountId);
      return run(async (tx) => {
        await ownProject(tx, p);
        await holdValues(tx, p, r.collection, r.oneFor, { key: r.idempotencyKey });
        const row = (
          await tx.query<{ id: string }>(
            `insert into records (org_id, project_id, collection, data, pii_ciphertext, pii_key_id, consent, source, idempotency_key, delete_after,
                                  owner_account_id)
             values ($1, $2, $3, $4::jsonb, decode($5, 'base64'), $6, $7::jsonb, $8, $9, $10, $11::uuid)
             on conflict (project_id, collection, idempotency_key) do nothing
             returning id::text as id`,
            [
              tx.orgId,
              p,
              r.collection,
              JSON.stringify(r.data),
              pii?.ciphertext ?? null,
              pii?.keyId ?? null,
              r.consent ? JSON.stringify(r.consent) : null,
              r.source,
              r.idempotencyKey,
              r.deleteAfter,
              owner,
            ],
          )
        ).rows[0];
        if (!row) {
          // A repeat is the same record only for the same owner: another visitor's key finds nothing of theirs.
          const same = (
            await tx.query<{ id: string }>(
              `select id::text as id from records where project_id = $1 and collection = $2 and idempotency_key = $3
                  and owner_account_id is not distinct from $4::uuid`,
              [p, r.collection, r.idempotencyKey, owner],
            )
          ).rows[0];
          if (!same) throw new RecordStorageError("The record was neither stored nor found. Send it again.");
          return { id: same.id, created: false };
        }
        if (r.jobs.length) {
          await tx.query(
            `insert into outbox (org_id, project_id, record_id, kind, payload)
             select $1, $2, $3::uuid, t.j->>'kind', t.j->'payload'
               from jsonb_array_elements($4::jsonb) with ordinality as t(j, n) order by t.n`,
            [tx.orgId, p, row.id, JSON.stringify(r.jobs)],
          );
        }
        return { id: row.id, created: true };
      });
    },

    async listRecords(projectId, query) {
      const p = project(projectId);
      const n = limit(query.limit, 500);
      if (!COLLECTION.test(query.collection))
        throw new RecordStorageError(`Collection name ${JSON.stringify(query.collection)} is not valid.`);
      try {
        checkRecordQuery({ ...query, collection: query.collection.replace(/_/g, "-") });
      } catch (e) {
        throw new RecordStorageError(e instanceof Error ? e.message : String(e));
      }
      const owner = ownerOf(query.owner);
      const cursor = query.cursor ?? null;
      if (cursor !== null && !UUID.test(cursor)) return [];
      const rows = await run(
        async (tx) =>
          (
            await tx.query<RecordRow & Record<string, unknown>>(
              `select ${RECORD_COLUMNS} from records r
                where r.project_id = $1 and r.collection = $2
                  and ($4::uuid is null or r.owner_account_id = $4::uuid)
                  and ($5::boolean or r.archived_at is null)
                  and r.data @> $6::jsonb
                  and ($7::uuid is null or (r.created_at, r.id) < (select c.created_at, c.id from records c
                       where c.id = $7::uuid and c.project_id = $1 and c.collection = $2
                         and ($4::uuid is null or c.owner_account_id = $4::uuid)))
                order by r.created_at desc, r.id desc limit $3`,
              [p, query.collection, n, owner, query.includeArchived === true, JSON.stringify(query.where ?? {}), cursor],
            )
          ).rows,
      );
      return rows.map(toStored);
    },

    async updateRecord(projectId, id, match, change) {
      const p = project(projectId);
      if (!UUID.test(id)) return null;
      if (!COLLECTION.test(match.collection))
        throw new RecordStorageError(`Collection name ${JSON.stringify(match.collection)} is not valid.`);
      const owner = requiredOwner(match.owner);
      const data = fieldsOf(change.data);
      const pii = sealed(change.pii, "Personal fields");
      const row = await run(async (tx) => {
        const updated = (
          await tx.query<RecordRow & Record<string, unknown>>(
            `update records set data = $5::jsonb, pii_ciphertext = decode($6, 'base64'), pii_key_id = $7, updated_at = greatest(now(), created_at)
                where id = $1 and project_id = $2 and collection = $3 and archived_at is null
                  and owner_account_id = $4::uuid
                  and ($8::jsonb is null or (data = $8::jsonb and pii_ciphertext is not distinct from decode($9, 'base64')))
               returning ${RECORD_COLUMNS}`,
            [
              id,
              p,
              match.collection,
              owner,
              JSON.stringify(data),
              pii?.ciphertext ?? null,
              pii?.keyId ?? null,
              change.was ? JSON.stringify(change.was.data) : null,
              change.was?.pii?.ciphertext ?? null,
            ],
          )
        ).rows[0];
        // After the update, so values worked out from an old read are never judged; a refusal undoes it.
        if (updated) await holdValues(tx, p, match.collection, change.oneFor, { id });
        return updated;
      });
      return row ? toStored(row) : null;
    },

    async archiveRecord(projectId, id, match) {
      const p = project(projectId);
      if (!UUID.test(id)) return false;
      if (!COLLECTION.test(match.collection))
        throw new RecordStorageError(`Collection name ${JSON.stringify(match.collection)} is not valid.`);
      const owner = requiredOwner(match.owner);
      const n = await run(
        async (tx) =>
          (
            await tx.query(
              `update records set archived_at = greatest(now(), created_at)
                where id = $1 and project_id = $2 and collection = $3 and archived_at is null
                  and owner_account_id = $4::uuid
               returning id`,
              [id, p, match.collection, owner],
            )
          ).rows.length,
      );
      return n === 1;
    },

    async getRecord(projectId, id) {
      const p = project(projectId);
      if (!UUID.test(id)) return null;
      const row = await run(
        async (tx) =>
          (
            await tx.query<RecordRow & Record<string, unknown>>(`select ${RECORD_COLUMNS} from records where id = $1 and project_id = $2`, [
              id,
              p,
            ])
          ).rows[0],
      );
      return row ? toStored(row) : null;
    },

    /* ---------- OutboxStore ---------- */

    async claimJobs(projectId, query) {
      const p = project(projectId);
      const n = limit(query.limit, 100);
      const lease = leaseSeconds(query.leaseMs);
      const counted = query.count === false ? 0 : 1;
      const rows = await run(
        async (tx) =>
          (
            await tx.query<JobRow & Record<string, unknown>>(
              `with due as (
                 select id from outbox
                  where project_id = $1 and status in ('pending', 'failed') and next_attempt_at <= now()
                  order by (attempts > 0), created_at, id
                  limit $2
                  for update skip locked
               )
               update outbox o set attempts = o.attempts + $4::int, next_attempt_at = now() + make_interval(secs => $3::double precision)
                 from due where o.id = due.id
               returning ${jobColumns("o")}`,
              [p, n, lease, counted],
            )
          ).rows,
      );
      // An update returns its rows in no set order: put them back in the order they were claimed.
      const retry = (j: OutboxJob) => Number(j.attempts > counted);
      return rows.map(toJob).sort((a, b) => retry(a) - retry(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    },

    async startJob(projectId, claimed, leaseMs) {
      const p = project(projectId);
      const lease = leaseSeconds(leaseMs);
      if (!UUID.test(claimed.id)) return null;
      // Every claim and every start moves next_attempt_at, so it tells this claim from a later one.
      const row = await run(
        async (tx) =>
          (
            await tx.query<JobRow & Record<string, unknown>>(
              `update outbox o set attempts = o.attempts + 1, next_attempt_at = now() + make_interval(secs => $5::double precision)
                where o.id = $1 and o.project_id = $2 and o.attempts = $3 and ${iso("o.next_attempt_at")} = $4
                  and o.status in ('pending', 'failed')
               returning ${jobColumns("o")}`,
              [claimed.id, p, claimed.attempts, claimed.nextAttemptAt, lease],
            )
          ).rows[0],
      );
      return row ? toJob(row) : null;
    },

    async completeJob(projectId, id, attempt) {
      const p = project(projectId);
      if (!UUID.test(id)) return false;
      const n = await run(
        async (tx) =>
          (
            await tx.query(
              `update outbox set status = 'sent', last_error = null
                where id = $1 and project_id = $2 and attempts = $3 and status in ('pending', 'failed') returning id`,
              [id, p, attempt],
            )
          ).rows.length,
      );
      return n === 1;
    },

    async failJob(projectId, id, attempt, outcome) {
      const p = project(projectId);
      if (!UUID.test(id)) return false;
      const n = await run(
        async (tx) =>
          (
            await tx.query(
              `update outbox set status = case when $4::boolean then 'dead' else 'failed' end, next_attempt_at = $5, last_error = left($6, 2000)
                where id = $1 and project_id = $2 and attempts = $3 and status in ('pending', 'failed') returning id`,
              [id, p, attempt, outcome.dead, outcome.nextAttemptAt.toISOString(), outcome.error],
            )
          ).rows.length,
      );
      return n === 1;
    },

    async enqueue(projectId, kind, payload) {
      const p = project(projectId);
      if (!/^[a-z][a-z0-9._-]{0,63}$/.test(kind)) throw new RecordStorageError(`Job kind "${kind.slice(0, 64)}" is not a valid kind.`);
      const body = JSON.stringify(payload);
      if (body.length > 65_536) throw new RecordStorageError("A job's payload is at most 64 KB.");
      const row = await run(
        async (tx) =>
          (
            await tx.query<{ id: string }>(
              `insert into outbox (org_id, project_id, record_id, kind, payload) values ($1, $2, null, $3, $4) returning id::text as id`,
              [tx.orgId, p, kind, body],
            )
          ).rows[0],
      );
      if (!row) throw new RecordStorageError("The job was not written.");
      return row.id;
    },

    async listJobs(projectId, query) {
      const p = project(projectId);
      if (query.status !== undefined && !STATUSES.includes(query.status))
        throw new RecordStorageError(`status must be one of ${STATUSES.join(", ")}.`);
      const n = limit(query.limit, 500);
      const rows = await run(
        async (tx) =>
          (
            await tx.query<JobRow & Record<string, unknown>>(
              `select ${jobColumns("o")} from outbox o where o.project_id = $1 and ($2::text is null or o.status = $2)
                  and ($4::text is null or o.kind = $4)
                order by o.created_at desc, o.id desc limit $3`,
              [p, query.status ?? null, n, query.kind ?? null],
            )
          ).rows,
      );
      return rows.map(toJob);
    },

    async retryJob(projectId, id) {
      const p = project(projectId);
      if (!UUID.test(id)) return false;
      const n = await run(
        async (tx) =>
          (
            await tx.query(
              `update outbox set status = 'pending', attempts = 0, next_attempt_at = now()
                where id = $1 and project_id = $2 and status = 'dead' returning id`,
              [id, p],
            )
          ).rows.length,
      );
      return n === 1;
    },

    /* ---------- DraftStore ---------- */

    async getDraft(projectId, id) {
      const p = project(projectId);
      if (!KEY.test(id)) return null;
      const row = await run(
        async (tx) =>
          (
            await tx.query<{
              form_id: string;
              state: DraftState;
              sealed: string | null;
              sealed_key_id: string | null;
              created_at: string;
              expires_at: string;
            }>(
              `select form_id, state, ${b64("sealed")} as sealed, sealed_key_id, ${iso("created_at")} as created_at, ${iso("expires_at")} as expires_at
                 from form_drafts where project_id = $1 and id = $2 and closed_at is null`,
              [p, id],
            )
          ).rows[0],
      );
      if (!row) return null;
      const s = row.state;
      const draft: FormDraft = {
        id,
        projectId,
        formId: row.form_id,
        version: s.version,
        step: s.step,
        history: s.history,
        answers: {},
        errors: s.errors,
        notice: s.notice,
        idempotencyKey: s.idempotencyKey,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      };
      if (row.sealed && row.sealed_key_id) draft.sealed = { ciphertext: row.sealed, keyId: row.sealed_key_id };
      return draft;
    },

    async putDraft(draft) {
      const p = project(draft.projectId);
      if (!KEY.test(draft.id)) throw new RecordStorageError("A draft id is 16 to 64 characters of A-Z, a-z, 0-9, _ and -.");
      if (Object.keys(draft.answers).length)
        throw new RecordStorageError(
          "Draft answers must be sealed before they are stored: wrap this draft store in sealedDrafts(store, keys) from @enidjs/server.",
        );
      const seal = sealed(draft.sealed, "Draft answers");
      const state: DraftState = {
        version: draft.version,
        step: draft.step,
        history: draft.history,
        errors: draft.errors,
        notice: draft.notice,
        idempotencyKey: draft.idempotencyKey,
      };
      await run(async (tx) => {
        await ownProject(tx, p);
        return tx.query(
          `insert into form_drafts (org_id, project_id, id, form_id, state, sealed, sealed_key_id, created_at, expires_at)
           values ($1, $2, $3, $4, $5::jsonb, decode($6, 'base64'), $7, $8, $9)
           on conflict (project_id, id) do update
             set form_id = excluded.form_id, state = excluded.state, sealed = excluded.sealed,
                 sealed_key_id = excluded.sealed_key_id, expires_at = excluded.expires_at, updated_at = now()
             where form_drafts.closed_at is null`,
          [
            tx.orgId,
            p,
            draft.id,
            draft.formId,
            JSON.stringify(state),
            seal?.ciphertext ?? null,
            seal?.keyId ?? null,
            draft.createdAt,
            draft.expiresAt,
          ],
        );
      });
    },

    async deleteDraft(projectId, id) {
      const p = project(projectId);
      if (!KEY.test(id)) return;
      await run(async (tx) =>
        tx.query(
          `update form_drafts set state = '{}'::jsonb, sealed = null, sealed_key_id = null, closed_at = now(), updated_at = now()
            where project_id = $1 and id = $2 and closed_at is null`,
          [p, id],
        ),
      );
    },

    /* ---------- BlobStore (M3-6) ---------- */

    async putBlob(projectId, blob) {
      const p = project(projectId);
      if (!/^[0-9a-f]{64}$/.test(blob.sha256))
        throw new RecordStorageError("A blob is stored by the SHA-256 of its bytes: 64 lowercase hex characters.");
      if (!BLOB_TYPES.has(blob.type))
        throw new RecordStorageError("Only re-encoded raster images are stored: image/jpeg, image/png, image/webp, or image/avif.");
      return run(async (tx) => {
        await ownProject(tx, p);
        const r = await tx.query(
          `insert into blobs (org_id, project_id, sha256, content_type, bytes, width, height)
           values ($1, $2, $3, $4, decode($5, 'base64'), $6, $7)
           on conflict (project_id, sha256) do nothing returning sha256`,
          [tx.orgId, p, blob.sha256, blob.type, toBase64(blob.bytes), blob.width, blob.height],
        );
        return { created: r.rows.length === 1 };
      });
    },

    async getBlob(projectId, sha256) {
      const p = project(projectId);
      if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
      const row = await run(
        async (tx) =>
          (
            await tx.query<{ content_type: StoredBlob["type"]; bytes: string; width: number; height: number }>(
              `select content_type, ${b64("bytes")} as bytes, width, height from blobs where project_id = $1 and sha256 = $2`,
              [p, sha256],
            )
          ).rows[0],
      );
      if (!row) return null;
      return {
        sha256,
        type: row.content_type,
        width: row.width,
        height: row.height,
        bytes: Uint8Array.from(atob(row.bytes), (c) => c.charCodeAt(0)),
      };
    },

    /* ---------- TaskRunStore (M3-8; M3-10 approvals and costs, migration 0008) ---------- */

    async claimTaskSlot(projectId, task, slot, claim = {}) {
      const p = project(projectId);
      if (!TASK.test(task)) throw new RecordStorageError(`Task name "${task}" is not valid.`);
      if (claim.id !== undefined && !UUID.test(claim.id)) throw new RecordStorageError("A task run id is a UUID.");
      if (claim.estimateUsd !== undefined && !(Number.isFinite(claim.estimateUsd) && claim.estimateUsd >= 0))
        throw new RecordStorageError("estimateUsd is a non-negative number of dollars.");
      const at = wholeMinute(slot);
      return run(async (tx) => {
        await ownProject(tx, p);
        const r = await tx.query(
          `insert into task_runs (org_id, project_id, task, slot, id, status, estimate_usd)
           values ($1, $2, $3, $4, coalesce($5::uuid, gen_random_uuid()), $6, $7)
           on conflict (project_id, task, slot) do nothing returning task`,
          [tx.orgId, p, task, at, claim.id ?? null, claim.waitForApproval ? "waiting_approval" : "running", claim.estimateUsd ?? null],
        );
        return r.rows.length === 1;
      });
    },

    async finishTaskRun(projectId, task, slot, outcome) {
      const p = project(projectId);
      if (!TASK.test(task)) return;
      const at = wholeMinute(slot);
      const o = outcome as { ok: boolean; error?: string; costUsd?: number; budgetStopped?: boolean };
      const status = o.ok ? "succeeded" : o.budgetStopped ? "budget_stopped" : "failed";
      const cost = Number.isFinite(o.costUsd) && (o.costUsd as number) >= 0 ? (o.costUsd as number) : 0;
      await run(async (tx) =>
        tx.query(
          `update task_runs set status = $4, finished_at = now(), error = $5, cost_usd = greatest(cost_usd, $6)
            where project_id = $1 and task = $2 and slot = $3 and status = 'running'`,
          [p, task, at, status, o.ok ? null : (o.error ?? "failed").slice(0, 2000), cost],
        ),
      );
    },

    async listTaskRuns(projectId, limit, status) {
      const p = project(projectId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RecordStorageError("limit must be a whole number from 1 to 500.");
      if (status !== undefined && !(TASK_RUN_STATUSES as readonly string[]).includes(status))
        throw new RecordStorageError(`status is one of ${TASK_RUN_STATUSES.join(", ")}.`);
      const rows = await run(
        async (tx) =>
          (
            await tx.query<TaskRunRow>(
              `select ${TASK_RUN_COLUMNS} from task_runs where project_id = $1 and ($3::text is null or status = $3)
                order by started_at desc, task limit $2`,
              [p, limit, status ?? null],
            )
          ).rows,
      );
      return rows.map(taskRunOf);
    },

    async decideTaskRun(projectId, runId, decision, userId) {
      const p = project(projectId);
      if (!UUID.test(runId)) return false;
      if (decision !== "approved" && decision !== "cancelled") throw new RecordStorageError("A decision is approved or cancelled.");
      return run(async (tx) => {
        const r = await tx.query(
          `update task_runs set status = $3, decided_by = $4, decided_at = now(),
                  finished_at = case when $3 = 'cancelled' then now() else finished_at end
            where project_id = $1 and id = $2 and status = 'waiting_approval' returning id`,
          [p, runId, decision, `user:${userId}`.slice(0, 200)],
        );
        return r.rows.length === 1;
      });
    },

    async startApprovedRuns(projectId, task) {
      const p = project(projectId);
      if (!TASK.test(task)) return [];
      const rows = await run(
        async (tx) =>
          (
            await tx.query<TaskRunRow>(
              `update task_runs set status = 'running' where project_id = $1 and task = $2 and status = 'approved'
               returning ${TASK_RUN_COLUMNS}`,
              [p, task],
            )
          ).rows,
      );
      return rows.map(taskRunOf);
    },
  };
}
