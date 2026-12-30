/**
 * An IdentityStore in memory, for development and tests. It keeps the rules the PostgreSQL store
 * keeps (one-way endings, single-winner uses, forward-only counters, lifetimes capped), so a test
 * against it means the same thing. Not for production: nothing survives a restart.
 */
import {
  IdentityConflictError,
  LIFETIMES,
  MAX_EMAIL_TOKEN_MS,
  MAX_SESSION_MS,
  type Account,
  type Challenge,
  type EmailToken,
  type IdentityStore,
  type Passkey,
  type RecoveryCode,
  type SessionRecord,
} from "@enidjs/identity";

export interface MemoryIdentityStore extends IdentityStore {
  /** Moves the store's clock (tests). */
  advance(ms: number): void;
  readonly accounts: Map<string, Account>;
  readonly sessions: Map<string, SessionRecord & { hash: string }>;
  readonly emailTokens: Map<string, EmailToken & { hash: string }>;
  /** Everything the store holds, as plain JSON (a development store saves it to a file). */
  state(): MemoryIdentityState;
}

/** A memory store's records, as plain JSON: what state() gives and the state option takes back. */
export interface MemoryIdentityState {
  accounts: Account[];
  passkeys: Passkey[];
  sessions: (SessionRecord & { hash: string })[];
  emailTokens: (EmailToken & { hash: string })[];
  recoveryCodes: (RecoveryCode & { hash: string })[];
  challenges: Challenge[];
}

export function memoryIdentityStore(options: { now?: () => number; state?: MemoryIdentityState } = {}): MemoryIdentityStore {
  let offset = 0;
  const clock = () => (options.now ? options.now() : Date.now()) + offset;
  const iso = (ms = clock()) => new Date(ms).toISOString();
  const accounts = new Map<string, Account>();
  const passkeys = new Map<string, Passkey>();
  const sessions = new Map<string, SessionRecord & { hash: string }>();
  const tokens = new Map<string, EmailToken & { hash: string }>();
  const codes = new Map<string, RecoveryCode & { hash: string }>();
  const challenges = new Map<string, Challenge>();
  const fill = <T extends { id: string }>(map: Map<string, T>, rows: readonly T[] | undefined) => {
    for (const r of rows ?? []) map.set(r.id, structuredClone(r));
  };
  const given = options.state;
  fill(accounts, given?.accounts);
  fill(passkeys, given?.passkeys);
  fill(sessions, given?.sessions);
  fill(tokens, given?.emailTokens);
  fill(codes, given?.recoveryCodes);
  fill(challenges, given?.challenges);
  const copy = <T>(v: T | undefined | null): T | null => (v ? (structuredClone(v) as T) : null);
  const strip = <T extends { hash: string }>(v: T): Omit<T, "hash"> => {
    const rest: Partial<T> = structuredClone(v);
    delete rest.hash;
    return rest as Omit<T, "hash">;
  };
  const ttl = (ms: number, max: number) => {
    if (!Number.isInteger(ms) || ms < 1 || ms > max) throw new Error(`A lifetime must be 1 to ${max} ms, got ${ms}.`);
    return ms;
  };

  return {
    accounts,
    sessions,
    emailTokens: tokens,
    state: () =>
      structuredClone({
        accounts: [...accounts.values()],
        passkeys: [...passkeys.values()],
        sessions: [...sessions.values()],
        emailTokens: [...tokens.values()],
        recoveryCodes: [...codes.values()],
        challenges: [...challenges.values()],
      }),
    advance(ms) {
      offset += ms;
    },
    now: async () => new Date(clock()),

    async createAccount(a) {
      if (a.email && [...accounts.values()].some((x) => x.email?.toLowerCase() === a.email?.toLowerCase()))
        throw new IdentityConflictError("email", "That address already belongs to an account here. Sign in with it instead.");
      if ((a.kind === "staff") !== (a.role !== null))
        throw new Error("A role is for staff accounts only, and every staff account has one.");
      const id = a.id ?? crypto.randomUUID();
      if (accounts.has(id)) throw new Error("duplicate key value violates unique constraint (account id)");
      const account: Account = {
        id,
        kind: a.kind,
        role: a.role,
        email: a.email,
        displayName: a.displayName,
        createdAt: iso(),
        disabledAt: null,
      };
      accounts.set(id, account);
      return structuredClone(account);
    },
    getAccount: async (id) => copy(accounts.get(id)),
    findAccountByEmail: async (email) => copy([...accounts.values()].find((a) => a.email?.toLowerCase() === email.toLowerCase())),
    countRole: async (role) => [...accounts.values()].filter((a) => a.role === role && a.disabledAt === null).length,
    listOwnersBySecret: async () =>
      [...accounts.values()]
        .filter((a) => a.role === "owner" && a.email === null && a.disabledAt === null)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map((a) => structuredClone(a)),
    async disableAccount(id) {
      const a = accounts.get(id);
      if (!a || a.disabledAt) return false;
      a.disabledAt = iso();
      return true;
    },

    async addPasskey(p) {
      if ([...passkeys.values()].some((x) => x.credentialId === p.credentialId))
        throw new IdentityConflictError("credential", "That passkey is already registered here.");
      if (!accounts.has(p.accountId)) throw new Error("violates foreign key constraint (account)");
      const pk: Passkey = {
        ...structuredClone(p),
        id: crypto.randomUUID(),
        backedUp: p.backedUp && p.backupEligible,
        createdAt: iso(),
        lastUsedAt: null,
        revokedAt: null,
      };
      passkeys.set(pk.id, pk);
      return structuredClone(pk);
    },
    findPasskey: async (credentialId) => copy([...passkeys.values()].find((p) => p.credentialId === credentialId && p.revokedAt === null)),
    listPasskeys: async (accountId) =>
      [...passkeys.values()]
        .filter((p) => p.accountId === accountId)
        .sort((a, b) => Number(a.revokedAt !== null) - Number(b.revokedAt !== null) || b.createdAt.localeCompare(a.createdAt))
        .map((p) => structuredClone(p)),
    async recordPasskeyUse(id, signCount, backedUp) {
      const p = passkeys.get(id);
      if (!p || p.revokedAt || !(signCount > p.signCount || (signCount === 0 && p.signCount === 0))) return false;
      p.signCount = signCount;
      p.backedUp = backedUp === true && p.backupEligible;
      p.lastUsedAt = iso();
      return true;
    },
    async renamePasskey(id, accountId, label) {
      const p = passkeys.get(id);
      if (!p || p.accountId !== accountId || p.revokedAt) return false;
      p.label = label;
      return true;
    },
    async revokePasskey(id, accountId) {
      const p = passkeys.get(id);
      if (!p || p.accountId !== accountId || p.revokedAt) return false;
      p.revokedAt = iso();
      return true;
    },

    async createSession(s) {
      const a = accounts.get(s.accountId);
      if (!a || a.kind !== s.kind) throw new Error("violates foreign key constraint (account and kind)");
      const now = iso();
      const session = {
        id: crypto.randomUUID(),
        accountId: s.accountId,
        kind: s.kind,
        method: s.method,
        createdAt: now,
        // As the database: a `host` session proved nothing here, for a release that reads only the time.
        authenticatedAt: s.method === "host" ? iso(clock() - 86_400_000) : now,
        lastSeenAt: now,
        expiresAt: iso(clock() + ttl(s.ttlMs, MAX_SESSION_MS)),
        revokedAt: null,
        userAgent: s.userAgent,
        hash: s.hash,
      };
      sessions.set(session.id, session);
      return strip(session);
    },
    findSessionByHash: async (hash) => {
      const s = [...sessions.values()].find((x) => x.hash === hash);
      return s ? strip(s) : null;
    },
    getSession: async (id) => {
      const s = sessions.get(id);
      return s ? strip(s) : null;
    },
    async touchSession(id) {
      const s = sessions.get(id);
      if (s && !s.revokedAt && Date.parse(s.lastSeenAt) < clock() - 60_000) s.lastSeenAt = iso();
    },
    async revokeSession(id) {
      const s = sessions.get(id);
      if (!s || s.revokedAt) return false;
      s.revokedAt = iso();
      return true;
    },
    async revokeAccountSessions(accountId, except) {
      let n = 0;
      for (const s of sessions.values())
        if (s.accountId === accountId && !s.revokedAt && Date.parse(s.expiresAt) > clock() && s.id !== except) {
          s.revokedAt = iso();
          n++;
        }
      return n;
    },
    listSessions: async (accountId) =>
      [...sessions.values()]
        .filter((s) => s.accountId === accountId && !s.revokedAt && Date.parse(s.expiresAt) > clock())
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(strip),

    async createEmailToken(t) {
      if (!(t.delayMs >= 0 && t.ttlMs > t.delayMs)) throw new Error("ttlMs must exceed delayMs.");
      const now = clock();
      const token = {
        id: crypto.randomUUID(),
        purpose: t.purpose,
        email: t.email,
        accountId: t.accountId,
        role: t.role,
        createdAt: iso(now),
        notBefore: iso(now + t.delayMs),
        expiresAt: iso(now + ttl(t.ttlMs, MAX_EMAIL_TOKEN_MS)),
        consumedAt: null,
        revokedAt: null,
        hash: t.hash,
      };
      tokens.set(token.id, token);
      return strip(token);
    },
    findEmailToken: async (hash) => {
      const t = [...tokens.values()].find((x) => x.hash === hash);
      return t ? strip(t) : null;
    },
    async consumeEmailToken(hash, purposes) {
      const t = [...tokens.values()].find((x) => x.hash === hash);
      const now = clock();
      if (
        !t ||
        !purposes.includes(t.purpose) ||
        t.consumedAt ||
        t.revokedAt ||
        Date.parse(t.notBefore) > now ||
        Date.parse(t.expiresAt) <= now
      )
        return null;
      t.consumedAt = iso(now);
      return strip(t);
    },
    async revokeEmailTokens(accountId, purpose) {
      let n = 0;
      for (const t of tokens.values())
        if (t.accountId === accountId && t.purpose === purpose && !t.consumedAt && !t.revokedAt && Date.parse(t.expiresAt) > clock()) {
          t.revokedAt = iso();
          n++;
        }
      return n;
    },

    async replaceRecoveryCodes(accountId, batch, hashes) {
      if (!accounts.has(accountId)) throw new Error("That account is not in this project.");
      if (new Set(hashes).size !== hashes.length || hashes.some((h) => [...codes.values()].some((c) => c.hash === h)))
        throw new Error("A recovery code in the batch is not unique.");
      for (const c of codes.values()) if (c.accountId === accountId && !c.usedAt && !c.revokedAt) c.revokedAt = iso();
      return hashes.map((hash) => {
        const c = { id: crypto.randomUUID(), accountId, batch, createdAt: iso(), usedAt: null, revokedAt: null, hash };
        codes.set(c.id, c);
        return strip(c);
      });
    },
    async useRecoveryCode(hash) {
      const c = [...codes.values()].find((x) => x.hash === hash);
      if (!c || c.usedAt || c.revokedAt) return null;
      c.usedAt = iso();
      return strip(c);
    },
    countRecoveryCodes: async (accountId) =>
      [...codes.values()].filter((c) => c.accountId === accountId && !c.usedAt && !c.revokedAt).length,

    async createChallenge(c) {
      const now = clock();
      const ch: Challenge = {
        id: crypto.randomUUID(),
        purpose: c.purpose,
        accountId: c.accountId,
        emailTokenId: c.emailTokenId,
        challenge: c.challenge,
        createdAt: iso(now),
        expiresAt: iso(now + ttl(c.ttlMs, LIFETIMES.challengeMs)),
        consumedAt: null,
      };
      challenges.set(ch.id, ch);
      return structuredClone(ch);
    },
    async consumeChallenge(id, purpose) {
      const c = challenges.get(id);
      if (!c || c.purpose !== purpose || c.consumedAt || Date.parse(c.expiresAt) <= clock()) return null;
      c.consumedAt = iso();
      return structuredClone(c);
    },
  };
}
