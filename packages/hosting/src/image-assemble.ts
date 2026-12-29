/**
 * Making a site's image from a finished build, on the control plane and running nothing: the
 * platform's base image, then the app's files, then the platform's own files, which the app cannot replace. How it starts, as
 * whom, and with which environment is the platform's, whatever the app says.
 *
 * The app's files come from the build machine, so they are untrusted: read with readTar, made root's
 * (the running site cannot change its own code), with no setuid bit, device, or link out of the app.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { LAYER_GZIP, type BaseImage, type PushedImage } from "./image-registry";
import { HostingError } from "./schemas";
import { gunzipped, linkOutside, readTar, tarEnd, tarHeader, tarPadding } from "./tar";

/** The platform's files in every site image, from the enid release (ops/site-image). */
export interface SiteRuntime {
  /** entrypoint.sh: `start` runs the site and `tick` its schedule. */
  entrypoint: string;
  /** tick.mjs */
  tick: string;
}
const LIMITS = { what: "The build's output", files: 200_000, bytes: 1536 * 1024 * 1024 };
const PLATFORM = new Set(["docker/entrypoint.sh", "docker/tick.mjs"]);
const NODE_USER = 1000;

/** Writes a layer, and gives both its digests: of the tar inside, and of the gzip as stored. */
async function layer(path: string, tar: AsyncIterable<Buffer>) {
  const inside = createHash("sha256");
  const stored = createHash("sha256");
  const through = (h: ReturnType<typeof createHash>) =>
    new Transform({ transform: (chunk: Buffer, _, next) => (h.update(chunk), next(null, chunk)) });
  await pipeline(Readable.from(tar), through(inside), createGzip({ level: 6 }), through(stored), createWriteStream(path, { mode: 0o600 }));
  return {
    diffId: `sha256:${inside.digest("hex")}`,
    descriptor: { mediaType: LAYER_GZIP, digest: `sha256:${stored.digest("hex")}`, size: (await stat(path)).size },
    path,
  };
}

async function* appLayer(output: string): AsyncGenerator<Buffer> {
  let built = false;
  const links = new Map<string, string>();
  const no = (why: string) => new HostingError("invalid_input", `The build's output was refused: ${why}`);
  yield tarHeader({ path: "app", type: "folder" });
  for await (const e of readTar(gunzipped(createReadStream(output)), LIMITS)) {
    if (PLATFORM.has(e.path) || e.path === ".next/cache" || e.path.startsWith(".next/cache/")) continue;
    if ((e.path === "docker" || e.path === ".next") && e.type !== "folder") throw no(`${e.path} must be a folder.`);
    if (/(^|\/)\.env($|\.)/.test(e.path) && !e.path.includes("node_modules/") && !/\.(example|sample)$/.test(e.path))
      throw no(`the build wrote ${e.path}. Read settings from the environment when the site runs.`);
    if (e.type === "link") links.set(e.path, e.target ?? "");
    if (e.path === ".next/BUILD_ID" && e.type === "file") built = true;
    yield tarHeader({
      path: `app/${e.path}`,
      type: e.type,
      executable: e.executable,
      size: e.size,
      ...(e.target === undefined ? {} : { target: e.target }),
    });
    if (e.type === "file") {
      yield* e.data;
      yield tarPadding(e.size);
    }
  }
  // Known only once every link is: one can lead out through another.
  if (links.size > 5000) throw no("it holds more than 5000 links.");
  const out = linkOutside(links);
  if (out !== undefined) throw no(`${out} is a link that leaves the app. Remove it, or point it inside.`);
  if (!built) throw no('it has no .next/BUILD_ID, so nothing was built. The build script must run "next build".');
  yield tarEnd();
}

function* platformLayer(runtime: SiteRuntime): Generator<Buffer> {
  yield tarHeader({ path: "app/docker", type: "folder" });
  for (const [path, value] of [
    ["app/docker/entrypoint.sh", runtime.entrypoint],
    ["app/docker/tick.mjs", runtime.tick],
  ] as const) {
    const data = Buffer.from(value);
    yield tarHeader({ path, type: "file", size: data.length });
    yield data;
    yield tarPadding(data.length);
  }
  // The one place under /app the site may write: Next's cache.
  yield tarHeader({ path: "app/.next/cache", type: "folder", owner: NODE_USER });
  yield tarEnd();
}

export async function assembleImage(output: string, base: BaseImage, runtime: SiteRuntime, folder: string): Promise<PushedImage> {
  let app: Awaited<ReturnType<typeof layer>>;
  try {
    app = await layer(join(folder, "app-layer.tar.gz"), appLayer(output));
  } catch (e) {
    if (e instanceof Error && "code" in e && String(e.code).startsWith("Z_"))
      throw new HostingError("server", "The build's output did not arrive whole. Run the build again.");
    throw e;
  }
  const platform = await layer(join(folder, "platform-layer.tar.gz"), Readable.from(platformLayer(runtime)));
  const config = {
    architecture: base.config.architecture,
    ...(base.config.variant ? { variant: base.config.variant } : {}),
    os: "linux",
    config: {
      User: "node",
      WorkingDir: "/app",
      Env: [
        ...(base.config.config?.Env ?? []).filter((e) => /^(PATH|NODE_VERSION)=/.test(e)),
        "NODE_ENV=production",
        "NEXT_TELEMETRY_DISABLED=1",
        "HOME=/tmp",
        "PORT=3000",
        "ENID_TRUSTED_PROXIES=1",
      ],
      Entrypoint: ["sh", "docker/entrypoint.sh"],
      Cmd: ["start"],
      ExposedPorts: { "3000/tcp": {} },
    },
    rootfs: { type: "layers", diff_ids: [...base.config.rootfs.diff_ids, app.diffId, platform.diffId] },
  };
  return {
    config: Buffer.from(JSON.stringify(config)),
    layers: [...base.layers, ...[app, platform].map(({ descriptor, path }) => ({ descriptor, path }))],
  };
}
