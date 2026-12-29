/**
 * Fly.io, simulated in memory for tests: the parts of the Machines API the Fly driver and builder
 * use, answering as Fly's reference (docs.machines.dev) says it does. It keeps the rules that
 * matter here: app names are unique, a machine under change cannot be started, an update replaces
 * the whole configuration and leaves a stopped machine stopped, an app is deleted in its own time.
 * What only the real Fly can show (that a policy really blocks) is not tested here: see the README.
 */
import { createHash } from "node:crypto";
import type { Fetch } from "../src/index";
import { must } from "./helpers";

type Json = Record<string, unknown>;
export interface SimMachine {
  id: string;
  name: string;
  state: string;
  region: string;
  config: Json;
  /** Reads left before a change is finished. */
  settling: number;
  events: { type: string; status: string; source: string; timestamp: number }[];
  /** Whether a network policy was there when it last started. */
  policed: boolean;
}
export interface SimApp {
  name: string;
  org: string;
  network: string;
  machines: SimMachine[];
  secrets: Map<string, string>;
  version: number;
  ips: { ip: string; shared?: boolean; network?: string }[];
  certificates: Set<string>;
  policies: (Json & { id: string })[];
  /** What the list still shows after a change, and for how many more reads: Fly shows it a moment later. */
  stale?: { policies: SimApp["policies"]; reads: number };
  /** Reads left before a deleted app is gone. */
  leaving?: number;
}
export interface SimRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Json;
}

export class SimFly {
  readonly apps = new Map<string, SimApp>();
  readonly requests: SimRequest[] = [];
  readonly images: { app: string; machine: string }[] = [];
  /** Answers given in place of the real one, first match first. */
  readonly faults: { match: RegExp; times: number; status?: number; body?: string; lose?: boolean }[] = [];
  /** Hostnames whose DNS points at Fly. */
  readonly pointed = new Set<string>();
  /** Lines each machine printed. */
  readonly logs = new Map<string, string[]>();
  /** Images that stop right after they start: every read of their machine shows one more exit. */
  readonly crashing = new Set<string>();
  /** What a request to an app's public address answers. Default 200. */
  site: (host: string, path: string) => number = () => 200;
  #n = 0;

  constructor(readonly token = "FlyV1 fm2_test") {}

  app(name: string): SimApp {
    return must(this.apps.get(name), `the app ${name}`);
  }
  machine(app: string, name: string): SimMachine | undefined {
    return this.apps.get(app)?.machines.find((m) => m.name === name);
  }
  /** Requests since `from`, as "METHOD path", without reads. */
  changes(from = 0): string[] {
    return this.requests
      .slice(from)
      .filter((r) => r.method !== "GET")
      .map((r) => `${r.method} ${new URL(r.url).pathname.replace(/^\/v1/, "")}`);
  }
  fault(match: RegExp, f: { times?: number; status?: number; body?: string; lose?: boolean }): void {
    this.faults.push({ match, times: f.times ?? 1, ...f } as (typeof this.faults)[number]);
  }

  readonly fetch: Fetch = async (url, init) => {
    const u = new URL(url);
    const headers = init.headers as Record<string, string>;
    if (u.hostname.endsWith(".fly.dev")) return new Response("page", { status: this.site(u.hostname, u.pathname) });
    const body = init.body === undefined ? {} : (JSON.parse(init.body as string) as Json);
    const method = init.method ?? "GET";
    this.requests.push({ method, url, headers, body });
    const line = `${method} ${u.pathname}`;
    const fault = this.faults.find((f) => f.times > 0 && f.match.test(line));
    if (fault) {
      fault.times--;
      if (fault.lose) {
        this.#answer(method, u, body); // Done, but the answer never arrives.
        throw new TypeError("fetch failed");
      }
      return new Response(fault.body ?? JSON.stringify({ error: "try again" }), { status: fault.status ?? 500 });
    }
    if (headers.authorization !== this.token) return Response.json({ error: "unauthorized" }, { status: 401 });
    const [status, answer] = this.#answer(method, u, body);
    return status === 204 ? new Response(null, { status }) : Response.json(answer, { status });
  };

  #start(app: SimApp, m: SimMachine): void {
    m.state = "started";
    m.policed = app.policies.length > 0;
    m.events.unshift({ type: "start", status: "started", source: "user", timestamp: 1_766_000_000_000 });
  }

  #certificate(app: SimApp, hostname: string): Json {
    const here = this.pointed.has(hostname);
    return {
      hostname,
      configured: here,
      status: here ? "Ready" : "Awaiting configuration",
      certificates: here ? [{ source: "fly", status: "active", issued: [{ type: "ecdsa" }] }] : [],
      validation: { alpn_configured: here, http_configured: here },
      dns_requirements: {
        a: ["66.241.125.10"],
        aaaa: ["2a09:8280:1::1"],
        cname: `${app.name}.fly.dev`,
        ownership: { name: `_fly-ownership.${hostname}`, app_value: "app-abc123" },
      },
    };
  }

  #answer(method: string, u: URL, body: Json): [number, unknown] {
    const missing: [number, unknown] = [404, { error: "not found" }];
    const parts = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (u.hostname === "api.fly.io") {
      const app = this.apps.get(must(parts[3]));
      if (!app) return missing;
      const lines = this.logs.get(u.searchParams.get("instance") ?? "") ?? this.logs.get("*") ?? [];
      return [
        200,
        { data: lines.map((message) => ({ attributes: { timestamp: "2026-12-25T10:00:00Z", message } })), meta: { next_token: "1" } },
      ];
    }
    const [, , name, kind, id, action] = parts;
    if (!name) {
      if (method === "GET") {
        const org = u.searchParams.get("org_slug");
        return [200, { apps: [...this.apps.values()].filter((a) => a.org === org).map((a) => ({ name: a.name })), total_apps: 1 }];
      }
      const wanted = body.name as string;
      if (this.apps.has(wanted)) return [422, { error: "Name has already been taken", status: "name_taken" }];
      this.apps.set(wanted, {
        name: wanted,
        org: body.org_slug as string,
        network: (body.network as string) || "default",
        machines: [],
        secrets: new Map(),
        version: 0,
        ips: [],
        certificates: new Set(),
        policies: [],
      });
      return [201, { id: wanted, created_at: 1 }];
    }
    const app = this.apps.get(name);
    if (!app) return missing;
    if (app.leaving !== undefined && app.leaving-- <= 0) {
      this.apps.delete(name);
      return missing;
    }
    if (!kind) {
      if (method === "DELETE") {
        app.leaving = 1;
        return [202, {}];
      }
      return [
        200,
        { id: "x", name, network: app.network, organization: { slug: app.org, name: app.org }, status: "deployed", new_field: 1 },
      ];
    }
    if (kind === "ip_assignments") {
      if (method === "DELETE") {
        app.ips = app.ips.filter((i) => i.ip !== decodeURIComponent(must(id)));
        return [204, null];
      }
      if (method === "POST" && body.type === "private_v6") {
        // Without a name it is the organization's own network, which Fly names "" and refuses as "default".
        const network = (body.network as string) ?? "";
        if (network === "default") return [400, { error: "network not found" }];
        app.ips.push({ ip: `fdaa:1:${(++this.#n).toString(16)}::1`, network });
        return [200, app.ips.at(-1)];
      }
      if (method === "POST") {
        const shared = body.type === "shared_v4";
        app.ips.push(shared ? { ip: "66.241.125.10", shared } : { ip: `2a09:8280:1::${app.ips.length + 1}` });
        return [200, app.ips.at(-1)];
      }
      // The network of a private address comes back as an object, as Fly gives it.
      return [
        200,
        { ips: app.ips.map((i) => ({ ...i, network: i.network === undefined ? null : { name: i.network, org_slug: app.org } })) },
      ];
    }
    if (kind === "secrets") {
      const digest = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 16);
      if (method === "GET") return [200, { secrets: [...app.secrets].map(([n, v]) => ({ name: n, digest: digest(v) })) }];
      const values = body.values as Record<string, string | null>;
      for (const [n, v] of Object.entries(values)) {
        if (v === null) app.secrets.delete(n);
        else app.secrets.set(n, v);
      }
      app.version++;
      return [
        200,
        {
          version: app.version,
          secrets: Object.entries(values).map(([n, v]) => (v === null ? { name: n } : { name: n, value: v, digest: digest(v) })),
        },
      ];
    }
    if (kind === "network_policies") {
      if (method === "GET") {
        const shown = app.stale && app.stale.reads-- > 0 ? app.stale.policies : app.policies;
        // Read back under another name than it is sent, as Fly does.
        return [200, shown.map(({ selector, ...p }) => ({ ...p, netpolSelector: selector }))];
      }
      app.stale = { policies: [...app.policies], reads: 2 };
      if (method === "DELETE") {
        app.policies = app.policies.filter((p) => p.id !== id);
        return [204, null];
      }
      const at = app.policies.findIndex((p) => p.id === body.id);
      const policy = { ...body, id: (body.id as string) ?? `np${++this.#n}` };
      if (at >= 0) app.policies[at] = policy;
      else app.policies.push(policy);
      return [201, policy];
    }
    if (kind === "certificates") {
      if (method === "POST" && id === "acme") {
        app.certificates.add(body.hostname as string);
        return [201, this.#certificate(app, body.hostname as string)];
      }
      const hostname = must(id);
      if (!app.certificates.has(hostname)) return missing;
      if (method === "DELETE") {
        app.certificates.delete(hostname);
        return [204, null];
      }
      const c = this.#certificate(app, hostname);
      return [
        200,
        action === "check" ? { ...c, dns_records: { resolved_addresses: this.pointed.has(hostname) ? ["66.241.125.10"] : [] } } : c,
      ];
    }
    if (kind !== "machines") return missing;
    const shown = (m: SimMachine) => ({ ...m, events: m.events.slice(0, 5), settling: undefined, policed: undefined });
    if (!id) {
      if (method === "GET") {
        for (const m of app.machines)
          if (m.state === "started" && this.crashing.has(m.config.image as string))
            m.events.unshift({ type: "exit", status: "stopped", source: "flyd", timestamp: 1_766_000_000_000 + ++this.#n });
        const live = app.machines.map((m) => shown(m));
        for (const m of app.machines) if (m.settling > 0) m.settling--;
        return [200, live];
      }
      if (app.machines.some((m) => m.name === body.name)) return [409, { error: `machine name ${String(body.name)} already in use` }];
      const m: SimMachine = {
        id: `m${(++this.#n).toString().padStart(13, "0")}`,
        name: body.name as string,
        state: "created",
        region: body.region as string,
        config: body.config as Json,
        settling: 1,
        events: [],
        policed: false,
      };
      app.machines.push(m);
      if (!body.skip_launch) this.#start(app, m);
      return [200, shown(m)];
    }
    const m = app.machines.find((x) => x.id === id);
    if (!m) return missing;
    if (method === "DELETE") {
      app.machines = app.machines.filter((x) => x !== m);
      return [200, { ok: true }];
    }
    if (action === "wait") {
      m.settling = 0;
      return [200, { ok: true }];
    }
    if (action === "stop") {
      m.state = "stopped";
      m.events.unshift({ type: "exit", status: "stopped", source: "user", timestamp: 1_766_000_000_000 });
      return [200, { ok: true }];
    }
    if (action === "start") {
      if (m.settling > 0) return [412, { error: "failed_precondition: machine still active" }];
      this.#start(app, m);
      return [200, { previous_state: "stopped" }];
    }
    if (method === "POST" && !action) {
      m.config = body.config as Json;
      m.settling = 1;
      if (m.state === "started" && !body.skip_launch) this.#start(app, m);
      return [200, shown(m)];
    }
    return [200, shown(m)];
  }
}
