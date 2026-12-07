/**
 * The token-only owner sign-in (BUILD_PLAN M3-14; SPEC D9). Production without a browser sign-in.
 *
 * A deployment with no sign-in of its own (the marketing starter under `docker compose up`) still
 * needs one person who can operate it. ownerTokenAuth is its AuthAdapter: no browser session ever
 * authenticates, and only the principal { type: "user", id: "owner" } has grants, the owner's,
 * reached only through operator tokens (tokenScoped narrows them to each token's scopes and never
 * counts a token as a recent sign-in, so unfreezing still needs a real sign-in).
 *
 * ownerSignIn mints those tokens for whoever presents ENID_OWNER_SECRET (at least 32 characters):
 * - off when the secret is unset;
 * - the secret is compared in constant time, by digest;
 * - ten attempts a minute per address, counted first, then 429 with Retry-After, the right secret
 *   included; an attempt refused for its address is counted nowhere else;
 * - then the secret is checked, and each outcome has its own allowance across all addresses: thirty
 *   wrong secrets a minute (a flood from many addresses), and thirty mints a minute for the right
 *   one. So no number of wrong or refused attempts, from any number of addresses, uses up what the
 *   real secret needs (`enid deploy`, the control plane's calls);
 * - audited as owner.token, never with the secret, and bounded, because audit_log is append-only
 *   and a flood is unauthenticated: every mint and bad request (both need the right secret); the
 *   first ten wrong secrets a minute, one row each; no row for a rate-limited attempt; and one
 *   summary row (refusals_not_audited) for a minute that refused more than it audited, written when
 *   the minute ends (or by the next attempt, if that comes first);
 * - a wrong or missing secret is 401 and says only what to send.
 * A host with its own sign-in passes its own AuthAdapter instead and never turns this on.
 */
import type { AuditEvent, AuthAdapter, Id, PolicyContextProvider } from "@enidjs/core";
import { ROLE_CAPABILITIES } from "./auth";
import { PolicyDeniedError } from "./changesets";
import { refusalAudits, windowLimiter, type UnauditedRefusals } from "./frontdoor";
import { TokenError, type TokenService } from "./tokens";

/** The one principal the token-only owner sign-in knows. */
export const OWNER_PRINCIPAL = { type: "user", id: "owner" } as const;
const MIN_SECRET = 32;

export function ownerTokenAuth(): AuthAdapter & PolicyContextProvider {
  return {
    // No browser session: nothing a request carries signs anyone in.
    authenticate: async () => null,
    async policyContext(_projectId, actor) {
      if (actor.type !== OWNER_PRINCIPAL.type || actor.id !== OWNER_PRINCIPAL.id) return null;
      return { actor: { type: "user", id: OWNER_PRINCIPAL.id, role: "owner" }, granted: [...ROLE_CAPABILITIES.owner], stepUp: false };
    },
  };
}

export interface OwnerMintResult {
  status: 201 | 400 | 401 | 403 | 429;
  body: unknown;
  retryAfter?: number;
}

export interface OwnerSignIn {
  /** Mints an owner token for a request presenting the secret, from an address (for the rate limit only). */
  mint(projectId: Id, presented: string | null, address: string, input: unknown): Promise<OwnerMintResult>;
}

async function digest(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

export function ownerSignIn(deps: {
  secret: string | undefined;
  tokens: Pick<TokenService, "mint">;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => number;
  /** Runs the end-of-minute summary (default: an unref'd timer). For tests. */
  schedule?: (fn: () => void, ms: number) => void;
}): OwnerSignIn | null {
  const secret = deps.secret ?? "";
  if (!secret) return null;
  if (secret.length < MIN_SECRET) throw new Error("ENID_OWNER_SECRET is shorter than 32 characters. Use openssl rand -base64 32.");
  const expected = digest(secret);
  const clock = deps.now ? { now: deps.now } : {};
  // Per address first: an attempt refused for its own address is not counted overall. Then, by
  // outcome: wrong secrets fill their own allowance and never the one the right secret needs.
  const perAddress = windowLimiter({ limit: 10, windowMs: 60_000, ...clock });
  const failures = windowLimiter({ limit: 30, windowMs: 60_000, ...clock });
  const mints = windowLimiter({ limit: 30, windowMs: 60_000, ...clock });
  // Refusals are unauthenticated, so their rows are bounded: ten a minute, then a count, written
  // when the minute ends (for the project of the last attempt; one sign-in serves one site).
  let lastProject: Id | null = null;
  const summary = (projectId: Id, ended: UnauditedRefusals) =>
    audit(projectId, "deny", `refusals_not_audited ${ended.count} since ${new Date(ended.since).toISOString()}`);
  const refusals = refusalAudits({
    limit: 10,
    windowMs: 60_000,
    ...clock,
    ...(deps.schedule ? { schedule: deps.schedule } : {}),
    onWindowEnd: (ended) => (lastProject ? summary(lastProject, ended) : undefined),
  });
  const now = () => new Date(deps.now ? deps.now() : Date.now()).toISOString();
  const audit = (projectId: Id, decision: "allow" | "deny", reason: string, target?: string) =>
    deps.audit({
      at: now(),
      projectId,
      // A refused attempt is nobody known; an allowed one is the owner.
      actor: decision === "allow" ? { ...OWNER_PRINCIPAL } : { type: "external-agent", id: "anonymous" },
      action: "owner.token",
      decision,
      reason,
      ...(target ? { target } : {}),
    });

  return {
    async mint(projectId, presented, address, input) {
      const ended = refusals.attempt();
      // A failed write is logged, as the timer's is: it must not fail this attempt, which is not the one refused.
      if (ended)
        await summary(lastProject ?? projectId, ended).catch((e: unknown) => {
          console.error(`enid: could not audit ${ended.count} refusals: ${e instanceof Error ? e.message : String(e)}`);
        });
      lastProject = projectId;
      // A rate-limited attempt has no row of its own: it is counted for the minute's summary.
      const limited = (admitted: { retryAfter: number }): OwnerMintResult => {
        refusals.refusal(false);
        return {
          status: 429,
          body: { error: `Too many sign-in attempts. Try again in ${admitted.retryAfter} seconds.` },
          retryAfter: admitted.retryAfter,
        };
      };
      const own = perAddress.hit(address);
      if (!own.ok) return limited(own);
      const [a, b] = await Promise.all([digest(presented ?? ""), expected]);
      let diff = presented ? 0 : 1;
      for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
      if (diff !== 0) {
        const everyone = failures.hit("*");
        if (!everyone.ok) return limited(everyone);
        if (refusals.refusal(true)) await audit(projectId, "deny", "bad_secret");
        return { status: 401, body: { error: "Send the owner secret in the X-Enid-Owner-Secret header (the site's ENID_OWNER_SECRET)." } };
      }
      const allowance = mints.hit("*");
      if (!allowance.ok) return limited(allowance);
      const badRequest = async (message: string): Promise<OwnerMintResult> => {
        await audit(projectId, "deny", "bad_request");
        return { status: 400, body: { error: message } };
      };
      if (input === null || typeof input !== "object" || Array.isArray(input))
        return badRequest('Send {"scopes": ["graph.read", ...], "ttlSeconds"?: 60..86400, "label"?: "..."} as JSON.');
      try {
        const minted = await deps.tokens.mint(projectId, { ...OWNER_PRINCIPAL }, input);
        await audit(projectId, "allow", minted.info.scopes.join(" "), minted.info.id);
        // The same shape as POST /_enid/api/tokens.
        return { status: 201, body: { token: minted.token, ...minted.info } };
      } catch (e) {
        if (e instanceof TokenError) return badRequest(e.message);
        if (e instanceof PolicyDeniedError) return { status: 403, body: { error: e.message, reason: e.reason } };
        throw e;
      }
    },
  };
}
