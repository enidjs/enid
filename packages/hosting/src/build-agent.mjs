/**
 * The build agent: runs alone in a throwaway machine (fly-builder.ts), builds one app, and hands
 * back the result. The builder writes this file into the machine; nothing else is installed there.
 *
 * It holds no secret: it is given only the SHA-256 of the token that requests must carry, so even
 * the app's code cannot learn the token from it. The app's code runs as the user `node`, with a
 * clean environment, while this process is root, so the code cannot change it or its answers. If
 * it could, it would gain nothing but a lie about its own build, which the builder checks anyway.
 *
 *   PUT /source          the app's .tar.gz; the build starts when it is all here
 *   GET /status?from=N   { state, step, message, log: the log's bytes from N as base64, next }
 *   GET /output          the built app's .tar.gz, once state is "done"
 */
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, chownSync, createReadStream, createWriteStream, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";

const { Buffer, clearTimeout, console, process, setTimeout, URL } = globalThis;
const WANT = Buffer.from(process.env.BUILD_TOKEN_SHA256 ?? "", "hex");
const SECONDS = Number(process.env.BUILD_SECONDS);
const BUILD_ENV = JSON.parse(process.env.BUILD_ENV ?? "{}");
if (WANT.length !== 32 || !(SECONDS > 0)) throw new Error("Set BUILD_TOKEN_SHA256 and BUILD_SECONDS.");
const NODE = 1000; // The image's `node` user.
const MAX_SOURCE = 60 * 1024 * 1024;
const MAX_LOG = 5 * 1024 * 1024;
const WORK = "/work";
const APP = `${WORK}/app`;
const OUTPUT = `${WORK}/output.tar.gz`;

const status = { state: "waiting", step: "", message: "" };
let log = Buffer.alloc(0);
const say = (chunk) => {
  if (log.length >= MAX_LOG) return;
  log = Buffer.concat([log, Buffer.from(chunk)]);
  if (log.length >= MAX_LOG) log = Buffer.concat([log.subarray(0, MAX_LOG), Buffer.from("\n[The log was cut here: it passed 5 MB.]\n")]);
};

for (const dir of [WORK, APP, `${WORK}/home`]) mkdirSync(dir, { recursive: true });
chmodSync(WORK, 0o755);
for (const dir of [APP, `${WORK}/home`]) chownSync(dir, NODE, NODE);

const env = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: `${WORK}/home`,
  CI: "true",
  NEXT_TELEMETRY_DISABLED: "1",
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_update_notifier: "false",
  npm_config_loglevel: "error",
};
const deadline = () => started + SECONDS * 1000 - Date.now();
let started = 0;
const children = new Set();
const killAll = () => {
  for (const c of children) c.kill("SIGKILL");
};

/** Runs one command as `node`. Its output goes to the log, or to `out`. */
function run(step, command, args, options = {}) {
  status.step = step;
  if (!options.quiet) say(`\n> ${step}\n`);
  return new Promise((resolve, reject) => {
    const left = deadline();
    if (left <= 0) return reject(new Error("time"));
    const child = spawn(command, args, {
      cwd: APP,
      env: { ...env, ...options.env },
      uid: NODE,
      gid: NODE,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      sweep().catch(() => undefined); // The command and everything it started.
      child.kill("SIGKILL");
    }, left);
    child.stderr.on("data", say);
    const piped = options.out ? pipeline(child.stdout, options.out) : (child.stdout.on("data", say), Promise.resolve());
    piped.catch(() => child.kill("SIGKILL"));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      children.delete(child);
      if (late) return reject(new Error("time"));
      if (code !== 0) return reject(new Error("failed"));
      piped.then(resolve, reject);
    });
  });
}
/**
 * Ends every process the app's code left behind, so the output cannot change while it is packed.
 * Done from here, as root: a process of the app's own could be stopped by the ones it is to end.
 */
async function sweep() {
  for (const end = Date.now() + 10_000; Date.now() < end;) {
    let found = 0;
    for (const pid of readdirSync("/proc").filter((n) => /^[0-9]+$/.test(n))) {
      try {
        const about = readFileSync(`/proc/${pid}/status`, "latin1");
        const users = /^Uid:\s+(.*)$/m.exec(about)?.[1].split(/\s+/) ?? [];
        if (!users.includes(String(NODE)) || /^State:\s+[ZX]/m.test(about)) continue;
        found++;
        process.kill(Number(pid), "SIGKILL");
      } catch {
        // It ended by itself.
      }
    }
    if (!found) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("What the build started could not be stopped.");
}

async function build() {
  started = Date.now();
  status.state = "building";
  try {
    await run("Unpacking the app", "tar", ["--extract", "--gzip", "--no-same-owner", "--file", `${WORK}/source.tar.gz`]);
    await run("Installing packages (npm ci)", "npm", ["ci"]);
    await run("Building (npm run build)", "npm", ["run", "build"], { env: { ...BUILD_ENV, NODE_ENV: "production" } });
    await run("Removing what only the build needs", "npm", ["prune", "--omit=dev"]);
    await sweep();
    const packed = createWriteStream(OUTPUT, { mode: 0o600 });
    const pack = [
      "--create",
      "--gzip",
      "--format=posix",
      "--hard-dereference",
      "--sort=name",
      "--mtime=@0",
      "--numeric-owner",
      "--owner=0",
      "--group=0",
    ];
    const leave = ["./.next/cache", "./.next/trace", "./.git", "./.npm"].map((p) => `--exclude=${p}`);
    await run("Packing the result", "tar", [...pack, "--pax-option=delete=atime,delete=ctime", ...leave, "--file=-", "."], { out: packed });
    status.state = "done";
  } catch (e) {
    status.state = "failed";
    status.message =
      e.message === "time"
        ? `The build passed its limit of ${Math.round(SECONDS / 60)} minutes.`
        : `This step failed: ${status.step}. The log above says why.`;
    if (e.message !== "failed" && e.message !== "time") say(`\n${e.message}\n`);
    await sweep().catch(() => undefined);
  }
  console.log(`build: ${status.state}`);
}

const server = createServer((req, res) => {
  void answer(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
});
async function answer(req, res) {
  const json = (code, value) => {
    res.writeHead(code, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify(value));
  };
  const given = createHash("sha256")
    .update((req.headers.authorization ?? "").replace(/^Bearer /, ""))
    .digest();
  if (!timingSafeEqual(given, WANT)) return json(401, { error: "no" });
  const url = new URL(req.url, "http://agent");
  if (req.method === "PUT" && url.pathname === "/source") {
    if (status.state !== "waiting") return json(409, { error: "a build was already started" });
    status.state = "receiving";
    let size = 0;
    try {
      await pipeline(
        req,
        async function* (chunks) {
          for await (const c of chunks) {
            size += c.length;
            if (size > MAX_SOURCE) throw new Error("too large");
            yield c;
          }
        },
        createWriteStream(`${WORK}/source.tar.gz`, { mode: 0o644 }),
      );
    } catch {
      status.state = "waiting"; // It can be sent again.
      return json(400, { error: "the source did not arrive whole" });
    }
    void build();
    return json(202, {});
  }
  if (req.method === "GET" && url.pathname === "/status") {
    const from = Math.max(0, Math.min(log.length, Number(url.searchParams.get("from")) || 0));
    const part = log.subarray(from, from + 256 * 1024);
    return json(200, { ...status, log: part.toString("base64"), next: from + part.length, more: from + part.length < log.length });
  }
  if (req.method === "GET" && url.pathname === "/output" && status.state === "done") {
    res.writeHead(200, { "content-type": "application/gzip", "content-length": statSync(OUTPUT).size, connection: "close" });
    return pipeline(createReadStream(OUTPUT), res);
  }
  return json(404, { error: "no" });
}
server.requestTimeout = 0;
server.listen(8080, "0.0.0.0");
// The builder deletes this machine. If it cannot, the machine ends by itself.
setTimeout(() => (killAll(), process.exit(0)), (SECONDS + 900) * 1000);
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
