/**
 * A simulated server for the server driver's unit tests: it understands exactly the driver's
 * SCRIPTS and `docker run`, keeps files, users, networks, and containers in memory, and records
 * every command. Anything else it is sent fails the test, so a new command needs a decision here.
 */
import assert from "node:assert/strict";
import { SCRIPTS, type Command, type Remote, type Result } from "../src/index";

export interface SimContainer {
  args: string[];
  state: "running" | "exited";
  image: string;
  logs: string[];
}

export function simServer() {
  const files = new Map<string, { content: string; mode: string }>();
  const users = new Map<string, number>();
  const networks = new Set<string>();
  const containers = new Map<string, SimContainer>();
  const dns = new Map<string, string[]>();
  const certificates = new Set<string>();
  const commands: Command[] = [];
  /** What an app on the private network answers the front door. */
  let apps: (url: string) => string = () => "200";
  let failCaddy: string | undefined;
  let caddyVersion = "v2.11.9 h1:bhZtcRKQOq0fuLvEgCdPYvUxXyGn9kzjG4lh2332DTE=";
  const okr = (stdout = ""): Result => ({ code: 0, stdout, stderr: "" });
  const fail = (code: number, stderr: string): Result => ({ code, stdout: "", stderr });

  const scripts = new Map<string, keyof typeof SCRIPTS>(Object.entries(SCRIPTS).map(([k, v]) => [v, k as keyof typeof SCRIPTS]));

  function sh(name: keyof typeof SCRIPTS, args: string[], stdin: string | undefined): Result {
    const [a0 = "", a1 = "", a2 = ""] = args;
    switch (name) {
      case "write":
        files.set(a0, { content: stdin ?? "", mode: a1 });
        return okr();
      case "readAll":
        return okr(
          [...files.entries()]
            .filter(([p]) => p.startsWith(`${args[0]}/`) && p.endsWith("/site.json") && p.split("/").length === a0.split("/").length + 2)
            .map(([, f]) => f.content.trimEnd() + "\n")
            .join(""),
        );
      case "readApps":
        return okr(
          [...files.entries()]
            .filter(([p]) => p.startsWith(`${a0}/`) && p.endsWith(".json"))
            .map(([, f]) => f.content.trimEnd() + "\n")
            .join(""),
        );
      case "user": {
        const uid = Number(args[1]);
        const have = users.get(a0);
        if (have !== undefined && have !== uid) return fail(3, `the user ${args[0]} exists with another id`);
        if ([...users.entries()].some(([n, u]) => u === uid && n !== args[0])) return fail(4, "groupadd: GID already exists");
        users.set(a0, uid);
        return okr();
      }
      case "network":
        networks.add(a0);
        return okr();
      case "remove":
        for (const c of args) containers.delete(c);
        return okr();
      case "stop":
        for (const c of args) {
          const x = containers.get(c);
          if (x) x.state = "exited";
        }
        return okr();
      case "inspect":
        return okr(
          args.map((c) => (containers.has(c) ? `"${containers.get(c)?.state}" 0 "2026-11-29T00:00:00Z"` : "missing")).join("\n") + "\n",
        );
      case "answer": {
        const port = /127\.0\.0\.1:(\d+)/.exec(a0)?.[1];
        const web = [...containers.values()].find((c) => c.args.includes(`127.0.0.1:${port}:3000`));
        return okr(web?.state === "running" ? "200" : "000");
      }
      case "logs": {
        const c = containers.get(a0);
        return c ? okr(c.logs.slice(-Number(args[1])).join("\n") + "\n") : fail(1, `Error: No such container: ${args[0]}`);
      }
      case "purge":
        networks.delete(a0);
        for (const p of [...files.keys()]) if (p.startsWith(`${args[1]}/`)) files.delete(p);
        users.delete(a2);
        return okr();
      case "caddy":
        if (failCaddy) return fail(4, failCaddy);
        files.set(a0, { content: stdin ?? "", mode: "644" });
        return okr();
      case "resolve":
        return okr((dns.get(a0) ?? []).join("\n"));
      case "certificate":
        return okr(certificates.has(a1) ? `${a0}/acme/${a1}\n` : "");
      case "caddyVersion":
        return okr(`${caddyVersion}\n`);
      case "removeFile":
        files.delete(a0);
        return okr();
    }
  }

  const remote: Remote = {
    async run(command) {
      commands.push(command);
      // Asking an app whether it answers changes nothing, so it alone does not wait for the lock.
      const [t, , , , script, , url = ""] = command.argv;
      if (t === "timeout" && script === SCRIPTS.answer && url.startsWith("http://[fdaa:")) return okr(apps(url));
      assert.deepEqual(
        command.argv.slice(0, 4),
        ["flock", "/run/enid-hosting.lock", "timeout", "540"],
        "every command runs under the server's lock and a timeout",
      );
      const argv = command.argv.slice(4);
      const at = (i: number) => argv[i] ?? "";
      if (argv[0] === "sh" && argv[1] === "-c" && argv[3] === "sh") {
        const name = scripts.get(at(2));
        assert.ok(name, `the simulated server does not know this script: ${argv[2]}`);
        return sh(name, argv.slice(4), command.stdin);
      }
      if (argv[0] === "docker" && argv[1] === "run") {
        const name = at(argv.indexOf("--name") + 1);
        const image = at(argv.indexOf("--") + 1);
        if (containers.has(name)) return fail(125, `Conflict. The container name "${name}" is already in use`);
        if (!networks.has(at(argv.indexOf("--network") + 1))) return fail(125, "network not found");
        containers.set(name, { args: argv, state: "running", image, logs: [] });
        return okr("0123456789ab\n");
      }
      assert.fail(`the simulated server does not know this command: ${argv.join(" ")}`);
    },
  };

  return {
    remote,
    files,
    users,
    networks,
    containers,
    dns,
    certificates,
    commands,
    answerAppsWith: (fn: (url: string) => string) => void (apps = fn),
    failCaddyWith: (stderr: string | undefined) => void (failCaddy = stderr),
    setCaddyVersion: (line: string) => void (caddyVersion = line),
    caddyfile: () => files.get("/etc/caddy/Caddyfile")?.content ?? "",
  };
}
