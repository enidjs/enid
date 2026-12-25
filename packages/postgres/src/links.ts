/**
 * Connections with other sites in PostgreSQL (BUILD_PLAN M4-9; table links, migrations 0001 and
 * 0032). Merged into postgresAdapter; every method runs in one withTenant transaction, under
 * row-level security. Security-critical.
 *
 * - A request takes a transaction-scoped advisory lock per project, so requests that arrive
 *   together are counted one by one, and none of them slips past a limit.
 * - Going live and ending are single updates that name the request they are about: a button pressed
 *   on terms that have changed since changes nothing. The database's trigger holds the same rules.
 */
import { LINK_LIMITS, LinkedAction, listedLinks, sameLinkTerms, type DataClass, type SiteLink, type SiteLinkStore } from "@enidjs/core";
import type { Tx } from "./connect";

export class SiteLinkStorageError extends Error {
  override name = "SiteLinkStorageError";
}

type Run = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
type Row = {
  id: string;
  peer: string;
  request_id: string;
  asked_by: "us" | "peer";
  peer_name: string | null;
  scopes: string[];
  peer_actions: unknown;
  data_classes: DataClass[];
  status: SiteLink["status"];
  expires_at: string;
  asked_at: string;
  approved_by: string | null;
  approved_at: string | null;
  ended_by: "us" | "peer" | null;
  ended_at: string | null;
  told_at: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const iso = (column: string, as = column) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as ${as}`;
const COLUMNS = `id, peer, request_id, asked_by, peer_name, scopes, peer_actions, data_classes, status, approved_by, ended_by,
  ${iso("expires_at")}, ${iso("asked_at")}, ${iso("approved_at")}, ${iso("revoked_at", "ended_at")}, ${iso("told_at")}`;

/** Live or waiting at $2, as linkState (core) has it; $3 is how long a request waits, in hours. The first two terms match the index links_open. */
const OPEN = `status in ('requested', 'active') and links.expires_at > $2::timestamptz
  and (status = 'active' or links.asked_at > $2::timestamptz - make_interval(hours => $3))`;

const toLink = (r: Row): SiteLink => ({
  id: r.id,
  peer: r.peer,
  request: r.request_id,
  askedBy: r.asked_by,
  peerName: r.peer_name,
  scopes: r.scopes,
  peerActions: LinkedAction.array().parse(r.peer_actions),
  dataClasses: r.data_classes,
  status: r.status,
  expiresAt: r.expires_at,
  askedAt: r.asked_at,
  approvedBy: r.approved_by,
  approvedAt: r.approved_at,
  endedBy: r.ended_by,
  endedAt: r.ended_at,
  toldAt: r.told_at,
});

function uuid(what: string, value: string): string {
  if (!UUID.test(value)) throw new SiteLinkStorageError(`${what} must be a UUID, got "${value.slice(0, 40)}".`);
  return value;
}
export function siteLinkMethods(run: Run): SiteLinkStore {
  return {
    async siteLinks(projectId, at) {
      const project = uuid("projectId", projectId);
      return run(async (tx) => {
        // Only what is over has a limit. One statement, so a connection that changes meanwhile is in one part or the other.
        const { rows } = await tx.query<Row>(
          `(select ${COLUMNS} from links where project_id = $1 and ${OPEN})
           union all
           (select ${COLUMNS} from links where project_id = $1 and not (${OPEN}) order by links.asked_at desc, links.id desc limit $4)`,
          [project, at.toISOString(), LINK_LIMITS.waitingDays * 24, LINK_LIMITS.listedOver],
        );
        return listedLinks(rows.map(toLink), at);
      });
    },

    async siteLink(projectId, peer) {
      const project = uuid("projectId", projectId);
      return run(async (tx) => {
        const row = (await tx.query<Row>(`select ${COLUMNS} from links where project_id = $1 and peer = $2`, [project, peer])).rows[0];
        return row ? toLink(row) : null;
      });
    },

    async askForLink(projectId, l, by, at) {
      const project = uuid("projectId", projectId);
      const request = uuid("request", l.request);
      const now = at.toISOString();
      return run(async (tx) => {
        await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`enid.links:${project}`]);
        const old = (
          await tx.query<Row & { live: boolean; waiting: boolean; asks: number; recent: boolean }>(
            `select ${COLUMNS}, status = 'active' and links.expires_at > $3::timestamptz as live,
                    status = 'requested' and links.expires_at > $3::timestamptz
                      and links.asked_at > $3::timestamptz - make_interval(hours => $4) as waiting,
                    asks, coalesce(asks_since > $3::timestamptz - interval '24 hours', false) as recent
               from links where project_id = $1 and peer = $2`,
            [project, l.peer, now, LINK_LIMITS.waitingDays * 24],
          )
        ).rows[0];
        if (old?.request_id === request) return sameLinkTerms(toLink(old), l) ? "stored" : "other_terms";
        if (old?.live) return "connected";
        const theirs = l.askedBy === "peer";
        if (!theirs && old?.waiting && old.asked_by === "peer") return "they_asked";
        const asks = old?.recent ? old.asks : 0;
        if (theirs) {
          if (asks >= LINK_LIMITS.asksPerDay) return "too_many_today";
          const { rows } = await tx.query<{ n: number }>(
            `select count(*)::int as n from links
              where project_id = $1 and peer <> $2 and asked_by = 'peer' and status = 'requested'
                and expires_at > $3::timestamptz and asked_at > $3::timestamptz - make_interval(hours => $4)`,
            [project, l.peer, now, LINK_LIMITS.waitingDays * 24],
          );
          if ((rows[0]?.n ?? 0) >= LINK_LIMITS.waiting) return "too_many_waiting";
        }
        await tx.query(
          `insert into links (org_id, project_id, peer, request_id, asked_by, asked_at, peer_name, scopes, peer_actions,
                              data_classes, expires_at, approved_by, status, asks, asks_since)
           values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9::jsonb, $10::text[], $11, $12, 'requested', $13, $14)
           on conflict (project_id, peer) do update set
             request_id = excluded.request_id, asked_by = excluded.asked_by, asked_at = excluded.asked_at,
             peer_name = excluded.peer_name, scopes = excluded.scopes, peer_actions = excluded.peer_actions,
             data_classes = excluded.data_classes, expires_at = excluded.expires_at, approved_by = excluded.approved_by,
             approved_at = null, status = 'requested', revoked_at = null, ended_by = null, told_at = null,
             asks = excluded.asks, asks_since = case when excluded.asks > 1 or excluded.asked_by = 'us' then links.asks_since else excluded.asks_since end`,
          [
            tx.orgId,
            project,
            l.peer,
            request,
            l.askedBy,
            now,
            l.peerName,
            l.scopes,
            JSON.stringify(LinkedAction.array().parse(l.peerActions)),
            l.dataClasses,
            l.expiresAt,
            by,
            theirs ? asks + 1 : asks,
            // The 24 hours run from the first request counted.
            theirs ? now : null,
          ],
        );
        return "stored";
      });
    },

    async activateLink(projectId, link, by, at) {
      const project = uuid("projectId", projectId);
      return run(async (tx) => {
        const { rows } = await tx.query(
          `update links set status = 'active', approved_by = coalesce($5, approved_by), approved_at = $6::timestamptz, told_at = null
            where project_id = $1 and id = $2 and request_id = $3 and asked_by = $4 and status = 'requested'
              and expires_at > $6::timestamptz and asked_at > $6::timestamptz - make_interval(hours => $7)
           returning id`,
          [project, uuid("id", link.id), uuid("request", link.request), link.askedBy, by, at.toISOString(), LINK_LIMITS.waitingDays * 24],
        );
        return rows.length === 1;
      });
    },

    async endLink(projectId, link, by, at) {
      const project = uuid("projectId", projectId);
      return run(async (tx) => {
        const { rows } = await tx.query(
          `update links set status = 'revoked', ended_by = $4, revoked_at = $5::timestamptz, told_at = null
            where project_id = $1 and id = $2 and request_id = $3 and status in ('requested', 'active') returning id`,
          [project, uuid("id", link.id), uuid("request", link.request), by, at.toISOString()],
        );
        return rows.length === 1;
      });
    },

    async toldLink(projectId, link, at) {
      const project = uuid("projectId", projectId);
      await run((tx) =>
        tx.query(`update links set told_at = $4::timestamptz where project_id = $1 and id = $2 and request_id = $3`, [
          project,
          uuid("id", link.id),
          uuid("request", link.request),
          at.toISOString(),
        ]),
      );
    },

    async sameOrganizationKey(projectId, keyId) {
      const project = uuid("projectId", projectId);
      // Row-level security shows this organization's keys only, so a hit is one of its own projects.
      return run(
        async (tx) =>
          (
            await tx.query(`select 1 from app_keys where key_id = $2 and project_id <> $1 and status in ('active', 'retiring') limit 1`, [
              project,
              keyId,
            ])
          ).rows.length === 1,
      );
    },
  };
}
