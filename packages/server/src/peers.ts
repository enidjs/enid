/**
 * Other sites: whose key signed a request, and whether it was seen before (BUILD_PLAN M4-8;
 * SPEC §11.3; threats T-11, T-20, T-21, T-23). Security-critical: change only with tests.
 *
 * - peerKeys reads another site's public keys from https://<domain>/_enid/jwks.json, through the
 *   egress guard: a guard for that one domain, so a request that names a private address, a
 *   metadata endpoint, or a model provider goes nowhere. No redirects, 64 KiB, 5 seconds.
 *   Keys are used for five minutes, then read again; when they cannot be read, nothing from that
 *   site is accepted. A key id that is not there is looked for again at most every 30 seconds,
 *   and domains this site has no connection with are read at most 30 times a minute in all, whoever
 *   names them. A connected site does not share that, and its keys are the last to be dropped.
 * - signedRequests is the one way in for a signed request: signature, then policy (the caller's
 *   judge), then the nonce, in that order. Only when all three pass does it hand over the request.
 *   The nonce is recorded last, and only for a request that is truly from that site, so nobody can
 *   use up another site's nonces; of many copies arriving at once, one is accepted.
 * - A site sends at most LINK_LIMITS.perMinute requests a minute. One this site has no connection
 *   with sends strangerPerMinute, and all of those together strangersPerMinute, since each request
 *   that gets further writes rows. More are refused before policy, and their nonces are not recorded.
 * - A refusal says what the sender can fix, and nothing of this site's network or settings.
 * - Every refusal is audited. Before a request is known to be from its sender, anybody can cause
 *   one, so those rows are bounded: ten a minute, then one row with the count (as T-42).
 */
import {
  LINK_LIMITS,
  PEER_KEYS_TTL_MS,
  SitePublicJwk,
  isSiteDomain,
  siteDomain,
  type Actor,
  type AuditEvent,
  type ExchangeStore,
  type Id,
  type VerifiedRequest,
} from "@enidjs/core";
import { z } from "zod";
import { APP_CALLER, EgressError, egressGuard, type EgressCaller, type EgressGuardDeps } from "./egress";
import { refusalAudits, windowLimiter, type UnauditedRefusals } from "./frontdoor";
import { readSignature, signatureMatches, SignatureError, type ReceivedRequest, type SignatureProblem } from "./signatures";
import { keyThumbprint } from "./site-keys";

const RETRY_MS = 30_000;
const MAX_PEERS = 1000;
/** Reads a minute of the keys of sites with no connection here: a request can name any domain, so this bounds what one can cause. */
const STRANGER_READS_PER_MINUTE = 30;
const PEER_CALLER: EgressCaller = Object.freeze({
  ...APP_CALLER,
  actor: Object.freeze({ type: "system", id: "system:peer-keys" }) as Actor,
});

export class PeerKeysError extends Error {
  override name = "PeerKeysError";
}

const Published = z.object({ keys: z.array(z.unknown()).max(50) }).strict();

/**
 * The y coordinates of Ed25519's points of small order, sign bit cleared. "Signatures" under such a
 * key can be made by anyone, for any message, so a site that publishes one is not believed.
 */
const SMALL_ORDER: ReadonlySet<string> = new Set([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);
function smallOrder(x: string): boolean {
  const bytes = Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  bytes[31] = (bytes[31] as number) & 0x7f;
  return SMALL_ORDER.has([...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""));
}

/** The usable keys of a published key set, by id. A key that is not exactly a site key is left out. */
export async function readKeySet(body: unknown): Promise<Map<string, SitePublicJwk>> {
  const set = Published.safeParse(body);
  if (!set.success) throw new PeerKeysError('A key set is {"keys": [...]} with at most 50 keys and nothing else.');
  const keys = new Map<string, SitePublicJwk>();
  for (const raw of set.data.keys) {
    const key = SitePublicJwk.safeParse(raw);
    if (key.success && !smallOrder(key.data.x) && (await keyThumbprint(key.data.x)) === key.data.kid) keys.set(key.data.kid, key.data);
  }
  return keys;
}

export type PeerKeysDeps = Pick<EgressGuardDeps, "projectId" | "resolve" | "transport" | "audit" | "refuseHosts"> & {
  now?: () => Date;
  /** Whether this site has a connection with that one, or asked for one: then strangers cannot use up its look-ups. */
  known?: (domain: string) => Promise<boolean>;
};

interface Peer {
  fetch: ReturnType<ReturnType<typeof egressGuard>["fetchFor"]>;
  keys: Map<string, SitePublicJwk>;
  readAt: number;
  triedAt: number;
  failed: boolean;
  reading: Promise<void> | null;
  /** Whether it was connected when its keys were last read. */
  connected: boolean;
}

/** Other sites' public keys, read from their own domains and kept for a few minutes. */
export function peerKeys(deps: PeerKeysDeps) {
  const now = () => (deps.now?.() ?? new Date()).getTime();
  const peers = new Map<string, Peer>();
  const strangers = windowLimiter({ limit: STRANGER_READS_PER_MINUTE, now });

  function add(domain: string): Peer {
    const { now: clock, known, ...guard } = deps;
    void known;
    const p: Peer = {
      fetch: egressGuard({ ...guard, ...(clock ? { now: clock } : {}), allow: [domain] }).fetchFor(PEER_CALLER),
      keys: new Map(),
      readAt: Number.NEGATIVE_INFINITY,
      triedAt: Number.NEGATIVE_INFINITY,
      failed: false,
      reading: null,
      connected: false,
    };
    // Full: the oldest goes, a site with no connection before a connected one.
    if (peers.size >= MAX_PEERS) {
      let oldest: string | undefined;
      for (const [name, q] of peers) {
        oldest ??= name;
        if (q.connected) continue;
        oldest = name;
        break;
      }
      if (oldest !== undefined) peers.delete(oldest);
    }
    peers.set(domain, p);
    return p;
  }
  const fresh = (p: Peer) => now() - p.readAt < PEER_KEYS_TTL_MS;
  /** Whether its keys may be read again now. */
  const due = (p: Peer | undefined) => !p || now() - p.triedAt >= RETRY_MS || (!fresh(p) && !p.failed);

  async function read(domain: string, p: Peer): Promise<void> {
    p.triedAt = now();
    p.failed = true;
    const res = await p.fetch({ url: `https://${domain}/_enid/jwks.json`, redirects: 0, timeoutMs: 5000, maxBytes: 64 * 1024 });
    if (res.status !== 200) throw new PeerKeysError(`${domain} answered ${res.status} for its public keys.`);
    p.keys = await readKeySet(res.json());
    p.readAt = p.triedAt;
    p.failed = false;
  }

  return {
    /** A site's public key by id, or null when that site does not publish it. Throws PeerKeysError when its keys cannot be read. */
    async key(domain: string, keyId: string): Promise<SitePublicJwk | null> {
      if (!isSiteDomain(domain)) throw new PeerKeysError("A site is named by its domain, such as hotel.example.");
      let p = peers.get(domain);
      if (!(p && fresh(p) && p.keys.has(keyId))) {
        if (!p?.reading && due(p)) {
          const connected = (await deps.known?.(domain)) === true;
          // Another request may have begun the same read meanwhile.
          p = peers.get(domain);
          if (!p?.reading && due(p)) {
            if (!connected && !strangers.hit("*").ok)
              throw new PeerKeysError(
                "Too many sites this one is not connected with were looked up in the last minute. Try again in a minute.",
              );
            const reading = (p ??= add(domain));
            reading.connected = connected;
            reading.reading = read(domain, reading).finally(() => (reading.reading = null));
          }
        }
        try {
          await p?.reading;
        } catch (e) {
          // Whoever sent the request reads this: what the guard found (an address, say) is for the audit log only.
          const why =
            e instanceof PeerKeysError
              ? e.message
              : e instanceof EgressError
                ? "it could not be reached at a public address."
                : "its answer is not a key set.";
          throw new PeerKeysError(`The public keys of ${domain} could not be read: ${why}`, { cause: e });
        }
        if (!p || !fresh(p))
          throw new PeerKeysError(`The public keys of ${domain} could not be read a moment ago. Try again in 30 seconds.`);
      }
      return p.keys.get(keyId) ?? null;
    },
  };
}

export type PeerKeys = ReturnType<typeof peerKeys>;

/* ------------------------------------------------------------------------------------------ */
/* Receiving                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export type RefusalCode =
  SignatureProblem | "unknown_key" | "wrong_signature" | "keys_unavailable" | "own_site" | "replayed" | "denied" | "too_many";

/** What the receiver's policy says about a verified request. It decides only: it must change nothing. */
export interface Judgement {
  allow: boolean;
  /** decide()'s reason. */
  reason: string;
  linkId?: string;
  /** The record of consent the request carries for personal data (M4-10): kept with the exchange. */
  consentRef?: string;
}

export type Received =
  | { ok: true; request: VerifiedRequest; linkId: string | null }
  | {
      ok: false;
      /** 401 for a signature, 403 for policy, 409 for a replay, 429 for too many, 503 when the sender's keys cannot be read. */
      status: 401 | 403 | 409 | 429 | 503;
      code: RefusalCode;
      error: string;
    };

export interface SignedRequestsDeps {
  projectId: Id;
  /** This site's own public address. */
  site: string;
  keys: PeerKeys;
  exchanges: ExchangeStore;
  /** Whether this site has a connection with that one, or asked for one. Without this, no site has. */
  known?: (domain: string) => Promise<boolean>;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => Date;
  /** Runs fn after ms (default: an unref'd setTimeout). For tests. */
  schedule?: (fn: () => void, ms: number) => void;
}

export function signedRequests(deps: SignedRequestsDeps) {
  const now = deps.now ?? (() => new Date());
  const audit = (
    actor: Actor,
    action: string,
    decision: "allow" | "deny",
    reason: string,
    more: { target?: string; inputHash?: string } = {},
  ) => deps.audit({ at: now().toISOString(), projectId: deps.projectId, actor, action, decision, reason, ...more });
  const NOBODY: Actor = { type: "external-agent", id: "unverified", tier: "anonymous" };
  const summary = (ended: UnauditedRefusals) =>
    audit(NOBODY, "site.request", "deny", `refusals_not_audited ${ended.count} since ${new Date(ended.since).toISOString()}`);
  const refusals = refusalAudits({
    limit: 10,
    windowMs: 60_000,
    now: () => now().getTime(),
    ...(deps.schedule ? { schedule: deps.schedule } : {}),
    onWindowEnd: summary,
  });

  const limiter = (limit: number) => windowLimiter({ limit, now: () => now().getTime() });
  const perPeer = limiter(LINK_LIMITS.perMinute);
  const perStranger = limiter(LINK_LIMITS.strangerPerMinute);
  const allStrangers = limiter(LINK_LIMITS.strangersPerMinute);

  return {
    /**
     * Checks a signed request for one action. `judge` applies policy to the sender (decide(), its
     * link and scopes) and must change nothing: a copy of the request is judged too, before its
     * nonce is found to be used. Act on the request only when this answers ok.
     */
    async receive(request: ReceivedRequest, action: Id, judge: (request: VerifiedRequest) => Promise<Judgement>): Promise<Received> {
      const ended = refusals.attempt();
      if (ended) await summary(ended);
      const refuse = async (status: 401 | 503, code: RefusalCode, error: string, claimed?: string): Promise<Received> => {
        // The domain is only what the request says of itself, so it is never the actor.
        if (refusals.refusal(true)) await audit(NOBODY, "site.request", "deny", code, claimed ? { target: `claims ${claimed}` } : {});
        return { ok: false, status, code, error };
      };

      let read;
      try {
        read = await readSignature(request, { site: deps.site, now });
      } catch (e) {
        if (e instanceof SignatureError) return refuse(401, e.code, e.message);
        throw e;
      }
      const peer = read.claimedPeer;
      if (peer === siteDomain(deps.site)) return refuse(401, "own_site", "A site does not send signed requests to itself.", peer);
      let key;
      try {
        key = await deps.keys.key(peer, read.keyId);
      } catch (e) {
        if (e instanceof PeerKeysError) return refuse(503, "keys_unavailable", e.message, peer);
        throw e;
      }
      if (!key)
        return refuse(401, "unknown_key", `${peer} does not publish this key at /_enid/jwks.json. Sign with the site's current key.`, peer);
      if (!(await signatureMatches(read, key.x)))
        return refuse(
          401,
          "wrong_signature",
          `The signature does not match. Sign the exact method, address (on ${siteDomain(deps.site)}), and body that are sent.`,
          peer,
        );

      const verified: VerifiedRequest = {
        keyId: read.keyId,
        peer,
        created: read.created,
        expires: read.expires,
        nonce: read.nonce,
        action,
        bodyDigestOk: true,
      };
      // From here the sender is known.
      const actor: Actor = { type: "app", id: peer, tier: "identified" };
      // What one sender asks past its own share does not count against the others.
      const tooMany = !perPeer.hit(peer).ok
        ? `A site may send ${LINK_LIMITS.perMinute} requests a minute.`
        : (await deps.known?.(peer)) === true || (perStranger.hit(peer).ok && allStrangers.hit("*").ok)
          ? null
          : "This site takes only a few requests a minute from sites it is not connected with.";
      if (tooMany) {
        if (refusals.refusal(true)) await audit(actor, "site.request", "deny", "too_many", { target: action, inputHash: read.requestHash });
        return {
          ok: false,
          status: 429,
          code: "too_many",
          error: `${tooMany} Wait a minute, then sign a new one.`,
        };
      }
      const judged = await judge(verified);
      const fresh = await deps.exchanges.recordExchange(deps.projectId, {
        direction: "inbound",
        peer,
        action,
        nonce: read.nonce,
        requestHash: read.requestHash,
        status: judged.allow ? "accepted" : "denied",
        reason: judged.reason,
        ...(judged.linkId ? { linkId: judged.linkId } : {}),
        ...(judged.consentRef ? { consentRef: judged.consentRef } : {}),
      });
      const about = { target: action, inputHash: read.requestHash };
      if (!fresh) {
        // Whoever holds a copy can send it again and again, so these are bounded too.
        if (refusals.refusal(true)) await audit(actor, "site.request", "deny", "replayed", about);
        return { ok: false, status: 409, code: "replayed", error: "This request was already received. Sign a new one for each call." };
      }
      await audit(actor, "site.request", judged.allow ? "allow" : "deny", judged.reason, about);
      return judged.allow
        ? { ok: true, request: verified, linkId: judged.linkId ?? null }
        : { ok: false, status: 403, code: "denied", error: `This site does not allow that request (${judged.reason}).` };
    },
  };
}

export type SignedRequests = ReturnType<typeof signedRequests>;
