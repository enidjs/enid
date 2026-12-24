/**
 * Operator tokens (BUILD_PLAN M2-4; SECURITY-MODEL "Developer / CLI / coding agent"; threat T-07;
 * acceptance A2.4). Bearer tokens for the operator API, the operator MCP endpoint, and the CLI.
 *
 * - Minting. A signed-in user (a session, never another token) mints a token for one project,
 *   with scopes that are a subset of what decide() lets them do right now, for at most 24 hours
 *   (default 1 hour). The token is returned once; only its SHA-256 hash is stored.
 * - Verifying. A presented token must have the right shape, exist, belong to this project, be for
 *   this deployment (its audience, RFC 8707), and be neither revoked nor expired. Anything else is
 *   "invalid_token" (HTTP 401). Tokens are read from the Authorization header only, never a URL.
 * - Using. The caller becomes { type: "user", id, token }. tokenScoped narrows that user's current
 *   grants to the token's scopes, turns step-up off (a token is not a fresh sign-in), and checks
 *   revocation and expiry again on every decision. Services refuse token callers unless their
 *   policy is token-scoped (policy.ts).
 * - Connected agents (R1-2; threat T-63). A token minted with `agent` is for an outside agent: it gets
 *   a connection, which names the person who made it, and its caller is that agent
 *   ({ type: "delegate", id: the connection }), never the person. tokenScoped gives it the
 *   person's current grants, narrowed to the connection's and the token's scopes, and names the
 *   person with their role now; decide() then holds everything it writes for a person.
 * - Revoking. The token's own user, or anyone decide() allows policy.manage. Audited.
 */
import { z } from "zod";
import {
  Capability,
  CONNECTION_CAPABILITIES,
  decide,
  type AgentConnection,
  type ActorRef,
  type AuditEvent,
  type Classification,
  type Id,
  type OperatorToken,
  type PolicyContextProvider,
  type ProjectControl,
  type TokenStore,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { frozenAware, TOKEN_AWARE, type TokenAwareProvider } from "./policy";

export const TOKEN_PREFIX = "enid_";
const TOKEN_SHAPE = /^enid_[A-Za-z0-9_-]{43}$/;
/**
 * A connected agent's token has a form of its own, which a release from before connections refuses
 * as malformed: found by its hash there, it would act as the person.
 */
export const AGENT_TOKEN_PREFIX = "enid_agent_";
const AGENT_TOKEN_SHAPE = /^enid_agent_[A-Za-z0-9_-]{43}$/;
export const DEFAULT_TOKEN_TTL_SECONDS = 60 * 60;
export const MAX_TOKEN_TTL_SECONDS = 24 * 60 * 60;
/** What a connected agent may hold; a scope outside it is not dropped but refused, with a reason. */
const FOR_AGENTS: ReadonlySet<Capability> = new Set<Capability>(CONNECTION_CAPABILITIES);
/**
 * An agent's name is its own claim, shown to people who decide: one line, with nothing that hides
 * or reorders text (controls, format characters, separators, blank fillers).
 */
const HIDDEN_TEXT = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
export const AgentName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((v) => !HIDDEN_TEXT.test(v), "Use plain text, without control or invisible characters.");
/** Delegating a capability is judged as using it on ordinary content. */
const DELEGATE: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

export class TokenError extends Error {
  override name = "TokenError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const MintInput = z
  .object({
    scopes: z.array(Capability).min(1).max(16),
    ttlSeconds: z.number().int().min(60).max(MAX_TOKEN_TTL_SECONDS).optional(),
    /** Plain text: no control characters. */
    label: z
      .string()
      .max(80)
      .refine((v) => ![...v].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f), "Use plain text, without control characters.")
      .optional(),
    /** The outside agent this token is for, by name: its bearer is that agent, acting for you. */
    agent: AgentName.optional(),
  })
  .strict();
export type MintInput = z.infer<typeof MintInput>;

export type VerifyResult =
  | { ok: true; principal: ActorRef & { token: Id }; token: OperatorToken; connection?: AgentConnection }
  | { ok: false; error: "invalid_token"; description: string };

/** SHA-256 of a token, lowercase hex. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A prefix and 256 random bits, base64url: a token or a code, shown once and stored as its hash. */
export function newSecret(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${prefix}${b64}`;
}

const live = (x: { revokedAt: string | null; expiresAt: string }, at: Date): boolean =>
  !x.revokedAt && Date.parse(x.expiresAt) > at.getTime();

/**
 * The user's current grants, narrowed to the token's scopes, re-checked on every decision. For a
 * connected agent: its person's, narrowed to its connection's scopes too, naming the person.
 */
export function tokenScoped(policy: PolicyContextProvider, tokens: TokenStore): TokenAwareProvider {
  return {
    [TOKEN_AWARE]: true,
    async policyContext(projectId, actor, classification) {
      // A connected agent always acts through a token of its connection.
      if (!actor.token) return actor.type === "delegate" ? null : policy.policyContext(projectId, actor, classification);
      const [token, now] = await Promise.all([tokens.getToken(projectId, actor.token), tokens.now()]);
      if (!token || !live(token, now)) return null;
      if (actor.type === "delegate") {
        if (token.connection !== actor.id) return null;
        const connection = await tokens.getConnection(projectId, actor.id);
        if (!connection || !live(connection, now) || connection.person.id !== token.actor.id) return null;
        const theirs = await policy.policyContext(projectId, { type: "user", id: connection.person.id }, classification);
        if (!theirs || theirs.actor.type !== "user") return null;
        const { role } = theirs.actor;
        return {
          actor: { type: "delegate", id: connection.id, for: { type: "user", id: connection.person.id, ...(role ? { role } : {}) } },
          granted: theirs.granted.filter((c) => FOR_AGENTS.has(c) && connection.scopes.includes(c) && token.scopes.includes(c)),
          stepUp: false,
          ...(theirs.projectFrozen === undefined ? {} : { projectFrozen: theirs.projectFrozen }),
        };
      }
      // An agent's token never acts as its person.
      if (actor.type !== "user" || token.connection !== undefined || token.actor.id !== actor.id) return null;
      const ctx = await policy.policyContext(projectId, { type: actor.type, id: actor.id }, classification);
      if (!ctx) return null;
      return { ...ctx, granted: ctx.granted.filter((c) => token.scopes.includes(c)), stepUp: false };
    },
  };
}

export interface TokenServiceDeps {
  tokens: TokenStore;
  /** The host's provider, as for the other services. */
  policy: PolicyContextProvider;
  control: ProjectControl;
  /** This deployment's resource identifier (RFC 8707), e.g. "https://site.example". Tokens are bound to it. */
  audience: string;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => Date;
}

export function tokenService(deps: TokenServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const policy = frozenAware(deps.policy, deps.control);
  const audit = (projectId: Id, by: ActorRef, action: string, decision: "allow" | "deny", reason: string, target?: string) =>
    deps.audit({
      at: now().toISOString(),
      projectId,
      actor: { type: by.type, id: by.id },
      action,
      decision,
      reason,
      ...(target ? { target } : {}),
    });

  return {
    audience: deps.audience,

    /** Mints a token. Returns the token once, with its record. */
    async mint(projectId: Id, by: ActorRef, input: unknown): Promise<{ token: string; info: OperatorToken }> {
      if (by.token)
        throw new TokenError("token.from_token", "A token cannot mint another token. Sign in, then mint the token from your session.");
      if (by.type !== "user") throw new TokenError("token.not_user", "Only signed-in users mint operator tokens.");
      const parsed = MintInput.safeParse(input);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new TokenError(
          "input.invalid",
          `The token request does not match the contract (${issue ? `${issue.path.join(".") || "(request)"}: ${issue.message}` : "invalid"}). Send {"scopes": ["graph.read", ...], "ttlSeconds": 60..86400, "label": "..."}.`,
        );
      }
      const scopes = [...new Set(parsed.data.scopes)];
      const { agent } = parsed.data;
      const never = agent === undefined ? [] : scopes.filter((c) => !FOR_AGENTS.has(c));
      if (never.length)
        throw new TokenError(
          "token.agent_scope",
          `A connected agent never holds ${never.join(", ")}: it reads and proposes, and a person approves. Ask only for ${CONNECTION_CAPABILITIES.join(", ")}.`,
        );
      // Before the session is read, as for an agent that signs in: the store refuses it if they signed out everywhere since.
      const ends = agent === undefined ? 0 : await deps.tokens.signInEnds(projectId, by.id);
      const ctx = await policy.policyContext(projectId, by, DELEGATE);
      for (const capability of scopes) {
        const d = ctx ? decide({ ...ctx, capability, classification: DELEGATE }) : { decision: "deny" as const, reason: "unknown_actor" };
        if (d.decision !== "allow") {
          await audit(projectId, by, "token.mint", "deny", `${capability}:${d.reason}`);
          throw new PolicyDeniedError(d.reason);
        }
      }
      const ttlSeconds = parsed.data.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
      const connection =
        agent === undefined
          ? null
          : await deps.tokens.createConnection({ projectId, person: { type: "user", id: by.id }, name: agent, scopes, ttlSeconds, ends });
      if (agent !== undefined && !connection) {
        await audit(projectId, by, "token.mint", "deny", "signed_out_everywhere");
        throw new TokenError(
          "token.signed_out",
          "You were signed out everywhere, so the agent was not connected. Sign in and add it again.",
        );
      }
      if (connection) await audit(projectId, by, "agent.connect", "allow", `${connection.name}: ${scopes.join(" ")}`, connection.id);
      const token = newSecret(connection ? AGENT_TOKEN_PREFIX : TOKEN_PREFIX);
      const info = await deps.tokens.createToken({
        projectId,
        actor: { type: "user", id: by.id },
        scopes,
        audience: deps.audience,
        label: parsed.data.label ?? agent ?? "",
        ttlSeconds,
        hash: await hashToken(token),
        ...(connection ? { connection: connection.id } : {}),
      });
      await audit(projectId, by, "token.mint", "allow", scopes.join(" "), info.id);
      return { token, info };
    },

    /** Checks a presented bearer token for this project and deployment. */
    async verify(projectId: Id, presented: string): Promise<VerifyResult> {
      const invalid = (description: string): VerifyResult => ({ ok: false, error: "invalid_token", description });
      const agents = AGENT_TOKEN_SHAPE.test(presented);
      if (!agents && !TOKEN_SHAPE.test(presented))
        return invalid("The token is malformed. Mint a new one and send it as Authorization: Bearer <token>.");
      const [token, at] = await Promise.all([deps.tokens.findTokenByHash(await hashToken(presented)), deps.tokens.now()]);
      // The form and the row must agree on whose token it is.
      if (!token || agents !== (token.connection !== undefined)) return invalid("The token is not recognized. Mint a new one.");
      if (token.projectId !== projectId) return invalid("The token is for another project. Mint one for this project.");
      if (token.audience !== deps.audience) return invalid("The token is for another deployment. Mint one for this site.");
      if (token.revokedAt) return invalid("The token was revoked. Mint a new one.");
      if (Date.parse(token.expiresAt) <= at.getTime())
        return invalid(agents ? "The token has expired. Refresh it, or connect again." : "The token has expired. Mint a new one.");
      if (token.connection === undefined) return { ok: true, principal: { type: "user", id: token.actor.id, token: token.id }, token };
      const connection = await deps.tokens.getConnection(projectId, token.connection);
      if (!connection || !live(connection, at)) return invalid("This agent was disconnected from the site. Connect it again.");
      return { ok: true, principal: { type: "delegate", id: connection.id, token: token.id }, token, connection };
    },

    /**
     * Who a connected agent is, for a page that names it: what it calls itself and the person it
     * acts for. Null if there is no such connection. Shown where a change it proposed is shown, to
     * someone who may read the graph.
     */
    async agent(projectId: Id, by: ActorRef, id: Id): Promise<Pick<AgentConnection, "name" | "person"> | null> {
      const ctx = await policy.policyContext(projectId, by, DELEGATE);
      const d = ctx ? decide({ ...ctx, capability: "graph.read" }) : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      const c = await deps.tokens.getConnection(projectId, id);
      return c ? { name: c.name, person: { ...c.person } } : null;
    },

    /** The caller's own tokens in this project, newest first, without hashes. */
    async list(projectId: Id, by: ActorRef): Promise<OperatorToken[]> {
      const ctx = await policy.policyContext(projectId, by, DELEGATE);
      const d = ctx ? decide({ ...ctx, capability: "graph.read" }) : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      return by.type === "user" ? deps.tokens.listTokens(projectId, by.id) : [];
    },

    /**
     * Revokes a token: its own user may, or anyone decide() allows policy.manage. Revoking a
     * connected agent's token ends its connection, so the agent is out, whatever else it holds.
     */
    async revoke(projectId: Id, id: Id, by: ActorRef): Promise<{ revoked: boolean }> {
      const token = await deps.tokens.getToken(projectId, id);
      if (!token) throw new TokenError("token.missing", `Token ${id} is not in this project. List your tokens to find its id.`);
      const own = by.type === "user" && token.actor.id === by.id;
      if (!own) {
        const ctx = await policy.policyContext(projectId, by, DELEGATE);
        const d = ctx ? decide({ ...ctx, capability: "policy.manage" }) : { decision: "deny" as const, reason: "unknown_actor" };
        if (d.decision !== "allow") {
          await audit(projectId, by, "token.revoke", "deny", d.reason, id);
          throw new PolicyDeniedError(d.reason);
        }
      }
      const revoked = await deps.tokens.revokeToken(projectId, id);
      if (token.connection !== undefined && (await deps.tokens.revokeConnection(projectId, token.connection)))
        await audit(projectId, by, "agent.disconnect", "allow", own ? "own_connection" : "policy.manage", token.connection);
      await audit(projectId, by, "token.revoke", "allow", revoked ? (own ? "own_token" : "policy.manage") : "already_revoked", id);
      return { revoked };
    },
  };
}

export type TokenService = ReturnType<typeof tokenService>;
