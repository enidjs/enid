/**
 * The rules both the server driver and its fake keep: what a site is on the server, every name
 * derived from its id, and which hostnames it may hold. One module, so the fake cannot drift.
 */
import { z } from "zod";
import { NAMES } from "@enidjs/core";
import { EnvName, HostingError, Hostname, Image, Resources, SecretRef, SettingValue, SiteId } from "./schemas";

/** Linux user and group ids for sites start here: above any user an image or the server has. */
export const UID_BASE = 200_000;
/** Web ports on the server's loopback interface start here. */
export const PORT_BASE = 20_000;
export const MAX_SITES = 10_000;
/** The most hostnames one site may hold, its platform hostname included. */
export const MAX_HOSTNAMES = 20;

/** What the server keeps about a site (/srv/enid/sites/<id>/site.json): no secret, only references. */
export const SiteRecord = z
  .object({
    id: SiteId,
    /** Its slot: uid UID_BASE + slot, port PORT_BASE + slot. */
    slot: z
      .number()
      .int()
      .min(0)
      .max(MAX_SITES - 1),
    image: Image,
    settings: z.record(EnvName, SettingValue),
    secrets: z.record(EnvName, SecretRef),
    resources: Resources,
    /** The platform hostname first, then custom domains in the order they were added. */
    hostnames: z.array(Hostname).min(1).max(MAX_HOSTNAMES),
    suspended: z.boolean(),
    /** Its agents are stopped by the platform: the tick container is not started. */
    agentsStopped: z.boolean().default(false),
  })
  .strict();
export type SiteRecord = z.infer<typeof SiteRecord>;

const PREFIX = NAMES.cli;
export const names = (id: string) => ({
  user: `${PREFIX}-${id}`,
  web: `${PREFIX}-${id}-web`,
  tick: `${PREFIX}-${id}-tick`,
  network: `${PREFIX}-${id}`,
  dir: `/srv/${PREFIX}/sites/${id}`,
});
export const SITES_DIR = `/srv/${PREFIX}/sites`;
/** The routes of apps that run elsewhere, one file each: beside the sites, never among them. */
export const APPS_DIR = `/srv/${PREFIX}/apps`;
export const LABEL = `${PREFIX}.site`;

export const uidOf = (r: Pick<SiteRecord, "slot">): number => UID_BASE + r.slot;
export const portOf = (r: Pick<SiteRecord, "slot">): number => PORT_BASE + r.slot;
export const platformHostname = (id: string, platformDomain: string): string => `${id}.${platformDomain}`;

/** The lowest slot no site holds. */
export function freeSlot(records: readonly SiteRecord[]): number {
  const used = new Set(records.map((r) => r.slot));
  for (let s = 0; s < MAX_SITES; s++) if (!used.has(s)) return s;
  throw new HostingError("conflict", `The server holds ${MAX_SITES} sites, its most. Add a server.`);
}

/** Checks the platform domain the driver was given. */
export function checkPlatformDomain(domain: string): string {
  if (!Hostname.safeParse(domain).success)
    throw new HostingError(
      "invalid_input",
      `The platform domain "${domain}" is not a hostname. Give the domain site hostnames go under, e.g. sites.example.com.`,
    );
  return domain;
}

/** What the hostname rules read of a site, whichever driver keeps it. */
type HostnameHolder = Pick<SiteRecord, "id" | "hostnames">;

/**
 * Whether the site holds this custom hostname, so removing it changes something. False when the
 * site is gone or does not hold it. Refused: the site's own platform hostname, which goes only
 * with the site (deleteSite).
 */
export function mayRemoveHostname(records: readonly HostnameHolder[], id: string, hostname: string, platformDomain: string): boolean {
  if (hostname === platformHostname(id, platformDomain))
    throw new HostingError(
      "invalid_input",
      `${hostname} is the site's own platform hostname. It goes only with the site: delete the site instead.`,
    );
  const site = records.find((r) => r.id === id);
  return !!site && site.hostnames.includes(hostname);
}

/**
 * Whether the site may add this custom hostname. Refused: anything under the platform domain
 * (that is where every site's own hostname lives) or a reserved domain, and a hostname another
 * site holds. Returns false when the site already holds it. This checks names, not ownership:
 * the control plane verifies that the owner controls the domain before it asks (Part 3).
 */
export function mayAddHostname(
  records: readonly HostnameHolder[],
  id: string,
  hostname: string,
  platformDomain: string,
  reserved: readonly string[] = [],
): boolean {
  const site = records.find((r) => r.id === id);
  if (!site) throw new HostingError("not_found", `There is no site ${id} on this server. Create it first.`);
  if (site.hostnames.includes(hostname)) return false;
  if (hostname === platformDomain || hostname.endsWith(`.${platformDomain}`))
    throw new HostingError(
      "invalid_input",
      `${hostname} is under the platform domain ${platformDomain}, where only each site's own hostname (<id>.${platformDomain}) lives. Add the owner's own domain instead.`,
    );
  const kept = reserved.find((d) => hostname === d || hostname.endsWith(`.${d}`));
  if (kept)
    throw new HostingError(
      "invalid_input",
      `${hostname} is under ${kept}, which is reserved for the platform. Add the owner's own domain instead.`,
    );
  const holder = records.find((r) => r.id !== id && r.hostnames.includes(hostname));
  if (holder)
    throw new HostingError(
      "conflict",
      `The hostname ${hostname} is held by another site. Remove it there first, after checking who owns the domain.`,
    );
  if (site.hostnames.length >= MAX_HOSTNAMES)
    throw new HostingError("invalid_input", `Site ${id} holds ${MAX_HOSTNAMES} hostnames, its most. Remove one first.`);
  return true;
}
