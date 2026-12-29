/**
 * Building an app into an image, in a throwaway machine on Fly.
 * Security-critical: a build runs its owner's code, and what comes out is what the site runs.
 *
 * - The source is checked first, on the control plane, so a refusal makes no machine.
 * - Each build has an app, a private network, and a machine of its own on Fly, used once and
 *   deleted whatever happens. The machine is given no secret, not even the token it checks
 *   requests with (only that token's hash), and can reach only the web.
 * - The machine hands back files. The control plane makes them into an image itself, on the
 *   platform's base and with the platform's own way to start, computes its digest, and stores it
 *   in the site's own place in Fly's registry. The build machine never holds a credential.
 * - What the machine says is the owner's code talking: capped, never run, shown only as text.
 *
 * Ways a build ends: an image; the owner's failure, as a result with the log; or a HostingError,
 * where "invalid_input" is the owner's to fix and anything else is the platform's.
 */
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, openAsBlob, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { checkSource, type SourceOptions } from "./build-source";
import { flyApi, FlyApp, FlyMachine, readCapped, type Fetch, type FlyApiOptions } from "./fly-api";
import {
  checkAppPrefix,
  checkOrg,
  checkRegion,
  ensureAddresses,
  ensureApp,
  ensurePolicy,
  flyNames,
  removeApp,
  type FlyPlace,
} from "./fly-app";
import { assembleImage, type SiteRuntime } from "./image-assemble";
import { baseImage, pushImage } from "./image-registry";
import { EnvName, HostingError, parse, SettingValue, SiteId } from "./schemas";

export interface FlyBuilderOptions extends FlyApiOptions {
  org: string;
  /** The same as the driver's: images are stored in the site's own app. */
  appPrefix: string;
  region?: string;
  /** The Node image sites build and run on, on Docker Hub by digest: library/node@sha256:... */
  baseImage: string;
  /** The files that start every site, from the same enid release. */
  runtime: SiteRuntime;
  /** Where the base image's parts are kept between builds. */
  cache: string;
  /** The @enidjs releases an app may be locked to. */
  enidVersions: readonly string[];
  /** Default 15. */
  minutes?: number;
  /** Default 4 shared CPUs and 8 GB. */
  guest?: { cpus: number; memoryMb: number };
  /** For tests on another kind of computer. Fly's machines are amd64. */
  architecture?: "amd64" | "arm64";
}
export interface BuildRequest {
  site: string;
  /** The app's folder as a .tar.gz on this computer. */
  source: string;
  /** The project is one level down in it, as in GitHub's archives. */
  topFolder?: SourceOptions["topFolder"];
  /** Plain settings for the build. Never a secret: the app's code and its log can show them. */
  env?: Record<string, string>;
  /** Called with each new piece of the log. */
  onLog?: (text: string) => void;
}
export type BuildResult = {
  /** The log, as plain text. Untrusted: show it escaped, and give it to a model only as data. */
  log: string;
  seconds: number;
} & ({ ok: true; image: string; enidVersion: string } | { ok: false; step: string; message: string });

export interface FlyBuilder {
  build(request: BuildRequest): Promise<BuildResult>;
  /** Deletes what a build left behind if the control plane stopped during it. Gives the apps' names. */
  sweep(): Promise<string[]>;
}

const REGISTRY = "registry.fly.io";
const AGENT_PORT = 8080;
const MAX_OUTPUT = 600 * 1024 * 1024;
const MAX_LOG = 5 * 1024 * 1024 + 1024;
/** What `next build` needs to load the app: nothing connects while it builds (ops/site-image/Dockerfile). */
const STAND_INS = {
  ENID_DATABASE_URL: "postgres://build:build@127.0.0.1:1/build",
  ENID_ORG_ID: "00000000-0000-4000-8000-000000000000",
  ENID_PROJECT_ID: "00000000-0000-4000-8000-000000000000",
  ENID_OWNER_SECRET: "build-time-stand-in-replaced-when-the-app-starts",
};
const BuildEnv = z
  .record(
    EnvName.refine((n) => !n.startsWith("ENID_") && !n.startsWith("npm_"), "names starting with ENID_ or npm_ are the platform's"),
    SettingValue,
  )
  .refine((v) => Object.keys(v).length <= 50, "give at most 50 settings");
const Status = z.object({
  state: z.enum(["waiting", "receiving", "building", "done", "failed"]),
  step: z.string().max(200),
  message: z.string().max(500),
  log: z.string().max(400_000),
  next: z.number().int().min(0).max(MAX_LOG),
  more: z.boolean(),
});

/** Log text with terminal codes and other control characters taken out, but for new lines and tabs. */
export const plainText = (s: string): string =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g, "")
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");

export function flyBuilder(options: FlyBuilderOptions): FlyBuilder {
  const api = flyApi(options);
  const send: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const prefix = checkAppPrefix(options.appPrefix);
  const org = checkOrg(options.org);
  const region = checkRegion(options.region ?? "iad");
  const minutes = options.minutes ?? 15;
  const guest = options.guest ?? { cpus: 4, memoryMb: 8192 };
  const agent = readFileSync(new URL("./build-agent.mjs", import.meta.url));
  // No site's app can have this name: a site's has a hyphen right after the prefix.
  const buildApp = new RegExp(`^${prefix}builds-([0-9a-z]{6,9})-[0-9a-f]{12}$`);

  async function start(place: FlyPlace, tokenHash: string, env: Record<string, string>): Promise<void> {
    await ensureApp(place);
    await ensurePolicy(place, [80, 443], async () => {}, sleep);
    await ensureAddresses(place);
    await api.request({
      method: "POST",
      path: `/apps/${place.app}/machines`,
      body: {
        name: "build",
        region,
        config: {
          image: `docker.io/${options.baseImage}`,
          guest: { cpu_kind: "shared", cpus: guest.cpus, memory_mb: guest.memoryMb },
          // It runs once. If the control plane is gone, it ends and removes itself.
          restart: { policy: "no" },
          auto_destroy: true,
          init: { exec: ["/usr/local/bin/node", "/enid/build-agent.mjs"] },
          files: [{ guest_path: "/enid/build-agent.mjs", raw_value: agent.toString("base64"), mode: 0o444 }],
          env: { BUILD_TOKEN_SHA256: tokenHash, BUILD_SECONDS: String(minutes * 60), BUILD_ENV: JSON.stringify(env) },
          services: [
            {
              protocol: "tcp",
              internal_port: AGENT_PORT,
              autostart: false,
              autostop: "off",
              ports: [{ port: 443, handlers: ["tls", "http"] }],
            },
          ],
          metadata: { enid_build: "1" },
        },
      },
      what: "Starting the build machine",
      schema: FlyMachine,
    });
  }

  async function run(app: string, token: string, source: string, output: string, onLog?: (t: string) => void) {
    const call = (path: string, init: RequestInit, seconds: number) =>
      send(`https://${app}.fly.dev${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(seconds * 1000),
      });
    const lost = (what: string) => new HostingError("server", `The build machine ${what}. Run the build again.`);
    const decoder = new TextDecoder();
    let from = 0;
    let log = "";
    let sent = 0;
    const silentSince = { at: Date.now() };
    const begun = Date.now();
    for (;;) {
      if (Date.now() - begun > (minutes + 10) * 60_000) throw lost("did not finish in its time");
      let status: z.infer<typeof Status> | undefined;
      try {
        const r = await call(`/status?from=${from}`, {}, 30);
        const parsed = r.ok
          ? Status.safeParse(JSON.parse((await readCapped(r, 512 * 1024, "Reading the build")).toString("utf8")))
          : undefined;
        if (!r.ok) await r.body?.cancel();
        // As much log as it says, so what is kept here never passes the log's own limit.
        if (parsed?.success && Buffer.from(parsed.data.log, "base64").length === parsed.data.next - from) status = parsed.data;
      } catch {
        // It is still starting, or a moment's network trouble: asked again below.
      }
      if (!status) {
        if (Date.now() - silentSince.at > 180_000) throw lost("stopped answering");
        await sleep(2000);
        continue;
      }
      silentSince.at = Date.now();
      if (status.next > from) {
        const text = plainText(decoder.decode(Buffer.from(status.log, "base64"), { stream: true }));
        from = status.next;
        log += text;
        if (text) onLog?.(text);
      }
      if (status.state === "waiting") {
        // Sent once it answers, and again only if the machine says it did not arrive whole.
        if (sent === 3) throw lost("did not take the app");
        try {
          const r = await call("/source", { method: "PUT", body: await openAsBlob(source) }, 600);
          await r.body?.cancel();
        } catch {
          // Lost on the way: it says so by still waiting.
        }
        sent++;
        continue;
      }
      if (status.more && status.log) continue;
      if (status.state === "failed") return { ok: false as const, step: plainText(status.step), message: plainText(status.message), log };
      if (status.state === "done") break;
      await sleep(2000);
    }
    for (let n = 1; ; n++) {
      try {
        const r = await call("/output", {}, 600);
        if (!r.ok || !r.body) throw lost(`answered ${r.status} when asked for the result`);
        let size = 0;
        await pipeline(
          Readable.fromWeb(r.body as Parameters<typeof Readable.fromWeb>[0]),
          async function* (chunks: AsyncIterable<Buffer>) {
            for await (const c of chunks) {
              size += c.length;
              if (size > MAX_OUTPUT)
                throw new HostingError(
                  "invalid_input",
                  `The built app is larger than ${MAX_OUTPUT / 1024 / 1024} MB packed. Remove packages or media it does not need.`,
                );
              yield c;
            }
          },
          createWriteStream(output, { mode: 0o600 }),
        );
        return { ok: true as const, log };
      } catch (e) {
        if (e instanceof HostingError && e.code === "invalid_input") throw e;
        if (n === 3) throw lost("did not hand over the result");
        await sleep(2000);
      }
    }
  }

  return {
    async build(request) {
      const site = parse(SiteId, request.site, "site id");
      const env = parse(BuildEnv, request.env ?? {}, "build settings");
      const began = Date.now();
      const seconds = () => Math.round((Date.now() - began) / 1000);
      const folder = await mkdtemp(join(tmpdir(), "enid-build-"));
      const token = randomBytes(32).toString("hex");
      const app = `${prefix}builds-${Math.floor(Date.now() / 1000).toString(36)}-${randomBytes(6).toString("hex")}`;
      const place: FlyPlace = { api, org, app, of: "the build" };
      try {
        const source = join(folder, "source.tar.gz");
        const { enidVersion } = await checkSource(request.source, source, {
          enidVersions: options.enidVersions,
          ...(request.topFolder ? { topFolder: true } : {}),
        });
        const base = await baseImage({
          image: options.baseImage,
          architecture: options.architecture ?? "amd64",
          cache: options.cache,
          fetch: send,
        });
        const output = join(folder, "output.tar.gz");
        let result: Awaited<ReturnType<typeof run>>;
        try {
          await start(place, createHash("sha256").update(token).digest("hex"), { ...env, ...STAND_INS });
          result = await run(app, token, source, output, request.onLog);
        } finally {
          // A machine that cannot be deleted now ends by itself, and sweep deletes its app: the build's own outcome stands.
          await removeApp(place, sleep).catch(() => undefined);
        }
        if (!result.ok) return { ...result, seconds: seconds() };
        const image = await assembleImage(output, base, options.runtime, folder);
        const siteApp = flyNames(prefix, site).app;
        await ensureApp({ api, org, app: siteApp, of: site });
        const reference = await pushImage(
          {
            host: REGISTRY,
            password: (fn) => options.secrets.use(options.tokenRef, (t) => fn(t.trim().replace(/^FlyV1 /, ""))),
            fetch: send,
            sleep,
          },
          siteApp,
          image,
        );
        return { ok: true, image: reference, enidVersion, log: result.log, seconds: seconds() };
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },

    async sweep() {
      const { apps } = await api.request({
        path: `/apps?org_slug=${org}`,
        what: "Listing the builds",
        schema: z.object({ apps: z.array(FlyApp.pick({ name: true })).nullish() }),
      });
      const removed: string[] = [];
      for (const { name } of apps ?? []) {
        const made = buildApp.exec(name)?.[1];
        if (!made || Date.now() / 1000 - parseInt(made, 36) < (minutes + 30) * 60) continue;
        await removeApp({ api, org, app: name, of: "an old build" }, sleep);
        removed.push(name);
      }
      return removed;
    },
  };
}
