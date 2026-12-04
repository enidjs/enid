/**
 * Egress rules (BUILD_PLAN M3-9; SECURITY-MODEL R-EGRESS, threat T-11). Pure code: which hosts a
 * request may go to, and which addresses it may connect to. The guard (server/egress.ts) applies
 * them before every connection and after every redirect.
 *
 * - A destination is a host name from an allowlist: exactly "api.example.com", or any subdomain
 *   of "*.example.com" (not the bare domain). IP literals, "localhost", and single-label names
 *   are never destinations, whatever the list says.
 * - Every address a name resolves to must be public. Private, loopback, link-local (and so the
 *   cloud metadata service at 169.254.169.254 and fd00:ec2::254), carrier-grade NAT, benchmark,
 *   documentation, multicast, reserved, and unspecified ranges are refused, for IPv4 and IPv6,
 *   including IPv4 written inside IPv6 (mapped, compatible, NAT64, 6to4, Teredo).
 */

/** Why an address may not be connected to, or null when it is a public address. */
export function blockedAddress(address: string): string | null {
  const v4 = parseIpv4(address);
  if (v4) return blockedIpv4(v4);
  const v6 = parseIpv6(address);
  if (v6) return blockedIpv6(v6);
  return "it is not an IP address";
}

type V4 = [number, number, number, number];

export function parseIpv4(text: string): V4 | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null; // no octal, hex, or leading zeros
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out as V4;
}

const IPV4_BLOCKS: readonly [V4, number, string][] = [
  [[0, 0, 0, 0], 8, "this network (0.0.0.0/8)"],
  [[10, 0, 0, 0], 8, "a private range (10.0.0.0/8)"],
  [[100, 64, 0, 0], 10, "carrier-grade NAT (100.64.0.0/10)"],
  [[127, 0, 0, 0], 8, "loopback (127.0.0.0/8)"],
  [[169, 254, 0, 0], 16, "link-local, where cloud metadata services live (169.254.0.0/16)"],
  [[172, 16, 0, 0], 12, "a private range (172.16.0.0/12)"],
  [[192, 0, 0, 0], 24, "IETF protocol assignments (192.0.0.0/24)"],
  [[192, 0, 2, 0], 24, "documentation (192.0.2.0/24)"],
  [[192, 88, 99, 0], 24, "6to4 relay anycast (192.88.99.0/24)"],
  [[192, 168, 0, 0], 16, "a private range (192.168.0.0/16)"],
  [[198, 18, 0, 0], 15, "benchmarking (198.18.0.0/15)"],
  [[198, 51, 100, 0], 24, "documentation (198.51.100.0/24)"],
  [[203, 0, 113, 0], 24, "documentation (203.0.113.0/24)"],
  [[224, 0, 0, 0], 4, "multicast (224.0.0.0/4)"],
  [[240, 0, 0, 0], 4, "reserved, including broadcast (240.0.0.0/4)"],
];

const v4Number = (a: V4) => ((a[0] << 24) >>> 0) + (a[1] << 16) + (a[2] << 8) + a[3];

function blockedIpv4(a: V4): string | null {
  const n = v4Number(a);
  for (const [base, bits, why] of IPV4_BLOCKS) {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    if ((n & mask) >>> 0 === (v4Number(base) & mask) >>> 0) return `${a.join(".")} is ${why}`;
  }
  return null;
}

/** Eight 16-bit groups. Accepts "::" compression and a trailing dotted quad; drops a zone ("%eth0"). */
export function parseIpv6(text: string): number[] | null {
  let s = text.trim();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);
  if (!s.includes(":") || !/^[0-9a-fA-F:.]+$/.test(s)) return null;
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  const last = s.slice(lastColon + 1);
  if (last.includes(".")) {
    const v4 = parseIpv4(last);
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    s = `${s.slice(0, lastColon + 1)}${tail.length ? "0:0" : ""}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const group = (part: string) => (part === "" ? [] : part.split(":"));
  const head = group(halves[0] as string);
  const rest = halves.length === 2 ? group(halves[1] as string) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill("0"), ...rest];
  const out: number[] = [];
  for (const g of all) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  if (out.length !== 8) return null;
  if (tail.length) {
    out[6] = tail[0] as number;
    out[7] = tail[1] as number;
  }
  return out;
}

function blockedIpv6(g: number[]): string | null {
  const shown = g.map((x) => x.toString(16)).join(":");
  const embedded = (hi: number, lo: number): V4 => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 8)) return "the unspecified address (::)";
  if (zeros(0, 7) && g[7] === 1) return "loopback (::1)";
  // IPv4 inside IPv6: mapped (::ffff:a.b.c.d), compatible (::a.b.c.d), and NAT64 (64:ff9b::/96).
  if (zeros(0, 5) && g[5] === 0xffff) return blockedIpv4(embedded(g[6] as number, g[7] as number)) ?? null;
  if (zeros(0, 6)) return `an IPv4-compatible address (::${embedded(g[6] as number, g[7] as number).join(".")}), which is deprecated`;
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return blockedIpv4(embedded(g[6] as number, g[7] as number)) ?? null;
  const first = g[0] as number;
  if (first === 0x2002) return `a 6to4 address (2002::/16), which tunnels to IPv4`;
  if (first === 0x2001 && g[1] === 0) return `a Teredo address (2001::/32), which tunnels to IPv4`;
  if (first === 0x2001 && g[1] === 0x0db8) return "documentation (2001:db8::/32)";
  if (first === 0x0100 && zeros(1, 4)) return "the discard prefix (100::/64)";
  if ((first & 0xfe00) === 0xfc00) return `${shown} is a unique local address (fc00::/7), where AWS's fd00:ec2::254 metadata service lives`;
  if ((first & 0xffc0) === 0xfe80) return "link-local (fe80::/10)";
  if ((first & 0xffc0) === 0xfec0) return "site-local (fec0::/10), which is deprecated";
  if ((first & 0xff00) === 0xff00) return "multicast (ff00::/8)";
  if ((first & 0xe000) !== 0x2000) return `${shown} is outside global unicast (2000::/3)`;
  return null;
}

/* ------------------------------------------------------------------------------------------ */
/* The declared local model endpoint (the AI options design, A4)                              */
/* ------------------------------------------------------------------------------------------ */

const IPV4_LOCAL: readonly [V4, number][] = [
  [[127, 0, 0, 0], 8],
  [[10, 0, 0, 0], 8],
  [[172, 16, 0, 0], 12],
  [[192, 168, 0, 0], 16],
  [[100, 64, 0, 0], 10],
];

/** Cloud metadata services inside the local ranges: Alibaba Cloud's, in carrier-grade NAT. */
const IPV4_METADATA: readonly V4[] = [[100, 100, 100, 200]];

function inV4(a: V4, base: V4, bits: number): boolean {
  const mask = (~0 << (32 - bits)) >>> 0;
  return (v4Number(a) & mask) >>> 0 === (v4Number(base) & mask) >>> 0;
}

/**
 * Why an address may not be the declared local model endpoint's, or null. Only loopback, the
 * private ranges, carrier-grade NAT (where overlay networks such as Tailscale live), and IPv6
 * loopback and unique local addresses are local. Never link-local (cloud metadata), AWS's
 * fd00:ec2::254, Alibaba Cloud's 100.100.100.200, unspecified, multicast, reserved, or
 * documentation addresses, and never a public
 * address: a model server on a public address is a hosted provider, reached over https.
 */
export function localAddressProblem(address: string): string | null {
  const v4 = parseIpv4(address);
  const v6 = v4 ? null : parseIpv6(address);
  let a: V4 | null = v4;
  if (v6) {
    const zeros = (from: number, to: number) => v6.slice(from, to).every((x) => x === 0);
    if (zeros(0, 5) && v6[5] === 0xffff)
      a = [(v6[6] as number) >> 8, (v6[6] as number) & 0xff, (v6[7] as number) >> 8, (v6[7] as number) & 0xff];
    else {
      if (zeros(0, 7) && v6[7] === 1) return null;
      const shown = v6.map((x) => x.toString(16)).join(":");
      if (shown === "fd00:ec2:0:0:0:0:0:254") return `${address} is AWS's metadata service`;
      if (((v6[0] as number) & 0xfe00) === 0xfc00) return null;
      const why = blockedIpv6(v6);
      return why
        ? `${address} cannot be a local model endpoint: ${why}`
        : `${address} is a public address: declare a model server there as a hosted provider, over https`;
    }
  }
  if (!a) return `${address} is not an IP address`;
  if (IPV4_METADATA.some((m) => inV4(a, m, 32))) return `${a.join(".")} is Alibaba Cloud's metadata service`;
  if (IPV4_LOCAL.some(([base, bits]) => inV4(a, base, bits))) return null;
  const why = blockedIpv4(a);
  return why
    ? `${a.join(".")} cannot be a local model endpoint: ${why}`
    : `${a.join(".")} is a public address: declare a model server there as a hosted provider, over https`;
}

/** The WHATWG URL parser, which every runtime core runs on has (core takes no ambient types). */
interface ParsedUrl {
  protocol: string;
  username: string;
  password: string;
  hostname: string;
  search: string;
  hash: string;
}
const WhatwgUrl = (globalThis as unknown as { URL: new (url: string) => ParsedUrl }).URL;

/** A host name for the local endpoint: one label ("ollama", a container's name) or more; never a URL's IP form. */
const LOCAL_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * Why a URL cannot be the declared local model endpoint's base, or null: http or https, no user
 * name, password, query, or fragment, and a host that is a local IP address or a host name (whose
 * addresses the guard checks, and pins, when it connects).
 */
export function localEndpointProblem(url: string): string | null {
  let u: ParsedUrl;
  try {
    u = new WhatwgUrl(url);
  } catch {
    return `"${url.slice(0, 200)}" is not an absolute URL such as http://10.0.0.5:11434/v1`;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return `"${url.slice(0, 200)}" is not an http or https URL`;
  if (u.username || u.password) return "the URL has a user name or password; give a key as key: { env } instead";
  if (u.search || u.hash || url.includes("?") || url.includes("#"))
    return "the URL has a query or a fragment; give the API's base, such as http://10.0.0.5:11434/v1";
  const host = u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : normalHost(u.hostname);
  if (parseIpv4(host) || parseIpv6(host)) return localAddressProblem(host);
  if (!LOCAL_NAME.test(host)) return `"${host}" is not a host name or an IP address`;
  return null;
}

/* ------------------------------------------------------------------------------------------ */
/* Hosts                                                                                      */
/* ------------------------------------------------------------------------------------------ */

const HOST_NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

interface Entry {
  name: string;
  wildcard: boolean;
  port: number;
}

/** An allowlist entry split into its host pattern and port (443 unless it names one). */
function splitEntry(entry: string): Entry | null {
  const m = /^(.*?)(?::(\d{1,5}))?$/.exec(entry.trim().toLowerCase());
  if (!m) return null;
  const raw = (m[1] as string).replace(/\.$/, "");
  const port = m[2] === undefined ? 443 : Number(m[2]);
  if (!(port >= 1 && port <= 65535)) return null;
  const wildcard = raw.startsWith("*.");
  return { name: wildcard ? raw.slice(2) : raw, wildcard, port };
}

const isIpLiteral = (h: string) => Boolean(parseIpv4(h) || parseIpv6(h) || h.startsWith("["));

/**
 * Why an allowlist entry is not usable, or null. An entry is a host name, "api.example.com", or
 * every subdomain of one, "*.example.com", with an optional port, "api.example.com:8443".
 */
export function allowlistEntryProblem(entry: string): string | null {
  if (typeof entry !== "string") return "An allowlist entry is a string such as api.example.com.";
  const e = splitEntry(entry);
  if (!e) return `"${entry}" has a port outside 1-65535.`;
  if (isIpLiteral(e.name) || isIpLiteral(entry.trim()))
    return `"${entry}" is an IP address: allow host names only, so every address they resolve to is checked.`;
  if (!HOST_NAME.test(e.name)) return `"${entry}" is not a host name like api.example.com, *.example.com, or api.example.com:8443.`;
  return null;
}

const entryOf = (raw: string): Entry | null => (allowlistEntryProblem(raw) ? null : splitEntry(raw));

/** A URL host as compared: lowercase, without a trailing dot. */
export const normalHost = (host: string) => host.toLowerCase().replace(/\.$/, "");

const matches = (h: string, e: Entry) => (e.wildcard ? h.endsWith(`.${e.name}`) : h === e.name);

/**
 * Whether a destination is on an allowlist: the host exactly, or a subdomain of a "*." entry,
 * on the entry's port. Never an IP literal or a single-label name such as "localhost".
 */
export function destinationAllowed(host: string, port: number, allow: readonly string[]): boolean {
  const h = normalHost(host);
  if (!h.includes(".") || isIpLiteral(h) || !HOST_NAME.test(h)) return false;
  return allow.some((raw) => {
    const e = entryOf(raw);
    return e !== null && e.port === port && matches(h, e);
  });
}

/** Whether a host is on a host list, such as a secret's hosts (ports are left to the allowlist). */
export function hostListed(host: string, hosts: readonly string[]): boolean {
  const h = normalHost(host);
  if (isIpLiteral(h)) return false;
  return hosts.some((raw) => {
    const e = entryOf(raw);
    return e !== null && matches(h, e);
  });
}

/** Whether every destination an entry matches is also matched by some entry of allow. */
export function entryCovered(entry: string, allow: readonly string[]): boolean {
  const e = entryOf(entry);
  if (!e) return false;
  return allow.some((raw) => {
    const a = entryOf(raw);
    if (!a || a.port !== e.port) return false;
    if (a.wildcard) return e.name.endsWith(`.${a.name}`) || (e.wildcard && e.name === a.name);
    return !e.wildcard && e.name === a.name;
  });
}
