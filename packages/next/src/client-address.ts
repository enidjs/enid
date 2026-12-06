/**
 * The visitor's address, for rate limits only (it is never stored).
 *
 * The first X-Forwarded-For entry is whatever the client wrote: Next.js (16) sets the header only
 * when it is missing, and a proxy appends to what it was sent unless it is told to replace it. Keyed
 * on that entry, the per-address limits could be dodged with made-up addresses, and the floods
 * they let through would fill the limits shared by everyone. So the address comes from one of:
 *
 * - clientAddress(request), the host's own reading (a platform header, a socket address);
 * - trustedProxies (or ENID_TRUSTED_PROXIES): the number of proxies in front of the site that each
 *   append the address they were reached from. The address is that many entries from the right,
 *   the last one no client can write. Caddy, as the hosted site image runs it, replaces the header
 *   with the address it was reached from: one hop.
 *
 * In production one of them is required, and the site refuses to start without it. During
 * `next build`, which loads the app in production mode but serves no request, it is not.
 */

const MAX_HOPS = 16;
const MAX_ADDRESS = 64;

export interface ClientAddressOptions {
  clientAddress?: ((request: Request) => string) | undefined;
  trustedProxies?: number | undefined;
}

const envOf = () => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

/** True while `next build` loads the app: production mode, but no request is ever served. */
export const buildingWithNext = () => envOf().NEXT_PHASE === "phase-production-build";

/** ENID_TRUSTED_PROXIES as a number of hops, undefined when unset, or an error that says what to write. */
export function trustedProxiesFromEnv(value: string | undefined): number | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > MAX_HOPS)
    throw new Error(
      `ENID_TRUSTED_PROXIES is "${v}". Set it to the number of proxies in front of the site, from 1 to ${MAX_HOPS} (1 for a single proxy such as Caddy or nginx).`,
    );
  return Number(v);
}

const SETUP =
  "Tell Enid how to read the visitor's address, for its rate limits: behind a proxy that sets X-Forwarded-For (Caddy, nginx, a load balancer), set ENID_TRUSTED_PROXIES to the number of proxies in front of the site (1 for one), or pass trustedProxies; or pass clientAddress(request) to read it another way. The first X-Forwarded-For entry is not used: a client can write anything there.";

/**
 * The function that gives a request's address, checked once at start.
 * production: whether the site is serving in production (then a setting is required).
 */
export function clientAddressReader(options: ClientAddressOptions, production: boolean): (request: Request) => string {
  const { clientAddress, trustedProxies } = options;
  if (clientAddress && trustedProxies !== undefined)
    throw new Error("Pass clientAddress or trustedProxies (ENID_TRUSTED_PROXIES), not both: they are two ways to read the same address.");
  if (clientAddress) return (request) => clientAddress(request).trim().slice(0, MAX_ADDRESS) || "unknown";
  if (trustedProxies !== undefined && (!Number.isInteger(trustedProxies) || trustedProxies < 1 || trustedProxies > MAX_HOPS))
    throw new Error(
      `trustedProxies is ${String(trustedProxies)}. Set it to the number of proxies in front of the site, from 1 to ${MAX_HOPS}.`,
    );
  if (trustedProxies === undefined && production && !buildingWithNext())
    throw new Error(`The site's client address is not set up. ${SETUP}`);
  // In development (and while next build loads the app) the last entry: Next.js sets the header
  // from the socket when it is missing, and a local request has no proxy in front.
  const hops = trustedProxies ?? 1;
  return (request) => fromForwarded(request.headers.get("x-forwarded-for"), hops);
}

/**
 * The entry `hops` from the right of an X-Forwarded-For value. With fewer entries than hops the
 * request did not come through every proxy, so nothing in it can be trusted: "unknown", one key
 * that all such requests share, so they cannot spread across made-up addresses.
 */
export function fromForwarded(header: string | null, hops: number): string {
  const entries = (header ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  if (entries.length < hops) return "unknown";
  return (entries[entries.length - hops] as string).slice(0, MAX_ADDRESS);
}
