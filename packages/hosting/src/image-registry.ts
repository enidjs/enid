/**
 * Images in a registry, over the OCI distribution API with the standard library: reading the
 * platform's base image, and pushing a site's image (security-critical: the Fly token pushes, and
 * what is pushed is what runs).
 *
 * Every blob and manifest is checked against its digest, coming and going, so neither a registry
 * nor what stands between can change one. The push token is sent only to the registry's own
 * address: a redirect is refused, and an upload address elsewhere is too.
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, openAsBlob } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { readCapped, type Fetch } from "./fly-api";
import { HostingError } from "./schemas";

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const Descriptor = z.object({ mediaType: z.string(), digest: Digest, size: z.number().int().positive() });
export type Descriptor = z.infer<typeof Descriptor>;
const Index = z.object({
  manifests: z.array(Descriptor.extend({ platform: z.object({ os: z.string(), architecture: z.string() }).optional() })),
});
const Manifest = z.object({ config: Descriptor, layers: z.array(Descriptor).min(1).max(100) });
export const ImageConfig = z.object({
  architecture: z.string(),
  os: z.literal("linux"),
  variant: z.string().optional(),
  config: z.object({ Env: z.array(z.string()).optional() }).optional(),
  rootfs: z.object({ type: z.literal("layers"), diff_ids: z.array(Digest) }),
});

const OCI = "application/vnd.oci.image";
const DOCKER = "application/vnd.docker.distribution.manifest";
export const LAYER_GZIP = `${OCI}.layer.v1.tar+gzip`;
const LAYERS = [LAYER_GZIP, "application/vnd.docker.image.rootfs.diff.tar.gzip"];
export const sha256 = (data: string | Uint8Array): string => `sha256:${createHash("sha256").update(data).digest("hex")}`;

const failed = (what: string, why: string) => new HostingError("server", `${what} failed: ${why}`);

async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const c of createReadStream(path) as AsyncIterable<Buffer>) h.update(c);
  return `sha256:${h.digest("hex")}`;
}

/* ---------- the base image, from Docker Hub ---------- */

export interface BaseImage {
  config: z.infer<typeof ImageConfig>;
  layers: { descriptor: Descriptor; path: string }[];
}
export interface BaseOptions {
  /** The image on Docker Hub, by digest: library/node@sha256:... */
  image: string;
  architecture: "amd64" | "arm64";
  /** Where its parts are kept, so Docker Hub is asked once. */
  cache: string;
  fetch: Fetch;
}

export async function baseImage(o: BaseOptions): Promise<BaseImage> {
  const what = "Reading the base image";
  const at = /^([a-z0-9._-]+\/[a-z0-9._-]+)@(sha256:[0-9a-f]{64})$/.exec(o.image);
  if (!at?.[1] || !at[2])
    throw new HostingError(
      "invalid_input",
      `The base image ${o.image} is not a Docker Hub image by digest. Use e.g. library/node@sha256:<digest>.`,
    );
  const [, name, digest] = at;
  await mkdir(o.cache, { recursive: true, mode: 0o700 });
  let token: string | undefined;
  const get = async (path: string, accept: string): Promise<Response> => {
    if (!token) {
      const r = await o.fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${name}:pull`, {
        signal: AbortSignal.timeout(30_000),
      });
      const v = z.object({ token: z.string() }).safeParse(r.ok ? await r.json() : null);
      if (!v.success) throw failed(what, `Docker Hub did not give a pull token (${r.status}). Try again later.`);
      token = v.data.token;
    }
    // Blobs are served from another host by redirect; fetch leaves the token behind, and the digest is checked.
    const r = await o.fetch(`https://registry-1.docker.io/v2/${name}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept },
      signal: AbortSignal.timeout(300_000),
    });
    if (!r.ok) throw failed(what, `Docker Hub answered ${r.status}. Try again later.`);
    return r;
  };
  /** A part of the image by its digest: from the cache when it is there and whole, else fetched, checked, and kept. */
  const part = async (d: string, path: string, accept: string): Promise<string> => {
    const file = join(o.cache, d.replace(":", "-"));
    if (await stat(file).catch(() => null)) if ((await sha256File(file)) === d) return file;
    const fresh = `${file}.${randomBytes(6).toString("hex")}`;
    try {
      const r = await get(path, accept);
      if (!r.body) throw failed(what, "Docker Hub sent nothing.");
      await pipeline(Readable.fromWeb(r.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(fresh, { mode: 0o600 }));
      if ((await sha256File(fresh)) !== d)
        throw failed(what, `a part of it (${d}) is not what its digest says. Do not use it; try again later.`);
      await rename(fresh, file);
    } finally {
      await rm(fresh, { force: true });
    }
    return file;
  };
  const json = async <S extends z.ZodType>(schema: S, file: string): Promise<z.output<S>> => {
    const r = schema.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (!r.success) throw failed(what, `${o.image} is not an image this driver can use. Use a Linux image with gzip layers.`);
    return r.data;
  };
  const kinds = [`${OCI}.index.v1+json`, `${DOCKER}.list.v2+json`, `${OCI}.manifest.v1+json`, `${DOCKER}.v2+json`].join(", ");
  const index = await json(Index, await part(digest, `manifests/${digest}`, kinds));
  const one = index.manifests.find((m) => m.platform?.os === "linux" && m.platform.architecture === o.architecture);
  if (!one) throw failed(what, `${o.image} has no linux/${o.architecture} version. Choose another.`);
  const manifest = await json(Manifest, await part(one.digest, `manifests/${one.digest}`, kinds));
  const config = await json(ImageConfig, await part(manifest.config.digest, `blobs/${manifest.config.digest}`, "*/*"));
  if (manifest.layers.some((l) => !LAYERS.includes(l.mediaType)) || config.rootfs.diff_ids.length !== manifest.layers.length)
    throw failed(what, `${o.image} has layers this driver does not know. Use a Linux image with gzip layers.`);
  const layers: BaseImage["layers"] = [];
  for (const l of manifest.layers)
    layers.push({ descriptor: { ...l, mediaType: LAYER_GZIP }, path: await part(l.digest, `blobs/${l.digest}`, "*/*") });
  return { config, layers };
}

/* ---------- pushing ---------- */

export interface PushedImage {
  /** The configuration, as the exact bytes its digest is of. */
  config: Buffer;
  layers: { descriptor: Descriptor; path: string }[];
}
export function imageManifest(image: PushedImage): Buffer {
  return Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: `${OCI}.manifest.v1+json`,
      config: { mediaType: `${OCI}.config.v1+json`, digest: sha256(image.config), size: image.config.length },
      layers: image.layers.map((l) => l.descriptor),
    }),
  );
}

export interface RegistryOptions {
  /** e.g. registry.fly.io */
  host: string;
  /** Runs fn with the registry's password; the user is always "x" on Fly. */
  password<T>(fn: (password: string) => Promise<T>): Promise<T>;
  fetch: Fetch;
  sleep: (ms: number) => Promise<void>;
}

/** Pushes the image to <host>/<repository> and gives its reference by digest, computed here. */
export async function pushImage(o: RegistryOptions, repository: string, image: PushedImage): Promise<string> {
  const what = "Storing the image";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(repository)) throw new HostingError("invalid_input", `"${repository}" is not a repository name.`);
  const root = `https://${o.host}/v2/${repository}`;
  const send = (url: string, init: RequestInit) =>
    o.password(async (password) => {
      const r = await o.fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), authorization: `Basic ${Buffer.from(`x:${password}`).toString("base64")}` },
        redirect: "error",
        signal: AbortSignal.timeout(600_000),
      });
      if (r.status === 401 || r.status === 403)
        throw failed(what, `${o.host} refused the token (${r.status}). Check it is an organization token that has not expired.`);
      return r;
    });
  /** Nothing here changes what is live, and every step can be repeated, so all of them are retried. */
  const steady = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let n = 1; ; n++) {
      try {
        return await fn();
      } catch (e) {
        if (n === 4 || (e instanceof HostingError && /refused the token/.test(e.message))) {
          if (e instanceof HostingError) throw e;
          throw failed(what, `${o.host} did not answer. Try again.`);
        }
        await o.sleep(1000 * 2 ** n);
      }
    }
  };
  const blob = (descriptor: { digest: string; size: number }, body: () => Promise<Blob>) =>
    steady(async () => {
      if ((await send(`${root}/blobs/${descriptor.digest}`, { method: "HEAD" })).ok) return;
      const begun = await send(`${root}/blobs/uploads/`, { method: "POST" });
      await begun.body?.cancel();
      const location = begun.headers.get("location");
      if (begun.status !== 202 || !location) throw failed(what, `${o.host} answered ${begun.status} when an upload was started.`);
      const to = new URL(location, `${root}/blobs/uploads/`);
      if (to.origin !== `https://${o.host}`)
        throw failed(what, `${o.host} asked for the upload to go to ${to.host}. The token is not sent there.`);
      to.searchParams.set("digest", descriptor.digest);
      const done = await send(to.href, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: await body() });
      await done.body?.cancel();
      if (done.status !== 201) throw failed(what, `${o.host} answered ${done.status} to a layer.`);
    });

  for (const l of image.layers) await blob(l.descriptor, () => openAsBlob(l.path));
  await blob({ digest: sha256(image.config), size: image.config.length }, async () => new Blob([new Uint8Array(image.config)]));
  const manifest = imageManifest(image);
  const digest = sha256(manifest);
  await steady(async () => {
    const r = await send(`${root}/manifests/${digest}`, {
      method: "PUT",
      headers: { "content-type": `${OCI}.manifest.v1+json` },
      body: new Uint8Array(manifest),
    });
    await r.body?.cancel();
    if (r.status !== 201) throw failed(what, `${o.host} answered ${r.status} to the manifest.`);
  });
  const back = await steady(() => send(`${root}/manifests/${digest}`, { headers: { accept: `${OCI}.manifest.v1+json` } }));
  if (!back.ok || sha256(await readCapped(back, 1024 * 1024, what)) !== digest)
    throw failed(what, `${o.host} does not hold the image that was sent.`);
  return `${o.host}/${repository}@${digest}`;
}
