/**
 * Both drivers against a real server, on local Docker (security-critical: the cross-site attack).
 *
 * The server is a container (test/docker/server): Docker in Docker, OpenSSH, Caddy, and PostgreSQL
 * on its host network. The drivers reach it the way the control plane reaches a Hetzner server:
 * the server driver over SSH with a pinned host key, the database driver through an SSH tunnel.
 * Two sites run on it from a stand-in image (test/docker/site), each with its own database, and
 * attack each other: by database, by file, by process, and by network. Then the ask endpoint end
 * to end, with certificates from Caddy's own CA, and the contract suite.
 *
 * Run: pnpm --filter @enidjs/hosting test:docker (Docker must be running; it needs --privileged).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { postgresDriver, serverDriver, sshRemote, sshTunnel, type SshOptions } from "../src/index";
import { computeContract } from "./contract";
import { done, memoryBroker, ok } from "./helpers";

const here = new URL(".", import.meta.url).pathname;
const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
const tag = randomBytes(3).toString("hex");
const SERVER_IMAGE = "enid-hosting-test-server:1";
const SITE_IMAGE = "enid-hosting-test-site:1";
const name = `enid-hosting-test-${tag}`;
const work = mkdtempSync(join(tmpdir(), "enid-hosting-docker-"));

/** A command on the server as root, outside the drivers: the test's own eyes on the server. */
const onServer = (script: string, ...args: string[]) =>
  spawnSync("docker", ["exec", name, "sh", "-c", script, "sh", ...args], { encoding: "utf8" });
const until = async (what: string, test: () => boolean, ms = 90_000) => {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
};

console.log("building the test server image (first run pulls Docker in Docker and Alpine packages)...");
docker("build", "-q", "-t", SERVER_IMAGE, join(here, "docker/server"));
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "enid-hosting-test", "-f", join(work, "key")]);
const publicKey = readFileSync(join(work, "key.pub"), "utf8").trim();
docker("run", "-d", "--privileged", "--name", name, "-p", "127.0.0.1::22", "-e", `AUTHORIZED_KEY=${publicKey}`, SERVER_IMAGE);

try {
  await until("Docker on the test server", () => onServer("docker info >/dev/null 2>&1").status === 0);
  const sshPort = Number(docker("port", name, "22/tcp").split("\n")[0]?.split(":").pop());
  const hostKey = onServer("cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub").stdout.trim();

  // The images the server needs, from this machine's Docker (no registry inside the test server).
  // A pull by digest leaves the image untagged, so tag it: `docker save` and the server's `docker run` use the tag.
  const pg = "postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73";
  docker("pull", "-q", pg);
  docker("tag", pg, "postgres:17-alpine");
  execFileSync("sh", ["-c", `docker save postgres:17-alpine | docker exec -i ${name} docker load -q`], { stdio: "ignore" });
  docker("cp", join(here, "docker/site"), `${name}:/site`);
  assert.equal(onServer(`docker build -q -t ${SITE_IMAGE} /site`).status, 0, "the site image builds on the server");
  const pgPassword = randomBytes(18).toString("hex");
  docker("cp", join(here, "docker/server/harden.sh"), `${name}:/harden.sh`);
  const hardened = onServer("sh /harden.sh");
  assert.equal(hardened.status, 0, hardened.stderr);
  assert.equal(
    onServer(
      `docker run -d --name pg --network host -v /etc/enid-test/pg_hba.conf:/etc/enid-test/pg_hba.conf:ro -e POSTGRES_PASSWORD=${pgPassword} postgres:17-alpine -c listen_addresses='*' -c hba_file=/etc/enid-test/pg_hba.conf`,
    ).status,
    0,
  );
  await until("PostgreSQL on the test server", () => onServer("docker exec pg pg_isready -U postgres -h 127.0.0.1").status === 0);
  console.log("the test server is up");

  const secrets = memoryBroker({ "ops/ssh-key": readFileSync(join(work, "key"), "utf8") });
  const ssh: SshOptions = { host: "127.0.0.1", port: sshPort, hostKey, keyRef: "ops/ssh-key", secrets };

  /* ---------- the host key is pinned ---------- */
  const wrongKey = { ...ssh, hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl" };
  await assert.rejects(
    sshRemote(wrongKey).run({ argv: ["true"] }),
    /Could not reach the server over SSH: .*(Host key verification failed|REMOTE HOST IDENTIFICATION)/s,
  );
  assert.equal((await sshRemote(ssh).run({ argv: ["id", "-u"] })).stdout.trim(), "0");
  ok("ssh reaches the server as root with its pinned host key, and refuses a server with any other key");

  /* ---------- one shared connection ---------- */
  // SSH_CONNECTION holds the client's port: the same for commands that share one connection.
  const connection = async (r: ReturnType<typeof sshRemote>) => (await r.run({ argv: ["printenv", "SSH_CONNECTION"] })).stdout.trim();
  const shared = sshRemote(ssh);
  const first = await connection(shared);
  assert.equal(await connection(shared), first, "a second command rides the first one's connection");
  assert.deepEqual(
    await shared.run({ argv: ["sh", "-c", "echo out; echo why >&2; exit 3"] }),
    { code: 3, stdout: "out\n", stderr: "why\n" },
    "a failing command over the shared connection is reported as before: its exit code and its output",
  );
  const separate = sshRemote({ ...ssh, multiplex: false });
  assert.notEqual(await connection(separate), await connection(separate), "without multiplex, each command connects");
  // Commands started together before any connection exists: one opens it, the others wait and share it.
  const together = sshRemote(ssh);
  const results = await Promise.all([1, 2, 3, 4].map(() => together.run({ argv: ["printenv", "SSH_CONNECTION"] })));
  assert.equal(new Set(results.map((r) => r.stdout.trim())).size, 1, "four commands at once share one connection");
  assert.deepEqual(
    results.map((r) => r.stderr),
    ["", "", "", ""],
    "and none reports ssh's 'already exists' noise",
  );
  await together.close();
  await shared.close();
  await assert.rejects(shared.run({ argv: ["true"] }), /was closed/);
  assert.notEqual(await connection(sshRemote(ssh)), first, "a new remote opens a new connection");
  ok("commands share one SSH connection with the real ssh and sshd, started together too, and close ends it");

  /* ---------- the shared connection's limits ---------- */
  // A key revoked on the server: a live connection outlives it, so connections are used for a
  // limited time. Here the limit is 0: the next command opens a new one, which is refused.
  const keeper = sshRemote(ssh);
  const aged = sshRemote({ ...ssh, masterMaxAgeMs: 0 });
  await aged.run({ argv: ["true"] });
  await keeper.run({
    argv: ["sh", "-c", "cp /root/.ssh/authorized_keys /root/.ssh/authorized_keys.bak && : > /root/.ssh/authorized_keys"],
  });
  try {
    assert.equal(
      (await keeper.run({ argv: ["true"] })).code,
      0,
      "a connection opened before the revocation still works (within its limit)",
    );
    await assert.rejects(aged.run({ argv: ["true"] }), /Could not reach the server over SSH/, "past its limit, the revoked key is refused");
  } finally {
    await keeper.run({ argv: ["sh", "-c", "mv /root/.ssh/authorized_keys.bak /root/.ssh/authorized_keys"] });
  }
  await aged.close();
  // A wedged master (stopped by a signal): the next command does not go into it, and does not hang.
  await keeper.run({ argv: ["true"] }); // Its check names the master's process.
  const socket = keeper.controlPath ?? "";
  const pid = Number(
    /pid=(\d+)/.exec(
      spawnSync("ssh", ["-F", "/dev/null", "-o", `ControlPath=${socket}`, "-O", "check", "--", "127.0.0.1"], { encoding: "utf8" }).stderr,
    )?.[1],
  );
  assert.ok(pid > 0, "the master is running");
  process.kill(pid, "SIGSTOP");
  try {
    const started = Date.now();
    assert.equal((await keeper.run({ argv: ["true"] })).code, 0, "the command ran, on a new connection");
    assert.ok(Date.now() - started < 30_000, `it did not wait out the command timeout (${Date.now() - started} ms)`);
    assert.notEqual(keeper.controlPath, socket);
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ended already.
    }
  }
  await keeper.close();
  ok("a shared connection lasts a limited time (a revoked key then fails), and a wedged one is replaced, not waited on");

  /* ---------- the databases, through the tunnel ---------- */
  const tunnel = await sshTunnel(ssh, 5432);
  try {
    const db = postgresDriver({ admin: `postgres://postgres:${pgPassword}@127.0.0.1:${tunnel.port}/postgres`, secrets });
    const sites = { a: `sa${tag}`, b: `sb${tag}` };
    const ids = { a: { org: randomUUID(), project: randomUUID() }, b: { org: randomUUID(), project: randomUUID() } };
    const urls: Record<string, string> = {};
    for (const k of ["a", "b"] as const) {
      const id = sites[k];
      const password = randomBytes(24).toString("base64url");
      secrets.set(`site/${id}/db-password`, password);
      const made = await db.createDatabase({ id, orgId: ids[k].org, projectId: ids[k].project, passwordRef: `site/${id}/db-password` });
      urls[k] = `postgres://${made.login}:${password}@db:5432/${made.database}`;
      secrets.set(`site/${id}/database-url`, urls[k] ?? "");
      secrets.set(`site/${id}/owner`, `owner-${k}-${randomBytes(24).toString("hex")}`);
      secrets.set(`site/${id}/tick`, `tick-${k}-${randomBytes(24).toString("hex")}`);
    }
    ok("the database driver provisions both sites' databases on the server's PostgreSQL, through the SSH tunnel");

    /* ---------- the sites ---------- */
    const driver = serverDriver({
      remote: sshRemote(ssh),
      secrets,
      platformDomain: "sites.test",
      appsDomain: "apps.example",
      allowImageTags: true,
      caddy: { internalCa: true, perHostMetrics: true },
      caddyDataPath: "/root/.local/share/caddy",
      writablePaths: ["/tmp"],
    });
    const refs = (id: string) => ({
      ENID_DATABASE_URL: `site/${id}/database-url`,
      ENID_OWNER_SECRET: `site/${id}/owner`,
      ENID_TICK_SECRET: `site/${id}/tick`,
    });
    const ha = await driver.createSite({ id: sites.a, image: SITE_IMAGE, settings: { ENID_ORG_ID: ids.a.org }, secrets: refs(sites.a) });
    const hb = await driver.createSite({ id: sites.b, image: SITE_IMAGE, settings: { ENID_ORG_ID: ids.b.org }, secrets: refs(sites.b) });
    await until(
      "both sites to answer",
      () => onServer(`curl -sf http://127.0.0.1:${ha.port}/ && curl -sf http://127.0.0.1:${hb.port}/`).status === 0,
      30_000,
    );
    const sa = await driver.status(sites.a);
    assert.equal(sa.state, "running");
    assert.equal(sa.answered, 200);
    ok("the server driver runs both sites on the server: web and tick containers, answering on loopback");

    const webA = `enid-${sites.a}-web`;
    const webB = `enid-${sites.b}-web`;
    const inA = (script: string) => onServer('docker exec "$1" sh -c "$2"', webA, script);
    const valueB = (ref: string) => secrets.use(`site/${sites.b}/${ref}`, async (v) => v);

    /* ---------- the cross-site attack: the database ---------- */
    const own = inA('psql "$ENID_DATABASE_URL" -Atc "select current_user"');
    assert.equal(own.status, 0, own.stderr);
    assert.equal(own.stdout.trim(), `enid_s_${sites.a}`);
    const intoB = inA(`psql "\${ENID_DATABASE_URL%/*}/enid_s_${sites.b}" -Atc "select count(*) from projects"`);
    assert.notEqual(intoB.status, 0);
    assert.match(intoB.stderr, /permission denied for database/);
    for (const other of ["postgres", "template1"])
      assert.match(inA(`psql "\${ENID_DATABASE_URL%/*}/${other}" -Atc "select 1"`).stderr, /permission denied for database/);
    const rows = inA(
      `psql "$ENID_DATABASE_URL" -Atc "select set_config('enid.org_id', '${ids.b.org}', false); select count(*) from projects"`,
    );
    assert.equal(rows.stdout.trim().split("\n").at(-1), "0", "with B's organization id, A's database has none of B's rows");
    ok(
      "from inside A's container, with A's credentials: B's database, postgres, and template1 refuse the connection, and B's rows cannot be read",
    );

    /* ---------- the cross-site attack: secrets ---------- */
    const seen = inA(
      "env; cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'; ls -la / /tmp; cat /srv/enid/sites/*/env 2>&1; ls /var/run/docker.sock 2>&1",
    ).stdout;
    for (const ref of ["owner", "tick", "database-url"])
      assert.ok(!seen.includes(await valueB(ref)), `B's ${ref} is nowhere inside A's container`);
    assert.ok(
      seen.includes(await secrets.use(`site/${sites.a}/owner`, async (v) => v)),
      "A's own secret is there (the check would see B's)",
    );
    assert.match(seen, /No such file or directory/, "no site directory and no Docker socket inside the container");
    ok("inside A's container, B's secret values appear nowhere: not in its environment, its processes, or its files");

    const pidB = onServer(`docker inspect -f '{{.State.Pid}}' ${webB}`).stdout.trim();
    const asA = (script: string) => onServer('su -s /bin/sh "$1" -c "$2"', `enid-${sites.a}`, script);
    const asB = (script: string) => onServer('su -s /bin/sh "$1" -c "$2"', `enid-${sites.b}`, script);
    assert.match(asA(`cat /srv/enid/sites/${sites.b}/env`).stderr, /Permission denied/);
    assert.match(asA(`cat /proc/${pidB}/environ`).stderr, /Permission denied/);
    assert.ok(
      asB(`cat /proc/${pidB}/environ`).stdout.includes(await valueB("owner")),
      "B's own user can read it: the refusal is the user, not chance",
    );
    const mode = onServer(`stat -c '%a %U' /srv/enid/sites/${sites.b} /srv/enid/sites/${sites.b}/env`).stdout.trim().split("\n");
    assert.deepEqual(mode, ["700 root", "600 root"]);
    ok("on the server, as A's Linux user: B's environment file and B's process environment are refused");

    /* ---------- the cross-site attack: the network ---------- */
    const ipB = onServer(`docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' ${webB}`).stdout.trim();
    for (const target of [
      `http://${ipB}:3000/`,
      `http://db:${hb.port}/`,
      "http://db:5555/ask?domain=x.sites.test",
      "http://db:2019/config/",
    ])
      assert.notEqual(inA(`wget -q -T 3 -O- ${target}`).status, 0, `A cannot reach ${target}`);
    assert.equal(inA("wget -q -T 3 -O- http://localhost:3000/").status, 0, "A reaches itself (the check can succeed)");
    assert.equal(onServer(`wget -q -T 3 -O- http://${ipB}:3000/`).status, 0, "B's container answers the server (the target is real)");
    assert.doesNotMatch(inA("nc -w 3 db 22 </dev/null").stdout, /SSH-/, "A cannot reach the server's sshd");
    assert.match(onServer("nc -w 3 127.0.0.1 22 </dev/null").stdout, /SSH-/, "the server's sshd answers locally (the check can succeed)");
    const superuser = inA(`PGPASSWORD=${pgPassword} psql -h db -U postgres -d postgres -Atc "select 1"`);
    assert.match(
      superuser.stderr,
      /no pg_hba\.conf entry|rejects connection/,
      "A cannot log in as the server's superuser, even with its password",
    );
    ok(
      "from A's container: B's container, B's port, the ask endpoint, Caddy's admin API, sshd, and the PostgreSQL superuser are out of reach",
    );

    /* ---------- the ask endpoint, end to end ---------- */
    const ask = (domain: string) => onServer(`curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:5555/ask?domain=$1"`, domain).stdout;
    const custom = `www.${sites.a}-owner.example`;
    await driver.addDomain(sites.a, custom);
    assert.equal(ask(ha.hostname), "200");
    assert.equal(ask(custom), "200");
    for (const d of [
      "evil.example",
      `x${ha.hostname}`,
      `${ha.hostname}.evil.example`,
      `${ha.hostname}%0A`,
      "",
      `${ha.hostname}&domain=evil.example`,
    ])
      assert.equal(ask(d), "404", `the ask endpoint refuses "${d}"`);
    const tls = (host: string) => onServer(`curl -sk --max-time 10 --resolve "$1:443:127.0.0.1" "https://$1/"`, host);
    const viaTls = tls(custom);
    assert.equal(viaTls.status, 0, viaTls.stderr);
    assert.equal(viaTls.stdout, `ok ${webA}`, "the custom domain reaches A's container over TLS");
    assert.equal(tls(hb.hostname).stdout, `ok ${webB}`);
    const refused = tls("evil.example");
    assert.notEqual(refused.status, 0, "an unapproved hostname gets no certificate: the handshake fails");
    assert.match(onServer("ls /root/.local/share/caddy/certificates/*/").stdout, new RegExp(custom.replace(/\./g, "\\.")));
    assert.equal((await driver.domainStatus(sites.a, custom)).certificate, true);
    ok(
      "the ask endpoint approves exactly the sites' hostnames; an approved one gets a certificate and reaches its site; any other fails the handshake",
    );

    // Usage: Caddy counts each site's hostnames apart; a Host header no site holds is "_other".
    for (const forged of ["forged-1.example", "forged-2.example", ha.hostname.toUpperCase() + ".evil"])
      onServer(`curl -sk --max-time 10 -o /dev/null -H "Host: $1" --resolve "$2:443:127.0.0.1" "https://$2/"`, forged, custom);
    const metrics = onServer("curl -s --max-time 5 http://localhost:2019/metrics").stdout;
    const hosts = new Set([...metrics.matchAll(/^caddy_http_requests_total\{[^}]*host="([^"]+)"/gm)].map((m) => m[1]));
    assert.ok(hosts.has(custom) && hosts.has(hb.hostname), `each site's hostnames are counted: ${[...hosts].join(", ")}`);
    for (const h of hosts) assert.ok(h === "_other" || h === custom || h === ha.hostname || h === hb.hostname, `no series for "${h}"`);
    assert.match(
      metrics,
      new RegExp(`^caddy_http_response_size_bytes_sum\\{[^}]*host="${custom.replace(/\./g, "\\.")}"[^}]*\\} [1-9]`, "m"),
    );
    ok("per-host metrics count each site's hostnames, and give a forged Host header no series of its own");

    /* ---------- an app on a private network, behind the same Caddy ---------- */
    // After the counts above: each route reloads Caddy, and a reload starts its counters again.
    // The stand-in for the private network: an address of its shape on the loopback interface, where a
    // small server answers with the headers its provider would add.
    const door = driver.frontDoor;
    const app = { id: `app${tag}`, hostname: `app${tag}.apps.example` };
    const upstream = { address: "fdaa:0:1:a7b:1::9", port: 8001 };
    const visit = (host: string) =>
      onServer(`curl -sk --max-time 20 -i -H "Fly-Client-IP: 203.0.113.9" --resolve "$1:443:127.0.0.1" "https://$1/"`, host).stdout;
    await door.route({ id: app.id, hostnames: [app.hostname], upstream: null, suspended: false });
    assert.match(visit(app.hostname), /^HTTP\/\S+ 503[\s\S]*This app is not live yet\.$/);
    const standIn = [
      "{",
      "admin off",
      "auto_https off",
      "}",
      `http://:${upstream.port} {`,
      `bind ${upstream.address}`,
      "header Fly-Request-Id 1",
      'header Via "1.1 fly.io"',
      'respond "up {http.request.header.Fly-Client-Ip}."',
      "}",
      "",
    ].join("\n");
    const listening = onServer(
      `sysctl -qw net.ipv6.conf.lo.disable_ipv6=0; ip -6 addr add "$1/128" dev lo && printf %s "$2" > /tmp/app.caddy && { setsid caddy run --adapter caddyfile --config /tmp/app.caddy >/tmp/app.log 2>&1 & }`,
      upstream.address,
      standIn,
    );
    assert.equal(listening.status, 0, listening.stderr);
    await until(
      "the stand-in app",
      () => onServer(`curl -sf "http://[$1]:$2/"`, upstream.address, String(upstream.port)).status === 0,
      20_000,
    );
    assert.equal(await door.probe(upstream, "/"), 200);
    await door.route({ id: app.id, hostnames: [app.hostname], upstream, suspended: false });
    const up = visit(app.hostname);
    assert.match(up, /^HTTP\/\S+ 200[\s\S]*\r\n\r\nup \.$/, "the app is reached, and is not sent the visitor's own provider header");
    assert.doesNotMatch(up, /fly/i, "nothing in the answer names the provider");
    onServer("pkill -f /tmp/app.caddy");
    const down = visit(app.hostname);
    assert.match(down, /^HTTP\/\S+ 502[\s\S]*This app is not answering right now\. Please try again in a minute\.$/);
    assert.doesNotMatch(down, /fly/i);
    await door.unroute(app.id);
    assert.equal(ask(app.hostname), "404", "its name is no longer approved");
    ok("an app on a private network is reached through Caddy alone, and whether up, not live yet, or down, nothing names its provider");

    /* ---------- the platform's freeze, on a site that ignores its own kill switch ---------- */
    const writeInA = () =>
      inA(
        `psql "$ENID_DATABASE_URL" -v ON_ERROR_STOP=1 -Atc "select set_config('enid.org_id', '${ids.a.org}', false); insert into orgs (id, name) values ('${ids.a.org}', 'x') on conflict do nothing"`,
      );
    assert.equal(writeInA().status, 0, "before the freeze, A writes");
    // The stand-in answers "ok" to anything, its kill switch included, and does nothing.
    assert.match(onServer(`curl -s -X POST http://127.0.0.1:${ha.port}/_enid/api/freeze`).stdout, /^ok /);
    await driver.stopAgents(sites.a);
    assert.deepEqual(await db.freezeDatabase(sites.a), { id: sites.a, frozen: true, writable: false });
    const frozenWrite = writeInA();
    assert.notEqual(frozenWrite.status, 0);
    assert.match(frozenWrite.stderr, /permission denied for table orgs/, "PostgreSQL refuses the write, whatever the site says");
    assert.equal(inA(`psql "$ENID_DATABASE_URL" -Atc "select current_user"`).status, 0, "it still connects and reads");
    assert.match(
      inA(
        `psql "$ENID_DATABASE_URL" -v ON_ERROR_STOP=1 -Atc "set role enid_app; insert into orgs (id, name) values (gen_random_uuid(), 'y')"`,
      ).stderr,
      /permission denied/,
      "as enid_app too, the way the app runs its transactions",
    );
    const tickState = () =>
      onServer(`docker inspect -f '{{.State.Status}}' enid-${sites.a}-tick 2>/dev/null || echo missing`).stdout.trim();
    assert.equal(tickState(), "missing", "the tick container is gone");
    assert.equal((await driver.status(sites.a)).agentsStopped, true);
    await driver.resumeSite(sites.a);
    await until("A to answer after its restart", () => onServer(`curl -sf http://127.0.0.1:${ha.port}/`).status === 0, 30_000);
    assert.equal(tickState(), "missing", "a restart does not bring the tick back");
    assert.notEqual(writeInA().status, 0, "nor the writes");
    assert.deepEqual(await db.unfreezeDatabase(sites.a), { id: sites.a, frozen: false, writable: true });
    await driver.startAgents(sites.a);
    assert.equal(writeInA().status, 0, "unfrozen, A writes again");
    assert.equal(tickState(), "running", "and its tick runs");
    ok("the platform's freeze: a site that answers ok to its kill switch still cannot write, and its tick stays stopped through a restart");

    /* ---------- suspend, logs, delete ---------- */
    await driver.suspendSite(sites.a);
    assert.equal(tls(custom).stdout, "This site is paused.");
    assert.equal((await driver.status(sites.a)).state, "suspended");
    await driver.resumeSite(sites.a);
    await until("A to answer again", () => tls(custom).stdout === `ok ${webA}`, 30_000);
    onServer(`docker exec ${webA} sh -c 'echo "leak $ENID_OWNER_SECRET" > /proc/1/fd/1'`);
    const logs = await driver.logs(sites.a);
    assert.ok(
      logs.some((l) => l.endsWith("leak [secret]")),
      "the leaked secret comes back redacted",
    );
    ok("suspend answers paused, resume brings the site back, and logs come back with its secrets redacted");

    await driver.deleteSite(sites.a);
    await db.deleteDatabase(sites.a);
    assert.equal(ask(custom), "404", "a deleted site's hostname is no longer approved");
    assert.equal(ask(ha.hostname), "404");
    const left = onServer(
      `docker ps -a --format '{{.Names}}' | grep ${sites.a}; ls /srv/enid/sites/${sites.a} 2>&1; getent passwd enid-${sites.a}; docker network ls --format '{{.Name}}' | grep ${sites.a}`,
    ).stdout;
    assert.match(left, /No such file or directory/);
    assert.doesNotMatch(left, new RegExp(`enid-${sites.a}(-web|-tick)?\\b`));
    assert.equal(tls(hb.hostname).stdout, `ok ${webB}`, "B still answers");
    ok("delete removes A's approval, containers, network, secrets, user, and database; B still answers");

    await driver.deleteSite(sites.b);
    await db.deleteDatabase(sites.b);

    /* ---------- the contract, on the real server ---------- */
    secrets.set("site/contract/owner", `owner-${randomBytes(24).toString("hex")}`);
    const approved = async () => {
      const file = (await sshRemote(ssh).run({ argv: ["cat", "/etc/caddy/Caddyfile"] })).stdout;
      const map = /map \{query\.domain\} \{enid_approved\} \{\n([\s\S]*?)\t\}/.exec(file)?.[1] ?? "";
      return [...map.matchAll(/^\t\t(\S+) yes$/gm)].map((m) => m[1] ?? "");
    };
    await computeContract(
      {
        driver,
        platformDomain: "sites.test",
        image: SITE_IMAGE,
        secrets: { ENID_OWNER_SECRET: "site/contract/owner" },
        approved,
        label: "server driver (Docker)",
      },
      [`ca${tag}`, `cb${tag}`],
    );
  } finally {
    await tunnel.close();
  }
} finally {
  spawnSync("docker", ["rm", "-f", "-v", name], { stdio: "ignore" });
  rmSync(work, { recursive: true, force: true });
}
done("docker.test.ts");
