/**
 * What a site and a build have in common on Fly: an app of its own, on a private network of its
 * own, that can be reached over the web and can itself reach only the ports it is given
 * (security-critical: this is the wall around code the platform did not write).
 */
import { Anything, FlyAddress, FlyAddresses, FlyApp, FlyPolicies, FlyPolicyId, type FlyApi, type FlyPolicy } from "./fly-api";
import { HostingError, type Resources } from "./schemas";

/** The names Fly knows a site by. A build's app (fly-builder.ts) starts <prefix>builds-, which no site's can. */
export const flyNames = (prefix: string, id: string) => {
  const app = `${prefix}-${id}`;
  return { app, network: app, host: `${app}.fly.dev`, web: "web", webB: "web-b", tick: "tick" } as const;
};
export const checkAppPrefix = (prefix: string): string => {
  if (!/^[a-z][a-z0-9]{1,15}$/.test(prefix))
    throw new HostingError(
      "invalid_input",
      `The app prefix "${prefix}" is not 2 to 16 lowercase letters and digits starting with a letter.`,
    );
  return prefix;
};
export const checkOrg = (org: string): string => {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(org))
    throw new HostingError("invalid_input", `The Fly organization "${org}" is not a slug. Use the slug \`fly orgs list\` prints.`);
  return org;
};
export const checkRegion = (region: string): string => {
  if (!/^[a-z]{3}$/.test(region))
    throw new HostingError("invalid_input", `The region "${region}" is not a Fly region code. Use three letters, e.g. iad.`);
  return region;
};

/**
 * The smallest shared machine that holds these resources. Fly sells memory in steps of 256 MB,
 * from 256 MB to 2 GB for each CPU, and CPUs as 1, 2, 4, or 8.
 */
export function guestFor(r: Pick<Resources, "memoryMb" | "cpus">): { cpu_kind: "shared"; cpus: number; memory_mb: number } {
  const cpus = [1, 2, 4, 8].find((n) => n >= r.cpus && n * 2048 >= r.memoryMb);
  if (!cpus)
    throw new HostingError(
      "invalid_input",
      `Fly has no shared machine with ${r.cpus} CPUs and ${r.memoryMb} MB. Use at most 8 CPUs and 16384 MB.`,
    );
  return { cpu_kind: "shared", cpus, memory_mb: Math.max(cpus * 256, Math.ceil(r.memoryMb / 256) * 256) };
}

const POLICY = "enid-egress";
/** The network policy for these ports: once there is one, everything it does not allow is refused. */
export const egressPolicy = (ports: readonly number[]) => ({
  name: POLICY,
  selector: { all: true },
  rules: [{ action: "allow", direction: "egress", ports: ports.map((port) => ({ protocol: "tcp", port })) }],
});
/** The egress ports in order, each once, 80 and 443 always. */
export function checkEgressPorts(extra: readonly number[] = []): number[] {
  for (const p of extra)
    if (!Number.isInteger(p) || p < 1 || p > 65535 || [25, 465, 587, 2525].includes(p))
      throw new HostingError("invalid_input", `${p} cannot be an outgoing port. Use the database's port; mail ports are never opened.`);
  return [...new Set([80, 443, ...extra])].sort((a, b) => a - b);
}

/** What the functions below work on. */
export interface FlyPlace {
  api: FlyApi;
  org: string;
  /** The app's name, which is its network's too. */
  app: string;
  /** Whose it is, for errors: the site's id, or "the build". */
  of: string;
}

/** The app, made if it is not there. */
export async function ensureApp({ api, org, app: name, of }: FlyPlace): Promise<void> {
  const read = () => api.request({ path: `/apps/${name}`, what: `Reading the app of ${of}`, schema: FlyApp, missing: true });
  let app = await read();
  if (!app) {
    await api.request({
      method: "POST",
      path: "/apps",
      body: { name, org_slug: org, network: name },
      what: `Creating the app of ${of}`,
      schema: Anything,
    });
    app = await read();
  }
  // Checked, not assumed: an app on the shared network could reach every other one there.
  if (!app || app.organization.slug !== org || app.network !== name)
    throw new HostingError(
      "conflict",
      `The Fly app ${name} is not one this driver made: it is in another organization, or not on a network of its own. Delete it on Fly if it is yours, or choose another app prefix.`,
    );
}

/** A shared IPv4 address and an IPv6 address: both free, and what Fly needs to route to the app. */
export async function ensureAddresses({ api, app, of }: FlyPlace): Promise<void> {
  const path = `/apps/${app}/ip_assignments`;
  const have = (await api.request({ path, what: `Reading the addresses of ${of}`, schema: FlyAddresses })).ips ?? [];
  const inbound = have.filter((a) => !a.egress && !a.ip.startsWith("fdaa:"));
  for (const [type, held] of [
    ["shared_v4", inbound.some((a) => !a.ip.includes(":"))],
    ["v6", inbound.some((a) => a.ip.includes(":"))],
  ] as const)
    if (!held) await api.request({ method: "POST", path, body: { type }, what: `Giving ${of} an address`, schema: Anything });
}

/**
 * The app's one way in when the platform's own front door serves it: a private address on the
 * organization's own network, which only the front door has joined. A public address, from before the
 * app was served that way, is taken away: visitors must not be able to go around the front door.
 */
export async function ensurePrivateAddress({ api, app, of }: FlyPlace): Promise<string> {
  const path = `/apps/${app}/ip_assignments`;
  const have = (await api.request({ path, what: `Reading the addresses of ${of}`, schema: FlyAddresses })).ips ?? [];
  for (const a of have)
    if (!a.egress && !a.ip.startsWith("fdaa:"))
      await api.request({
        method: "DELETE",
        path: `${path}/${a.ip}`,
        what: `Taking a public address off ${of}`,
        schema: Anything,
        missing: true,
      });
  const held = have.find((a) => (!a.network || a.network === "default") && FlyAddress.safeParse(a).success);
  if (held) return held.ip;
  // No network named: the organization's own. Naming it "default" is refused (seen 2026-12-28).
  const made = await api.request({
    method: "POST",
    path,
    body: { type: "private_v6" },
    what: `Giving ${of} a private address`,
    schema: FlyAddress,
  });
  return made.ip;
}

/**
 * The database app's private address in this one app's network, so the app can reach its database
 * and the database is never on the internet. The networks stay apart: the address leads to the
 * database app only, and no other network has it.
 */
export async function ensureDatabaseAddress({ api, app, of }: FlyPlace, database: string): Promise<void> {
  if ((await databaseAddresses(api, app, database, of)).length) return;
  await api.request({
    method: "POST",
    path: `/apps/${database}/ip_assignments`,
    body: { type: "private_v6", network: app },
    what: `Giving ${of} a private address for its database`,
    schema: Anything,
  });
}

export async function removeDatabaseAddress({ api, app, of }: FlyPlace, database: string): Promise<void> {
  for (const ip of await databaseAddresses(api, app, database, of))
    await api.request({
      method: "DELETE",
      path: `/apps/${database}/ip_assignments/${ip}`,
      what: `Removing the private database address of ${of}`,
      schema: Anything,
      missing: true,
    });
}

const databaseAddresses = async (api: FlyApi, network: string, database: string, of: string): Promise<string[]> => {
  const path = `/apps/${database}/ip_assignments`;
  const { ips } = await api.request({ path, what: `Reading the private database address of ${of}`, schema: FlyAddresses });
  return (ips ?? []).filter((a) => a.network === network && /^fdaa:[0-9a-f:]{1,40}$/.test(a.ip)).map((a) => a.ip);
};

/** The one network policy, checked after it is written: no machine may start before this returns. */
export async function ensurePolicy(
  { api, app, of }: FlyPlace,
  ports: readonly number[],
  stopMachines: () => Promise<void>,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  const path = `/apps/${app}/network_policies`;
  const list = () => api.request({ path, what: `Reading the network policy of ${of}`, schema: FlyPolicies });
  const sorted = (of: readonly string[]) => [...of].sort().join();
  const right = (p: FlyPolicy) => {
    const [rule, ...others] = p.rules ?? [];
    return (
      p.name === POLICY &&
      (p.netpolSelector ?? p.selector)?.all === true &&
      p.selector?.all !== false &&
      !others.length &&
      rule?.action === "allow" &&
      rule.direction === "egress" &&
      sorted((rule.ports ?? []).map((x) => `${x.protocol}/${x.port}`)) === sorted(ports.map((x) => `tcp/${x}`))
    );
  };
  const before = await list();
  if (before.length === 1 && before[0] && right(before[0])) return;
  // A machine keeps the policy it started with, so none runs on while the policy is put right.
  await stopMachines();
  let keep = before.find(right)?.id;
  if (!keep) {
    const ours = before.find((p) => p.name === POLICY);
    const written = await api.request({
      method: "POST",
      path,
      body: { ...egressPolicy(ports), ...(ours ? { id: ours.id } : {}) },
      what: `Limiting what ${of} can reach`,
      schema: FlyPolicyId,
    });
    keep = written.id;
  }
  // Fly takes a moment to show what it was given, so it is read until this policy is there and is
  // the only one: any other would open more than this one does.
  for (let n = 1; ; n++) {
    const now = await list();
    if (now.length === 1 && now[0]?.id === keep && right(now[0])) return;
    if (n === 15)
      throw new HostingError(
        "server",
        `The network policy of ${of} is not in place on Fly, so its machines were not started. Run the step again; if it keeps failing, check the app's network policies on Fly.`,
      );
    for (const p of now)
      if (p.id !== keep)
        await api.request({
          method: "DELETE",
          path: `${path}/${p.id}`,
          what: `Removing a stray network policy of ${of}`,
          schema: Anything,
          missing: true,
        });
    await sleep(1000);
  }
}

/** Deletes the app and everything in it, and returns when it is really gone. One that is not there is a no-op. */
export async function removeApp({ api, org, app, of }: FlyPlace, sleep: (ms: number) => Promise<void>): Promise<void> {
  const read = () => api.request({ path: `/apps/${app}`, what: `Reading the app of ${of}`, schema: FlyApp, missing: true });
  const found = await read();
  if (!found) return;
  if (found.organization.slug !== org)
    throw new HostingError("conflict", `The Fly app ${app} is in another organization, so it was not deleted. Check the driver's org.`);
  await api.request({
    method: "DELETE",
    path: `/apps/${app}?force=true`,
    what: `Deleting the app of ${of}`,
    schema: Anything,
    missing: true,
  });
  // Fly deletes in its own time.
  for (let n = 1; await read(); n++) {
    if (n === 10) throw new HostingError("server", `The Fly app of ${of} is still there after it was deleted. Run the step again.`);
    await sleep(2000);
  }
}
