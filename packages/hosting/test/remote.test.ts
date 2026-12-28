/**
 * The SSH runner (security-critical): quoting, the ssh options, the key file's life, and errors.
 * A stand-in ssh binary records what it was given; the real ssh is exercised by test:docker.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { check, commandLine, shellQuote, sshArgs, sshRemote, sshTunnel, type SshOptions } from "../src/index";
import { done, memoryBroker, ok, refuses } from "./helpers";

/* ---------- quoting ---------- */
const samples = [
  "plain",
  "",
  "it's",
  "a b",
  "$HOME",
  "`id`",
  "$(id)",
  "\\",
  "a\nb",
  '"x"',
  "; rm -rf /",
  "*",
  "~",
  "-n",
  "é漢字",
  "'\"'\"'",
];
const echoed = spawnSync("sh", ["-c", `printf '%s\\0' ${samples.map(shellQuote).join(" ")}`], { encoding: "utf8" })
  .stdout.split("\0")
  .slice(0, -1);
assert.deepEqual(echoed, samples);
assert.equal(commandLine(["docker", "logs", "a b"]), "'docker' 'logs' 'a b'");
await refuses(() => shellQuote("a\0b"), "invalid_input", /NUL/);
ok("every argument reaches the remote shell literally: quotes, $, backticks, newlines, and options included");

/* ---------- ssh options ---------- */
const broker = memoryBroker({ "ssh/key": "-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----" });
const base: SshOptions = {
  host: "127.0.0.1",
  port: 2222,
  hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
  keyRef: "ssh/key",
  secrets: broker,
};
const args = sshArgs(base, { knownHosts: "/k", key: "/i" });
for (const want of [
  "BatchMode=yes",
  "StrictHostKeyChecking=yes",
  "UserKnownHostsFile=/k",
  "GlobalKnownHostsFile=/dev/null",
  "IdentitiesOnly=yes",
  "IdentityAgent=none",
  "IdentityFile=/i",
  "PasswordAuthentication=no",
  "ForwardAgent=no",
  "UpdateHostKeys=no",
])
  assert.ok(args.includes(want), `ssh is given ${want}`);
assert.deepEqual(args.slice(0, 2), ["-F", "/dev/null"], "the user's ssh configuration is ignored");
assert.deepEqual(args.slice(-2), ["--", "127.0.0.1"], "the host comes after --");
for (const bad of [
  { host: "-oProxyCommand=x" },
  { host: "a b" },
  { user: "root;x" },
  { hostKey: "ssh-ed25519" },
  { hostKey: "ssh-ed25519 AAAA\nevil" },
  { port: 0 },
])
  await refuses(() => sshArgs({ ...base, ...bad }, { knownHosts: "/k", key: "/i" }), "invalid_input");
ok("ssh ignores the user's configuration and any agent, pins the host key, and refuses an address or login that could be an option");

/* ---------- a stand-in ssh ---------- */
const dir = mkdtempSync(join(tmpdir(), "enid-ssh-test-"));
const fake = join(dir, "ssh");
const record = (exit: number, stderr = "") =>
  writeFileSync(
    fake,
    `#!/bin/sh
out=${shellQuote(dir)}
case " $* " in *" -O "*)
  printf '%s\\n' "$*" >> "$out/control"
  [ -e "$out/master-wedged" ] && sleep 10
  [ -e "$out/master-gone" ] && { echo "Control socket connect: No such file or directory" >&2; exit 255; }
  [ -e "$out/master-ends" ] && case " $* " in *" check "*) for a in "$@"; do case "$a" in ControlPath=*) rm -r "$(dirname "\${a#ControlPath=}")";; esac; done;; esac
  echo "Master running (pid=$(cat "$out/master-pid" 2>/dev/null || echo 999999999))" >&2; exit 0;;
esac
printf '%s\\n' "$@" > "$out/args"
cat > "$out/stdin"
for a in "$@"; do case "$a" in IdentityFile=*) f="\${a#IdentityFile=}"; stat -c %a "$f" 2>/dev/null > "$out/keymode" || stat -f %Lp "$f" > "$out/keymode"; cp "$f" "$out/keyseen"; echo "$f" > "$out/keypath";; UserKnownHostsFile=*) cp "\${a#UserKnownHostsFile=}" "$out/known";; ControlPath=*) p="\${a#ControlPath=}"; case "$*" in *ControlMaster=auto*) [ -e "$p" ] || : > "$p" || { echo "unix_listener: cannot bind to path $p" >&2; exit 255; };; esac;; esac; done
case "$*" in *"'sleep'"*) sleep 2;; esac
case "$*" in *"'unreachable'"*) echo "ssh: connect to host: Connection reset" >&2; exit 255;; esac
printf 'remote out'
printf '%s' ${shellQuote(stderr)} >&2
exit ${exit}
`,
    { mode: 0o755 },
  );
const read = (f: string) => readFileSync(join(dir, f), "utf8");

record(0);
const remote = sshRemote({ ...base, ssh: fake });
const result = await remote.run({ argv: ["docker", "logs", "it's me"], stdin: "THE-SECRET" });
assert.deepEqual(result, { code: 0, stdout: "remote out", stderr: "" });
const given = read("args").trimEnd().split("\n");
assert.equal(given.at(-1), "'docker' 'logs' 'it'\\''s me'", "the command is one quoted line");
assert.ok(given.includes("-T"));
assert.equal(read("stdin"), "THE-SECRET", "standard input reaches the command");
assert.match(read("keyseen"), /BEGIN OPENSSH PRIVATE KEY[\s\S]*\n$/, "the key is written for the command, ending in a newline");
assert.equal(read("keymode").trim(), "600");
assert.equal(read("known"), "[127.0.0.1]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n");
assert.equal(existsSync(read("keypath").trim()), false, "the key file is gone after the command");
ok("the key exists, mode 0600, only while the command runs; the host key is pinned for host and port; stdin carries the secret");

record(3, "permission denied");
const failed = await remote.run({ argv: ["true"], stdin: "THE-SECRET" });
const e = await refuses(
  () => check(failed, "Writing the environment"),
  "server",
  /Writing the environment failed on the server \(exit 3\): permission denied/,
);
assert.ok(!e.message.includes("THE-SECRET"));
assert.equal(existsSync(read("keypath").trim()), false, "the key file is gone after a failure too");
record(255, "Host key verification failed.");
const unreachable = await refuses(
  remote.run({ argv: ["true"], stdin: "THE-SECRET" }),
  "server",
  /Could not reach the server over SSH: Host key verification failed/,
);
assert.ok(!unreachable.message.includes("THE-SECRET"));
await refuses(sshRemote({ ...base, ssh: join(dir, "missing") }).run({ argv: ["true"] }), "unsupported", /ssh client/);
ok("errors carry the exit code and the server's message, never standard input; a changed host key is a refusal");

record(0);
await sshRemote({ ...base, user: "deploy", ssh: fake }).run({ argv: ["docker", "ps"] });
assert.equal(read("args").trimEnd().split("\n").at(-1), "'sudo' '-n' '--' 'docker' 'ps'");
ok("a login other than root runs each command through sudo -n");

/* ---------- one shared connection ---------- */
const optionOf = (args: string[], name: string) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const lastArgs = () => read("args").trimEnd().split("\n");
const controls = () => (existsSync(join(dir, "control")) ? read("control").split("\n").filter(Boolean) : []);
const clearControls = () => writeFileSync(join(dir, "control"), "");
record(0);
clearControls();
const shared = sshRemote({ ...base, ssh: fake });
await shared.run({ argv: ["true"] });
const first = lastArgs();
assert.deepEqual(controls(), [], "the first command opens the connection: nothing to check yet");
await shared.run({ argv: ["true"] });
const second = lastArgs();
const socket = optionOf(first, "ControlPath") ?? "";
assert.equal(optionOf(first, "ControlMaster"), "auto");
assert.equal(optionOf(first, "ControlPersist"), "60", "it ends a minute after the last command");
assert.equal(optionOf(second, "ControlPath"), socket, "later commands share the connection");
assert.match(controls()[0] ?? "", / -O check -- /, "after asking it whether it is there");
assert.equal(shared.controlPath, socket);
assert.equal((statSync(dirname(socket)).mode & 0o777).toString(8), "700", "the socket's directory is private");
assert.ok(first.indexOf("--") > first.findIndex((a) => a.startsWith("ControlPath=")), "the options come before the host");
const other = sshRemote({ ...base, ssh: fake });
await other.run({ argv: ["true"] });
assert.notEqual(optionOf(lastArgs(), "ControlPath"), socket, "another remote (another key) never shares it");
await other.close();
await sshRemote({ ...base, ssh: fake, multiplex: false }).run({ argv: ["true"] });
assert.equal(optionOf(lastArgs(), "ControlPath"), undefined, "multiplex: false connects each time");
clearControls();
await shared.close();
assert.match(controls().join("\n"), / -O exit -- /, "close asks the shared connection to end");
assert.equal(existsSync(dirname(socket)), false, "and removes its directory");
await refuses(shared.run({ argv: ["true"] }), "invalid_input", /was closed/);
ok("commands share one connection, through a socket in a private directory per remote; close ends it, for good");

// After masterMaxAgeMs a new connection opens, so the host key and the login's key are checked again.
const aging = sshRemote({ ...base, ssh: fake, masterMaxAgeMs: 0 });
await aging.run({ argv: ["true"] });
const young = optionOf(lastArgs(), "ControlPath");
clearControls();
await aging.run({ argv: ["true"] });
assert.match(controls().join("\n"), / -O stop -- /, "the old connection stops taking commands (its running ones finish)");
assert.notEqual(optionOf(lastArgs(), "ControlPath"), young, "and a new one opens");
assert.equal(existsSync(dirname(young ?? "")), false);
await aging.close();
ok("a shared connection is used for a limited time, then a new one checks the host key and the key again");

// A connection can end just after it answered (it aged out in another command, or was idle). The
// command that asked then connects on its own: it must not try to open a socket in a directory
// that is gone. Seen live on 2026-12-28.
const racing = sshRemote({ ...base, ssh: fake });
await racing.run({ argv: ["true"] });
const ended = racing.controlPath ?? "";
writeFileSync(join(dir, "master-ends"), "");
try {
  assert.deepEqual(await racing.run({ argv: ["true"] }), { code: 0, stdout: "remote out", stderr: "" });
} finally {
  rmSync(join(dir, "master-ends"));
}
assert.equal(existsSync(dirname(ended)), false, "the connection was gone when the command started");
assert.equal(optionOf(lastArgs(), "ControlMaster"), "no", "only the first command may open the shared connection");
assert.equal(optionOf(lastArgs(), "StrictHostKeyChecking"), "yes", "and it checks the host key itself");
await racing.close();
ok("a command whose shared connection ends as it starts connects on its own");

// A connection that does not answer its check is ended and replaced; the command never goes into it.
const checked = sshRemote({ ...base, ssh: fake });
await checked.run({ argv: ["true"] });
const stale = optionOf(lastArgs(), "ControlPath");
writeFileSync(join(dir, "master-gone"), "");
clearControls();
try {
  assert.deepEqual(await checked.run({ argv: ["true"] }), { code: 0, stdout: "remote out", stderr: "" });
} finally {
  rmSync(join(dir, "master-gone"));
}
assert.match(controls().join("\n"), / -O check -- [\s\S]* -O exit -- /, "checked, then ended");
assert.notEqual(optionOf(lastArgs(), "ControlPath"), stale, "the command opened a new one");
await checked.close();
ok("a shared connection that does not answer is ended and replaced before a command uses it");

// A master that is simply gone (it ends 60 seconds after its last command) is replaced, and the
// process its earlier check named is never killed: that pid may be another process's by now.
// One whose check times out (wedged) is killed only if that process is still this socket's master.
const bystander = spawn("sleep", ["60"], { stdio: "ignore" });
writeFileSync(join(dir, "master-pid"), String(bystander.pid));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
try {
  const idle = sshRemote({ ...base, ssh: fake });
  await idle.run({ argv: ["true"] });
  await idle.run({ argv: ["true"] }); // Its check names the master: here, the bystander's pid.
  writeFileSync(join(dir, "master-gone"), "");
  try {
    await idle.run({ argv: ["true"] });
  } finally {
    rmSync(join(dir, "master-gone"));
  }
  assert.equal(alive(bystander.pid ?? 0), true, "a master that is gone: the pid it once had is not killed");
  await idle.run({ argv: ["true"] });
  writeFileSync(join(dir, "master-wedged"), "");
  try {
    assert.equal((await idle.run({ argv: ["true"] })).code, 0, "a wedged master is passed by");
  } finally {
    rmSync(join(dir, "master-wedged"));
  }
  assert.equal(alive(bystander.pid ?? 0), true, "and a pid that is not this socket's master is not killed");
  await idle.close();
} finally {
  bystander.kill("SIGKILL");
  rmSync(join(dir, "master-pid"));
}
ok("only a wedged master that is still this socket's master is killed; a stale pid never is");

// The others wait until the connection is up, not until the first command ends; and one command's
// failure does not end the connection the others share.
const busy = sshRemote({ ...base, ssh: fake });
const slow = busy.run({ argv: ["sleep", "2"] });
await new Promise((r) => setTimeout(r, 100));
const started = Date.now();
await busy.run({ argv: ["true"] });
assert.ok(Date.now() - started < 1500, `a second command did not queue behind the first's 2 seconds (${Date.now() - started} ms)`);
await slow;
const path = busy.controlPath;
clearControls();
await assert.rejects(busy.run({ argv: ["unreachable"] }), /Could not reach the server over SSH: ssh: connect to host: Connection reset/);
assert.equal(busy.controlPath, path, "a command that failed, over a connection that still answers, leaves it in use");
assert.doesNotMatch(controls().join("\n"), / -O exit /);
await busy.close();
ok("commands wait for the connection to be up, not for the first command; one command's failure does not end the others' connection");

// close() during a command, with another waiting: the waiter is refused, and nothing is left behind.
const closing = sshRemote({ ...base, ssh: fake });
const running = closing.run({ argv: ["sleep", "2"] });
const waiting = closing.run({ argv: ["true"] }).then(
  () => "ran",
  (e: unknown) => String(e),
);
while (!closing.controlPath) await new Promise((r) => setTimeout(r, 10)); // Its connection is being opened.
const opened = closing.controlPath;
await closing.close();
assert.match(await waiting, /ran|was closed/);
await running.catch(() => undefined);
assert.equal(existsSync(dirname(opened)), false, "its directory is gone");
await refuses(closing.run({ argv: ["true"] }), "invalid_input", /was closed/);
assert.equal(closing.controlPath, null);
ok("close() ends every connection the remote opened, even with commands in flight, and leaves nothing behind");

// Where ssh cannot use a socket path (too long, or with %), each command connects on its own. (A space in TMPDIR is refused for the key file already.)
const tmp = process.env.TMPDIR;
for (const name of ["x".repeat(80), "per%cent"]) {
  const odd = join(dir, name);
  mkdirSync(odd);
  process.env.TMPDIR = odd;
  try {
    const plain = sshRemote({ ...base, ssh: fake });
    assert.deepEqual(await plain.run({ argv: ["true"] }), { code: 0, stdout: "remote out", stderr: "" });
    assert.equal(optionOf(lastArgs(), "ControlPath"), undefined, `under ${name.slice(0, 12)}: no socket, and the command still runs`);
    await plain.close();
  } finally {
    if (tmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmp;
  }
}
ok("where ssh cannot use a socket path (too long, or with %), each command connects on its own and works");

/* ---------- the tunnel ---------- */
// A stand-in ssh that holds the local forward open (it listens on the -L port) and records its pid.
const forwarder = join(dir, "ssh-forward");
writeFileSync(
  forwarder,
  `#!${process.execPath}
const net = require("node:net");
const fs = require("node:fs");
const forward = process.argv[process.argv.indexOf("-L") + 1];
const port = Number(forward.split(":")[1]);
fs.writeFileSync(${JSON.stringify(join(dir, "forward-pid"))}, String(process.pid));
net.createServer((s) => s.end()).listen(port, "127.0.0.1");
`,
  { mode: 0o755 },
);
const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p.then(() => "done" as const), new Promise<"hung">((r) => setTimeout(() => r("hung"), ms).unref())]);

const tunnel = await sshTunnel({ ...base, ssh: forwarder }, 5432);
assert.ok(tunnel.port > 0);
assert.equal(await within(tunnel.close(), 3000), "done");
ok("the tunnel opens once the forward answers, and closes");

const killed = await sshTunnel({ ...base, ssh: forwarder }, 5432);
const pid = Number(read("forward-pid"));
process.kill(pid, "SIGKILL");
while (
  (() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  })()
)
  await new Promise((r) => setTimeout(r, 20));
await new Promise((r) => setTimeout(r, 100)); // Its exit event has fired.
assert.equal(await within(killed.close(), 3000), "done", "close() returns for an ssh a signal killed");
assert.equal(await within(killed.close(), 3000), "done", "and again");
ok("closing a tunnel whose ssh was killed by a signal (OOM, pkill) returns at once instead of waiting forever");

done("remote.test.ts");
