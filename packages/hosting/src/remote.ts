/**
 * Running commands on the server (security-critical: provisioning and secrets go through here).
 *
 * A command is an argument list, never a shell string: each argument is quoted for the remote
 * shell, so no value can add a command. The driver checks every value before it builds the list
 * anyway. Secrets travel only on standard input, never in an argument (which `ps` shows) and
 * never in an error message.
 *
 * sshRemote runs the system's OpenSSH client with the user's configuration ignored, no agent, the
 * server's host key pinned (a changed key is refused, never learned), and the private key from the
 * secret broker in a temporary 0600 file that is removed as soon as the command ends.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SecretBroker } from "@enidjs/core";
import { HostingError } from "./schemas";

export interface Command {
  argv: readonly string[];
  /** Written to the command's standard input, then closed. The only way a secret reaches the server. */
  stdin?: string;
}

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Remote {
  run(command: Command): Promise<Result>;
}

/** Quotes one argument for a POSIX shell: every character is taken literally. */
export function shellQuote(arg: string): string {
  if (arg.includes("\0"))
    throw new HostingError("invalid_input", "A command argument holds a NUL character, which no shell can pass. Remove it.");
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The command line the remote shell runs: each argument quoted. */
export const commandLine = (argv: readonly string[]): string => argv.map(shellQuote).join(" ");

/** Throws unless the command succeeded. `what` names the step; standard input is never in the message. */
export function check(result: Result, what: string): Result {
  if (result.code === 0) return result;
  const detail = result.stderr.trim().slice(-800) || result.stdout.trim().slice(-400) || "no output";
  throw new HostingError("server", `${what} failed on the server (exit ${result.code}): ${detail}`);
}

export interface SshOptions {
  /** The server's address: a hostname or an IP address. */
  host: string;
  port?: number;
  /** The login on the server. Default root. With another login, commands run through sudo -n. */
  user?: string;
  /** The server's host key as in known_hosts, e.g. "ssh-ed25519 AAAAC3Nza...". Any other key is refused. */
  hostKey: string;
  /** A reference to the private key (OpenSSH format), resolved through the broker for each connection. */
  keyRef: string;
  secrets: SecretBroker;
  /** The ssh binary. Default "ssh" on PATH. */
  ssh?: string;
  /** Per command. Default 10 minutes (pulling an image can be slow); the server driver stops its commands on the server first. */
  timeoutMs?: number;
  /**
   * sshRemote: run commands over one shared connection (OpenSSH ControlMaster) rather than a new
   * one each, kept 60 seconds after the last command. Default true. Its socket is in a private
   * directory (0700) of this process's user, and only this remote uses it.
   */
  multiplex?: boolean;
  /** sshRemote: how long one shared connection is used before a new one opens. Default 5 minutes. */
  masterMaxAgeMs?: number;
}

const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252})|[0-9A-Fa-f:]{2,39})$/;
const USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const HOST_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521) [A-Za-z0-9+/]+={0,3}$/;
const MAX_OUTPUT = 32 * 1024 * 1024;

function checkSsh(o: SshOptions): Required<Pick<SshOptions, "port" | "user">> {
  const port = o.port ?? 22;
  const user = o.user ?? "root";
  if (!HOST.test(o.host))
    throw new HostingError("invalid_input", `The server address "${o.host}" is not a hostname or IP address. Give one, e.g. 203.0.113.10.`);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new HostingError("invalid_input", `The SSH port ${port} is not a port. Use 1 to 65535 (usually 22).`);
  if (!USER.test(user)) throw new HostingError("invalid_input", `The SSH login "${user}" is not a valid Linux user name. Use e.g. root.`);
  if (!HOST_KEY.test(o.hostKey.trim()))
    throw new HostingError(
      "invalid_input",
      'The server\'s host key is not in known_hosts form ("ssh-ed25519 AAAA..."). Read it on the server with: cat /etc/ssh/ssh_host_ed25519_key.pub, and give the first two fields.',
    );
  return { port, user };
}

/** The ssh arguments: no user configuration, no agent, the host key pinned, the key file given. */
export function sshArgs(o: SshOptions, files: { knownHosts: string; key: string }, extra: readonly string[] = []): string[] {
  const { port, user } = checkSsh(o);
  return [
    "-F",
    "/dev/null",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${files.knownHosts}`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "CheckHostIP=no",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    `IdentityFile=${files.key}`,
    "-o",
    "PasswordAuthentication=no",
    "-o",
    "KbdInteractiveAuthentication=no",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "LogLevel=ERROR",
    "-p",
    String(port),
    "-l",
    user,
    ...extra,
    "--",
    o.host,
  ];
}

const knownHostsLine = (o: SshOptions): string => {
  const port = o.port ?? 22;
  return `${port === 22 ? o.host : `[${o.host}]:${port}`} ${o.hostKey.trim()}\n`;
};

/** Writes the known-hosts line and the key to a fresh private directory, runs fn, and removes them. */
async function withFiles<T>(o: SshOptions, fn: (files: { knownHosts: string; key: string }) => Promise<T>): Promise<T> {
  checkSsh(o);
  return o.secrets.use(o.keyRef, async (key) => {
    const dir = await mkdtemp(join(tmpdir(), "enid-ssh-"));
    try {
      // ssh reads several files from one option when they are separated by spaces.
      if (/\s/.test(dir))
        throw new HostingError(
          "unsupported",
          `The temporary directory ${dir} has a space in its path, which ssh cannot use. Set TMPDIR to a path without spaces.`,
        );
      const files = { knownHosts: join(dir, "known_hosts"), key: join(dir, "key") };
      await writeFile(files.knownHosts, knownHostsLine(o), { mode: 0o600 });
      await writeFile(files.key, key.endsWith("\n") ? key : `${key}\n`, { mode: 0o600 });
      return await fn(files);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

/** A minimal environment for ssh: no agent socket, nothing from the control plane's own settings. */
const sshEnv = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() });

function runProcess(bin: string, args: string[], stdin: string | undefined, timeoutMs: number): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], env: sshEnv() });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let failed: HostingError | undefined;
    const take = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        failed ??= new HostingError(
          "server",
          `A command's output passed ${MAX_OUTPUT / 1024 / 1024} MB and was stopped. Ask for less (fewer log lines).`,
        );
        child.kill("SIGKILL");
        return;
      }
      into.push(chunk);
    };
    child.stdout.on("data", take(out));
    child.stderr.on("data", take(err));
    const timer = setTimeout(() => {
      failed ??= new HostingError(
        "server",
        `A command on the server did not finish in ${Math.round(timeoutMs / 1000)} seconds and was stopped. Check the server's load, then run the step again.`,
      );
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        e.code === "ENOENT"
          ? new HostingError(
              "unsupported",
              `The ssh client (${bin}) was not found. Install OpenSSH on the control plane, or give its path as ssh.`,
            )
          : new HostingError("server", `ssh could not start: ${e.message}`),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failed) return reject(failed);
      const result = { code: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
      if (result.code === 255)
        return reject(
          new HostingError(
            "server",
            `Could not reach the server over SSH: ${result.stderr.trim().slice(-500) || "no output"}. Check the address, the port, the host key, and that the key is authorized for the login.`,
          ),
        );
      resolve(result);
    });
    // A command that ignores its input closes the pipe early; that is not an error.
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin ?? "");
  });
}

export interface SshRemote extends Remote {
  /** Ends the shared connection, if any, and removes its socket's directory. Call after the last command; the remote then refuses commands. */
  close(): Promise<void>;
  /** The shared connection's socket now, if any: for diagnostics and tests. */
  readonly controlPath: string | null;
}

/**
 * The longest Unix socket path, without its NUL: 104 bytes with it on macOS and the BSDs, 108 on
 * Linux. ssh binds "<path>.<16 random characters>" first, then renames it, so the path has 17 less.
 */
const SOCKET_PATH_LIMIT = (process.platform === "linux" ? 107 : 103) - 17;
/** How long one shared connection is used: a new one checks the host key and the login's key again. */
const MASTER_MAX_AGE_MS = 5 * 60_000;
/** How long the shared connection has to answer "are you there" before a command uses it. */
const CHECK_LIMIT_MS = 5000;

/** One shared connection: its socket, in a directory of its own, and when it was opened. */
interface Generation {
  path: string;
  openedAt: number;
  /** Whether a command has run over it (so a master is expected to be there). */
  established: boolean;
  /** Set while the first command opens the master; the others wait for it. */
  opening: Promise<void> | null;
  /** Ends `opening`, when the first command is done. */
  opened?: () => void;
  /** Set once the connection is being ended, so it is ended once. */
  retiring?: Promise<void>;
  /** Its last check timed out: the master is there but does not answer. */
  wedged?: boolean;
  /** The master's process, as its own check reports it. */
  pid?: number;
}

/** Whether the process is still this socket's master: ssh names it "ssh: <socket path> [mux]". */
const isMasterOf = (pid: number, path: string): Promise<boolean> =>
  new Promise((resolve) => {
    execFile(
      "ps",
      ["-o", "command=", "-p", String(pid)],
      { timeout: CHECK_LIMIT_MS, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
      (e, stdout) => resolve(!e && stdout.includes(path)),
    );
  });

/**
 * Runs commands on the server over SSH. With multiplex (the default), the first command opens a
 * connection that later ones share, so a command costs one round trip rather than a handshake.
 *
 * - Each remote has its own socket, in a fresh directory only this process's user can open:
 *   whoever can reach the socket runs commands as the login without the key, and no other remote
 *   (another key, another host key) ever uses it.
 * - The host key and the login's key are checked when a connection opens, not per command, so a
 *   connection is used for at most 5 minutes (masterMaxAgeMs): a changed host key or a revoked
 *   key takes effect for new commands within that. A running command keeps its session.
 * - The first command opens the connection; the others wait until it is up (its socket appears),
 *   not until that command ends, then share it.
 * - Before each later command, the connection is asked whether it is there (5 seconds at most).
 *   One that does not answer is ended and replaced; a command is never sent into it. A master
 *   whose check timed out (wedged) is killed, after checking that its process is still this
 *   socket's master. One that is simply gone (it ends 60 seconds after its last command) is not.
 * - A command whose connection ends between that check and its start connects on its own.
 * - A command that fails is reported exactly as before. Its connection is ended only if it no
 *   longer answers, so one command's failure (its own timeout, its output limit) never ends the
 *   others sharing it.
 * - close() ends every connection the remote opened, and the remote then refuses commands.
 */
export function sshRemote(options: SshOptions): SshRemote {
  const { user } = checkSsh(options);
  const bin = options.ssh ?? "ssh";
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const maxAgeMs = options.masterMaxAgeMs ?? MASTER_MAX_AGE_MS;
  let multiplex = options.multiplex !== false;
  let current: Generation | null = null;
  /** The generation being made: commands that arrive together share it. */
  let making: Promise<Generation | null> | null = null;
  /** Every connection opened and not yet ended, for close(). */
  const live = new Set<Generation>();
  let closed = false;
  const refuse = () => new HostingError("invalid_input", "This SSH remote was closed. Make a new one with sshRemote.");

  const control = (path: string, op: "check" | "stop" | "exit", limitMs = CHECK_LIMIT_MS) =>
    runProcess(bin, ["-F", "/dev/null", "-o", `ControlPath=${path}`, "-O", op, "--", options.host], undefined, limitMs);

  /** A new connection's socket path, or null (each command connects on its own) where ssh cannot use one. */
  async function generation(): Promise<Generation | null> {
    const dir = await mkdtemp(join(tmpdir(), "enid-mux-"));
    const path = join(dir, "m");
    // ssh cannot use a path with a space, expands % in it, and a socket path has a length limit.
    if (/[\s%]/.test(path) || Buffer.byteLength(path) > SOCKET_PATH_LIMIT) {
      await rm(dir, { recursive: true, force: true });
      multiplex = false;
      return null;
    }
    const g: Generation = { path, openedAt: Date.now(), established: false, opening: null };
    live.add(g);
    return g;
  }

  /** Ends a connection, once: "stop" lets its running commands finish, "exit" ends them too. */
  function retire(g: Generation, how: "stop" | "exit"): Promise<void> {
    if (current === g) current = null;
    return (g.retiring ??= end(g, how));
  }

  async function end(g: Generation, how: "stop" | "exit"): Promise<void> {
    const answered = await control(g.path, how).then(
      (r) => r.code === 0,
      () => false,
    );
    // Only a wedged master is killed, and only while its process is still this socket's master:
    // a pid from an earlier check may belong to another process by now.
    if (!answered && g.wedged && g.pid && (await isMasterOf(g.pid, g.path)))
      try {
        process.kill(g.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    await rm(dirname(g.path), { recursive: true, force: true });
    live.delete(g);
  }

  /** Whether the connection answers; records its master's pid, and whether it is wedged. */
  async function answers(g: Generation): Promise<boolean> {
    try {
      const r = await control(g.path, "check");
      const pid = /pid=(\d+)/.exec(r.stderr)?.[1];
      if (pid) g.pid = Number(pid);
      g.wedged = false;
      return r.code === 0;
    } catch (e) {
      // A check that times out found a master that does not answer; one that fails fast found none.
      g.wedged = e instanceof HostingError && /did not finish/.test(e.message);
      return false;
    }
  }

  /** Lets the commands waiting for a connection go. */
  const release = (g: Generation) => {
    if (!g.opening) return;
    g.opening = null;
    g.opened?.();
  };

  /** The connection a command should use now (opening or replacing one as needed), or null. */
  async function connection(): Promise<{ g: Generation; first: boolean } | null> {
    for (;;) {
      if (closed) throw refuse();
      if (!multiplex) return null;
      const g =
        current ??
        (await (making ??= generation().then(
          (made) => {
            current = made;
            making = null;
            return made;
          },
          (e: unknown) => {
            making = null;
            throw e;
          },
        )));
      if (!g) return null;
      if (g.retiring) continue;
      if (g.opening) {
        await g.opening;
        continue;
      }
      if (!g.established) {
        // Claimed here, before any await: the commands that arrive meanwhile wait for this one.
        g.opening = new Promise<void>((resolve) => (g.opened = resolve));
        g.openedAt = Date.now();
        return { g, first: true };
      }
      if (Date.now() - g.openedAt >= maxAgeMs) {
        await retire(g, "stop");
        continue;
      }
      if (!(await answers(g))) {
        await retire(g, "exit");
        continue;
      }
      return { g, first: false };
    }
  }

  const exec = (argv: readonly string[], stdin: string | undefined, mux: string[]) =>
    withFiles(options, (files) => {
      const remote = user === "root" ? argv : ["sudo", "-n", "--", ...argv];
      return runProcess(bin, sshArgs(options, files, [...mux, "-T"]).concat(commandLine(remote)), stdin, timeoutMs);
    });

  return {
    get controlPath() {
      return current?.path ?? null;
    },
    run: async ({ argv, stdin }) => {
      if (closed) throw refuse();
      const use = await connection();
      if (!use) return exec(argv, stdin, []);
      const { g, first } = use;
      // The master is up once its socket exists (ssh makes it after authenticating): the waiting
      // commands go then, not when this command ends.
      const up = first
        ? setInterval(() => {
            if (!existsSync(g.path)) return;
            g.established = true;
            release(g);
          }, 25)
        : undefined;
      try {
        // Only the first command may open the shared connection. Between a later one's check and its
        // start the connection can end (it aged out, or was idle for 60 seconds), and its directory
        // with it: with ControlMaster=auto that command would fail opening a socket there. With
        // "no" it connects on its own, checking the host key and the login's key as always.
        const sharing = first ? ["-o", "ControlMaster=auto", "-o", "ControlPersist=60"] : ["-o", "ControlMaster=no"];
        const result = await exec(argv, stdin, [...sharing, "-o", `ControlPath=${g.path}`]);
        g.established = true;
        return result;
      } catch (e) {
        // Only a connection that no longer answers is ended: this command's own failure leaves
        // the others sharing it running.
        if (!(await answers(g))) await retire(g, "exit");
        throw e;
      } finally {
        clearInterval(up);
        if (first) release(g);
      }
    },
    async close() {
      closed = true;
      await making?.catch(() => undefined);
      for (const g of [...live]) {
        await g.opening;
        await retire(g, "exit");
      }
    },
  };
}

export interface Tunnel {
  /** The local port, on 127.0.0.1, that reaches the server's port. */
  port: number;
  close(): Promise<void>;
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const address = s.address();
      s.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });

const answers = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = connect(port, "127.0.0.1", () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
  });

/**
 * A local forward to a port on the server's loopback interface: how the control plane reaches
 * the server's PostgreSQL, which does not listen on a public address. The key file is removed as
 * soon as the forward is up.
 */
export async function sshTunnel(options: SshOptions, remotePort: number): Promise<Tunnel> {
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535)
    throw new HostingError("invalid_input", `The port to forward, ${remotePort}, is not a port. Use e.g. 5432.`);
  const port = await freePort();
  const bin = options.ssh ?? "ssh";
  const child = await withFiles(options, async (files) => {
    const args = sshArgs(options, files, ["-N", "-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${port}:127.0.0.1:${remotePort}`]);
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"], env: sshEnv() });
    let stderr = "";
    child.on("error", (e) => (stderr += `ssh could not start: ${e.message}`));
    child.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-2000)));
    const end = Date.now() + 20_000;
    while (!(await answers(port))) {
      // An ssh killed by a signal has no exit code, only a signal code.
      if (child.exitCode !== null || child.signalCode !== null || Date.now() > end) {
        child.kill("SIGKILL");
        throw new HostingError(
          "server",
          `The SSH tunnel to the server's port ${remotePort} did not open: ${stderr.trim() || "no output"}. Check the SSH settings and that the port is listening on the server's 127.0.0.1.`,
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return child;
  });
  return {
    port,
    // Resolves once ssh has gone: at once if it already exited or was killed (an exit event that
    // already fired never fires again), and with SIGKILL if SIGTERM has not ended it in 5 seconds.
    close: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const hard = setTimeout(() => child.kill("SIGKILL"), 5000);
        hard.unref();
        child.once("exit", () => {
          clearTimeout(hard);
          resolve();
        });
        child.kill("SIGTERM");
      }),
  };
}
