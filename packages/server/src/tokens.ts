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
 * - Connecting an agent. A token minted with an agent's name makes its caller that agent, an
 *   outside caller acting for the user: { type: "external-agent", id: "claude:<user>", token }. It
 *   holds what the user may do now, within the token's scopes, and no more than decide() gives an
 *   outside caller: it proposes changes that wait for a person, and never publishes, approves, or
 *   rolls back. A token is one or the other for its whole life, and is refused as the other.
 * - Revoking. The token's own user, or anyone decide() allows policy.manage. Audited.
 */
import { z } from "zod";
import {
  AgentName,
  agentTokenOwner,
  Capability,
  connectedAgentId,
  decide,
  Id as IdSchema,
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
export const DEFAULT_TOKEN_TTL_SECONDS = 60 * 60;
export const MAX_TOKEN_TTL_SECONDS = 24 * 60 * 60;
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
    /** Makes the token an agent's own, e.g. "claude": what it does is recorded as the agent, acting for you. */
    agent: AgentName.optional(),
    /** Plain text: no control characters. */
    label: z
      .string()
      .max(80)
      .refine((v) => ![...v].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f), "Use plain text, without control characters.")
      .optional(),
  })
  .strict();
export type MintInput = z.infer<typeof MintInput>;

export type VerifyResult =
  { ok: true; principal: ActorRef & { token: Id }; token: OperatorToken } | { ok: false; error: "invalid_token"; description: string };

/** SHA-256 of a token, lowercase hex. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${TOKEN_PREFIX}${b64}`;
}

/** The user's current grants, narrowed to the token's scopes, re-checked on every decision. */
export function tokenScoped(policy: PolicyContextProvider, tokens: TokenStore): TokenAwareProvider {
  return {
    [TOKEN_AWARE]: true,
    async policyContext(projectId, actor, classification) {
      if (!actor.token) return policy.policyContext(projectId, actor, classification);
      const [token, now] = await Promise.all([tokens.getToken(projectId, actor.token), tokens.now()]);
      if (!token || token.revokedAt || Date.parse(token.expiresAt) <= now.getTime()) return null;
      // An agent's token acts only as that agent, and a user's only as that user.
      const isAgent = token.agent !== undefined;
      if (actor.type !== (isAgent ? "external-agent" : "user")) return null;
      if (actor.id !== (isAgent ? connectedAgentId(token.agent as string, token.actor.id) : token.actor.id)) return null;
      const user = await policy.policyContext(projectId, { type: "user", id: token.actor.id }, classification);
      if (!user) return null;
      const ctx = { ...user, stepUp: false };
      if (isAgent) {
        // Never more than its person: what decide() refuses them for this change, the agent does not
        // hold either. What is left is decided as an outside caller's.
        const granted = token.scopes.filter(
          (capability) => decide({ ...ctx, capability, ...(classification ? { classification } : {}) }).decision !== "deny",
        );
        return { ...ctx, actor: { type: "external-agent", id: actor.id, tier: "identified" }, granted };
      }
      return { ...ctx, granted: ctx.granted.filter((c) => token.scopes.includes(c)) };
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
          `The token request does not match the contract (${issue ? `${issue.path.join(".") || "(request)"}: ${issue.message}` : "invalid"}). Send {"scopes": ["graph.read", ...], "ttlSeconds": 60..86400, "label": "...", "agent": "claude"} (agent only for a token an agent will hold).`,
        );
      }
      const scopes = [...new Set(parsed.data.scopes)];
      const { agent } = parsed.data;
      if (agent !== undefined) {
        const id = connectedAgentId(agent, by.id);
        if (!IdSchema.safeParse(id).success || agentTokenOwner(agent, by.id).length > 128)
          throw new TokenError("input.invalid", `"${id}" is too long to name the agent and you together. Give the agent a shorter name.`);
        // What decide() refuses every outside caller is refused here, not when the agent first tries it.
        const refused = scopes.filter(
          (capability) =>
            decide({
              actor: { type: "external-agent", id, tier: "identified" },
              granted: [capability],
              capability,
              classification: DELEGATE,
            }).decision === "deny",
        );
        if (refused.length) {
          await audit(projectId, by, "token.mint", "deny", `agent:${refused.join(" ")}`);
          throw new TokenError(
            "token.agent_scope",
            `An agent's token cannot hold ${refused.join(", ")}: a person publishes, rolls back, and changes settings. Leave ${refused.length === 1 ? "it" : "them"} out; the agent proposes changes, and you approve them.`,
          );
        }
      }
      const ctx = await policy.policyContext(projectId, by, DELEGATE);
      for (const capability of scopes) {
        const d = ctx ? decide({ ...ctx, capability, classification: DELEGATE }) : { decision: "deny" as const, reason: "unknown_actor" };
        if (d.decision !== "allow") {
          await audit(projectId, by, "token.mint", "deny", `${capability}:${d.reason}`);
          throw new PolicyDeniedError(d.reason);
        }
      }
      const token = newToken();
      const hash = await hashToken(token);
      const info = await deps.tokens.createToken({
        projectId,
        actor: { type: "user", id: by.id },
        ...(agent !== undefined ? { agent } : {}),
        scopes,
        audience: deps.audience,
        label: parsed.data.label ?? "",
        ttlSeconds: parsed.data.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS,
        hash,
      });
      // A store that loses the agent's name would let the agent act as the person, so what it reads
      // back is checked, by both ways a token is read.
      if (agent !== undefined) {
        const read = [info, await deps.tokens.findTokenByHash(hash), await deps.tokens.getToken(projectId, info.id)];
        if (read.some((t) => t?.agent !== agent || t.actor.id !== by.id)) {
          await deps.tokens.revokeToken(projectId, info.id);
          throw new Error(
            "The token store did not keep the agent's name, so the token was revoked. Store OperatorToken.agent, and return it from createToken, findTokenByHash, and getToken.",
          );
        }
      }
      await audit(projectId, by, "token.mint", "allow", `${agent !== undefined ? `agent:${agent} ` : ""}${scopes.join(" ")}`, info.id);
      return { token, info };
    },

    /** Checks a presented bearer token for this project and deployment. */
    async verify(projectId: Id, presented: string): Promise<VerifyResult> {
      const invalid = (description: string): VerifyResult => ({ ok: false, error: "invalid_token", description });
      if (!TOKEN_SHAPE.test(presented))
        return invalid("The token is malformed. Mint a new one and send it as Authorization: Bearer <token>.");
      const [token, at] = await Promise.all([deps.tokens.findTokenByHash(await hashToken(presented)), deps.tokens.now()]);
      if (!token) return invalid("The token is not recognized. Mint a new one.");
      if (token.projectId !== projectId) return invalid("The token is for another project. Mint one for this project.");
      if (token.audience !== deps.audience) return invalid("The token is for another deployment. Mint one for this site.");
      if (token.revokedAt) return invalid("The token was revoked. Mint a new one.");
      if (Date.parse(token.expiresAt) <= at.getTime()) return invalid("The token has expired. Mint a new one.");
      const who =
        token.agent !== undefined
          ? { type: "external-agent" as const, id: connectedAgentId(token.agent, token.actor.id) }
          : { type: "user" as const, id: token.actor.id };
      return { ok: true, principal: { ...who, token: token.id }, token };
    },

    /** The caller's own tokens in this project, newest first, without hashes. */
    async list(projectId: Id, by: ActorRef): Promise<OperatorToken[]> {
      const ctx = await policy.policyContext(projectId, by, DELEGATE);
      const d = ctx ? decide({ ...ctx, capability: "graph.read" }) : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      return by.type === "user" ? deps.tokens.listTokens(projectId, by.id) : [];
    },

    /** Revokes a token: its own user may, or anyone decide() allows policy.manage. */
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
      await audit(projectId, by, "token.revoke", "allow", revoked ? (own ? "own_token" : "policy.manage") : "already_revoked", id);
      return { revoked };
    },
  };
}

export type TokenService = ReturnType<typeof tokenService>;
