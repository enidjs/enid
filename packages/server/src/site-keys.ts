/**
 * A site's own keys (BUILD_PLAN M4-8; SPEC §11.3; threats T-10 and T-20). Security-critical:
 * change only with tests.
 *
 * - The private key never touches the database. Each key pair is derived, inside the broker, from
 *   the site's root secret (ENID_RECORDS_KEY) and a random salt: HKDF-SHA-256, for this purpose
 *   and this project only. The database holds a reference, `site-key.<root>.<salt>`, which is
 *   worthless without the root secret. So a new site has a key with nothing to set up, and a
 *   rotation is a new reference: no secret to copy, no restart.
 * - active -> retiring -> revoked, and never back. One key signs. A replaced key stays published
 *   for the overlap (24 hours), so requests already on their way still verify.
 * - When the root secret is changed (its old value moves to ENID_RECORDS_OLD_KEYS), the site
 *   replaces its key by itself the next time it needs one.
 * - Making, rotating, and revoking are decided by decide() as links.manage and audited. Rotating
 *   is a security change (an owner or admin, recently signed in). Revoking is for a key that may
 *   have leaked, so it must be quick: no recent sign-in.
 */
import {
  PEER_KEYS_TTL_MS,
  SITE_KEY_OVERLAP_MS,
  decide,
  type ActorRef,
  type AuditEvent,
  type Classification,
  type Id,
  type NewSiteKey,
  type PolicyContextProvider,
  type ProjectControl,
  type SecretBroker,
  type SiteKey,
  type SiteKeyStatus,
  type SiteKeyStore,
  type SitePublicJwk,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { decodeKey } from "./keys";
import { tokenGuard } from "./policy";
import type { SiteSigner } from "./signatures";

const subtle = () => globalThis.crypto.subtle;
const encode = (s: string) => new TextEncoder().encode(s);
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
const toB64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const fromB64Url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
/** What comes before the 32-byte seed in an Ed25519 private key's PKCS #8 form (RFC 8410 §7). */
const PKCS8_ED25519 = fromHex("302e020100300506032b657004220420");

export class SiteKeyError extends Error {
  override name = "SiteKeyError";
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/* ------------------------------------------------------------------------------------------ */
/* The private half: a secret broker                                                          */
/* ------------------------------------------------------------------------------------------ */

/** Holds sites' private keys. use(ref, fn) gives fn the key's 32-byte seed in base64url, and only there. */
export interface SiteKeyBroker extends SecretBroker {
  /** A reference to a new private key; null when this site has no root secret to keep one with. */
  create(): string | null;
  /** Whether the key a reference names was made with the root secret in use now. */
  isCurrent(ref: string): boolean;
}

const REF = /^site-key\.([0-9a-f]{16})\.([0-9a-f]{32})$/;

/**
 * A broker over root secrets: 32 random bytes each, in base64. The first makes new keys; the rest
 * only open keys made before. With none, the site has no keys of its own.
 */
export async function siteKeyBroker(projectId: Id, rootSecrets: readonly string[]): Promise<SiteKeyBroker> {
  const roots = new Map<string, Parameters<typeof deriveSeed>[0]>();
  let current: string | null = null;
  for (const secret of rootSecrets) {
    // Decoded as the records key is: a value that seals records also makes keys, however it is written.
    const bytes = decodeKey(secret);
    if (bytes.length !== 32)
      throw new SiteKeyError("A site's root secret must be 32 random bytes in base64 (openssl rand -base64 32).", 500);
    const label = encode("enid.site-key.root\n");
    const named = new Uint8Array(label.length + bytes.length);
    named.set(label);
    named.set(bytes, label.length);
    const id = hex(new Uint8Array(await subtle().digest("SHA-256", named))).slice(0, 16);
    if (!roots.has(id)) roots.set(id, await subtle().importKey("raw", bytes, "HKDF", false, ["deriveBits"]));
    current ??= id;
  }
  return {
    create: () => (current ? `site-key.${current}.${hex(globalThis.crypto.getRandomValues(new Uint8Array(16)))}` : null),
    isCurrent: (ref) => current !== null && REF.exec(ref)?.[1] === current,
    async use(ref, fn) {
      const m = REF.exec(ref);
      const root = m ? roots.get(m[1] as string) : undefined;
      if (!m || !root)
        throw new SiteKeyError("This site's key was made with a root secret it no longer has. The site makes a new key by itself.", 500);
      return fn(toB64Url(await deriveSeed(root, projectId, fromHex(m[2] as string))));
    },
  };
}

async function deriveSeed(
  root: Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>,
  projectId: Id,
  salt: Uint8Array,
): Promise<Uint8Array> {
  const info = encode(`enid.site-key.v1\n${projectId}`);
  return new Uint8Array(await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(salt), info }, root, 256));
}

async function privateKey(seed: string, extractable: boolean) {
  const raw = fromB64Url(seed);
  const pkcs8 = new Uint8Array(PKCS8_ED25519.length + raw.length);
  pkcs8.set(PKCS8_ED25519);
  pkcs8.set(raw, PKCS8_ED25519.length);
  return subtle().importKey("pkcs8", pkcs8, { name: "Ed25519" }, extractable, ["sign"]);
}

/** A public key's id: its RFC 7638 thumbprint. */
export async function keyThumbprint(x: string): Promise<string> {
  return toB64Url(new Uint8Array(await subtle().digest("SHA-256", encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`))));
}

async function newKey(broker: SiteKeyBroker): Promise<NewSiteKey | null> {
  const secretRef = broker.create();
  if (!secretRef) return null;
  // Only the public half leaves the broker.
  const x = await broker.use(secretRef, async (seed) => (await subtle().exportKey("jwk", await privateKey(seed, true))).x as string);
  const keyId = await keyThumbprint(x);
  const publicJwk: SitePublicJwk = { kty: "OKP", crv: "Ed25519", x, kid: keyId, use: "sig", alg: "Ed25519" };
  return { keyId, publicJwk, secretRef };
}

/* ------------------------------------------------------------------------------------------ */
/* The service                                                                                */
/* ------------------------------------------------------------------------------------------ */

const ROTATE: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };
const REVOKE: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const SYSTEM = { type: "system", id: "system:site-keys" } as const;

/** A key as an operator sees it: never its secret reference. */
export interface SiteKeyInfo {
  keyId: string;
  status: SiteKeyStatus;
  createdAt: string;
  /** When a replaced key stops being published; null for the active key and a revoked one. */
  publishedUntil: string | null;
}

export interface SiteKeyServiceDeps {
  projectId: Id;
  store: SiteKeyStore;
  /** The broker that holds the private keys, opened when first needed. */
  broker: () => Promise<SiteKeyBroker>;
  control: Pick<ProjectControl, "isFrozen">;
  policy: PolicyContextProvider;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => Date;
}

export function siteKeyService(deps: SiteKeyServiceDeps) {
  const { projectId, store } = deps;
  const now = deps.now ?? (() => new Date());
  const policy = tokenGuard(deps.policy);
  const audit = (actor: AuditEvent["actor"], action: string, decision: "allow" | "deny", reason: string, target?: string) =>
    deps.audit({ at: now().toISOString(), projectId, actor, action, decision, reason, ...(target ? { target } : {}) });

  /** Keys newest first, each with when a retiring one stops being published: the overlap after the key that replaced it was made. */
  async function timeline(): Promise<(SiteKey & { until: number | null })[]> {
    const keys = await store.siteKeys(projectId);
    return keys.map((k, i) => {
      const next = keys[i - 1];
      return { ...k, until: k.status === "retiring" && next ? Date.parse(next.createdAt) + SITE_KEY_OVERLAP_MS : null };
    });
  }

  /** Replaces the active key. Null when another process did it first, or this site can keep no key. */
  async function replace(expected: string | null, replaced: "retiring" | "revoked"): Promise<string | null> {
    const next = await newKey(await deps.broker());
    return next && (await store.replaceActiveSiteKey(projectId, next, expected, replaced)) ? next.keyId : null;
  }

  /**
   * The active key, made now if there is none or the root secret has changed. Null when the site
   * has no root secret, or is frozen and has no key yet.
   */
  async function active(): Promise<SiteKey | null> {
    const broker = await deps.broker();
    // No root secret: no key can be made, or opened. The store is not asked, since it may keep none.
    if (!broker.create()) return null;
    for (let i = 0; i < 3; i++) {
      const key = (await store.siteKeys(projectId)).find((k) => k.status === "active") ?? null;
      if (key && broker.isCurrent(key.secretRef)) return key;
      const d = decide({
        actor: SYSTEM,
        granted: [],
        capability: "links.manage",
        classification: ROTATE,
        projectFrozen: await deps.control.isFrozen(projectId),
      });
      // Nothing was asked for by anyone: a frozen site goes on with the key it has, or with none.
      if (d.decision !== "allow") return null;
      const made = await replace(key?.keyId ?? null, "retiring");
      if (made) await audit(SYSTEM, "site_key.create", "allow", key ? "root_secret_changed" : "first_key", made);
      // Read it back: made here, or by another process at the same moment.
    }
    throw new SiteKeyError("This site's key changed several times at once. Try again.", 503);
  }

  /** Decides one operator action; refuses anything but allow (keys have no approval queue). */
  async function allowed(by: ActorRef, action: string, classification: Classification, target?: string) {
    const ctx = await policy.policyContext(projectId, by, classification);
    const d = ctx
      ? decide({
          ...ctx,
          projectFrozen: ctx.projectFrozen === true || (await deps.control.isFrozen(projectId)),
          capability: "links.manage",
          classification,
        })
      : { decision: "deny" as const, reason: "unknown_actor" };
    const actor = ctx?.actor ?? { type: by.type, id: by.id };
    if (d.decision !== "allow") {
      await audit(actor, action, "deny", d.reason, target);
      throw new PolicyDeniedError(d.reason);
    }
    return { actor, reason: d.reason };
  }

  const info = async (): Promise<SiteKeyInfo[]> =>
    (await timeline()).map((k) => ({
      keyId: k.keyId,
      status: k.until !== null && k.until <= now().getTime() ? "revoked" : k.status,
      createdAt: k.createdAt,
      publishedUntil: k.until === null || k.until <= now().getTime() ? null : new Date(k.until).toISOString(),
    }));

  const NO_KEYS = "This site has no keys of its own: set ENID_RECORDS_KEY to 32 random bytes in base64 (openssl rand -base64 32).";

  const sign: SiteSigner = async (data) => {
    const key = await active();
    if (!key) throw new SiteKeyError(NO_KEYS, 503);
    return (await deps.broker()).use(key.secretRef, async (seed) => {
      const signature = await subtle().sign({ name: "Ed25519" }, await privateKey(seed, false), new Uint8Array(data(key.keyId)));
      return new Uint8Array(signature);
    });
  };

  return {
    /** Signs with the active key (signRequest). The private key stays inside the broker. */
    sign,

    /** Whether this site has a key to sign with (made now, if it can be). */
    async ready(): Promise<boolean> {
      return (await active()) !== null;
    },

    /** The public keys to publish: the active one, and those replaced within the overlap. Null when the site has none. */
    async jwks(): Promise<{ keys: SitePublicJwk[] } | null> {
      if (!(await active())) return null;
      const at = now().getTime();
      const keys = await timeline();
      const over = keys.filter((k) => k.until !== null && k.until <= at).map((k) => k.keyId);
      // The overlap ended: from here the store says so too, once.
      for (const id of over.length ? await store.revokeRetiringSiteKeys(projectId, over) : [])
        await audit(SYSTEM, "site_key.revoke", "allow", "overlap_ended", id);
      return { keys: keys.filter((k) => k.status === "active" || (k.until !== null && k.until > at)).map((k) => k.publicJwk) };
    },

    /** The site's keys, newest first. Needs graph.read. */
    async list(by: ActorRef): Promise<{ keys: SiteKeyInfo[] }> {
      const ctx = await policy.policyContext(projectId, by, REVOKE);
      const d = ctx ? decide({ ...ctx, capability: "graph.read" }) : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      return { keys: await info() };
    },

    /** Replaces the active key. The old one is still published for the overlap, so connected sites notice nothing. */
    async rotate(by: ActorRef): Promise<{ keys: SiteKeyInfo[] }> {
      const { actor, reason } = await allowed(by, "site_key.rotate", ROTATE);
      const old = await active();
      if (!old) throw new SiteKeyError(NO_KEYS, 409);
      const made = await replace(old.keyId, "retiring");
      if (!made) throw new SiteKeyError("The key was replaced a moment ago by someone else. Look at the list before rotating again.", 409);
      await audit(actor, "site_key.rotate", "allow", reason, made);
      return { keys: await info() };
    },

    /**
     * Ends a key now, with no overlap: for one that may have leaked. An active key is replaced in
     * the same step, so the site can go on signing. Other sites stop accepting it within
     * PEER_KEYS_TTL_MS, when they read the published keys again.
     */
    async revoke(by: ActorRef, keyId: string): Promise<{ keys: SiteKeyInfo[]; refusedEverywhereBy: string }> {
      const { actor, reason } = await allowed(by, "site_key.revoke", REVOKE, keyId.slice(0, 64));
      const key = (await store.siteKeys(projectId)).find((k) => k.keyId === keyId);
      if (!key) throw new SiteKeyError("This site has no key with that id. GET /_enid/api/site-keys lists them.", 404);
      if (key.status === "active") {
        if (!(await replace(key.keyId, "revoked")))
          throw new SiteKeyError("The key was not revoked: it changed a moment ago, or this site cannot make a new one. Try again.", 409);
      } else if (key.status === "retiring") {
        await store.revokeRetiringSiteKeys(projectId, [key.keyId]);
      }
      await audit(actor, "site_key.revoke", "allow", key.status === "revoked" ? "already_revoked" : reason, keyId);
      return { keys: await info(), refusedEverywhereBy: new Date(now().getTime() + PEER_KEYS_TTL_MS).toISOString() };
    },
  };
}

export type SiteKeyService = ReturnType<typeof siteKeyService>;

/* ------------------------------------------------------------------------------------------ */
/* In memory: development and tests                                                           */
/* ------------------------------------------------------------------------------------------ */

/** Site keys in this process's memory, with the same rules as the Postgres store. */
export function memorySiteKeys(clock: () => Date = () => new Date()): SiteKeyStore {
  const byProject = new Map<string, SiteKey[]>();
  const of = (projectId: string) => {
    let list = byProject.get(projectId);
    if (!list) byProject.set(projectId, (list = []));
    return list;
  };
  return {
    siteKeys: async (projectId) => structuredClone(of(projectId).slice(0, 100)),
    async replaceActiveSiteKey(projectId, next, expected, replaced) {
      const list = of(projectId);
      const current = list.find((k) => k.status === "active");
      if ((current?.keyId ?? null) !== expected) return false;
      if (current) current.status = replaced;
      list.unshift({ ...structuredClone(next), status: "active", createdAt: clock().toISOString() });
      return true;
    },
    async revokeRetiringSiteKeys(projectId, keyIds) {
      const hit = of(projectId).filter((k) => k.status === "retiring" && keyIds.includes(k.keyId));
      for (const k of hit) k.status = "revoked";
      return hit.map((k) => k.keyId);
    },
  };
}
