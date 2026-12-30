/**
 * Enid Auth (Enid Identity Phase 1, plan Part 4): the default AuthAdapter, its session-aware
 * policy provider, and the routes under /_enid/auth/. Security-critical throughout.
 *
 * - Who a request is: the __Host-enid-session cookie's token, hashed and looked up on every request
 *   (revoked, expired, idle, or a disabled account: nobody). What they may do is decide()'s: the
 *   provider gives a person their role's capabilities and reads step-up from the live session
 *   named in the ActorRef on every decision (plan P6), passkey ceremonies only (P7).
 * - Every POST passes the cross-site check (Origin, Sec-Fetch-Site, the per-session token) first,
 *   then a rate limit, then a strict body. Responses are no-store JSON.
 * - Answers do not tell known identities from unknown ones (T-39): a failed passkey sign-in,
 *   email request, link, or code gets the same status and body whatever the reason; the email
 *   request's work (lookup, token, mail) runs after the response.
 * - Every sign-in issues a new session and revokes the one the browser held (no fixation).
 * - A hosting service the app names (config.host) may vouch for the owner, with the owner secret: it
 *   gets a one-time link, a minute long, that signs the owner's browser in here. It says whether it
 *   did a passkey ceremony just now. Without one the session is never step-up and can add no passkey.
 * - Secrets are shown once and stored hashed; none is audited, and neither is an email address.
 */
import { z } from "zod";
import {
  decide,
  type AuditEvent,
  type AuthAdapter,
  type Capability,
  type Classification,
  type Id,
  type PolicyContext,
  type PolicyContextProvider,
  type RequestHeaders,
  type Role,
  type Session,
} from "@enidjs/core";
import {
  IdentityConflictError,
  LIFETIMES,
  SESSION_LIFETIMES,
  UNIFORM,
  emailKey,
  isCeremony,
  isEmailToken,
  isSessionToken,
  isSteppedUp,
  mayAddPasskey,
  mayRemovePasskey,
  mayReplaceRecoveryCodes,
  normalizeEmail,
  normalizeRecoveryCode,
  plainText,
  planEmail,
  safeNext,
  sessionState,
  userAgentSummary,
  type Account,
  type IdentityStore,
  type SessionMethod,
  type SessionRecord,
} from "@enidjs/identity";
import {
  CSRF_COOKIE,
  checkCrossSite,
  newCsrfToken,
  readCookie,
  refusalAudits,
  windowLimiter,
  type UnauditedRefusals,
} from "@enidjs/server";
import {
  creationOptions,
  credentialIdOf,
  requestOptions,
  verifyAuthentication,
  verifyRegistration,
  type RelyingParty,
} from "./webauthn/verify";
import { hashSecret, newChallenge, newEmailToken, newRecoveryCodes, newSessionToken, userHandleOf } from "./secrets";
import { equalBytes, sha256 } from "./webauthn/bytes";
import { pageFor } from "./pages";

export const SESSION_COOKIE = "__Host-enid-session";
export const CHALLENGE_COOKIE = "__Host-enid-challenge";
const PREFIX = "/_enid/auth/";
const MAX_BODY = 65_536;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MIN_OWNER_SECRET = 32;

/** Sends one plain-text message. The host's own code (and its egress rules) delivers it. */
export interface Mailer {
  send(message: { to: string; subject: string; text: string }): Promise<void>;
}

export interface HostSignIn {
  /** What the owner knows it as, e.g. "Example Hosting". Text, at most 40 characters. */
  name: string;
  /** e.g. "https://hosting.example/open/my-site": https, no query and no fragment. */
  url: string;
}

export interface EnidAuthConfig {
  projectId: Id;
  store: IdentityStore;
  rp: RelyingParty;
  /** This site's public origin, e.g. "https://site.example": every link is built from it, never from a request's Host. */
  siteUrl: string;
  audit: (event: AuditEvent) => Promise<void>;
  /** Each role's capabilities (@enidjs/server's ROLE_CAPABILITIES). decide() still applies role rules and step-up. */
  roleCapabilities: Readonly<Record<Role, readonly Capability[]>>;
  /** Without one, email sign-in, sign-up, recovery by email, and invites are off. */
  mailer?: Mailer;
  /** The app's own customers: whether they may sign up by email, and what they are granted (none by default). */
  visitors?: { signUp?: boolean; grants?: readonly Capability[] };
  /** Let staff with no passkey sign in by email link. Off: passkeys first. */
  staffEmailSignIn?: boolean;
  /** ENID_OWNER_SECRET: turns on POST /_enid/auth/owner/invite (the first owner's enrollment link). */
  ownerSecret?: string;
  /**
   * The service that hosts this site and signs its owner in: its name, and its address for this site,
   * where the owner's browser goes to sign in and comes back from. With the owner secret it turns on
   * POST /_enid/auth/owner/sign-in, and the sign-in pages offer it first.
   */
  host?: HostSignIn;
  allowedOrigins?: readonly string[];
  /**
   * Ends what an account let outside agents do, when it signs out everywhere or is recovered: a
   * session someone else had may have connected one. It runs after the sessions have ended. When it
   * throws, the person is told that their agents are still connected, and how to try again.
   */
  endAgents?: (accountId: string) => Promise<void>;
  /** Runs work the response must not wait for (the email request's lookup and mail). */
  defer?: (work: Promise<unknown>) => void;
  /** The rate limiters' clock (tests). */
  now?: () => number;
}

export interface EnidAuth {
  adapter: AuthAdapter & PolicyContextProvider;
  /** Answers a request for a route under /_enid/auth/ or one of the pages (/_enid/sign-in, /_enid/account), or returns null. */
  handle(request: Request, context: { address: string }): Promise<Response | null>;
}

const SECURITY: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };

function json(status: number, body: unknown, headers: Record<string, string | string[]> = {}): Response {
  const h = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  for (const [k, v] of Object.entries(headers)) for (const x of Array.isArray(v) ? v : [v]) h.append(k, x);
  return new Response(JSON.stringify(body), { status, headers: h });
}
const cookie = (name: string, value: string, maxAgeS: number, sameSite: "Lax" | "Strict") =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${sameSite}; Max-Age=${Math.max(0, Math.floor(maxAgeS))}`;
const clear = (name: string, sameSite: "Lax" | "Strict") => cookie(name, "", 0, sameSite);

const Next = z.string().max(2048).optional();
const Bodies = {
  empty: z.object({}).strict(),
  signIn: z.object({ credential: z.unknown(), next: Next }).strict(),
  registerOptions: z.object({}).strict(),
  register: z.object({ credential: z.unknown(), label: z.string().max(200).optional() }).strict(),
  enrollOptions: z.object({ token: z.string().max(100) }).strict(),
  enroll: z.object({ token: z.string().max(100), credential: z.unknown(), displayName: z.string().max(200).optional() }).strict(),
  emailStart: z.object({ email: z.string().max(320), intent: z.enum(["sign_in", "recover"]).optional(), next: Next }).strict(),
  emailVerify: z.object({ token: z.string().max(100), next: Next }).strict(),
  recovery: z.object({ code: z.string().max(64), next: Next }).strict(),
  sessionRevoke: z.union([z.object({ id: z.string().max(64) }).strict(), z.object({ all: z.literal(true) }).strict()]),
  ownerSignIn: z.object({ passkey: z.boolean(), next: Next }).strict(),
  passkeyRename: z.object({ id: z.string().max(64), label: z.string().max(200) }).strict(),
  passkeyRemove: z.object({ id: z.string().max(64) }).strict(),
  invite: z.object({ email: z.string().max(320), role: z.enum(["owner", "admin", "editor", "viewer"]) }).strict(),
};

class Refused extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
    readonly headers: Record<string, string> = {},
  ) {
    super(String(body.error));
  }
}

/** The hosting service's name and address, or an error that says what is wrong with them. */
export function checkedHost(h: HostSignIn): HostSignIn {
  const name = plainText(h.name, 40);
  if (!name) throw new Error("The hosting service's name must be plain text of 1 to 40 characters.");
  let u: URL | null = null;
  try {
    u = new URL(h.url);
  } catch {
    /* refused below */
  }
  const local = u?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (!u || u.href !== h.url || (u.protocol !== "https:" && !local) || u.username || u.password || /[?#]/.test(h.url))
    throw new Error(
      `The hosting service's sign-in address must be https with no query or fragment, e.g. "https://hosting.example/open/my-site"; got ${JSON.stringify(h.url.slice(0, 200))}.`,
    );
  return { name, url: h.url };
}

export function enidAuth(config: EnidAuthConfig): EnidAuth {
  const { store, rp, projectId } = config;
  if (!/^https:\/\/[^/]+$|^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(config.siteUrl))
    throw new Error(
      `siteUrl must be this site's https origin (http only on localhost), e.g. "https://site.example"; got ${JSON.stringify(config.siteUrl)}.`,
    );
  const ownerSecret = config.ownerSecret?.trim() || undefined;
  if (ownerSecret !== undefined && ownerSecret.length < MIN_OWNER_SECRET)
    throw new Error("ENID_OWNER_SECRET is shorter than 32 characters. Use openssl rand -base64 32.");
  const host = config.host ? checkedHost(config.host) : undefined;
  if (host && ownerSecret === undefined) throw new Error("Signing in through a hosting service needs ENID_OWNER_SECRET as well.");
  const visitorGrants = [...(config.visitors?.grants ?? [])];
  const defer = config.defer ?? ((work: Promise<unknown>) => void work.catch(() => undefined));
  const clock = config.now ? { now: config.now } : {};
  const limiter = (limit: number, windowMs: number) => windowLimiter({ limit, windowMs, ...clock });
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  /** Ends every session of an account but one, then the agents it connected: how many sessions, and whether the agents ended. */
  const endAccess = async (accountId: string, except?: string): Promise<{ sessions: number; agents: boolean }> => {
    const sessions = await store.revokeAccountSessions(accountId, except);
    try {
      await config.endAgents?.(accountId);
      return { sessions, agents: true };
    } catch (e) {
      console.error(`enid: could not disconnect the agents of an account: ${e instanceof Error ? e.message : String(e)}`);
      return { sessions, agents: false };
    }
  };
  /** The sessions ended and the agents did not: never answered as done. `then` says how to try again. */
  const agentsRemain = (done: string, then: string, headers: Record<string, string>) =>
    json(503, { error: `${done}, but the agents you connected are still connected. ${then}`, reason: "agents_not_ended" }, headers);
  const suffix = (ended: { agents: boolean }) => (ended.agents ? "" : ":agents_not_ended");
  // Per caller first, then overall: a request refused for its own address or identity is not
  // counted overall, so one address cannot use up everyone's allowance. The overall limits sit far
  // above what one address can reach; they bound a flood from many (possibly made-up) addresses.
  const limits = {
    optionsAddress: limiter(30, MINUTE),
    optionsAll: limiter(2400, MINUTE),
    signInAddress: limiter(20, MINUTE),
    signInCredential: limiter(10, MINUTE),
    signInAll: limiter(1200, MINUTE),
    // An address may be asked about 5 times an hour from one place, 30 from all: someone else
    // cannot use up a person's own requests from their own address (residual risk: SECURITY-MODEL T-39).
    emailKeyAddress: limiter(5, HOUR),
    emailKey: limiter(30, HOUR),
    emailAddress: limiter(20, HOUR),
    emailAll: limiter(1000, HOUR),
    linkAddress: limiter(20, MINUTE),
    linkAll: limiter(1200, MINUTE),
    codeAddress: limiter(10, MINUTE),
    codeAll: limiter(600, MINUTE),
    ownerAddress: limiter(10, MINUTE),
    ownerFailures: limiter(60, MINUTE),
    ownerAll: limiter(60, MINUTE),
    // Signed-in settings: per account, checked after the session (never one bucket for everyone).
    settings: limiter(60, MINUTE),
  };
  const admit = (...hits: [ReturnType<typeof limiter>, string][]) => {
    for (const [l, key] of hits) {
      const a = l.hit(key);
      if (!a.ok) throw new Refused(429, { error: UNIFORM.tooMany, reason: "rate_limited" }, { "Retry-After": String(a.retryAfter) });
    }
  };
  /**
   * An unauthenticated door's refusals (N1, H2): audit_log is append-only and these are anyone's to
   * cause, so per door and minute the first ten get a row each, a rate-limited attempt gets none,
   * and the rest are one refusals_not_audited row with their exact count, written when the minute
   * ends (or by the door's next attempt, if that comes first). Every success is audited as before.
   */
  const door = (action: string) => {
    const summary = (ended: UnauditedRefusals) =>
      audit(action, "deny", `refusals_not_audited ${ended.count} since ${new Date(ended.since).toISOString()}`);
    const refusals = refusalAudits({ limit: 10, windowMs: MINUTE, ...clock, onWindowEnd: summary });
    return {
      /**
       * First, on every attempt: the last minute's count, if no timer wrote it. A failed write is
       * logged, as the timer's is: it must not fail this request, which is not the one refused.
       */
      async attempt() {
        const ended = refusals.attempt();
        if (ended)
          await summary(ended).catch((e: unknown) => {
            console.error(`enid: could not audit ${ended.count} refusals: ${e instanceof Error ? e.message : String(e)}`);
          });
      },
      /** The rate limits; a refusal here is counted, never audited one by one. */
      admit(...hits: [ReturnType<typeof limiter>, string][]) {
        try {
          admit(...hits);
        } catch (e) {
          if (e instanceof Refused) refusals.refusal(false);
          throw e;
        }
      },
      /** A refusal: its own row while the minute has rows left, else counted. */
      async deny(reason: string, who?: { type: "user" | "visitor"; id: string }, target?: string) {
        if (refusals.refusal(true)) await audit(action, "deny", reason, who, target);
      },
    };
  };
  const doors = {
    // Passkey sign-in and recovery codes share auth.sign_in.
    signIn: door("auth.sign_in"),
    emailLink: door("auth.email_link"),
    enroll: door("auth.enroll"),
    owner: door("auth.owner_invite"),
    host: door("auth.host_sign_in"),
    hostLink: door("auth.host_link"),
  };

  const at = () => new Date().toISOString();
  const audit = (
    action: string,
    decision: "allow" | "deny",
    reason: string,
    who?: { type: "user" | "visitor"; id: string },
    target?: string,
  ) =>
    config.audit({
      at: at(),
      projectId,
      actor: who ?? { type: "external-agent", id: "anonymous" },
      action,
      decision,
      reason: reason.slice(0, 200),
      ...(target ? { target } : {}),
    });
  const who = (a: Account) => ({ type: a.kind === "staff" ? ("user" as const) : ("visitor" as const), id: a.id });
  const actorOf = (a: Account) =>
    a.kind === "staff" ? { type: "user" as const, id: a.id, role: a.role as Role } : { type: "visitor" as const, id: a.id };

  /* ---------- sessions ---------- */

  /** The request's live session and account, or null. */
  async function current(request: RequestHeaders): Promise<{ session: SessionRecord; account: Account; now: Date } | null> {
    const token = readCookie(request, SESSION_COOKIE);
    if (!isSessionToken(token)) return null;
    const session = await store.findSessionByHash(await hashSecret(token));
    if (!session) return null;
    const now = await store.now();
    if (sessionState(session, now) !== "active") return null;
    const account = await store.getAccount(session.accountId);
    if (!account || account.disabledAt !== null || account.kind !== session.kind) return null;
    return { session, account, now };
  }

  /** A new session for the account; the one this browser held (if any) is revoked (no fixation). */
  async function begin(request: Request, account: Account, method: SessionMethod): Promise<{ session: SessionRecord; setCookie: string }> {
    if (account.disabledAt !== null) throw new Refused(401, { error: UNIFORM.signInFailed });
    const old = readCookie(request, SESSION_COOKIE);
    if (isSessionToken(old)) {
      const previous = await store.findSessionByHash(await hashSecret(old));
      if (previous) await store.revokeSession(previous.id);
    }
    const token = newSessionToken();
    const ttlMs = method === "host" || method === "host_passkey" ? LIFETIMES.hostSessionMs : SESSION_LIFETIMES[account.kind].absoluteMs;
    const session = await store.createSession({
      accountId: account.id,
      kind: account.kind,
      method,
      hash: await hashSecret(token),
      ttlMs,
      userAgent: userAgentSummary(request.headers.get("user-agent")),
    });
    return { session, setCookie: cookie(SESSION_COOKIE, token, ttlMs / 1000, "Lax") };
  }

  /** The signed-in caller of a settings route, charged to their own account's limit. */
  async function signedIn(request: Request) {
    const c = await current(request);
    if (!c) throw new Refused(401, { error: "Sign in to this site first.", reason: "not_signed_in" });
    admit([limits.settings, c.account.id]);
    return c;
  }

  const stepUpUrl = (path: string) => `/_enid/sign-in?step-up=1&next=${encodeURIComponent(safeNext(path))}`;
  const refuseSetting = (reason: string, path = "/_enid/account"): never => {
    if (reason === "step_up_required")
      throw new Refused(403, { error: "Sign in again with your passkey, then try again.", reason, stepUp: stepUpUrl(path) });
    if (reason === "last_passkey")
      throw new Refused(409, { error: "This is your last passkey. Add another passkey or make recovery codes first.", reason });
    throw new Refused(401, { error: "Sign in to this site first.", reason });
  };

  /* ---------- challenges ---------- */

  async function challengeFor(purpose: "sign_in" | "register" | "enroll", accountId: string | null, emailTokenId: string | null) {
    const challenge = newChallenge();
    const c = await store.createChallenge({ purpose, accountId, emailTokenId, challenge, ttlMs: LIFETIMES.challengeMs });
    return { c, setCookie: cookie(CHALLENGE_COOKIE, c.id, LIFETIMES.challengeMs / 1000, "Strict") };
  }
  /** The challenge this browser was given for this purpose, used once; null if missing, used, or expired. */
  async function takeChallenge(request: Request, purpose: "sign_in" | "register" | "enroll") {
    const id = readCookie(request, CHALLENGE_COOKIE);
    if (!id || !UUID.test(id)) return null;
    return store.consumeChallenge(id, purpose);
  }

  /* ---------- email ---------- */

  const link = (path: string, token: string) => `${config.siteUrl}${path}#t=${token}`;

  async function sendEmail(to: string, subject: string, text: string) {
    if (!config.mailer) return;
    await config.mailer.send({ to, subject, text });
  }

  /** The work behind POST email/start, after the response (so its timing tells nothing). */
  async function emailWork(email: string, intent: "sign_in" | "recover") {
    const account = await store.findAccountByEmail(email);
    const passkeys = account ? await store.listPasskeys(account.id) : [];
    const plan = planEmail({
      intent,
      account,
      passkeys,
      visitorSignUp: config.visitors?.signUp === true,
      staffEmailSignIn: config.staffEmailSignIn === true,
    });
    const to = account?.email ?? email;
    if (plan.send === "sign_in" || plan.send === "sign_up") {
      const token = newEmailToken();
      await store.createEmailToken({
        purpose: plan.send,
        email: to,
        accountId: account?.id ?? null,
        role: null,
        hash: await hashSecret(token),
        delayMs: 0,
        ttlMs: plan.ttlMs,
      });
      await sendEmail(
        to,
        plan.send === "sign_up" ? `Finish signing up to ${rp.name}` : `Sign in to ${rp.name}`,
        `Open this link to ${plan.send === "sign_up" ? "finish signing up" : "sign in"} to ${rp.name}. It works once, for ${Math.round(plan.ttlMs / 60_000)} minutes:\n\n${link("/_enid/sign-in/email", token)}\n\nIf you did not ask for it, ignore this message.`,
      );
    } else if (plan.send === "recovery" && account) {
      const token = newEmailToken();
      await store.createEmailToken({
        purpose: "recovery",
        email: to,
        accountId: account.id,
        role: null,
        hash: await hashSecret(token),
        delayMs: plan.delayMs,
        ttlMs: plan.ttlMs,
      });
      const hours = Math.round(plan.delayMs / 3_600_000);
      await sendEmail(
        to,
        `Someone asked to recover your ${rp.name} account`,
        `Someone asked to recover your account on ${rp.name} by email.\n\nIf it was you: this link works ${hours > 0 ? `in ${hours} hours, ` : ""}once, until it expires. Then add a new passkey.\n\n${link("/_enid/sign-in/email", token)}\n\nIf it was not you: sign in with your passkey or a recovery code${hours > 0 ? " before then" : ""}. That cancels this request.`,
      );
    } else if (plan.send === "notice" && account) {
      await sendEmail(
        to,
        `Signing in to ${rp.name}`,
        `Someone asked to sign in to ${rp.name} with this address. Staff accounts sign in with a passkey: open ${config.siteUrl}/_enid/sign-in and choose "Sign in with a passkey". If you lost your passkey, use a recovery code, or choose "I lost my passkey" to recover by email.\n\nIf you did not ask, ignore this message.`,
      );
    }
    await audit("auth.email", "allow", plan.send, account ? who(account) : undefined, account?.id);
  }

  /* ---------- the adapter and provider ---------- */

  const adapter: AuthAdapter & PolicyContextProvider = {
    async authenticate(request): Promise<Session | null> {
      const c = await current(request);
      if (!c) return null;
      await store.touchSession(c.session.id);
      return {
        actor: actorOf(c.account),
        sessionId: c.session.id,
        // Only a passkey ceremony is a recent sign-in (P7); hosts' isSteppedUp() reads this.
        ...(isCeremony(c.session.method) ? { authenticatedAt: c.session.authenticatedAt } : {}),
      };
    },
    stepUpUrl(request) {
      // Back to the page the person was on: the request's own path for a page, or for an API call
      // (which a browser cannot open) the same-site page that made it (its Referer), else "/".
      const path = (raw: string | null | undefined): string | null => {
        try {
          if (!raw) return null;
          const u = new URL(raw, config.siteUrl);
          if (
            u.origin !== new URL(config.siteUrl).origin &&
            u.origin !== new URL((request as Partial<Request>).url ?? config.siteUrl).origin
          )
            return null;
          if (u.pathname.startsWith("/_enid/api/") || u.pathname.startsWith("/_enid/auth/") || u.pathname.startsWith("/_enid/mcp"))
            return null;
          return `${u.pathname}${u.search}`;
        } catch {
          return null;
        }
      };
      return stepUpUrl(path((request as Partial<Request>).url) ?? path(request.headers.get("referer")) ?? "/");
    },
    async policyContext(project, actor): Promise<PolicyContext | null> {
      if (project !== projectId || (actor.type !== "user" && actor.type !== "visitor") || !UUID.test(actor.id)) return null;
      const account = await store.getAccount(actor.id);
      if (!account || account.disabledAt !== null || account.kind !== (actor.type === "user" ? "staff" : "visitor")) return null;
      let stepUp = false;
      if (actor.session !== undefined) {
        // The live session, read on every decision (P6): revoked or expired stops here.
        const session = UUID.test(actor.session) ? await store.getSession(actor.session) : null;
        const now = await store.now();
        if (!session || session.accountId !== account.id || session.kind !== account.kind || sessionState(session, now) !== "active")
          return null;
        stepUp = isSteppedUp(session, now);
      }
      if (account.kind === "visitor") return { actor: { type: "visitor", id: account.id }, granted: [...visitorGrants], stepUp: false };
      const role = account.role as Role;
      return { actor: { type: "user", id: account.id, role }, granted: [...(config.roleCapabilities[role] ?? [])], stepUp };
    },
  };

  /* ---------- the routes ---------- */

  async function body<T extends z.ZodType>(request: Request, schema: T): Promise<z.infer<T>> {
    const type = request.headers.get("content-type") ?? "";
    if (!/^application\/json\b/i.test(type)) throw new Refused(415, { error: "Send the request body as application/json." });
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_BODY) throw new Refused(413, { error: "The request body is too large." });
    const text = await request.text();
    if (text.length > MAX_BODY) throw new Refused(413, { error: "The request body is too large." });
    let value: unknown;
    try {
      value = text === "" ? {} : JSON.parse(text);
    } catch {
      throw new Refused(400, { error: "The request body is not JSON." });
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Refused(400, { error: "The request body does not match what this route takes.", reason: "bad_request" });
    return parsed.data;
  }

  const routes: Record<string, (request: Request, address: string) => Promise<Response>> = {
    /* passkey sign-in */
    async "passkey/sign-in/options"(request, address) {
      admit([limits.optionsAddress, address], [limits.optionsAll, "*"]);
      await body(request, Bodies.empty);
      const { c, setCookie } = await challengeFor("sign_in", null, null);
      return json(
        200,
        { publicKey: requestOptions({ rp, challenge: c.challenge, timeoutMs: LIFETIMES.challengeMs }) },
        { "Set-Cookie": setCookie },
      );
    },

    async "passkey/sign-in/verify"(request, address) {
      await doors.signIn.attempt();
      doors.signIn.admit([limits.signInAddress, address], [limits.signInAll, "*"]);
      const b = await body(request, Bodies.signIn);
      const fail = async (reason: string, account?: Account) => {
        await doors.signIn.deny(`passkey:${reason}`, account ? who(account) : undefined, account?.id);
        return json(401, { error: UNIFORM.signInFailed }, { "Set-Cookie": clear(CHALLENGE_COOKIE, "Strict") });
      };
      const named = credentialIdOf(b.credential);
      // Per passkey and address: anyone may know a credential id, so it alone is not a key others can fill.
      if (named) doors.signIn.admit([limits.signInCredential, `${named.credentialId} ${address}`]);
      const challenge = await takeChallenge(request, "sign_in");
      if (!challenge) return fail("challenge");
      if (!named) return fail("format");
      const passkey = await store.findPasskey(named.credentialId);
      if (!passkey) return fail("unknown_credential");
      const account = await store.getAccount(passkey.accountId);
      if (!account || account.disabledAt !== null) return fail("account");
      const result = await verifyAuthentication({
        response: b.credential,
        challenge: challenge.challenge,
        rp,
        credential: { ...passkey, userHandle: userHandleOf(account.id) },
      });
      if (!result.ok) return fail(result.reason, account);
      // The counter, once: a replay racing this one loses here.
      if (!(await store.recordPasskeyUse(passkey.id, result.signCount, result.backedUp))) return fail("counter", account);
      // A passkey sign-in cancels a pending email recovery (P8).
      const cancelled = await store.revokeEmailTokens(account.id, "recovery");
      const { setCookie } = await begin(request, account, "passkey");
      await audit("auth.sign_in", "allow", cancelled ? "passkey:recovery_cancelled" : "passkey", who(account), account.id);
      return json(200, { ok: true, next: safeNext(b.next) }, { "Set-Cookie": [setCookie, clear(CHALLENGE_COOKIE, "Strict")] });
    },

    /* adding a passkey while signed in */
    async "passkey/register/options"(request) {
      await body(request, Bodies.registerOptions);
      const { session, account, now } = await signedIn(request);
      const passkeys = await store.listPasskeys(account.id);
      const may = mayAddPasskey({ account, session, passkeys, now });
      if (!may.ok) return refuseSetting(may.reason);
      const { c, setCookie } = await challengeFor("register", account.id, null);
      const options = creationOptions({
        rp,
        challenge: c.challenge,
        userId: userHandleOf(account.id),
        userName: account.email ?? account.displayName ?? account.id,
        userDisplayName: account.displayName || account.email || rp.name,
        exclude: passkeys.filter((p) => p.revokedAt === null),
        timeoutMs: LIFETIMES.challengeMs,
      });
      return json(200, { publicKey: options }, { "Set-Cookie": setCookie });
    },

    async "passkey/register/verify"(request) {
      const b = await body(request, Bodies.register);
      const { session, account, now } = await signedIn(request);
      // Decided again: nothing from the options request is trusted.
      const may = mayAddPasskey({ account, session, passkeys: await store.listPasskeys(account.id), now });
      if (!may.ok) return refuseSetting(may.reason);
      const challenge = await takeChallenge(request, "register");
      if (!challenge || challenge.accountId !== account.id)
        throw new Refused(400, { error: "This passkey request has expired. Start again.", reason: "challenge" });
      const result = await verifyRegistration({ response: b.credential, challenge: challenge.challenge, rp });
      if (!result.ok) {
        await audit("auth.passkey.add", "deny", result.reason, who(account), account.id);
        throw new Refused(400, { error: result.message, reason: result.reason });
      }
      let passkey;
      try {
        passkey = await store.addPasskey({ accountId: account.id, ...result.credential, label: plainText(b.label) ?? "Passkey" });
      } catch (e) {
        if (e instanceof IdentityConflictError)
          throw new Refused(409, { error: "That passkey is already registered here.", reason: "duplicate" });
        throw e;
      }
      // After a recovery, every other session and every agent ends: whoever else was in is out.
      const ended = may.via === "recovery" ? await endAccess(account.id, session.id) : { agents: true };
      await audit("auth.passkey.add", "allow", `${may.via}${suffix(ended)}`, who(account), passkey.id);
      if (!ended.agents)
        return agentsRemain("Your passkey was added and your other sessions have ended", 'Choose "Sign out everywhere" to try again.', {
          "Set-Cookie": clear(CHALLENGE_COOKIE, "Strict"),
        });
      return json(
        201,
        { ok: true, passkey: { id: passkey.id, label: passkey.label, createdAt: passkey.createdAt } },
        { "Set-Cookie": clear(CHALLENGE_COOKIE, "Strict") },
      );
    },

    /* enrollment: a new staff account's first passkey, from an owner invite or a staff invite */
    async "enroll/options"(request, address) {
      admit([limits.linkAddress, address], [limits.linkAll, "*"]);
      const b = await body(request, Bodies.enrollOptions);
      const token = await usableEnrollToken(b.token);
      const { c, setCookie } = await challengeFor("enroll", null, token.id);
      // The new account will have the challenge's id, so the passkey's user handle is known now.
      const name = token.email ?? `${token.role} of ${rp.name}`;
      const options = creationOptions({
        rp,
        challenge: c.challenge,
        userId: userHandleOf(c.id),
        userName: name,
        userDisplayName: name,
        exclude: [],
        timeoutMs: LIFETIMES.challengeMs,
      });
      return json(200, { publicKey: options, role: token.role }, { "Set-Cookie": setCookie });
    },

    async "enroll/verify"(request, address) {
      await doors.enroll.attempt();
      doors.enroll.admit([limits.linkAddress, address], [limits.linkAll, "*"]);
      const b = await body(request, Bodies.enroll);
      const token = await usableEnrollToken(b.token);
      const challenge = await takeChallenge(request, "enroll");
      if (!challenge || challenge.emailTokenId !== token.id)
        throw new Refused(400, { error: "This passkey request has expired. Open the link again.", reason: "challenge" });
      const result = await verifyRegistration({ response: b.credential, challenge: challenge.challenge, rp });
      if (!result.ok) {
        await doors.enroll.deny(result.reason, undefined, token.id);
        throw new Refused(400, { error: result.message, reason: result.reason });
      }
      // Checked before the link is used up, so a conflict leaves the link working.
      if (token.email && (await store.findAccountByEmail(token.email)))
        throw new Refused(409, {
          error: "An account with this address already exists here. Sign in with it instead.",
          reason: "duplicate",
        });
      if (await store.findPasskey(result.credential.credentialId))
        throw new Refused(409, { error: "That passkey is already registered here. Use another one.", reason: "duplicate" });
      // The link is used now, once: of two ceremonies racing for it, one gets the account.
      const used = await store.consumeEmailToken(await hashSecret(b.token), ["enroll"]);
      if (!used || used.id !== token.id) throw new Refused(400, { error: UNIFORM.linkUnusable, reason: "link" });
      let account: Account;
      try {
        account = await store.createAccount({
          id: challenge.id,
          kind: "staff",
          role: used.role,
          email: used.email,
          displayName: plainText(b.displayName) ?? "",
        });
      } catch (e) {
        if (e instanceof IdentityConflictError)
          throw new Refused(409, {
            error: "An account with this address already exists here. Sign in with it instead.",
            reason: "duplicate",
          });
        throw e;
      }
      try {
        await store.addPasskey({ accountId: account.id, ...result.credential, label: "Passkey" });
      } catch (e) {
        // An account with no passkey would be stuck: it is disabled, and the person enrolls again.
        await store.disableAccount(account.id);
        await audit("auth.enroll", "deny", "passkey_conflict", who(account), account.id);
        if (e instanceof IdentityConflictError)
          throw new Refused(409, { error: "That passkey is already registered here. Ask for a new link.", reason: "duplicate" });
        throw e;
      }
      const codes = newRecoveryCodes();
      await store.replaceRecoveryCodes(account.id, crypto.randomUUID(), await Promise.all(codes.canonical.map(hashSecret)));
      const { setCookie } = await begin(request, account, "passkey");
      await audit("auth.enroll", "allow", `role:${account.role}`, who(account), account.id);
      return json(
        201,
        { ok: true, recoveryCodes: codes.shown, next: "/_enid/account" },
        { "Set-Cookie": [setCookie, clear(CHALLENGE_COOKIE, "Strict")] },
      );
    },

    /* email links */
    async "email/start"(request, address) {
      if (!config.mailer)
        throw new Refused(404, { error: "Email sign-in is not set up on this site. Sign in with a passkey or a recovery code." });
      const b = await body(request, Bodies.emailStart);
      const email = normalizeEmail(b.email);
      if (!email) throw new Refused(400, { error: "Enter an email address like name@example.com.", reason: "bad_request" });
      admit(
        [limits.emailKeyAddress, `${emailKey(email)} ${address}`],
        [limits.emailAddress, address],
        [limits.emailKey, emailKey(email)],
        [limits.emailAll, "*"],
      );
      defer(
        emailWork(email, b.intent ?? "sign_in").catch((e) =>
          audit("auth.email", "deny", `failed:${e instanceof Error ? e.name : "error"}`),
        ),
      );
      return json(202, { message: UNIFORM.emailSent });
    },

    async "email/verify"(request, address) {
      await doors.emailLink.attempt();
      doors.emailLink.admit([limits.linkAddress, address], [limits.linkAll, "*"]);
      const b = await body(request, Bodies.emailVerify);
      const unusable = async (reason: string) => {
        await doors.emailLink.deny(reason);
        return json(400, { error: UNIFORM.linkUnusable, reason: "link" });
      };
      if (!isEmailToken(b.token)) return unusable("format");
      const hash = await hashSecret(b.token);
      const t = await store.consumeEmailToken(hash, ["sign_in", "sign_up", "recovery"]);
      if (!t) {
        const known = await store.findEmailToken(hash);
        const now = await store.now();
        if (known?.purpose === "recovery" && !known.consumedAt && !known.revokedAt && Date.parse(known.notBefore) > now.getTime())
          return json(425, {
            error: `This recovery link works from ${known.notBefore} (UTC). Open it again then.`,
            reason: "too_early",
            notBefore: known.notBefore,
          });
        return unusable("unusable");
      }
      let account: Account | null;
      let method: SessionMethod = "email";
      if (t.purpose === "sign_up") {
        if (config.visitors?.signUp !== true || !t.email) return unusable("sign_up_off");
        try {
          account = await store.createAccount({ kind: "visitor", role: null, email: t.email, displayName: "" });
        } catch (e) {
          if (!(e instanceof IdentityConflictError)) throw e;
          // Made meanwhile (another link to the same address): the address is proven, so sign in to it if it is a visitor's.
          account = await store.findAccountByEmail(t.email);
          if (account?.kind !== "visitor") return unusable("sign_up_conflict");
        }
      } else {
        account = t.accountId ? await store.getAccount(t.accountId) : null;
        // The link is for the address it was sent to: an account whose address changed since is refused.
        if (!account || !t.email || account.email?.toLowerCase() !== t.email.toLowerCase()) return unusable("account");
        if (t.purpose === "recovery") method = "email_recovery";
        // A staff sign-in link is decided again now, as when it was sent: the app may have turned
        // staff email sign-in off, or the account may have a passkey since.
        if (t.purpose === "sign_in" && account.kind === "staff") {
          const plan = planEmail({
            intent: "sign_in",
            account,
            passkeys: await store.listPasskeys(account.id),
            visitorSignUp: false,
            staffEmailSignIn: config.staffEmailSignIn === true,
          });
          if (plan.send !== "sign_in") return unusable("staff_sign_in_off");
        }
      }
      if (!account || account.disabledAt !== null) return unusable("account");
      const { session, setCookie } = await begin(request, account, method);
      // A recovery ends every other session of the account, and its agents.
      const ended = method === "email_recovery" ? await endAccess(account.id, session.id) : { agents: true };
      await audit("auth.sign_in", "allow", `email:${t.purpose}${suffix(ended)}`, who(account), account.id);
      // The link is used up, so the session comes with the answer: the person goes on from it.
      if (!ended.agents)
        return agentsRemain(
          "You are signed in and your other sessions have ended",
          'Open /_enid/account, add a passkey, then choose "Sign out everywhere" to try again.',
          { "Set-Cookie": setCookie },
        );
      const next =
        method === "email_recovery" ||
        (account.kind === "staff" && (await store.listPasskeys(account.id)).every((p) => p.revokedAt !== null))
          ? "/_enid/account?add-passkey=1"
          : safeNext(b.next);
      return json(200, { ok: true, next }, { "Set-Cookie": setCookie });
    },

    /* recovery codes */
    async "recovery/verify"(request, address) {
      await doors.signIn.attempt();
      doors.signIn.admit([limits.codeAddress, address], [limits.codeAll, "*"]);
      const b = await body(request, Bodies.recovery);
      const refused = async (reason: string) => {
        await doors.signIn.deny(`recovery_code:${reason}`);
        return json(401, { error: UNIFORM.codeRefused });
      };
      const code = normalizeRecoveryCode(b.code);
      if (!code) return refused("format");
      const used = await store.useRecoveryCode(await hashSecret(code));
      if (!used) return refused("unknown");
      const account = await store.getAccount(used.accountId);
      if (!account || account.disabledAt !== null) return refused("account");
      // Like a passkey, a recovery code proves the account is in its owner's hands: it cancels a
      // pending email recovery (the recovery mail promises this).
      const cancelled = await store.revokeEmailTokens(account.id, "recovery");
      const { setCookie } = await begin(request, account, "recovery_code");
      const left = await store.countRecoveryCodes(account.id);
      await audit("auth.sign_in", "allow", `recovery_code:${left}_left${cancelled ? ":recovery_cancelled" : ""}`, who(account), account.id);
      if (account.email)
        defer(
          sendEmail(
            account.email,
            `A recovery code was used on ${rp.name}`,
            `Someone signed in to your ${rp.name} account with a recovery code. ${left} codes are left.\n\nIf it was not you, sign in with your passkey, sign out everywhere, and make new recovery codes.`,
          ).catch(() => undefined),
        );
      return json(200, { ok: true, next: "/_enid/account?add-passkey=1", recoveryCodesLeft: left }, { "Set-Cookie": setCookie });
    },

    async "recovery/codes"(request) {
      await body(request, Bodies.empty);
      const { session, account, now } = await signedIn(request);
      const may = mayReplaceRecoveryCodes({ account, session, now });
      if (!may.ok) return refuseSetting(may.reason);
      const codes = newRecoveryCodes();
      await store.replaceRecoveryCodes(account.id, crypto.randomUUID(), await Promise.all(codes.canonical.map(hashSecret)));
      await audit("auth.recovery_codes", "allow", "replaced", who(account), account.id);
      return json(200, { ok: true, recoveryCodes: codes.shown });
    },

    /* sessions and passkeys */
    async "sign-out"(request) {
      await body(request, Bodies.empty);
      const c = await current(request);
      if (c) {
        await store.revokeSession(c.session.id);
        await audit("auth.sign_out", "allow", "this_session", who(c.account), c.session.id);
      }
      return json(200, { ok: true }, { "Set-Cookie": clear(SESSION_COOKIE, "Lax") });
    },

    async "sessions/revoke"(request) {
      const b = await body(request, Bodies.sessionRevoke);
      const { session, account } = await signedIn(request);
      if ("all" in b) {
        const ended = await endAccess(account.id);
        await audit("auth.sign_out", "allow", `everywhere:${ended.sessions}${suffix(ended)}`, who(account), account.id);
        const signedOut = { "Set-Cookie": clear(SESSION_COOKIE, "Lax") };
        if (!ended.agents)
          return agentsRemain("You are signed out everywhere", 'Sign in and choose "Sign out everywhere" again.', signedOut);
        return json(200, { ok: true, revoked: ended.sessions }, signedOut);
      }
      const mine = (await store.listSessions(account.id)).some((s) => s.id === b.id);
      if (!mine) throw new Refused(404, { error: "That session is not one of yours, or it has ended." });
      await store.revokeSession(b.id);
      await audit("auth.sign_out", "allow", "one_session", who(account), b.id);
      return json(200, { ok: true }, b.id === session.id ? { "Set-Cookie": clear(SESSION_COOKIE, "Lax") } : {});
    },

    async "passkeys/rename"(request) {
      const b = await body(request, Bodies.passkeyRename);
      const { account } = await signedIn(request);
      const label = plainText(b.label);
      if (!label) throw new Refused(400, { error: "Name the passkey with 1 to 80 characters of plain text.", reason: "bad_request" });
      if (!(await store.renamePasskey(b.id, account.id, label))) throw new Refused(404, { error: "That passkey is not one of yours." });
      return json(200, { ok: true });
    },

    async "passkeys/remove"(request) {
      const b = await body(request, Bodies.passkeyRemove);
      const { session, account, now } = await signedIn(request);
      const passkeys = await store.listPasskeys(account.id);
      if (!passkeys.some((p) => p.id === b.id && p.revokedAt === null))
        throw new Refused(404, { error: "That passkey is not one of yours." });
      const may = mayRemovePasskey({ account, session, passkeys, recoveryCodes: await store.countRecoveryCodes(account.id), now });
      if (!may.ok) return refuseSetting(may.reason);
      await store.revokePasskey(b.id, account.id);
      await audit("auth.passkey.remove", "allow", "step_up", who(account), b.id);
      return json(200, { ok: true });
    },

    /* the first owner, by the owner secret (P11) */
    async "owner/invite"(request, address) {
      if (!ownerSecret)
        throw new Refused(404, {
          error: "Owner enrollment is off. It needs ENID_OWNER_SECRET (32 or more characters) on a site that uses Enid Auth.",
        });
      await holdsOwnerSecret(request, address, doors.owner, ownerSecret);
      const token = newEmailToken();
      const t = await store.createEmailToken({
        purpose: "enroll",
        email: null,
        accountId: null,
        role: "owner",
        hash: await hashSecret(token),
        delayMs: 0,
        ttlMs: LIFETIMES.ownerEnrollMs,
      });
      await audit("auth.owner_invite", "allow", "owner", { type: "user", id: "owner" }, t.id);
      return json(201, { url: link("/_enid/sign-in/enroll", token), expiresAt: t.expiresAt });
    },

    /* the owner, vouched for by the service that hosts this site (T-65) */
    async "owner/sign-in"(request, address) {
      if (!ownerSecret || !host) throw hostOff();
      await holdsOwnerSecret(request, address, doors.host, ownerSecret);
      const b = await body(request, Bodies.ownerSignIn);
      const account = await hostedOwner();
      const token = newEmailToken();
      const t = await store.createEmailToken({
        purpose: b.passkey ? "host_passkey" : "host",
        email: null,
        accountId: account.id,
        role: null,
        hash: await hashSecret(token),
        delayMs: 0,
        ttlMs: LIFETIMES.hostLinkMs,
      });
      await audit("auth.host_sign_in", "allow", b.passkey ? "link:passkey" : "link", who(account), t.id);
      return json(201, {
        url: link(`/_enid/sign-in/host?next=${encodeURIComponent(safeNext(b.next))}`, token),
        expiresAt: t.expiresAt,
      });
    },

    async "host/verify"(request, address) {
      if (!host) throw hostOff();
      await doors.hostLink.attempt();
      doors.hostLink.admit([limits.linkAddress, address], [limits.linkAll, "*"]);
      const b = await body(request, Bodies.emailVerify);
      const unusable = async (reason: string) => {
        await doors.hostLink.deny(reason);
        return json(400, {
          error: `This way in has expired or was used already. Go back to ${host.name} and open the site again.`,
          reason: "link",
        });
      };
      if (!isEmailToken(b.token)) return unusable("format");
      const t = await store.consumeEmailToken(await hashSecret(b.token), ["host", "host_passkey"]);
      if (!t) return unusable("unusable");
      const account = t.accountId ? await store.getAccount(t.accountId) : null;
      if (!account || account.disabledAt !== null || account.kind !== "staff" || account.role !== "owner") return unusable("account");
      const method = t.purpose === "host_passkey" ? "host_passkey" : "host";
      // As a passkey sign-in here does, a ceremony there cancels a pending email recovery (P8).
      const cancelled = method === "host_passkey" ? await store.revokeEmailTokens(account.id, "recovery") : 0;
      const { setCookie } = await begin(request, account, method);
      await audit("auth.sign_in", "allow", `${method}${cancelled ? ":recovery_cancelled" : ""}`, who(account), account.id);
      return json(200, { ok: true, next: safeNext(b.next) }, { "Set-Cookie": setCookie });
    },

    /* a staff invite, by an owner or admin with step-up, through decide() */
    async invite(request) {
      if (!config.mailer) throw new Refused(404, { error: "Invites go by email, which is not set up on this site." });
      const b = await body(request, Bodies.invite);
      const { session, account } = await signedIn(request);
      const ctx = await adapter.policyContext(projectId, { type: actorOf(account).type, id: account.id, session: session.id }, SECURITY);
      // Who may invite, and which role they may give, is decide()'s (rule 3): policy.manage on a
      // security change, with step-up, and a role no higher than the inviter's own (grantsRole).
      const d = ctx
        ? decide({ ...ctx, capability: "policy.manage", classification: SECURITY, grantsRole: b.role })
        : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") {
        await audit("auth.invite", "deny", d.reason, who(account));
        if (d.reason === "step_up_required") return refuseSetting(d.reason);
        if (d.reason === "role_above_own")
          throw new Refused(403, { error: `You may invite people with your role (${account.role}) or a lower one.`, reason: d.reason });
        throw new Refused(403, { error: "Only an owner or admin may invite staff.", reason: d.reason });
      }
      const email = normalizeEmail(b.email);
      if (!email) throw new Refused(400, { error: "Enter an email address like name@example.com.", reason: "bad_request" });
      if (await store.findAccountByEmail(email))
        throw new Refused(409, { error: "An account with this address already exists here.", reason: "duplicate" });
      const token = newEmailToken();
      const t = await store.createEmailToken({
        purpose: "enroll",
        email,
        accountId: null,
        role: b.role,
        hash: await hashSecret(token),
        delayMs: 0,
        ttlMs: LIFETIMES.inviteMs,
      });
      await sendEmail(
        email,
        `You are invited to ${rp.name}`,
        `You are invited to help run ${rp.name} as ${b.role}. Open this link within 72 hours to make your passkey; it works once:\n\n${link("/_enid/sign-in/enroll", token)}\n\nIf you did not expect this, ignore it.`,
      );
      await audit("auth.invite", "allow", `role:${b.role}`, who(account), t.id);
      return json(201, { ok: true, expiresAt: t.expiresAt });
    },
  };

  const hostOff = () => new Refused(404, { error: "This site does not sign its owner in through a hosting service.", reason: "host_off" });

  /**
   * Refuses unless the request carries the owner secret. Per address first; then wrong secrets and
   * the right one have separate allowances across all addresses, so a flood of wrong secrets from
   * many addresses never locks the owner out. Refusals are unauthenticated and audit_log is
   * append-only: the first ten wrong secrets a minute get a row each; a rate-limited attempt gets
   * none; the rest are one summary row.
   */
  async function holdsOwnerSecret(request: Request, address: string, at: ReturnType<typeof door>, secret: string) {
    await at.attempt();
    at.admit([limits.ownerAddress, address]);
    const presented = request.headers.get("x-enid-owner-secret") ?? "";
    const [a, e] = await Promise.all([sha256(presented), sha256(secret)]);
    if (!presented || !equalBytes(a, e)) {
      at.admit([limits.ownerFailures, "*"]);
      await at.deny("bad_secret");
      throw new Refused(401, { error: "Send the owner secret in the X-Enid-Owner-Secret header (the site's ENID_OWNER_SECRET)." });
    }
    at.admit([limits.ownerAll, "*"]);
  }

  /**
   * The owner a hosting service signs in: the newest owner account the secret made, or a new
   * one. So a site's one owner keeps their account, with its passkeys and the assistants they
   * connected; where the secret made several, the one made last is the one that is signed in.
   */
  async function hostedOwner(): Promise<Account> {
    const [newest] = await store.listOwnersBySecret();
    if (newest) return newest;
    // One id for the project, so two first visits at once make one account.
    const h = await hashSecret(`enid-host-owner:${projectId}`);
    const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    try {
      return await store.createAccount({ id, kind: "staff", role: "owner", email: null, displayName: "" });
    } catch (e) {
      const made = await store.getAccount(id);
      if (made && made.disabledAt === null) return made;
      if (made) throw new Refused(403, { error: "The owner's account on this site is turned off.", reason: "disabled" });
      throw e;
    }
  }

  /** An enroll link that can still be used, or a refusal. */
  async function usableEnrollToken(token: string) {
    if (!isEmailToken(token)) throw new Refused(400, { error: UNIFORM.linkUnusable, reason: "link" });
    const t = await store.findEmailToken(await hashSecret(token));
    const now = (await store.now()).getTime();
    if (
      !t ||
      t.purpose !== "enroll" ||
      t.consumedAt ||
      t.revokedAt ||
      Date.parse(t.notBefore) > now ||
      Date.parse(t.expiresAt) <= now ||
      !t.role
    )
      throw new Refused(400, { error: UNIFORM.linkUnusable, reason: "link" });
    return t;
  }

  /** GET /_enid/auth/me: the signed-in account, its passkeys, sessions, and how many recovery codes are left. */
  async function me(request: Request): Promise<Response> {
    // A page of the host's own that has never loaded an Enid page gets the per-session token here,
    // so its posts pass the cross-site check (Secure, SameSite=Strict, readable by its script).
    const csrf: Record<string, string> = /^[A-Za-z0-9_-]{43}$/.test(readCookie(request, CSRF_COOKIE) ?? "")
      ? {}
      : { "Set-Cookie": `${CSRF_COOKIE}=${newCsrfToken()}; Path=/; Secure; SameSite=Strict` };
    const c = await current(request);
    if (!c) return json(401, { error: "Not signed in.", reason: "not_signed_in" }, csrf);
    const [passkeys, sessions, codes] = await Promise.all([
      store.listPasskeys(c.account.id),
      store.listSessions(c.account.id),
      store.countRecoveryCodes(c.account.id),
    ]);
    return json(
      200,
      {
        account: {
          id: c.account.id,
          kind: c.account.kind,
          role: c.account.role,
          email: c.account.email,
          displayName: c.account.displayName,
        },
        steppedUp: isSteppedUp(c.session, c.now),
        passkeys: passkeys
          .filter((p) => p.revokedAt === null)
          .map((p) => ({ id: p.id, label: p.label, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt, backedUp: p.backedUp })),
        sessions: sessions
          .filter((s) => sessionState(s, c.now) === "active")
          .map((s) => ({
            id: s.id,
            current: s.id === c.session.id,
            method: s.method,
            createdAt: s.createdAt,
            lastSeenAt: s.lastSeenAt,
            userAgent: s.userAgent,
          })),
        recoveryCodesLeft: codes,
      },
      csrf,
    );
  }

  return {
    adapter,
    async handle(request, context) {
      const url = new URL(request.url);
      if (request.method === "GET" || request.method === "HEAD") {
        const page = pageFor(request, { siteName: rp.name, email: Boolean(config.mailer), ...(host ? { host } : {}) });
        if (page) return page;
      }
      if (!url.pathname.startsWith(PREFIX)) return null;
      const route = url.pathname.slice(PREFIX.length);
      try {
        if (request.method === "GET" || request.method === "HEAD") {
          if (route === "me") return await me(request);
          return json(route in routes ? 405 : 404, {
            error: route in routes ? "Use POST." : `No Enid Auth route at ${url.pathname.slice(0, 100)}.`,
          });
        }
        if (request.method !== "POST") return json(405, { error: "Use POST." }, { Allow: "GET, POST" });
        const handler = Object.hasOwn(routes, route) ? routes[route] : undefined;
        if (!handler) return json(404, { error: `No Enid Auth route at ${url.pathname.slice(0, 100)}.` });
        const site = checkCrossSite(request, { allowedOrigins: config.allowedOrigins ?? [] });
        if (!site.ok) return json(403, { error: site.message, reason: site.reason });
        return await handler(request, context.address);
      } catch (e) {
        if (e instanceof Refused) return json(e.status, e.body, e.headers);
        throw e;
      }
    },
  };
}
