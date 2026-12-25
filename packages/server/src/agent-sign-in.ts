/**
 * Sign-in for outside agents (Track R1-3; SPEC §11; SECURITY-MODEL R-AUTH, threats T-07, T-63,
 * T-64). Security-critical: change only with tests.
 *
 * A person pastes this site's address into an agent. The agent finds this authorization server
 * (OAuth 2.1, RFC 8414), sends the person here to say what it may do, and exchanges the answer for
 * tokens. It is the open standard only: nothing here knows one vendor from another.
 *
 * - Who the agent is. Its client_id is either the https address of a document it publishes about
 *   itself (a client ID metadata document), or one this site gave it (RFC 7591), which holds what
 *   it registered, so registering stores nothing. Either way its name is its own claim: what is
 *   shown as certain is only where it sends the person back to, and the host of its document.
 * - What a person allows. Only a signed-in person, only what decide() lets them do now, and only
 *   what a connected agent may hold (SIGN_IN_SCOPES): everything it proposes still waits.
 * - Codes. For one client, one redirect address and one PKCE challenge (S256 only); a minute; once.
 * - Tokens. The access token is an operator token of the connection (tokens.ts), for this site
 *   alone and fifteen minutes. The refresh token is used once and gives the next.
 * - Reuse. A code or refresh token presented a second time means two parties hold it, and nobody
 *   can tell which is the agent: the connection ends, and with it every token it has.
 * - Ending. Signing out everywhere, or recovering an account, ends its agents and what it allowed
 *   but no agent has used yet. The store decides, in one transaction, so nothing slips past it.
 * - Nothing is sent to an address before a person has decided. A request that is wrong in any way is
 *   explained on this site's own page, so this is no open redirect (RFC 9700 §4.11.2).
 *
 * Unknown parameters are ignored, as OAuth requires (RFC 6749 §3.1, RFC 7591 §2): the one boundary
 * here that does not refuse them.
 */
import { z } from "zod";
import {
  Capability,
  CONNECTION_CAPABILITIES,
  decide,
  type ActorRef,
  type AgentConnection,
  type AgentSignInStore,
  type AuditEvent,
  type Classification,
  type Id,
  type NewAgentTokens,
  type PolicyContextProvider,
  type ProjectControl,
  type TokenStore,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { windowLimiter } from "./frontdoor";
import { frozenAware } from "./policy";
import { AGENT_TOKEN_PREFIX, AgentName, hashToken, newSecret, TokenError } from "./tokens";

/** Where agents connect, and everything of their sign-in under it. */
export const CONNECT_PATH = "/_enid/connect";
export const AGENT_MCP_PATH = "/_enid/mcp";
export const SIGN_IN_CODE_PREFIX = "enid_code_";
export const REFRESH_TOKEN_PREFIX = "enid_refresh_";
/**
 * What a person may let an agent that signs in hold: what a connected agent may, without leads.read,
 * which would say it sees people's personal details. It never does (records.ts), so nobody is asked.
 */
export const SIGN_IN_SCOPES: readonly Capability[] = CONNECTION_CAPABILITIES.filter((c) => c !== "leads.read");
/** What an agent that names no scope is offered: reading the site and proposing page changes. */
export const DEFAULT_CONNECTION_SCOPES: readonly Capability[] = ["graph.read", "pages.write"];
export const SIGN_IN_LIFETIMES = {
  codeSeconds: 60,
  accessSeconds: 15 * 60,
  /** Unused for this long, a refresh token ends; each use gives a new one. */
  refreshSeconds: 30 * 24 * 60 * 60,
  /** A person allows an agent again after this, however often it is used. */
  connectionSeconds: 90 * 24 * 60 * 60,
} as const;
/** An authorization address longer than this is refused: sign-in could not bring the person back to it. */
export const MAX_AUTHORIZE_URL = 2048;
const MAX_CLIENT_ID = 1024;
const MAX_REDIRECT_URIS = 10;
const DOCUMENT_CACHE_MS = 5 * 60_000;

const GRANTABLE: ReadonlySet<string> = new Set<string>(SIGN_IN_SCOPES);
/** Letting an agent hold a capability is judged as using it on ordinary content. */
const DELEGATE: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const S256 = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636 §4.1. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

const base64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromBase64url = (s: string): Uint8Array => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const s256 = async (verifier: string) =>
  base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));

/* ---------------------------------------------------------------------------------------------- */
/* Addresses                                                                                      */
/* ---------------------------------------------------------------------------------------------- */

const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DNS_HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const parse = (s: string): URL | null => {
  // Printable ASCII only, so what is shown, stored and compared is what a browser opens.
  if (!/^[\x21-\x7e]+$/.test(s) || s.includes("\\")) return null;
  try {
    return new URL(s);
  } catch {
    return null;
  }
};

/** Why an address may not be where a person is sent back to, or null: https, or http to this machine. */
export function redirectProblem(uri: string): string | null {
  const u = parse(uri);
  if (!u || uri.length > 512) return "is not a web address of at most 512 characters";
  if (uri.includes("#")) return "has a fragment (#)";
  if (u.username || u.password) return "has a user name or password";
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) return null;
  if (u.protocol !== "https:") return "is not https (plain http only to this computer)";
  return DNS_HOST.test(u.hostname) ? null : "is not on a host name";
}

/**
 * Whether an address is one the agent registered: exactly, or, on this computer, the same on any
 * port, since an app picks a free one when it starts (RFC 8252 §7.3).
 */
export function redirectRegistered(registered: readonly string[], uri: string): boolean {
  if (redirectProblem(uri)) return false;
  if (registered.includes(uri)) return true;
  const u = parse(uri);
  if (!u || u.protocol !== "http:") return false;
  return registered.some((r) => {
    const q = parse(r);
    return !!q && q.protocol === "http:" && q.hostname === u.hostname && q.pathname === u.pathname && q.search === u.search;
  });
}

/** Whether a client_id has the form of a metadata document's address: https, a host name, a path, nothing hidden. */
export function isDocumentAddress(id: string): boolean {
  const u = parse(id);
  return (
    !!u &&
    id.length <= MAX_CLIENT_ID &&
    u.href === id &&
    u.protocol === "https:" &&
    u.pathname !== "/" &&
    !id.includes("#") &&
    !id.includes("?") &&
    !u.username &&
    !u.password &&
    DNS_HOST.test(u.hostname) &&
    // A name, never an address in numbers.
    /\.[a-z][a-z0-9-]*$/.test(u.hostname)
  );
}

/* ---------------------------------------------------------------------------------------------- */
/* Agents                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

export interface AgentClient {
  id: string;
  /** What it calls itself, or, without a usable name, its host. */
  name: string;
  redirectUris: string[];
  /** The host of the document it publishes about itself; null for one that registered here. */
  host: string | null;
}

/** The parts of a client's metadata used here (RFC 7591 §2); the rest is ignored, as it says to. */
const ClientMetadata = z.object({
  client_id: z.string().optional(),
  client_name: z.string().max(200).optional(),
  redirect_uris: z.array(z.string().max(2048)).min(1).max(50),
  token_endpoint_auth_method: z.string().max(64).optional(),
  client_secret: z.unknown().optional(),
});
const usable = (uris: readonly string[]) => [...new Set(uris.filter((u) => redirectProblem(u) === null))].slice(0, MAX_REDIRECT_URIS);
const nameOf = (claimed: string | undefined, fallback: string): string => {
  const n = AgentName.safeParse(claimed);
  return n.success ? n.data : fallback.slice(0, 80);
};
const hostOf = (uri: string) => new URL(uri).hostname;

const CLIENT_PREFIX = "enid_c_";
/** A registered client's id says what it registered. It grants nothing: anyone may register anything. */
const Registered = z.tuple([z.string().max(80)], z.string());
const registeredId = (name: string, uris: readonly string[]) =>
  `${CLIENT_PREFIX}${base64url(new TextEncoder().encode(JSON.stringify([name, ...uris])))}`;
function registeredClient(id: string): AgentClient | null {
  const body = id.slice(CLIENT_PREFIX.length);
  if (id.length > MAX_CLIENT_ID || !/^[A-Za-z0-9_-]+$/.test(body)) return null;
  try {
    const [claimed, ...uris] = Registered.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64url(body))));
    if (uris.length === 0 || usable(uris).length !== uris.length) return null;
    const client = { id, name: nameOf(claimed, hostOf(uris[0] as string)), redirectUris: uris, host: null };
    // One spelling each, so an id is never two clients.
    return client.name === claimed && registeredId(claimed, uris) === id ? client : null;
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* The service                                                                                    */
/* ---------------------------------------------------------------------------------------------- */

/** A request to connect, checked: it may be shown to a person. */
export interface SignInRequest {
  client: AgentClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  /** What the agent asked for, of what one may hold. */
  scopes: Capability[];
}

export type SignInCheck = { ok: true; request: SignInRequest } | { ok: false; problem: string };
export interface OAuthAnswer {
  status: number;
  body: Record<string, unknown>;
}

export interface AgentSignInDeps {
  store: AgentSignInStore & TokenStore;
  /** The host's provider, as for the other services. */
  policy: PolicyContextProvider;
  control: ProjectControl;
  /** This site's address (RFC 8707): the issuer, and what every token is for. */
  audience: string;
  audit: (event: AuditEvent) => Promise<void>;
  /**
   * Reads an agent's document at its address, as text, or throws. The host sends it through the
   * egress guard: to a public address only, with no redirect followed, and a small answer.
   */
  readDocument: (projectId: Id, url: string) => Promise<string>;
  /** Whether this site's storage keeps agents' sign-ins. Default: yes. */
  available?: () => Promise<boolean>;
  now?: () => Date;
}

export function agentSignIn(deps: AgentSignInDeps) {
  const now = deps.now ?? (() => new Date());
  const policy = frozenAware(deps.policy, deps.control);
  const issuer = deps.audience;
  const resource = `${issuer}${AGENT_MCP_PATH}`;
  /** Each refresh is kept (nothing deletes a token's row), so an agent in a loop is slowed down. */
  const refreshes = windowLimiter({ limit: 10, now: () => now().getTime() });
  const audit = (projectId: Id, by: ActorRef, action: string, decision: "allow" | "deny", reason: string, target?: string) =>
    deps.audit({
      at: now().toISOString(),
      projectId,
      actor: { type: by.type, id: by.id },
      action,
      decision,
      reason: reason.slice(0, 500),
      ...(target ? { target } : {}),
    });

  /* ---------- who the agent is ---------- */

  const documents = new Map<string, { client: AgentClient; until: number }>();
  async function documentClient(projectId: Id, id: string): Promise<AgentClient | string> {
    const known = documents.get(id);
    if (known && known.until > now().getTime()) return known.client;
    documents.delete(id);
    const host = hostOf(id);
    let text: string;
    try {
      text = await deps.readDocument(projectId, id);
    } catch (e) {
      console.error(`enid: could not read an agent's document at ${host}: ${e instanceof Error ? e.message : String(e)}`);
      return `This site could not read what the agent publishes about itself at ${host}. Try again in a minute.`;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const doc = ClientMetadata.safeParse(json);
    if (!doc.success || doc.data.client_id !== id || doc.data.client_secret !== undefined)
      return `What the agent publishes about itself at ${host} is not a client metadata document for this address.`;
    if ((doc.data.token_endpoint_auth_method ?? "none") !== "none")
      return `The agent at ${host} proves itself in a way this site does not take. It must be a public client that uses PKCE.`;
    const redirectUris = usable(doc.data.redirect_uris);
    if (!redirectUris.length) return `The agent at ${host} names no address this site may send you back to.`;
    const client: AgentClient = { id, name: nameOf(doc.data.client_name, host), redirectUris, host };
    if (documents.size >= 100) documents.delete(documents.keys().next().value as string);
    documents.set(id, { client, until: now().getTime() + DOCUMENT_CACHE_MS });
    return client;
  }

  /* ---------- what a person may let it do ---------- */

  /** Why this person may not let an agent do something, or null. Decided now, by decide(). */
  async function refusals(projectId: Id, by: ActorRef): Promise<Map<Capability, string>> {
    const out = new Map<Capability, string>();
    const ctx = by.type === "user" && !by.token ? await policy.policyContext(projectId, by, DELEGATE) : null;
    for (const capability of SIGN_IN_SCOPES) {
      const d = ctx ? decide({ ...ctx, capability, classification: DELEGATE }) : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") out.set(capability, d.reason);
    }
    return out;
  }

  const answerAt = (r: SignInRequest, answer: Record<string, string>): string => {
    const q = new URLSearchParams({ ...answer, ...(r.state === null ? {} : { state: r.state }), iss: issuer });
    return `${r.redirectUri}${r.redirectUri.includes("?") ? "&" : "?"}${q}`;
  };

  /* ---------- tokens ---------- */

  const failed = (error: string, description: string, status = 400): OAuthAnswer => ({
    status,
    body: { error, error_description: description },
  });
  const newPair = async () => {
    const access = newSecret(AGENT_TOKEN_PREFIX);
    const refresh = newSecret(REFRESH_TOKEN_PREFIX);
    const tokens: NewAgentTokens = {
      audience: deps.audience,
      access: { hash: await hashToken(access), ttlSeconds: SIGN_IN_LIFETIMES.accessSeconds },
      refresh: { hash: await hashToken(refresh), ttlSeconds: SIGN_IN_LIFETIMES.refreshSeconds },
    };
    const answer = (c: AgentConnection): OAuthAnswer => ({
      status: 200,
      body: {
        access_token: access,
        token_type: "Bearer",
        expires_in: SIGN_IN_LIFETIMES.accessSeconds,
        refresh_token: refresh,
        scope: c.scopes.join(" "),
      },
    });
    return { tokens, answer };
  };
  const again = "Ask the person to connect the agent again.";
  /** Two parties hold what only one may have: end the connection, whichever of them this is. */
  async function endReused(projectId: Id, connection: Id, what: "code" | "refresh_token"): Promise<void> {
    if (await deps.store.revokeConnection(projectId, connection))
      await audit(projectId, { type: "delegate", id: connection }, "agent.disconnect", "deny", `${what}_reused`, connection);
  }
  const forThisSite = (p: URLSearchParams) => p.getAll("resource").every((r) => [resource, issuer, `${issuer}/`].includes(r));
  /** The first of a parameter given exactly once; null when absent, repeated or empty. */
  const only = (p: URLSearchParams, name: string): string | null => {
    const all = p.getAll(name);
    return all.length === 1 && all[0] ? all[0] : null;
  };
  /** Whether the person a connection is for may still read this site: someone who left refreshes nothing. */
  const stillHere = async (projectId: Id, person: { type: "user"; id: Id }) => !(await refusals(projectId, person)).has("graph.read");

  async function exchange(projectId: Id, p: URLSearchParams): Promise<OAuthAnswer> {
    const [presented, clientId, redirectUri, verifier] = ["code", "client_id", "redirect_uri", "code_verifier"].map((n) => only(p, n));
    if (!presented || !clientId || !redirectUri || !verifier)
      return failed("invalid_request", "Send code, client_id, redirect_uri and code_verifier, each once.");
    const refused = failed("invalid_grant", `The code cannot be used: it is unknown, used, expired, or was for another request. ${again}`);
    const hash = await hashToken(presented);
    const code = await deps.store.findSignInCode(projectId, hash);
    // Everything the code was given for, before anything about it is said or changed.
    if (!code || code.audience !== deps.audience || code.clientId !== clientId || code.redirectUri !== redirectUri) return refused;
    if (!VERIFIER.test(verifier) || (await s256(verifier)) !== code.codeChallenge) return refused;
    if (code.connection) {
      await endReused(projectId, code.connection, "code");
      return refused;
    }
    if (!(await stillHere(projectId, code.person))) return refused;
    const { tokens, answer } = await newPair();
    const connection = await deps.store.redeemSignInCode(projectId, code.id, {
      ...tokens,
      connectionTtlSeconds: SIGN_IN_LIFETIMES.connectionSeconds,
    });
    if (!connection) {
      // Another request, with the same secret, used it at the same moment: as if it came a moment later.
      const used = (await deps.store.findSignInCode(projectId, hash))?.connection;
      if (used) await endReused(projectId, used, "code");
      return refused;
    }
    await audit(projectId, code.person, "agent.connect", "allow", `${connection.name}: ${connection.scopes.join(" ")}`, connection.id);
    return answer(connection);
  }

  async function refresh(projectId: Id, p: URLSearchParams): Promise<OAuthAnswer> {
    const presented = only(p, "refresh_token");
    const clientId = only(p, "client_id");
    if (!presented || !clientId) return failed("invalid_request", "Send refresh_token and client_id, each once.");
    const refused = failed("invalid_grant", `The refresh token cannot be used: it is unknown, used, expired, or was ended. ${again}`);
    const hash = await hashToken(presented);
    const token = await deps.store.findRefreshToken(projectId, hash);
    const connection = token && (await deps.store.getConnection(projectId, token.connection));
    if (!token || token.audience !== deps.audience || !connection || connection.clientId !== clientId) return refused;
    if (token.usedAt) {
      await endReused(projectId, connection.id, "refresh_token");
      return refused;
    }
    if (!(await stillHere(projectId, connection.person))) return refused;
    const admitted = refreshes.hit(connection.id);
    if (!admitted.ok) return failed("temporarily_unavailable", `Refreshed too often. Try again in ${admitted.retryAfter} seconds.`, 429);
    const { tokens, answer } = await newPair();
    const next = await deps.store.rotateRefreshToken(projectId, token.id, tokens);
    if (next) return answer(next);
    // Another request used it at the same moment, or it has just ended.
    if ((await deps.store.findRefreshToken(projectId, hash))?.usedAt) await endReused(projectId, connection.id, "refresh_token");
    return refused;
  }

  return {
    issuer,
    /** The address a person gives an agent. */
    resource,
    available: deps.available ?? (async () => true),

    /** Authorization server metadata (RFC 8414). */
    metadata(): Record<string, unknown> {
      const at = `${issuer}${CONNECT_PATH}`;
      return {
        issuer,
        authorization_endpoint: `${at}/authorize`,
        token_endpoint: `${at}/token`,
        registration_endpoint: `${at}/register`,
        revocation_endpoint: `${at}/revoke`,
        scopes_supported: [...SIGN_IN_SCOPES],
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: true,
      };
    },

    /**
     * Checks a request to connect. Call it only for a signed-in person: it may read the agent's
     * document from the network. A problem is a sentence for that person.
     */
    async check(projectId: Id, p: URLSearchParams): Promise<SignInCheck> {
      const no = (problem: string): SignInCheck => ({ ok: false, problem });
      for (const name of ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope"])
        if (p.getAll(name).length > 1) return no(`The agent's request gives ${name} more than once.`);
      const id = p.get("client_id") ?? "";
      const isDocument = isDocumentAddress(id);
      if (!isDocument && !id.startsWith(CLIENT_PREFIX))
        return no("The agent's request does not say who it is (client_id). Start again from the agent.");
      if (p.get("response_type") !== "code" || (p.get("response_mode") ?? "query") !== "query")
        return no('The agent asked for an answer this site does not give. It must ask for response_type "code".');
      const codeChallenge = p.get("code_challenge") ?? "";
      if (p.get("code_challenge_method") !== "S256" || !S256.test(codeChallenge))
        return no('The agent\'s request is not protected. It must send a PKCE code_challenge with code_challenge_method "S256".');
      if (!forThisSite(p)) return no(`The agent asked to connect to another site. This one is ${resource}.`);
      const client = isDocument ? await documentClient(projectId, id) : registeredClient(id);
      if (client === null) return no("This site does not know the agent. Remove the connection in the agent, and add it again.");
      if (typeof client === "string") return no(client);
      const redirectUri = p.get("redirect_uri") ?? "";
      if (!redirectRegistered(client.redirectUris, redirectUri))
        return no(`${client.name} asked to send you back to an address it did not register. Nothing was allowed.`);
      const asked = (p.get("scope") ?? "").split(" ").filter(Boolean);
      const scopes = SIGN_IN_SCOPES.filter((c) => asked.includes(c));
      // Reading comes with everything else: an agent cannot change what it cannot see.
      const wanted = new Set<Capability>(scopes.length ? ["graph.read", ...scopes] : DEFAULT_CONNECTION_SCOPES);
      const request: SignInRequest = {
        client,
        redirectUri,
        codeChallenge,
        state: p.get("state"),
        scopes: SIGN_IN_SCOPES.filter((c) => wanted.has(c)),
      };
      return { ok: true, request };
    },

    /** What this person may let an agent do now, in the order shown. */
    async grantable(projectId: Id, by: ActorRef): Promise<Capability[]> {
      const no = await refusals(projectId, by);
      return SIGN_IN_SCOPES.filter((c) => !no.has(c));
    },

    /** The person allows it: where to send them, with a code for the agent to exchange once. */
    async allow(projectId: Id, by: ActorRef, r: SignInRequest, chosen: readonly string[]): Promise<{ redirect: string }> {
      if (by.type !== "user" || by.token)
        throw new TokenError("connect.not_a_person", "Only a person signed in to this site connects an agent.");
      if (chosen.some((c) => !GRANTABLE.has(c)))
        throw new TokenError("connect.scope", `A connected agent may hold only ${SIGN_IN_SCOPES.join(", ")}.`);
      const scopes = SIGN_IN_SCOPES.filter((c) => c === "graph.read" || chosen.includes(c));
      // Before refusals(), which reads the person's session as it is now: one that still works was
      // ended, if at all, after this was read, and then the store refuses the code.
      const ends = await deps.store.signInEnds(projectId, by.id);
      const no = await refusals(projectId, by);
      for (const c of scopes) {
        const reason = no.get(c);
        if (reason) {
          await audit(projectId, by, "agent.allow", "deny", `${c}:${reason}`);
          throw new PolicyDeniedError(reason);
        }
      }
      const code = newSecret(SIGN_IN_CODE_PREFIX);
      const stored = await deps.store.createSignInCode({
        projectId,
        person: { type: "user", id: by.id },
        clientId: r.client.id,
        name: r.client.name,
        redirectUri: r.redirectUri,
        codeChallenge: r.codeChallenge,
        scopes,
        audience: deps.audience,
        hash: await hashToken(code),
        ttlSeconds: SIGN_IN_LIFETIMES.codeSeconds,
        ends,
      });
      if (!stored) {
        await audit(projectId, by, "agent.allow", "deny", "signed_out_everywhere");
        throw new TokenError(
          "connect.signed_out",
          "You were signed out everywhere while you answered. Sign in, and start again from the agent.",
        );
      }
      await audit(projectId, by, "agent.allow", "allow", `${r.client.name} at ${new URL(r.redirectUri).host}: ${scopes.join(" ")}`);
      return { redirect: answerAt(r, { code }) };
    },

    /** The person does not: where to send them. */
    decline: (r: SignInRequest): { redirect: string } => ({
      redirect: answerAt(r, { error: "access_denied", error_description: "The person did not allow it." }),
    }),

    /** The token endpoint (RFC 6749 §3.2), for a code or a refresh token. */
    async token(projectId: Id, p: URLSearchParams): Promise<OAuthAnswer> {
      if (!forThisSite(p)) return failed("invalid_target", `This site gives tokens for ${resource} only.`);
      const type = only(p, "grant_type");
      if (type === "authorization_code") return exchange(projectId, p);
      if (type === "refresh_token") return refresh(projectId, p);
      return failed(type ? "unsupported_grant_type" : "invalid_request", "Send grant_type authorization_code or refresh_token.");
    },

    /** Dynamic client registration (RFC 7591), for an agent with no document. Stores nothing. */
    register(input: unknown): OAuthAnswer {
      const parsed = ClientMetadata.safeParse(input);
      if (!parsed.success)
        return failed("invalid_client_metadata", 'Send {"client_name": "...", "redirect_uris": ["https://..."]} as JSON.');
      const uris = usable(parsed.data.redirect_uris);
      if (!uris.length)
        return failed(
          "invalid_redirect_uri",
          `No redirect address can be used: ${parsed.data.redirect_uris[0]?.slice(0, 200)} ${redirectProblem(parsed.data.redirect_uris[0] ?? "")}. Use https, or http to localhost.`,
        );
      const name = nameOf(parsed.data.client_name, hostOf(uris[0] as string));
      const id = registeredId(name, uris);
      if (id.length > MAX_CLIENT_ID) return failed("invalid_client_metadata", "Register fewer or shorter redirect addresses.");
      return {
        status: 201,
        body: {
          client_id: id,
          client_id_issued_at: Math.floor(now().getTime() / 1000),
          client_name: name,
          redirect_uris: uris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
      };
    },

    /** Token revocation (RFC 7009): either of an agent's tokens ends its connection. Always answers the same. */
    async revoke(projectId: Id, p: URLSearchParams): Promise<void> {
      const presented = only(p, "token");
      if (!presented) return;
      const hash = await hashToken(presented);
      const access = await deps.store.findTokenByHash(hash);
      const refreshToken = await deps.store.findRefreshToken(projectId, hash);
      const id =
        (refreshToken?.audience === deps.audience ? refreshToken.connection : undefined) ??
        (access?.projectId === projectId && access.audience === deps.audience ? access.connection : undefined);
      const connection = id && (await deps.store.getConnection(projectId, id));
      if (!connection || connection.clientId === undefined) return;
      const client = only(p, "client_id");
      if (client !== null && client !== connection.clientId) return;
      if (await deps.store.revokeConnection(projectId, connection.id))
        await audit(projectId, { type: "delegate", id: connection.id }, "agent.disconnect", "allow", "by_the_agent", connection.id);
    },

    /** The agents connected now: this person's own, and everyone's for someone who manages access. */
    async connections(projectId: Id, by: ActorRef): Promise<{ connections: AgentConnection[]; everyone: boolean }> {
      const ctx = by.token ? null : await policy.policyContext(projectId, by, DELEGATE);
      const may = (capability: Capability) => (ctx ? decide({ ...ctx, capability, classification: DELEGATE }) : null);
      const read = may("graph.read");
      if (read?.decision !== "allow") throw new PolicyDeniedError(read?.reason ?? "unknown_actor");
      const everyone = may("policy.manage")?.decision === "allow";
      return { connections: await deps.store.listConnections(projectId, everyone ? null : by.id), everyone };
    },

    /**
     * Ends every connection of one person, and every approval of theirs that no agent has used yet:
     * they signed out everywhere, or recovered their account, so whoever else was in must not stay in
     * through an agent. The host's sign-in decides when, after it has ended the sessions; nobody else
     * calls it. When it throws, nothing may be said to have ended.
     */
    async endAll(projectId: Id, person: Id): Promise<number> {
      const ended = await deps.store.endAgentsOf(projectId, person);
      for (const id of ended)
        await audit(projectId, { type: "user", id: person }, "agent.disconnect", "allow", "signed_out_everywhere", id);
      return ended.length;
    },

    /** Ends a connection at once: its own person may, or anyone decide() allows policy.manage. */
    async disconnect(projectId: Id, id: Id, by: ActorRef): Promise<{ disconnected: boolean }> {
      const connection = await deps.store.getConnection(projectId, id);
      if (!connection) throw new TokenError("connection.missing", "This agent is not connected to this site.");
      const own = by.type === "user" && !by.token && connection.person.id === by.id;
      if (!own) {
        const ctx = by.token ? null : await policy.policyContext(projectId, by, DELEGATE);
        const d = ctx ? decide({ ...ctx, capability: "policy.manage" }) : { decision: "deny" as const, reason: "unknown_actor" };
        if (d.decision !== "allow") {
          await audit(projectId, by, "agent.disconnect", "deny", d.reason, id);
          throw new PolicyDeniedError(d.reason);
        }
      }
      const disconnected = await deps.store.revokeConnection(projectId, id);
      if (disconnected) await audit(projectId, by, "agent.disconnect", "allow", own ? "own_connection" : "policy.manage", id);
      return { disconnected };
    },
  };
}

export type AgentSignIn = ReturnType<typeof agentSignIn>;
