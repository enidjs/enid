/**
 * An Enid app to build in and to score: made by create-enid-app, run by `next dev`, on this
 * machine only. The workspace's packages stand in for an npm install.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pkgs = fileURLToPath(new URL("../../../packages/", import.meta.url));
const apps = fileURLToPath(new URL("../out/apps/", import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Template = "website" | "marketing" | "blank" | "app";

export interface RunningApp {
  dir: string;
  base: string;
  /** Everything the server has printed: development mail is printed here. */
  log: () => string;
  stop: () => Promise<void>;
}

/**
 * A new app in a temporary folder of this one: next dev follows the links to the workspace's
 * packages only when the app is inside the workspace.
 */
export function createApp(name: string, template: Template): string {
  mkdirSync(apps, { recursive: true });
  const dir = join(mkdtempSync(join(apps, "app-")), name);
  const made = spawnSync(process.execPath, [join(pkgs, "create-enid-app/bin/create-enid-app.mjs"), dir, "--template", template], {
    encoding: "utf8",
  });
  if (made.status !== 0) throw new Error(`create-enid-app --template ${template} failed:\n${made.stderr}`);
  const link = (as: string, target: string) => {
    const at = join(dir, "node_modules", as);
    mkdirSync(join(at, ".."), { recursive: true });
    symlinkSync(realpathSync(target), at, "dir");
  };
  for (const p of ["core", "react", "server", "next", "cli", "postgres"]) link(`@enidjs/${p}`, join(pkgs, p));
  if (template === "marketing" || template === "blank") link(`@enidjs/starter-${template}`, join(pkgs, `starter-${template}`));
  for (const p of ["next", "react", "react-dom", "zod"]) link(p, join(pkgs, "next/node_modules", p));
  return dir;
}

function freePort(): Promise<number> {
  return new Promise((found, failed) => {
    const probe = createServer();
    probe.on("error", failed);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => found(port));
    });
  });
}

/** Starts the app and waits for its home page. */
export async function startApp(dir: string): Promise<RunningApp> {
  const port = await freePort();
  // Enid Auth takes sign-ins from the address in the app's enid/site.ts: http://localhost:$PORT.
  const base = `http://localhost:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ENID_DEV: "1", PORT: String(port) };
  for (const unset of ["NODE_ENV", "ENID_RESOURCE", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) Reflect.deleteProperty(env, unset);
  let output = "";
  const server: ChildProcess = spawn(join(pkgs, "next/node_modules/.bin/next"), ["dev", "-p", String(port), "-H", "localhost"], {
    cwd: dir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // its own process group, so stop() ends next's children too
  });
  server.stdout?.on("data", (d) => (output += d));
  server.stderr?.on("data", (d) => (output += d));
  let exited = false;
  server.on("exit", () => (exited = true));
  const kill = (signal: NodeJS.Signals) => {
    try {
      if (server.pid) process.kill(-server.pid, signal);
    } catch {
      /* already gone */
    }
  };
  const onExit = () => kill("SIGKILL");
  process.on("exit", onExit);
  const stop = async () => {
    kill("SIGTERM");
    for (let i = 0; i < 30 && !exited; i++) await sleep(100);
    kill("SIGKILL");
    process.off("exit", onExit);
  };
  for (let i = 0; ; i++) {
    const up = await fetch(`${base}/`).then((r) => r.ok, () => false); // prettier-ignore
    if (up) return { dir, base, log: () => output, stop };
    if (exited || i > 300 || /ENOENT|Module not found|Can't resolve/.test(output)) {
      await stop();
      throw new Error(`next dev did not start in ${dir}:\n${output.slice(0, 3000)}`);
    }
    await sleep(200);
  }
}

export const removeApp = (dir: string) => rmSync(join(dir, ".."), { recursive: true, force: true });

/** `enid <args>` in the app's folder, as the docs tell a newcomer to run it. */
export function enidCli(app: RunningApp, args: string[]): Promise<string> {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, [join(pkgs, "cli/bin/enid.mjs"), ...args, "--url", app.base], {
      cwd: app.dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let [out, err] = ["", ""];
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", failed);
    child.on("close", (code) =>
      code === 0 ? done(out.trim()) : failed(new Error(`enid ${args.join(" ")} failed: ${(err || out).trim()}`)),
    );
  });
}
