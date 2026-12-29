/**
 * Fly with Docker behind it, for building for real on this computer: the simulated API, with each
 * build machine a container made from the configuration Fly would be given, the registry in memory,
 * and Docker Hub and npm the real ones. It has no network policy: only real Fly can show that.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Fetch } from "../src/fly-api";
import { must } from "./helpers";
import { SimFly } from "./sim-fly";
import { SimRegistry } from "./sim-registry";

export const docker = (...args: string[]): string => {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `docker ${args.slice(0, 6).join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout.trim();
};
interface BuildConfig {
  image: string;
  env: Record<string, string>;
  init: { exec: [string, ...string[]] };
  files: { guest_path: string; raw_value: string; mode: number }[];
}

export class DockerFly {
  readonly tag = randomBytes(3).toString("hex");
  readonly work = mkdtempSync(join(tmpdir(), "enid-docker-fly-"));
  readonly fly: SimFly;
  readonly registry: SimRegistry;
  /** The containers to remove at the end, and the build machines' configurations as they were given. */
  readonly containers: string[] = [];
  readonly images: string[] = [];
  readonly given: string[] = [];
  private readonly builds = new Map<string, string>();
  constructor(token: string) {
    this.fly = new SimFly(token);
    this.registry = new SimRegistry(token.replace("FlyV1 ", ""));
  }

  readonly fetch: Fetch = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === "registry.fly.io") return this.registry.fetch(url, init);
    if (u.hostname.endsWith("docker.io")) return fetch(url, init);
    if (u.hostname.endsWith(".fly.dev")) {
      const name = this.builds.get(u.hostname.replace(/\.fly\.dev$/, ""));
      if (!name) throw new TypeError("fetch failed");
      const port = must(docker("port", name, "8080/tcp").split("\n")[0]?.split(":").pop());
      return fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
    }
    const made = /^\/v1\/apps\/([^/]+)\/machines$/.exec(u.pathname);
    if (made?.[1] && init.method === "POST") {
      const c = (JSON.parse(init.body as string) as { config: BuildConfig }).config;
      const name = `enid-build-${this.tag}-${this.given.push(init.body as string)}`;
      const [entry, ...args] = c.init.exec;
      this.containers.push(name);
      const env = Object.entries(c.env).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
      docker("create", "--name", name, "--publish", "127.0.0.1::8080", ...env, "--entrypoint", entry, c.image, ...args);
      // Copied in, as Fly does, so they are root's: a folder shared from a Mac is writable by anyone.
      const files = mkdtempSync(join(this.work, "files-"));
      for (const f of c.files) {
        mkdirSync(dirname(join(files, f.guest_path)), { recursive: true });
        writeFileSync(join(files, f.guest_path), Buffer.from(f.raw_value, "base64"), { mode: f.mode });
      }
      docker("cp", `${files}/.`, `${name}:/`);
      docker("start", name);
      this.builds.set(made[1], name);
    }
    return this.fly.fetch(url, init);
  };

  /** Loads a pushed image into Docker under this name, and gives its stored size in MB. */
  load(reference: string, name: string): number {
    const layout = join(this.work, name.replace(/[^a-z0-9]/g, "-"));
    let size = 0;
    for (const [path, data] of this.registry.layout(reference, `docker.io/library/${name}`)) {
      mkdirSync(dirname(join(layout, path)), { recursive: true });
      writeFileSync(join(layout, path), data);
      size += data.length;
    }
    const r = spawnSync("sh", ["-c", 'tar -cf - -C "$0" . | docker load', layout], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    this.images.push(name);
    return Math.round(size / 1024 / 1024);
  }

  close(): void {
    for (const name of this.containers.reverse()) spawnSync("docker", ["rm", "--force", "--volumes", name]);
    for (const name of this.images) spawnSync("docker", ["image", "rm", "--force", name]);
    rmSync(this.work, { recursive: true, force: true });
  }
}
