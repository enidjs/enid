/**
 * The site's own keys in a Next app (BUILD_PLAN M4-8): where they are kept, and their routes.
 *
 * - GET /_enid/jwks.json: the public keys, for other sites. Public, and never cached (withEnid),
 *   so a revoked key is gone from it at once. When it cannot answer it says only that: why is for
 *   the server's log, since anyone can ask.
 * - GET /_enid/api/site-keys: the keys and their states, for signed-in callers (graph.read).
 * - POST /_enid/api/site-keys/rotate {} and /revoke {"keyId": "..."}: links.manage, decided by the
 *   service (@enidjs/server site-keys.ts).
 *
 * The private keys come from ENID_RECORDS_KEY, which every production site has, so there is nothing
 * to set up. In development, with no key set, they last as long as the process.
 */
import type { ActorRef, SiteKeyStore } from "@enidjs/core";
import {
  PolicyDeniedError,
  SiteKeyError,
  memorySiteKeys,
  siteKeyBroker,
  siteKeyService,
  type SiteKeyBroker,
  type SiteKeyService,
  type SiteKeyServiceDeps,
  windowLimiter,
} from "@enidjs/server";
import { recordsSecrets } from "./records-secrets";

export interface AppSiteKeysDeps extends Omit<SiteKeyServiceDeps, "store" | "broker"> {
  /** The app's storage, opened when first needed. */
  storage: () => Promise<object>;
  env: Record<string, string | undefined>;
  production: boolean;
  /** Development on the default dev store: with no ENID_RECORDS_KEY, keys are made for this process. */
  ephemeral: boolean;
}

const shared = globalThis as { __enidSiteKeys?: WeakMap<object, SiteKeyStore>; __enidSiteRoot?: string };

/** The key service of an app: its keys in the app's storage, their private halves from the records key. */
export function appSiteKeys(deps: AppSiteKeysDeps): SiteKeyService {
  const { storage, env, production, ephemeral, ...rest } = deps;
  // Read once, when the app is made, as the records key itself is.
  const { current, old } = recordsSecrets(env);
  const kept = async (): Promise<SiteKeyStore | null> => {
    const s = await storage();
    if (typeof (s as Partial<SiteKeyStore>).replaceActiveSiteKey === "function") return s as SiteKeyStore;
    if (production) return null;
    // Development: one store per storage in this process, shared by every route bundle's app.
    const all = (shared.__enidSiteKeys ??= new WeakMap());
    let mem = all.get(s);
    if (!mem) all.set(s, (mem = memorySiteKeys()));
    return mem;
  };
  const store = async (): Promise<SiteKeyStore> => {
    const s = await kept();
    if (!s) throw new SiteKeyError("This storage keeps no site keys. Use the Postgres adapter (postgresAdapter).", 503);
    return s;
  };
  let broker: Promise<SiteKeyBroker> | undefined;
  const open = async (): Promise<SiteKeyBroker> => {
    if (!(await kept())) return siteKeyBroker(deps.projectId, []); // nowhere to keep a key: the site has none
    if (current) return siteKeyBroker(deps.projectId, [current, ...old]);
    if (!ephemeral) return siteKeyBroker(deps.projectId, []);
    shared.__enidSiteRoot ??= btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    return siteKeyBroker(deps.projectId, [shared.__enidSiteRoot]);
  };
  return siteKeyService({
    ...rest,
    store: {
      siteKeys: async (p) => (await store()).siteKeys(p),
      replaceActiveSiteKey: async (p, next, expected, replaced) => (await store()).replaceActiveSiteKey(p, next, expected, replaced),
      revokeRetiringSiteKeys: async (p, ids) => (await store()).revokeRetiringSiteKeys(p, ids),
    },
    broker: () => {
      if (!broker) {
        const mine = open();
        broker = mine;
        // A storage that did not open is tried again by the next request.
        mine.catch(() => {
          if (broker === mine) broker = undefined;
        });
      }
      return broker;
    },
  });
}

export interface SiteKeyRouteDeps {
  keys: SiteKeyService | undefined;
  operator: (request: Request, enabled: boolean, message: string) => Promise<ActorRef | Response>;
  strictBody: (request: Request, keys: readonly string[]) => Promise<Record<string, unknown> | null>;
  denied: (e: PolicyDeniedError, request: Request) => Response;
}

const json = (status: number, body: unknown, type = "application/json") =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });

export function siteKeyRoutes(deps: SiteKeyRouteDeps) {
  const { keys } = deps;
  const told = windowLimiter({ limit: 1 });
  const answer = async (request: Request, run: () => Promise<unknown>): Promise<Response> => {
    try {
      return json(200, await run());
    } catch (e) {
      if (e instanceof PolicyDeniedError) return deps.denied(e, request);
      if (e instanceof SiteKeyError) return json(e.status, { error: e.message });
      throw e;
    }
  };
  return {
    /** The answer to a GET, or null when the route is not one of these. */
    async get(request: Request, route: string): Promise<Response | null> {
      if (route === "jwks.json") {
        try {
          const set = await keys?.jwks();
          return set ? json(200, set, "application/jwk-set+json") : json(404, { error: "This site has no keys of its own." });
        } catch (e) {
          if (told.hit("*").ok) console.error(`enid: could not publish the site's keys: ${e instanceof Error ? e.message : String(e)}`);
          return json(503, { error: "This site's keys cannot be read right now. Try again in a minute." });
        }
      }
      if (route !== "api/site-keys") return null;
      const by = await deps.operator(request, Boolean(keys), "Sign in to see the site's keys.");
      return by instanceof Response || !keys ? (by as Response) : answer(request, () => keys.list(by));
    },

    /** POST /_enid/api/site-keys/<action>, after the cross-site check. */
    async post(request: Request, action: string | undefined): Promise<Response> {
      if (action !== "rotate" && action !== "revoke")
        return json(404, { error: "Rotate the site's key at /_enid/api/site-keys/rotate, or revoke one at /_enid/api/site-keys/revoke." });
      const by = await deps.operator(request, Boolean(keys), "Sign in to change the site's keys.");
      if (by instanceof Response || !keys) return by as Response;
      const body = await deps.strictBody(request, action === "revoke" ? ["keyId"] : []);
      if (action === "rotate")
        return body ? answer(request, () => keys.rotate(by)) : json(400, { error: "Send {} to rotate the site's key." });
      const keyId = body?.keyId;
      if (typeof keyId !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(keyId))
        return json(400, { error: 'Send {"keyId": "..."} with the id of the key to revoke, as GET /_enid/api/site-keys lists it.' });
      return answer(request, () => keys.revoke(by, keyId));
    },
  };
}
