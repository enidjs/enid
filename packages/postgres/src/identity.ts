/**
 * Enid Auth's records in PostgreSQL (Enid Identity Phase 1, plan Part 2; migration 0022).
 *
 * postgresIdentityStore(storage, orgId, projectId) is the IdentityStore of one project. Every
 * method runs in its own withTenant transaction, so row-level security confines it to the
 * organization, and every query names the project. Each "use" (an email token, a recovery code, a
 * challenge, a passkey's counter) is one conditional UPDATE ... RETURNING: of two requests racing
 * for the same secret, exactly one gets the row. Secrets arrive here only as SHA-256 hashes.
 * Security-critical: change only with tests (test/identity-store.test.ts).
 */
import {
  IdentityConflictError,
  MAX_EMAIL_TOKEN_MS,
  MAX_SESSION_MS,
  LIFETIMES,
  type Account,
  type Challenge,
  type ChallengePurpose,
  type EmailPurpose,
  type EmailToken,
  type IdentityStore,
  type Passkey,
  type RecoveryCode,
  type SessionRecord,
} from "@enidjs/identity";
import type { Storage, Tx } from "./connect";
import { StorageError } from "./adapter";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;

const at = (col: string, as = col) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as ${as}`;

const ACCOUNT = `id::text, kind, role, email, display_name, ${at("created_at")}, ${at("disabled_at")}`;
const PASSKEY = `id::text, account_id::text, credential_id, public_key, algorithm, sign_count, transports, backup_eligible,
  backed_up, label, ${at("created_at")}, ${at("last_used_at")}, ${at("revoked_at")}`;
const SESSION = `id::text, account_id::text, kind, method, ${at("created_at")}, ${at("authenticated_at")}, ${at("last_seen_at")},
  ${at("expires_at")}, ${at("revoked_at")}, user_agent`;
const TOKEN = `id::text, purpose, email, account_id::text, role, ${at("created_at")}, ${at("not_before")}, ${at("expires_at")},
  ${at("consumed_at")}, ${at("revoked_at")}`;
const CODE = `id::text, account_id::text, batch::text, ${at("created_at")}, ${at("used_at")}, ${at("revoked_at")}`;
const CHALLENGE = `id::text, purpose, account_id::text, email_token_id::text, challenge, ${at("created_at")}, ${at("expires_at")},
  ${at("consumed_at")}`;

type R = Record<string, unknown>;
const str = (v: unknown) => v as string;
const opt = (v: unknown) => (v === null || v === undefined ? null : (v as string));

const toAccount = (r: R): Account => ({
  id: str(r.id),
  kind: str(r.kind) as Account["kind"],
  role: opt(r.role) as Account["role"],
  email: opt(r.email),
  displayName: str(r.display_name),
  createdAt: str(r.created_at),
  disabledAt: opt(r.disabled_at),
});
const toPasskey = (r: R): Passkey => ({
  id: str(r.id),
  accountId: str(r.account_id),
  credentialId: str(r.credential_id),
  publicKey: str(r.public_key),
  algorithm: Number(r.algorithm) as Passkey["algorithm"],
  signCount: Number(r.sign_count),
  transports: [...(r.transports as string[])],
  backupEligible: Boolean(r.backup_eligible),
  backedUp: Boolean(r.backed_up),
  label: str(r.label),
  createdAt: str(r.created_at),
  lastUsedAt: opt(r.last_used_at),
  revokedAt: opt(r.revoked_at),
});
const toSession = (r: R): SessionRecord => ({
  id: str(r.id),
  accountId: str(r.account_id),
  kind: str(r.kind) as SessionRecord["kind"],
  method: str(r.method) as SessionRecord["method"],
  createdAt: str(r.created_at),
  authenticatedAt: str(r.authenticated_at),
  lastSeenAt: str(r.last_seen_at),
  expiresAt: str(r.expires_at),
  revokedAt: opt(r.revoked_at),
  userAgent: str(r.user_agent),
});
const toToken = (r: R): EmailToken => ({
  id: str(r.id),
  purpose: str(r.purpose) as EmailPurpose,
  email: opt(r.email),
  accountId: opt(r.account_id),
  role: opt(r.role) as EmailToken["role"],
  createdAt: str(r.created_at),
  notBefore: str(r.not_before),
  expiresAt: str(r.expires_at),
  consumedAt: opt(r.consumed_at),
  revokedAt: opt(r.revoked_at),
});
const toCode = (r: R): RecoveryCode => ({
  id: str(r.id),
  accountId: str(r.account_id),
  batch: str(r.batch),
  createdAt: str(r.created_at),
  usedAt: opt(r.used_at),
  revokedAt: opt(r.revoked_at),
});
const toChallenge = (r: R): Challenge => ({
  id: str(r.id),
  purpose: str(r.purpose) as ChallengePurpose,
  accountId: opt(r.account_id),
  emailTokenId: opt(r.email_token_id),
  challenge: str(r.challenge),
  createdAt: str(r.created_at),
  expiresAt: str(r.expires_at),
  consumedAt: opt(r.consumed_at),
});

function uuid(field: string, value: string): string {
  if (!UUID.test(value)) throw new StorageError(`${field} must be a UUID, got ${JSON.stringify(String(value).slice(0, 64))}.`);
  return value.toLowerCase();
}
/** A lifetime in whole milliseconds, within (0, max]. */
function ms(field: string, value: number, max: number, min = 1): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new StorageError(`${field} must be a whole number of milliseconds from ${min} to ${max}, got ${value}.`);
  return value;
}
function hash(value: string): string {
  if (!HASH.test(value)) throw new StorageError("A secret's hash is 64 lowercase hex characters (SHA-256).");
  return value;
}
/** A unique violation on one of the named indexes becomes the store's conflict error. */
function conflict(e: unknown): never {
  const err = e as { code?: string; constraint?: string };
  if (err?.code === "23505" && err.constraint === "auth_accounts_email")
    throw new IdentityConflictError("email", "That address already belongs to an account here. Sign in with it instead.");
  if (err?.code === "23505" && err.constraint === "auth_passkeys_credential")
    throw new IdentityConflictError("credential", "That passkey is already registered here.");
  throw e;
}

export function postgresIdentityStore(storage: Storage, orgId: string, projectId: string): IdentityStore {
  const project = uuid("projectId", projectId);
  const run = <T>(fn: (tx: Tx) => Promise<T>) => storage.withTenant(orgId, fn);
  const first = async <T>(sql: string, params: readonly unknown[], map: (r: R) => T): Promise<T | null> => {
    const row = (await run((tx) => tx.query(sql, params))).rows[0];
    return row ? map(row) : null;
  };
  const all = async <T>(sql: string, params: readonly unknown[], map: (r: R) => T): Promise<T[]> =>
    (await run((tx) => tx.query(sql, params))).rows.map(map);
  const count = async (sql: string, params: readonly unknown[]): Promise<number> => (await run((tx) => tx.query(sql, params))).rowCount;
  const must = <T>(row: T | null, what: string): T => {
    if (!row) throw new StorageError(`The ${what} was not stored. Try again.`);
    return row;
  };

  return {
    async now() {
      const row = await run(async (tx) => (await tx.query<{ now: string }>(`select ${at("now()", "now")}`)).rows[0]);
      return new Date(row?.now ?? Date.now());
    },

    /* ---------- accounts ---------- */

    async createAccount(a) {
      try {
        return must(
          await first(
            `insert into auth_accounts (id, org_id, project_id, kind, role, email, display_name)
             values (coalesce($7::uuid, gen_random_uuid()), $1, $2, $3, $4, $5, $6) returning ${ACCOUNT}`,
            [orgId, project, a.kind, a.role, a.email, a.displayName, a.id === undefined ? null : uuid("id", a.id)],
            toAccount,
          ),
          "account",
        );
      } catch (e) {
        conflict(e);
      }
    },
    getAccount: (id) =>
      UUID.test(id)
        ? first(`select ${ACCOUNT} from auth_accounts where id = $1 and project_id = $2`, [id, project], toAccount)
        : Promise.resolve(null),
    findAccountByEmail: (email) =>
      first(`select ${ACCOUNT} from auth_accounts where project_id = $1 and lower(email) = lower($2)`, [project, email], toAccount),
    async countRole(role) {
      const row = await run(
        async (tx) =>
          (
            await tx.query<{ n: string }>(
              `select count(*)::text as n from auth_accounts where project_id = $1 and role = $2 and disabled_at is null`,
              [project, role],
            )
          ).rows[0],
      );
      return Number(row?.n ?? 0);
    },
    listOwnersBySecret: () =>
      all(
        `select ${ACCOUNT} from auth_accounts
          where project_id = $1 and role = 'owner' and email is null and disabled_at is null
          order by auth_accounts.created_at desc, auth_accounts.id desc limit 100`,
        [project],
        toAccount,
      ),
    async disableAccount(id) {
      if (!UUID.test(id)) return false;
      return (
        (await count(
          `update auth_accounts set disabled_at = clock_timestamp() where id = $1 and project_id = $2 and disabled_at is null returning id`,
          [id, project],
        )) === 1
      );
    },

    /* ---------- passkeys ---------- */

    async addPasskey(p) {
      try {
        return must(
          await first(
            `insert into auth_passkeys (org_id, project_id, account_id, credential_id, public_key, algorithm, sign_count,
                                        transports, backup_eligible, backed_up, label)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning ${PASSKEY}`,
            [
              orgId,
              project,
              uuid("accountId", p.accountId),
              p.credentialId,
              p.publicKey,
              p.algorithm,
              p.signCount,
              p.transports,
              p.backupEligible,
              p.backedUp,
              p.label,
            ],
            toPasskey,
          ),
          "passkey",
        );
      } catch (e) {
        conflict(e);
      }
    },
    findPasskey: (credentialId) =>
      first(
        `select ${PASSKEY} from auth_passkeys where project_id = $1 and credential_id = $2 and revoked_at is null`,
        [project, credentialId],
        toPasskey,
      ),
    listPasskeys: (accountId) =>
      UUID.test(accountId)
        ? all(
            `select ${PASSKEY} from auth_passkeys where project_id = $1 and account_id = $2
              order by (revoked_at is null) desc, created_at desc limit 100`,
            [project, accountId],
            toPasskey,
          )
        : Promise.resolve([]),
    async recordPasskeyUse(id, signCount, backedUp) {
      if (!UUID.test(id) || !Number.isInteger(signCount) || signCount < 0 || signCount > 0xffffffff) return false;
      return (
        (await count(
          `update auth_passkeys set sign_count = $3, backed_up = $4 and backup_eligible, last_used_at = clock_timestamp()
            where id = $1 and project_id = $2 and revoked_at is null
              and ($3 > sign_count or ($3 = 0 and sign_count = 0))
           returning id`,
          [id, project, signCount, backedUp === true],
        )) === 1
      );
    },
    async renamePasskey(id, accountId, label) {
      if (!UUID.test(id) || !UUID.test(accountId)) return false;
      return (
        (await count(
          `update auth_passkeys set label = $4 where id = $1 and project_id = $2 and account_id = $3 and revoked_at is null returning id`,
          [id, project, accountId, label],
        )) === 1
      );
    },
    async revokePasskey(id, accountId) {
      if (!UUID.test(id) || !UUID.test(accountId)) return false;
      return (
        (await count(
          `update auth_passkeys set revoked_at = clock_timestamp() where id = $1 and project_id = $2 and account_id = $3 and revoked_at is null returning id`,
          [id, project, accountId],
        )) === 1
      );
    },

    /* ---------- sessions ---------- */

    async createSession(s) {
      // A `host` session proved nothing here, so its last ceremony is never recent. The rules read the
      // method; this holds too for a release from before it, which reads only the time.
      return must(
        await first(
          `insert into auth_sessions (org_id, project_id, account_id, kind, method, token_hash, expires_at, user_agent, authenticated_at)
           values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7::double precision / 1000), $8,
                   case when $5 = 'host' then now() - interval '1 day' else now() end) returning ${SESSION}`,
          [
            orgId,
            project,
            uuid("accountId", s.accountId),
            s.kind,
            s.method,
            hash(s.hash),
            ms("ttlMs", s.ttlMs, MAX_SESSION_MS),
            s.userAgent,
          ],
          toSession,
        ),
        "session",
      );
    },
    findSessionByHash: (h) =>
      HASH.test(h)
        ? first(`select ${SESSION} from auth_sessions where token_hash = $1 and project_id = $2`, [h, project], toSession)
        : Promise.resolve(null),
    getSession: (id) =>
      UUID.test(id)
        ? first(`select ${SESSION} from auth_sessions where id = $1 and project_id = $2`, [id, project], toSession)
        : Promise.resolve(null),
    async touchSession(id) {
      if (!UUID.test(id)) return;
      await count(
        `update auth_sessions set last_seen_at = clock_timestamp()
          where id = $1 and project_id = $2 and revoked_at is null and last_seen_at < now() - interval '1 minute' returning id`,
        [id, project],
      );
    },
    async revokeSession(id) {
      if (!UUID.test(id)) return false;
      return (
        (await count(
          `update auth_sessions set revoked_at = clock_timestamp() where id = $1 and project_id = $2 and revoked_at is null returning id`,
          [id, project],
        )) === 1
      );
    },
    async revokeAccountSessions(accountId, except) {
      if (!UUID.test(accountId)) return 0;
      return count(
        `update auth_sessions set revoked_at = clock_timestamp()
          where project_id = $1 and account_id = $2 and revoked_at is null and expires_at > now() and ($3::uuid is null or id <> $3::uuid)
         returning id`,
        [project, accountId, except && UUID.test(except) ? except : null],
      );
    },
    listSessions: (accountId) =>
      UUID.test(accountId)
        ? all(
            `select ${SESSION} from auth_sessions
              where project_id = $1 and account_id = $2 and revoked_at is null and expires_at > now()
              order by created_at desc limit 100`,
            [project, accountId],
            toSession,
          )
        : Promise.resolve([]),

    /* ---------- email tokens ---------- */

    async createEmailToken(t) {
      ms("delayMs", t.delayMs, MAX_EMAIL_TOKEN_MS - 1, 0);
      if (t.ttlMs <= t.delayMs) throw new StorageError("An email token must expire after it becomes usable: ttlMs must exceed delayMs.");
      return must(
        await first(
          `insert into auth_email_tokens (org_id, project_id, purpose, email, account_id, role, token_hash, not_before, expires_at)
           values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8::double precision / 1000),
                   now() + make_interval(secs => $9::double precision / 1000))
           returning ${TOKEN}`,
          [
            orgId,
            project,
            t.purpose,
            t.email,
            t.accountId === null ? null : uuid("accountId", t.accountId),
            t.role,
            hash(t.hash),
            t.delayMs,
            ms("ttlMs", t.ttlMs, MAX_EMAIL_TOKEN_MS),
          ],
          toToken,
        ),
        "email token",
      );
    },
    findEmailToken: (h) =>
      HASH.test(h)
        ? first(`select ${TOKEN} from auth_email_tokens where token_hash = $1 and project_id = $2`, [h, project], toToken)
        : Promise.resolve(null),
    consumeEmailToken: (h, purposes) =>
      HASH.test(h) && purposes.length > 0
        ? first(
            `update auth_email_tokens set consumed_at = clock_timestamp()
              where token_hash = $1 and project_id = $2 and purpose = any($3::text[])
                and consumed_at is null and revoked_at is null and not_before <= now() and expires_at > now()
             returning ${TOKEN}`,
            [h, project, [...purposes]],
            toToken,
          )
        : Promise.resolve(null),
    async revokeEmailTokens(accountId, purpose) {
      if (!UUID.test(accountId)) return 0;
      return count(
        `update auth_email_tokens set revoked_at = clock_timestamp()
          where project_id = $1 and account_id = $2 and purpose = $3 and consumed_at is null and revoked_at is null and expires_at > now()
         returning id`,
        [project, accountId, purpose],
      );
    },

    /* ---------- recovery codes ---------- */

    async replaceRecoveryCodes(accountId, batch, hashes) {
      const account = uuid("accountId", accountId);
      const b = uuid("batch", batch);
      if (hashes.length === 0 || hashes.length > 20) throw new StorageError("A batch holds 1 to 20 recovery codes.");
      for (const h of hashes) hash(h);
      if (new Set(hashes).size !== hashes.length)
        throw new StorageError("A batch of recovery codes has the same code twice. Make the batch again.");
      return run(async (tx) => {
        // One batch at a time per account: two replacements racing would each revoke only the rows
        // they could see, and both batches would stay live. The account's row lock orders them.
        const locked = await tx.query(`select 1 from auth_accounts where id = $1 and project_id = $2 for no key update`, [
          account,
          project,
        ]);
        if (locked.rowCount !== 1) throw new StorageError("That account is not in this project.");
        await tx.query(
          `update auth_recovery_codes set revoked_at = clock_timestamp()
            where project_id = $1 and account_id = $2 and used_at is null and revoked_at is null`,
          [project, account],
        );
        try {
          const rows = await tx.query(
            `insert into auth_recovery_codes (org_id, project_id, account_id, batch, code_hash)
             select $1, $2, $3, $4, h from unnest($5::text[]) as h returning ${CODE}`,
            [orgId, project, account, b, [...hashes]],
          );
          return rows.rows.map(toCode);
        } catch (e) {
          if ((e as { code?: string }).code === "23505")
            throw new StorageError("A recovery code in the batch already exists. Make the batch again.");
          throw e;
        }
      });
    },
    useRecoveryCode: (h) =>
      HASH.test(h)
        ? first(
            `update auth_recovery_codes set used_at = clock_timestamp()
              where code_hash = $1 and project_id = $2 and used_at is null and revoked_at is null returning ${CODE}`,
            [h, project],
            toCode,
          )
        : Promise.resolve(null),
    async countRecoveryCodes(accountId) {
      if (!UUID.test(accountId)) return 0;
      const row = await run(
        async (tx) =>
          (
            await tx.query<{ n: string }>(
              `select count(*)::text as n from auth_recovery_codes where project_id = $1 and account_id = $2 and used_at is null and revoked_at is null`,
              [project, accountId],
            )
          ).rows[0],
      );
      return Number(row?.n ?? 0);
    },

    /* ---------- challenges ---------- */

    async createChallenge(c) {
      return must(
        await first(
          `insert into auth_challenges (org_id, project_id, purpose, account_id, email_token_id, challenge, expires_at)
           values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7::double precision / 1000)) returning ${CHALLENGE}`,
          [
            orgId,
            project,
            c.purpose,
            c.accountId === null ? null : uuid("accountId", c.accountId),
            c.emailTokenId === null ? null : uuid("emailTokenId", c.emailTokenId),
            c.challenge,
            ms("ttlMs", c.ttlMs, LIFETIMES.challengeMs),
          ],
          toChallenge,
        ),
        "challenge",
      );
    },
    consumeChallenge: (id, purpose) =>
      UUID.test(id)
        ? first(
            `update auth_challenges set consumed_at = clock_timestamp()
              where id = $1 and project_id = $2 and purpose = $3 and consumed_at is null and expires_at > now()
             returning ${CHALLENGE}`,
            [id, project, purpose],
            toChallenge,
          )
        : Promise.resolve(null),
  };
}
