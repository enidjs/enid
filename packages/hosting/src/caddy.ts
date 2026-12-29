/**
 * The server's whole Caddyfile, written from the sites' state (security-critical: the ask endpoint).
 *
 * Certificates are on demand: each hostname's site block has `tls { on_demand }`, so Caddy asks for
 * a certificate on the first TLS handshake for that name, not when the hostname is added (a custom
 * domain is usually added before its DNS points here). Before it asks a CA, Caddy calls the ask
 * endpoint, which this file also defines: a listener on the server's loopback interface that
 * answers 200 only when `domain` is exactly a hostname a site holds, and 404 for anything else.
 * The ask endpoint checks names, not DNS or ownership: what a site holds is what the control plane
 * approved, so the control plane verifies the owner controls a domain before it adds it (Part 3). Nothing but this file decides what is approved, and the driver rewrites
 * it on every change, so a deleted site's hostnames stop being approved at once.
 *
 * Every hostname and id is checked again here, so nothing that reaches the file can change its
 * structure: hostnames are lowercase letters, digits, hyphens, and dots only.
 *
 * A site's own hostname (<id>.<platform domain>) answers with HSTS and includeSubDomains: sites can
 * share a registrable domain with the host's dashboard, and every name under them is HTTPS only. A
 * custom domain answers with HSTS for that name alone (CUSTOM_HSTS): every name here is served over
 * HTTPS, but includeSubDomains there would bind the owner's other names, which this host does not
 * serve. Browsers ignore HSTS on plain HTTP, so a name whose certificate is not issued yet is not
 * affected.
 *
 * Usage (perHostMetrics, off by default): Caddy's metrics then count requests and response bytes
 * per site hostname, read from the admin endpoint (localhost:2019/metrics), which only the server
 * itself reaches. Caddy 2.11 and later give a hostname its own series only when a site block names
 * it (on HTTPS, when it has a certificate, which only the ask endpoint approves); every other Host
 * header a client sends is counted as "_other". Before 2.11 any Host header became its own series,
 * without bound, so the server driver writes them only on a Caddy that reports PER_HOST_METRICS_CADDY
 * or later.
 * observe_catchall_hosts, which brings that back, is never written.
 *
 * Apps (options.apps) run on another provider's private network, and this is their only way in. They
 * get the same certificates, HSTS, and paused page as sites. Headers that provider adds are taken
 * off both ways, and when an app does not answer the visitor gets this server's own words.
 */
import { NAMES } from "@enidjs/core";
import { AppRoute, HostingError, Hostname, SiteId } from "./schemas";

export interface CaddySite {
  id: string;
  /** The web container's port on 127.0.0.1. */
  port: number;
  hostnames: readonly string[];
  suspended: boolean;
}

export interface CaddyOptions {
  /** The ask endpoint's port on 127.0.0.1. Default 5555. */
  askPort?: number;
  /** The address the CA may write to about certificates. */
  email?: string;
  /** Issue certificates from Caddy's own CA instead of a public one: for tests only. */
  internalCa?: boolean;
  /** Site hostnames are <id>.<platformDomain>; those answer with HSTS and includeSubDomains, every other name without. */
  platformDomain?: string;
  /**
   * Count requests and response bytes per site hostname in Caddy's metrics. Needs Caddy 2.11 or
   * later: the server driver leaves it out of the file on an older Caddy. Default off.
   */
  perHostMetrics?: boolean;
  /** Apps on the private network, and the domain their own hostnames are under: never the sites' domain, nor one inside the other. */
  apps?: { domain: string; routes: readonly AppRoute[] };
}

/** Headers of the network the apps run on: a visitor never sees them, and an app is never sent a visitor's own. */
const PROVIDER_HEADERS = ["-Fly-*", "-Via", "-Server"];
export const APP_NOT_READY = "This app is not live yet.";
export const APP_NOT_ANSWERING = "This app is not answering right now. Please try again in a minute.";

/** The oldest Caddy whose per-host metrics give an unknown Host header no series of its own. */
export const PER_HOST_METRICS_CADDY = [2, 11, 0] as const;

/** What a site's own hostname answers with: a year, every name under it included. */
export const SITE_HSTS = "max-age=31536000; includeSubDomains";

/** What a custom domain answers with: a year, for that name only. */
export const CUSTOM_HSTS = "max-age=31536000";

export const ASK_PORT = 5555;
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;
const port = (p: number, what: string) => {
  if (!Number.isInteger(p) || p < 1 || p > 65535)
    throw new HostingError("invalid_input", `The ${what} ${p} is not a port. Use 1 to 65535.`);
  return p;
};

/** The hostnames the ask endpoint approves: every hostname of every site, suspended ones included. */
export function approvedHostnames(sites: readonly (Pick<CaddySite, "id" | "hostnames"> & Partial<CaddySite>)[]): string[] {
  const owner = new Map<string, string>();
  for (const s of sites) {
    if (!SiteId.safeParse(s.id).success)
      throw new HostingError("invalid_input", `The site id "${s.id}" in the server's state is not valid. Fix or remove its state file.`);
    for (const h of s.hostnames) {
      if (!Hostname.safeParse(h).success)
        throw new HostingError(
          "invalid_input",
          `The hostname "${h}" of site ${s.id} is not valid, so the Caddyfile was not written. Remove it from the site.`,
        );
      const other = owner.get(h);
      if (other && other !== s.id)
        throw new HostingError("conflict", `The hostname ${h} is held by both ${other} and ${s.id}. Remove it from one of them.`);
      owner.set(h, s.id);
    }
  }
  return [...owner.keys()].sort();
}

/**
 * The apps' domain: never the sites' (or the platform's own pages') domain, nor inside it or around
 * it. An app runs its owner's code, and a browser lets neighbours on one domain share cookies.
 */
export function checkAppsDomain(domain: string, platformDomain?: string): string {
  if (!Hostname.safeParse(domain).success)
    throw new HostingError("invalid_input", `The apps' domain "${domain}" is not a hostname. Give one such as apps.example.net.`);
  const last = (d: string) => d.split(".").slice(-2).join(".");
  if (platformDomain && last(domain) === last(platformDomain))
    throw new HostingError(
      "invalid_input",
      `The apps' domain ${domain} shares ${last(domain)} with the platform. Apps run their owners' code, so give them a registered domain of their own.`,
    );
  return domain;
}

export function caddyfile(sites: readonly CaddySite[], options: CaddyOptions = {}): string {
  const askPort = port(options.askPort ?? ASK_PORT, "ask endpoint's port");
  if (options.email !== undefined && !EMAIL.test(options.email))
    throw new HostingError(
      "invalid_input",
      `The certificate email "${options.email}" is not an email address. Give one such as ops@example.com.`,
    );
  if (options.platformDomain !== undefined && !Hostname.safeParse(options.platformDomain).success)
    throw new HostingError(
      "invalid_input",
      `The platform domain "${options.platformDomain}" is not a hostname. Give one such as sites.example.com.`,
    );
  const routes = (options.apps?.routes ?? []).map((r) => {
    const parsed = AppRoute.safeParse(r);
    if (!parsed.success)
      throw new HostingError("invalid_input", "An app's route is not valid, so the Caddyfile was not written. Fix or remove it.");
    return parsed.data;
  });
  if (options.apps) checkAppsDomain(options.apps.domain, options.platformDomain);
  type Served = Pick<CaddySite, "id" | "hostnames">;
  const suffix = (domain: string | undefined) => (domain ? `.${domain}` : undefined);
  const own = (s: Served, under = suffix(options.platformDomain)) =>
    under ? [...s.hostnames].filter((h) => h.endsWith(under)).sort() : [];
  const custom = (s: Served, under = suffix(options.platformDomain)) =>
    [...s.hostnames].filter((h) => !(under && h.endsWith(under))).sort();
  const approved = approvedHostnames([...sites, ...routes]);
  const sorted = [...sites].sort((a, b) => (a.id < b.id ? -1 : 1));
  const variable = `${NAMES.cli}_approved`;

  const global = [
    "\tadmin localhost:2019",
    ...(options.perHostMetrics ? ["\tmetrics {", "\t\tper_host", "\t}"] : []),
    ...(options.email ? [`\temail ${options.email}`] : []),
    ...(options.internalCa ? ["\tlocal_certs"] : []),
    "\ton_demand_tls {",
    `\t\task http://127.0.0.1:${askPort}/ask`,
    "\t}",
  ];
  const ask = [
    "# The ask endpoint: 200 only for a hostname a site holds, exactly; 404 for anything else.",
    `http://127.0.0.1:${askPort} {`,
    "\tbind 127.0.0.1",
    `\tmap {query.domain} {${variable}} {`,
    ...approved.map((h) => `\t\t${h} yes`),
    "\t\tdefault no",
    "\t}",
    "\t@approved {",
    "\t\tpath /ask",
    `\t\tvars {${variable}} yes`,
    "\t}",
    "\trespond @approved 200",
    "\trespond 404",
    "}",
  ];
  /** A block's hostnames, its on-demand certificate, and HSTS. */
  const head = (s: Served, under?: string) => [
    `${[...s.hostnames].sort().join(", ")} {`,
    "\ttls {",
    "\t\ton_demand",
    "\t}",
    // HSTS, set as the response is written, so it is always this one: includeSubDomains on the
    // site's own names only; a custom domain's covers that name alone.
    ...(own(s, under).length
      ? [`\t@own host ${own(s, under).join(" ")}`, "\theader @own {", `\t\tStrict-Transport-Security "${SITE_HSTS}"`, "\t\tdefer", "\t}"]
      : []),
    ...(custom(s, under).length
      ? [
          `\t@custom host ${custom(s, under).join(" ")}`,
          "\theader @custom {",
          `\t\tStrict-Transport-Security "${CUSTOM_HSTS}"`,
          "\t\tdefer",
          "\t}",
        ]
      : []),
  ];
  const PAUSED = '\trespond "This site is paused." 503';
  const blocks = sorted
    .filter((s) => s.hostnames.length > 0)
    .map((s) => [
      `# Site ${s.id}${s.suspended ? " (suspended)" : ""}`,
      ...head(s),
      // Compressed at the edge: next start leaves route handlers' responses (the theme stylesheet,
      // which blocks rendering) uncompressed. encode skips what is already encoded.
      ...(s.suspended ? [PAUSED] : ["\tencode zstd gzip", `\treverse_proxy 127.0.0.1:${port(s.port, `port of site ${s.id}`)}`]),
      "}",
    ]);
  const apps = [...routes]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((r) => [
      `# App ${r.id}${r.suspended ? " (suspended)" : ""}`,
      ...head(r, suffix(options.apps?.domain)),
      ...(r.suspended
        ? [PAUSED]
        : !r.upstream
          ? [`\trespond "${APP_NOT_READY}" 503`]
          : [
              "\tencode zstd gzip",
              // Encrypted by the private network itself, so plain HTTP inside it.
              `\treverse_proxy http://[${r.upstream.address}]:${r.upstream.port} {`,
              "\t\theader_up -Fly-*",
              ...PROVIDER_HEADERS.map((h) => `\t\theader_down ${h}`),
              "\t\ttransport http {",
              "\t\t\tdial_timeout 5s",
              "\t\t\tresponse_header_timeout 60s",
              "\t\t}",
              "\t}",
              "\thandle_errors {",
              `\t\trespond "${APP_NOT_ANSWERING}" 502`,
              "\t}",
            ]),
      "}",
    ]);
  return [
    `# Written by the ${NAMES.product} server driver from the sites' state. Do not edit it: the next change to a site replaces it.`,
    "{",
    ...global,
    "}",
    "",
    ...ask,
    ...[...blocks, ...apps].flatMap((b) => ["", ...b]),
    "",
  ].join("\n");
}
