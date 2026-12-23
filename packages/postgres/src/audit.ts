/**
 * Audit writer and chain verifier (BUILD_PLAN M0-9, threat T-19, acceptance A0.5).
 *
 * appendAudit(tx, event) writes one entry inside withTenant. The organization comes from the
 * transaction, never from the event. The database sets the time, the entry's position in its
 * organization's chain, and the hash (trigger enid.audit_chain, migrations 0001 and 0002).
 *
 * verifyAudit(tx) recomputes every chain it can see, in TypeScript, independently of the
 * database trigger. Within each organization, positions must run 1, 2, 3, ... with no gaps,
 * each prev_hash must be the previous entry's hash, and each hash must match its fields. A
 * changed field, a forged or deleted entry, or an edited link is reported. Removing or
 * rewriting the newest entries can only be detected against an anchor (a head recorded
 * earlier), so pass anchors when you have them.
 *
 * Hash versions (keep in step with the migrations):
 *   1  0001_core.sql: fields joined with "|". Entries written before 0002.
 *   2  0002_audit_chain.sql: also covers chain_pos and at; each field is "<byte length>:<text>"
 *      or "-" for null, so text cannot move between fields unnoticed.
 *   3  0017_audit_call_key.sql: also covers call_key, the idempotency key of the call recorded.
 *      Only a version 3 entry may hold one (a constraint, and the verifier reports any other).
 */
import { createHash } from "node:crypto";
import { AuditEvent } from "@enidjs/core";
import type { Row } from "./connect";

/** The part of a withTenant transaction the audit functions need. */
export interface AuditTx {
  readonly orgId?: string;
  query<R extends Row = Row>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[] }>;
}

export class AuditEventError extends Error {
  override name = "AuditEventError";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Inputs are stored as hashes only (SECURITY-MODEL: logs and audit). */
const INPUT_HASH = /^(sha256:)?[0-9a-f]{64}$/;

function uuidOrNull(field: string, value: string | undefined): string | null {
  if (value === undefined) return null;
  if (!UUID.test(value))
    throw new AuditEventError(`appendAudit: ${field} must be a UUID (the database column is uuid), got ${JSON.stringify(value)}.`);
  return value;
}

/**
 * Appends one audit entry for the transaction's organization and returns where it landed.
 * event.at is not stored: the database clock is authoritative, so a caller cannot backdate an entry.
 */
export async function appendAudit(
  tx: AuditTx & { readonly orgId: string },
  input: unknown,
): Promise<{ seq: string; position: string; hash: string }> {
  const parsed = AuditEvent.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(event)"}: ${i.message}`).join("; ");
    throw new AuditEventError(
      `appendAudit: the event does not match the AuditEvent contract (${issues}). Fix the event; unknown keys are rejected.`,
    );
  }
  const e = parsed.data;
  if (e.inputHash !== undefined && !INPUT_HASH.test(e.inputHash)) {
    throw new AuditEventError(
      "appendAudit: inputHash must be a hex SHA-256 digest. Hash the input first; raw input never goes in the audit log.",
    );
  }
  const runId = e.runId ?? e.actor.runId;
  const rows = (
    await tx.query<{ seq: string; position: string; hash: string }>(
      `insert into audit_log (org_id, project_id, actor_type, actor_id, action, target, decision, reason,
                              change_set_id, version_id, run_id, input_hash, cost_usd, call_key)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       returning seq::text as seq, chain_pos::text as position, hash`,
      [
        tx.orgId,
        uuidOrNull("projectId", e.projectId),
        e.actor.type,
        e.actor.id,
        e.action,
        e.target ?? null,
        e.decision,
        e.reason ?? null,
        uuidOrNull("changeSetId", e.changeSetId),
        uuidOrNull("versionId", e.versionId),
        uuidOrNull("runId", runId),
        e.inputHash ?? null,
        e.costUsd ?? null,
        e.callKey ?? null,
      ],
    )
  ).rows;
  const row = rows[0];
  if (!row) throw new Error("appendAudit: the insert returned no row.");
  return row;
}

/** An audit_log row with every hashed field as the text PostgreSQL hashes (see AUDIT_COLUMNS). */
export interface AuditRow {
  seq: string;
  org_id: string;
  chain_pos: string;
  hash_version: number;
  /** UTC, microseconds: YYYY-MM-DDTHH:MM:SS.ffffffZ */
  at: string;
  project_id: string | null;
  actor_type: string;
  actor_id: string;
  action: string;
  target: string | null;
  decision: string;
  reason: string | null;
  change_set_id: string | null;
  version_id: string | null;
  run_id: string | null;
  input_hash: string | null;
  cost_usd: string | null;
  /** Hash version 3 on. */
  call_key: string | null;
  /** Hash version 4 on: the person a connected agent acted for, "user:<id>". */
  acting_for: string | null;
  prev_hash: string | null;
  hash: string | null;
}

/** Select list that renders an audit_log row as AuditRow. */
export const AUDIT_COLUMNS = `audit_log.seq::text as seq, audit_log.org_id::text as org_id, audit_log.chain_pos::text as chain_pos,
  audit_log.hash_version::int as hash_version,
  to_char(audit_log.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
  audit_log.project_id::text as project_id, audit_log.actor_type, audit_log.actor_id, audit_log.action, audit_log.target,
  audit_log.decision, audit_log.reason, audit_log.change_set_id::text as change_set_id,
  audit_log.version_id::text as version_id, audit_log.run_id::text as run_id, audit_log.input_hash,
  audit_log.cost_usd::text as cost_usd, audit_log.call_key, audit_log.acting_for, audit_log.prev_hash, audit_log.hash`;

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const utf8Length = (s: string) => new TextEncoder().encode(s).length;
/** enid.audit_field() in 0002_audit_chain.sql. */
const field = (v: string | null) => (v === null ? "-" : `${utf8Length(v)}:${v}`);

/** Version 1, enid.audit_chain() in 0001_core.sql. */
export function auditHashV1(prev: string | null, r: AuditRow): string {
  return sha256(
    [
      prev ?? "",
      r.org_id,
      r.project_id ?? "",
      r.actor_type,
      r.actor_id,
      r.action,
      r.target ?? "",
      r.decision,
      r.reason ?? "",
      r.change_set_id ?? "",
      r.version_id ?? "",
      r.run_id ?? "",
      r.input_hash ?? "",
      r.cost_usd ?? "",
    ].join("|"),
  );
}

/** The fields versions 2, 3 and 4 share, in order. */
const v2Fields = (prev: string | null, r: AuditRow) => [
  field(prev),
  field(r.org_id),
  field(r.chain_pos),
  field(r.at),
  field(r.project_id),
  field(r.actor_type),
  field(r.actor_id),
  field(r.action),
  field(r.target),
  field(r.decision),
  field(r.reason),
  field(r.change_set_id),
  field(r.version_id),
  field(r.run_id),
  field(r.input_hash),
  field(r.cost_usd),
];

/** Version 3, enid.audit_chain() in 0017_audit_call_key.sql. */
export function auditHashV3(prev: string | null, r: AuditRow): string {
  return sha256(["enid.audit.v3", ...v2Fields(prev, r), field(r.call_key)].join("|"));
}

/** Version 4, enid.audit_chain() in 0029_agent_connections.sql. */
export function auditHashV4(prev: string | null, r: AuditRow): string {
  return sha256(["enid.audit.v4", ...v2Fields(prev, r), field(r.call_key), field(r.acting_for)].join("|"));
}

/** Version 2, enid.audit_chain() in 0002_audit_chain.sql. */
export function auditHashV2(prev: string | null, r: AuditRow): string {
  return sha256(
    [
      "enid.audit.v2",
      field(prev),
      field(r.org_id),
      field(r.chain_pos),
      field(r.at),
      field(r.project_id),
      field(r.actor_type),
      field(r.actor_id),
      field(r.action),
      field(r.target),
      field(r.decision),
      field(r.reason),
      field(r.change_set_id),
      field(r.version_id),
      field(r.run_id),
      field(r.input_hash),
      field(r.cost_usd),
    ].join("|"),
  );
}

/** The hash an entry should have, given the hash of the entry before it. Null for an unknown version. */
export function auditHash(prev: string | null, r: AuditRow): string | null {
  if (r.hash_version === 1) return auditHashV1(prev, r);
  if (r.hash_version === 2) return auditHashV2(prev, r);
  if (r.hash_version === 3) return auditHashV3(prev, r);
  if (r.hash_version === 4) return auditHashV4(prev, r);
  return null;
}

export interface AuditAnchor {
  readonly orgId: string;
  readonly position: string;
  readonly hash: string;
}

export interface AuditProblem {
  readonly orgId: string;
  /** Position in the organization's chain, and the row's seq, to find it. */
  readonly position: string;
  readonly seq: string;
  readonly problem: string;
}

export interface AuditChain {
  readonly entries: number;
  readonly headPosition: string;
  readonly headSeq: string;
  readonly headHash: string;
}

export interface AuditReport {
  readonly ok: boolean;
  readonly entries: number;
  /** The newest entry of each chain. Record these as anchors to detect later truncation. */
  readonly chains: Readonly<Record<string, AuditChain>>;
  readonly problems: readonly AuditProblem[];
}

const ROWS_SQL = `select ${AUDIT_COLUMNS}
  from audit_log
 where (audit_log.org_id, audit_log.chain_pos) > ($1::uuid, $2::bigint)
 order by audit_log.org_id, audit_log.chain_pos
 limit $3`;
const BATCH = 1000;
const NO_ORG = "00000000-0000-0000-0000-000000000000";

/** Verifies every chain visible to the transaction (inside withTenant: that tenant's). */
export async function verifyAudit(tx: AuditTx, anchors: readonly AuditAnchor[] = []): Promise<AuditReport> {
  const chains: Record<string, AuditChain> = {};
  const problems: AuditProblem[] = [];
  const pending = new Map(anchors.map((a) => [`${a.orgId}:${a.position}`, a]));
  let cursor: [string, string] = [NO_ORG, "0"];
  let entries = 0;

  for (;;) {
    const rows = (await tx.query<AuditRow & Row>(ROWS_SQL, [...cursor, BATCH])).rows;
    for (const r of rows) {
      entries++;
      const report = (problem: string) => problems.push({ orgId: r.org_id, position: r.chain_pos, seq: r.seq, problem });
      const tail = chains[r.org_id];
      const expected = tail ? BigInt(tail.headPosition) + 1n : 1n;

      if (BigInt(r.chain_pos) !== expected) {
        const missing = BigInt(r.chain_pos) - expected;
        report(`follows position ${expected - 1n}: ${missing === 1n ? "1 entry" : `${missing} entries`} before it were removed`);
      }
      if (r.prev_hash !== (tail?.headHash ?? null)) {
        report(
          tail
            ? `prev_hash does not match the hash of position ${tail.headPosition}: the link was changed`
            : "is the first entry but has a prev_hash",
        );
      }
      const recomputed = auditHash(r.prev_hash, r);
      // Versions 1 and 2 do not hash call_key: one on such an entry was attached afterwards, unseen.
      if (r.call_key !== null && r.hash_version < 3)
        report(`has a call_key, but hash version ${r.hash_version} does not cover it: it was attached after the entry was written`);
      // Nor do versions 1 to 3 hash acting_for.
      if (r.acting_for !== null && r.hash_version < 4)
        report(`has an acting_for, but hash version ${r.hash_version} does not cover it: it was attached after the entry was written`);
      if (recomputed === null) report(`has unknown hash_version ${r.hash_version}: update packages/postgres/src/audit.ts`);
      else if (r.hash !== recomputed) report("hash does not match its fields: the entry was changed after it was written");

      const key = `${r.org_id}:${r.chain_pos}`;
      const anchor = pending.get(key);
      if (anchor) {
        pending.delete(key);
        if (anchor.hash !== r.hash) report(`differs from its anchor (anchored hash ${anchor.hash.slice(0, 12)}): history was rewritten`);
      }
      chains[r.org_id] = { entries: (tail?.entries ?? 0) + 1, headPosition: r.chain_pos, headSeq: r.seq, headHash: r.hash ?? "" };
    }
    const last = rows.at(-1);
    if (!last || rows.length < BATCH) break;
    cursor = [last.org_id, last.chain_pos];
  }

  for (const a of pending.values()) {
    problems.push({
      orgId: a.orgId,
      position: a.position,
      seq: "-",
      problem: "anchored entry is missing: the log was truncated or rewritten",
    });
  }
  return { ok: problems.length === 0, entries, chains, problems };
}
