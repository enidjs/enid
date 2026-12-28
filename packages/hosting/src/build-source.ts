/**
 * Checking an app's source before a build: on the control plane, reading only, running nothing, and before any machine is made,
 * so a refusal costs nothing. The checks are for a clear answer and a repeatable build, not for
 * safety: the owner's code runs in the build whatever they say, in a machine that holds nothing.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { z } from "zod";
import { HostingError } from "./schemas";
import { gunzipped, readTar, tarEnd, tarHeader, tarPadding } from "./tar";

const MAX_PACKED = 50 * 1024 * 1024;
const LIMITS = { what: "The app", files: 20_000, bytes: 250 * 1024 * 1024 };
const MAX_LOCK = 20 * 1024 * 1024;

export interface SourceOptions {
  /** The project folder is one level down, as in GitHub's archives. */
  topFolder?: boolean;
  /** The @enidjs releases the platform can host. */
  enidVersions: readonly string[];
}
export interface CheckedSource {
  /** The @enidjs release the app is locked to. */
  enidVersion: string;
  files: number;
}

const Package = z.object({
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
});
const Lock = z.object({
  lockfileVersion: z.union([z.literal(2), z.literal(3)]),
  packages: z.record(
    z.string(),
    z.object({
      version: z.string().optional(),
      resolved: z.string().optional(),
      integrity: z.string().optional(),
      link: z.boolean().optional(),
      inBundle: z.boolean().optional(),
    }),
  ),
});

const no = (message: string) => new HostingError("invalid_input", message);
function read<S extends z.ZodType>(schema: S, text: string | undefined, name: string, fix: string): z.output<S> {
  if (text === undefined) throw no(`The app has no ${name}. ${fix}`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw no(`${name} is not JSON. ${fix}`);
  }
  const r = schema.safeParse(value);
  if (!r.success) throw no(`${name} is not one this platform can build. ${fix}`);
  return r.data;
}

/** The app's package.json and lock file: what they need so the build installs exactly what the lock says. */
export function checkPackages(packageJson: string | undefined, lockFile: string | undefined, enidVersions: readonly string[]): string {
  const pkg = read(Package, packageJson, "package.json", "Create the app with npx create-enid-app, and send its whole folder.");
  if (!pkg.scripts?.build) throw no('package.json has no build script. Add "build": "enid generate && next build" to its scripts.');
  for (const name of ["next", "@enidjs/next"])
    if (!pkg.dependencies?.[name]) throw no(`package.json does not list ${name} in its dependencies. Install it with npm install ${name}.`);
  const lock = read(
    Lock,
    lockFile,
    "package-lock.json",
    "Run npm install with npm 10 or later, and commit the package-lock.json it writes.",
  );
  const versions = new Set<string>();
  for (const [path, p] of Object.entries(lock.packages)) {
    if (path === "" || p.inBundle) continue;
    const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    if (p.link || !path.includes("node_modules/"))
      throw no(`package-lock.json installs ${name} from a folder. Use a version published on npm: every package must come from there.`);
    if (p.resolved !== undefined && !p.resolved.startsWith("https://registry.npmjs.org/"))
      throw no(
        `package-lock.json installs ${name} from somewhere other than registry.npmjs.org. Use a version published on npm, then run npm install again.`,
      );
    if (!p.integrity)
      throw no(`package-lock.json has no checksum for ${name}. Delete node_modules and package-lock.json, then run npm install again.`);
    if (name.startsWith("@enidjs/") && p.version) versions.add(p.version);
  }
  const [version, ...others] = versions;
  if (!version || others.length)
    throw no(
      `The @enidjs packages must all be one release; the lock file has ${[...versions].join(", ") || "none"}. Install the same version of each.`,
    );
  if (!enidVersions.includes(version))
    throw no(`The app uses Enid ${version}, which this platform does not host. Install one of ${enidVersions.join(", ")}.`);
  return version;
}

/** Reads the app's .tar.gz at `from`, checks it, and writes a clean copy to `to`. */
export async function checkSource(from: string, to: string, options: SourceOptions): Promise<CheckedSource> {
  const kept: Record<string, string> = {};
  let files = 0;
  async function* packed() {
    let n = 0;
    for await (const chunk of createReadStream(from) as AsyncIterable<Buffer>) {
      n += chunk.length;
      if (n > MAX_PACKED)
        throw no(`The app is larger than ${MAX_PACKED / 1024 / 1024} MB packed. Leave out node_modules, .next, and large media.`);
      yield chunk;
    }
  }
  async function* cleaned() {
    const unpacked = gunzipped(Readable.from(packed()));
    let top: string | undefined;
    for await (const e of readTar(unpacked, LIMITS)) {
      let path = e.path;
      if (options.topFolder) {
        const [first = "", ...rest] = path.split("/");
        top ??= first;
        if (first !== top) throw no("The app's archive holds more than one top folder. Send one project.");
        path = rest.join("/");
        if (!path) continue;
      }
      const parts = path.split("/");
      const name = parts.at(-1) ?? "";
      if (parts.some((p) => p === "node_modules" || p === ".git") || parts[0] === ".next") continue; // Made again by the build.
      if (e.type === "link") throw no(`${path} is a symbolic link. Replace it with the file itself.`);
      if (path === ".gitmodules")
        throw no("The app uses Git submodules, which are not fetched. Copy the files in, or publish them as a package.");
      if (/^\.env($|\.)/.test(name) && !/\.(example|sample)$/.test(name))
        throw no(
          `${path} is in the app. Take it out of the project, and put its values in the site's settings: a build is given no secrets.`,
        );
      yield tarHeader({ path, type: e.type, executable: e.executable, size: e.size });
      if (e.type !== "file") continue;
      files++;
      if (path === "package.json" || path === "package-lock.json") {
        if (e.size > MAX_LOCK) throw no(`${path} is larger than ${MAX_LOCK / 1024 / 1024} MB. Check it is the right file.`);
        const chunks: Buffer[] = [];
        for await (const c of e.data) chunks.push(Buffer.from(c));
        const whole = Buffer.concat(chunks);
        kept[path] = whole.toString("utf8");
        yield whole;
      } else yield* e.data;
      yield tarPadding(e.size);
    }
    yield tarEnd();
  }
  try {
    await pipeline(Readable.from(cleaned()), createGzip({ level: 6 }), createWriteStream(to, { mode: 0o600 }));
  } catch (e) {
    if (e instanceof HostingError) throw e;
    if (e instanceof Error && "code" in e && String(e.code).startsWith("Z_"))
      throw no("The app is not a .tar.gz archive. Send the project packed with tar and gzip.");
    throw e;
  }
  return { enidVersion: checkPackages(kept["package.json"], kept["package-lock.json"], options.enidVersions), files };
}
