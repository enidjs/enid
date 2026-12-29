/**
 * A site's keys and its exchanges with other sites in PostgreSQL (BUILD_PLAN M4-8; tables app_keys
 * and exchanges, migration 0001). Merged into postgresAdapter; every method runs in one withTenant
 * transaction, under row-level security. Security-critical.
 *
 * - replaceActiveSiteKey takes a transaction-scoped advisory lock per project, then compares the
 *   active key with the one its caller saw, so of several processes rotating at once one does.
 * - A key only moves forward: active, retiring, revoked. No statement here makes one active again.
 * - recordExchange is one insert against the table's unique (project, peer, nonce): of several
 *   copies of a request, one is recorded, and the others are replays (I7). Rows are never changed.
 */
import { SitePublicJwk, type ExchangeStore, type SiteKey, type SiteKeyStatus, type SiteKeyStore } from "@enidjs/core";
import type { Tx } from "./connect";

export class SiteKeyStorageError extends Error {
  override name = "SiteKeyStorageError";
}

type Run = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
type Row = { key_id: string; public_jwk: unknown; secret_ref: string; status: SiteKeyStatus; created_at: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How the secret broker names a site's key. Anything else in this column might be a key itself, so it is refused. */
const SECRET_REF = /^[a-z][a-z0-9_-]{0,63}(\.[a-z0-9_-]{1,64}){1,4}$/;

function projectOf(projectId: string): string {
  if (!UUID.test(projectId)) throw new SiteKeyStorageError(`projectId must be a UUID, got "${projectId.slice(0, 40)}".`);
  return projectId;
}

export function siteKeyMethods(run: Run): SiteKeyStore & ExchangeStore {
  return {
    async siteKeys(projectId) {
      const project = projectOf(projectId);
      return run(async (tx) => {
        const { rows } = await tx.query<Row>(
          `select key_id, public_jwk, secret_ref, status,
                  to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
             from app_keys where project_id = $1 order by app_keys.created_at desc, id desc limit 100`,
          [project],
        );
        return rows.map((r): SiteKey => ({
          keyId: r.key_id,
          publicJwk: SitePublicJwk.parse(r.public_jwk),
          secretRef: r.secret_ref,
          status: r.status,
          createdAt: r.created_at,
        }));
      });
    },

    async replaceActiveSiteKey(projectId, next, expected, replaced) {
      const project = projectOf(projectId);
      const jwk = SitePublicJwk.parse(next.publicJwk);
      if (jwk.kid !== next.keyId) throw new SiteKeyStorageError("The key id must be the public key's own (its thumbprint).");
      if (!SECRET_REF.test(next.secretRef))
        throw new SiteKeyStorageError("secretRef is a reference into the secret broker, such as site-key.<root>.<salt>, never a key.");
      return run(async (tx) => {
        await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`enid.site-keys:${project}`]);
        const active = (
          await tx.query<{ key_id: string }>(`select key_id from app_keys where project_id = $1 and status = 'active'`, [project])
        ).rows;
        if (active.length > 1 || (active[0]?.key_id ?? null) !== expected) return false;
        if (expected !== null)
          await tx.query(`update app_keys set status = $3 where project_id = $1 and key_id = $2 and status = 'active'`, [
            project,
            expected,
            replaced,
          ]);
        // clock_timestamp: a transaction that waited for the lock must not look older than the one it waited for.
        await tx.query(
          `insert into app_keys (org_id, project_id, key_id, public_jwk, secret_ref, created_at)
           values ($1, $2, $3, $4::jsonb, $5, clock_timestamp())`,
          [tx.orgId, project, next.keyId, JSON.stringify(jwk), next.secretRef],
        );
        return true;
      });
    },

    async revokeRetiringSiteKeys(projectId, keyIds) {
      const project = projectOf(projectId);
      if (!keyIds.length) return [];
      return run(async (tx) => {
        const { rows } = await tx.query<{ key_id: string }>(
          `update app_keys set status = 'revoked' where project_id = $1 and key_id = any($2::text[]) and status = 'retiring' returning key_id`,
          [project, [...keyIds]],
        );
        return rows.map((r) => r.key_id);
      });
    },

    async recordExchange(projectId, e) {
      const project = projectOf(projectId);
      return run(async (tx) => {
        const { rows } = await tx.query(
          `insert into exchanges (org_id, project_id, link_id, direction, peer, action, nonce, request_hash, status, reason, consent_ref)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           on conflict (project_id, peer, nonce) do nothing returning id`,
          [
            tx.orgId,
            project,
            e.linkId ?? null,
            e.direction,
            e.peer,
            e.action,
            e.nonce,
            e.requestHash,
            e.status,
            e.reason ?? null,
            e.consentRef ?? null,
          ],
        );
        return rows.length === 1;
      });
    },

    async acceptedExchanges(projectId, peer, actions, since) {
      const project = projectOf(projectId);
      return run(async (tx) => {
        const { rows } = await tx.query<{ n: number }>(
          `select count(*)::int as n from exchanges
           where project_id = $1 and peer = $2 and direction = 'inbound' and status = 'accepted' and action = any($3) and at > $4`,
          [project, peer, [...actions], since.toISOString()],
        );
        return rows[0]?.n ?? 0;
      });
    },
  };
}
