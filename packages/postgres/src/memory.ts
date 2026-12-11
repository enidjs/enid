/**
 * Agent memory in PostgreSQL (M4-15; migration 0025). Merged into postgresAdapter; every method runs
 * in one withTenant transaction, under row-level security.
 *
 * - remember is add, update, or ignore (packages/core/src/memory.ts), serialized per install with a
 *   transaction-scoped advisory lock, so two runs of one install never both add the same fact.
 * - A tainted entry never updates a clean one in place, and a clean one never updates a tainted
 *   one in place: the old entry is closed and the new one added, so the taint mark of each entry
 *   stays exactly what wrote it (the database refuses to clear a mark, too).
 * - Forgetting wipes the data and the note and closes the entry (no delete grant).
 * - Search is full text ('simple'), plainto_tsquery over the generated search column.
 */
import {
  MEMORY_LIMITS,
  memoryProblems,
  parseMemoryData,
  type MemoryEntry,
  type MemoryKind,
  type MemorySource,
  type MemoryStore,
  type MemoryWrite,
  type NewMemory,
} from "@enidjs/core";
import type { Tx } from "./connect";

export class MemoryStorageError extends Error {
  override name = "MemoryStorageError";
}

type Run = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NODE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const ISO = (col: string) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const COLUMNS = `id::text as id, project_id::text as project_id, agent_node, kind, data, note, tainted, source, run_id::text as run_id,
  ${ISO("valid_from")} as valid_from, case when valid_to is null then null else ${ISO("valid_to")} end as valid_to, ${ISO("updated_at")} as updated_at`;

type Row = {
  id: string;
  project_id: string;
  agent_node: string;
  kind: MemoryKind;
  data: unknown;
  note: string | null;
  tainted: boolean;
  source: MemorySource;
  run_id: string | null;
  valid_from: string;
  valid_to: string | null;
  updated_at: string;
};

const toEntry = (r: Row): MemoryEntry | null => {
  let data;
  try {
    data = parseMemoryData(r.kind, r.data);
  } catch {
    return null; // never hand out an entry that does not parse
  }
  return {
    id: r.id,
    projectId: r.project_id,
    agentNode: r.agent_node,
    kind: r.kind,
    data,
    note: r.note,
    tainted: r.tainted,
    source: r.source,
    runId: r.run_id,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    updatedAt: r.updated_at,
  };
};
const entries = (rows: Row[]) => rows.map(toEntry).filter((e): e is MemoryEntry => e !== null);

function projectOf(projectId: string): string {
  if (!UUID.test(projectId)) throw new MemoryStorageError(`projectId must be a UUID, got "${projectId.slice(0, 40)}".`);
  return projectId;
}
function nodeOf(agentNode: string): string {
  if (!NODE.test(agentNode)) throw new MemoryStorageError(`"${agentNode.slice(0, 80)}" is not an agent node id.`);
  return agentNode;
}
const limitOf = (n: number | undefined, max: number) => (Number.isInteger(n) && (n as number) >= 1 ? Math.min(n as number, max) : max);

export function memoryMethods(run: Run): MemoryStore {
  async function insert(tx: Tx, projectId: string, e: NewMemory, data: unknown): Promise<MemoryEntry> {
    const row = (
      await tx.query<Row>(
        `insert into agent_memory (org_id, project_id, agent_node, kind, data, note, tainted, source, run_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning ${COLUMNS}`,
        [tx.orgId, projectId, e.agentNode, e.kind, JSON.stringify(data), e.note ?? null, e.tainted, e.source, e.runId ?? null],
      )
    ).rows[0] as Row;
    return toEntry(row) as MemoryEntry;
  }
  const close = (tx: Tx, id: string) =>
    tx.query(`update agent_memory set valid_to = greatest(now(), valid_from), updated_at = now() where id = $1 and valid_to is null`, [id]);
  const wipe = (tx: Tx, id: string) =>
    tx.query(
      `update agent_memory set data = '{}'::jsonb, note = null, valid_to = greatest(now(), valid_from), forgotten_at = now(), updated_at = now()
        where id = $1 and valid_to is null`,
      [id],
    );

  return {
    async remember(projectId, e): Promise<MemoryWrite> {
      const project = projectOf(projectId);
      nodeOf(e.agentNode);
      const problems = memoryProblems(e.kind, e.data, e.note);
      if (problems.length) throw new MemoryStorageError(`The memory entry was not written. ${problems.join(" ")}`);
      if (e.runId != null && !UUID.test(e.runId)) throw new MemoryStorageError("runId must be a run's UUID.");
      const data = parseMemoryData(e.kind, e.data) as Record<string, unknown>;
      return run(async (tx) => {
        await tx.query(`select pg_advisory_xact_lock(hashtext($1 || ':' || $2))`, [project, e.agentNode]);
        const live = async () =>
          Number(
            (
              await tx.query<{ n: string }>(
                `select count(*)::text as n from agent_memory where project_id = $1 and agent_node = $2 and valid_to is null`,
                [project, e.agentNode],
              )
            ).rows[0]?.n ?? 0,
          );
        const taintedLive = async () =>
          Number(
            (
              await tx.query<{ n: string }>(
                `select count(*)::text as n from agent_memory
                  where project_id = $1 and agent_node = $2 and valid_to is null and tainted and kind <> 'episode'`,
                [project, e.agentNode],
              )
            ).rows[0]?.n ?? 0,
          );
        let replace: string | null = null;
        if (e.kind === "fact") {
          const old = (
            await tx.query<Row>(
              `select ${COLUMNS} from agent_memory where project_id = $1 and agent_node = $2 and kind = 'fact' and valid_to is null
                 and data->>'subject' = $3 and data->>'predicate' = $4 order by valid_from desc limit 1`,
              [project, e.agentNode, data.subject, data.predicate],
            )
          ).rows[0];
          if (old) {
            const same =
              JSON.stringify((old.data as { value?: unknown }).value) === JSON.stringify(data.value) && old.note === (e.note ?? null);
            // The same thing again adds nothing, and keeps the old entry's taint: a clean repeat of a
            // tainted fact does not clean it. A tainted write never closes a clean fact.
            if (same || (e.tainted && !old.tainted)) return { result: "ignored", entry: toEntry(old) as MemoryEntry };
            replace = old.id;
          }
        } else if (e.kind === "preference") {
          // Counts merge only with an entry of the same taint: a clean count never takes in a tainted
          // decision, and a tainted one stays tainted.
          const old = (
            await tx.query<Row>(
              `select ${COLUMNS} from agent_memory where project_id = $1 and agent_node = $2 and kind = 'preference' and valid_to is null
                 and data->>'topic' = $3 and data->>'verdict' = $4 and tainted = $5 order by valid_from desc limit 1`,
              [project, e.agentNode, data.topic, data.verdict, e.tainted],
            )
          ).rows[0];
          if (old) {
            const count = Math.min(Number((old.data as { count?: unknown }).count ?? 0) + Number(data.count ?? 1), 1_000_000);
            const row = (
              await tx.query<Row>(
                `update agent_memory set data = $2, note = coalesce($3, note), updated_at = now() where id = $1 returning ${COLUMNS}`,
                [old.id, JSON.stringify({ ...data, count }), e.note ?? null],
              )
            ).rows[0] as Row;
            return { result: "updated", entry: toEntry(row) as MemoryEntry };
          }
        } else {
          // An episode past the cap forgets the oldest live episodes first.
          const episodes = (
            await tx.query<{ id: string }>(
              `select id::text as id from agent_memory where project_id = $1 and agent_node = $2 and kind = 'episode' and valid_to is null
                order by valid_from asc, id asc`,
              [project, e.agentNode],
            )
          ).rows;
          for (const old of episodes.slice(0, Math.max(0, episodes.length - MEMORY_LIMITS.episodes + 1))) await wipe(tx, old.id);
        }
        // Full is decided before anything closes: a refused write changes nothing. A replacement adds
        // no live entry. Tainted facts and preferences have their own, smaller cap.
        if (!replace) {
          if (e.tainted && e.kind !== "episode" && (await taintedLive()) >= MEMORY_LIMITS.tainted) return { result: "full" };
          if ((await live()) >= MEMORY_LIMITS.live) return { result: "full" };
        }
        if (replace) await close(tx, replace);
        return { result: replace ? "updated" : "added", entry: await insert(tx, project, e, data) };
      });
    },

    async recall(projectId, agentNode, query = {}) {
      const project = projectOf(projectId);
      nodeOf(agentNode);
      const kinds = query.kinds?.length ? [...query.kinds] : ["fact", "preference", "episode"];
      const text = query.text?.trim().slice(0, 200) ?? "";
      return run(async (tx) =>
        entries(
          (
            await tx.query<Row>(
              `select ${COLUMNS} from agent_memory
                where project_id = $1 and agent_node = $2 and valid_to is null and kind = any($3::text[])
                  and ($4 = '' or search @@ plainto_tsquery('simple', $4))
                order by valid_from desc, id desc limit $5`,
              [project, agentNode, kinds, text, limitOf(query.limit, MEMORY_LIMITS.read)],
            )
          ).rows,
        ),
      );
    },

    async listMemory(projectId, query = {}) {
      const project = projectOf(projectId);
      if (query.agentNode !== undefined) nodeOf(query.agentNode);
      return run(async (tx) =>
        entries(
          (
            await tx.query<Row>(
              `select ${COLUMNS} from agent_memory where project_id = $1 and valid_to is null and ($2::text is null or agent_node = $2)
                order by agent_node, valid_from desc, id desc limit $3`,
              [project, query.agentNode ?? null, limitOf(query.limit, 500)],
            )
          ).rows,
        ),
      );
    },

    async getMemory(projectId, id) {
      const project = projectOf(projectId);
      if (!UUID.test(id)) return null;
      const row = await run(
        async (tx) => (await tx.query<Row>(`select ${COLUMNS} from agent_memory where id = $1 and project_id = $2`, [id, project])).rows[0],
      );
      return row ? toEntry(row) : null;
    },

    async editMemory(projectId, id, change) {
      const project = projectOf(projectId);
      if (!UUID.test(id)) return null;
      return run(async (tx) => {
        const old = (
          await tx.query<Row>(`select ${COLUMNS} from agent_memory where id = $1 and project_id = $2 and valid_to is null for update`, [
            id,
            project,
          ])
        ).rows[0];
        if (!old) return null;
        const data = change.data === undefined ? old.data : change.data;
        const note = change.note === undefined ? old.note : change.note;
        const problems = memoryProblems(old.kind, data, note);
        if (problems.length) throw new MemoryStorageError(`The memory entry was not changed. ${problems.join(" ")}`);
        const row = (
          await tx.query<Row>(`update agent_memory set data = $2, note = $3, updated_at = now() where id = $1 returning ${COLUMNS}`, [
            id,
            JSON.stringify(parseMemoryData(old.kind, data)),
            note ?? null,
          ])
        ).rows[0] as Row;
        return toEntry(row);
      });
    },

    async forgetMemory(projectId, id) {
      const project = projectOf(projectId);
      if (!UUID.test(id)) return false;
      const r = await run((tx) =>
        tx.query(
          `update agent_memory set data = '{}'::jsonb, note = null, valid_to = greatest(now(), valid_from), forgotten_at = now(), updated_at = now()
            where id = $1 and project_id = $2 and valid_to is null`,
          [id, project],
        ),
      );
      return (r.rowCount ?? 0) === 1;
    },
  };
}
