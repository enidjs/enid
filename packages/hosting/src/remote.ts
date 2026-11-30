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
import { spawn } from "node:child_process";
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
  /** Ends the shared connection, if any, and removes its socket's directory. Call after the last command. */
  close(): Promise<void>;
}

/** Long enough for a Unix socket path on every platform (macOS allows 104 bytes). */
const MAX_SOCKET_PATH = 100;

/**
 * Runs commands on the server over SSH. With multiplex (the default), the first command opens a
 * connection that later ones share, so a command costs one round trip rather than a handshake.
 * Each remote has its own socket, in a directory only this process's user can open: whoever can
 * reach the socket runs commands as the login, without the key. The shared connection was
 * authenticated with the key as it was then, and ends 60 seconds after the last command.
 */
export function sshRemote(options: SshOptions): SshRemote {
  const { user } = checkSsh(options);
  const bin = options.ssh ?? "ssh";
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  let control: Promise<string | null> | null = null;
  const controlPath = (): Promise<string | null> =>
    (control ??=
      options.multiplex === false
        ? Promise.resolve(null)
        : mkdtemp(join(tmpdir(), "enid-ssh-mux-")).then(async (dir) => {
            const path = join(dir, "m");
            // ssh cannot use a path with a space, or one too long for a socket: then each command connects on its own.
            if (/\s/.test(path) || Buffer.byteLength(path) > MAX_SOCKET_PATH) {
              await rm(dir, { recursive: true, force: true });
              return null;
            }
            return path;
          }));
  return {
    run: async ({ argv, stdin }) => {
      const path = await controlPath();
      const mux = path ? ["-o", "ControlMaster=auto", "-o", `ControlPath=${path}`, "-o", "ControlPersist=60"] : [];
      return withFiles(options, (files) => {
        const remote = user === "root" ? argv : ["sudo", "-n", "--", ...argv];
        return runProcess(bin, sshArgs(options, files, [...mux, "-T"]).concat(commandLine(remote)), stdin, timeoutMs);
      });
    },
    async close() {
      const path = await (control ?? Promise.resolve(null));
      control = null;
      if (!path) return;
      // Ask the shared connection to end; it is gone already if it sat idle for its 60 seconds.
      await runProcess(bin, ["-F", "/dev/null", "-o", `ControlPath=${path}`, "-O", "exit", "--", options.host], undefined, 10_000).catch(
        () => undefined,
      );
      await rm(dirname(path), { recursive: true, force: true });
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
