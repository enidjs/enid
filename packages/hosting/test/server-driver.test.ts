/**
 * The server driver on a simulated server (security-critical: provisioning, secrets, the Caddyfile).
 * What it sends: the containers' isolation flags, secrets only on standard input, the order of
 * deletion, and refusals before anything is written. The real server is test:docker.
 */
import assert from "node:assert/strict";
import { approvedHostnames, caddySupportsPerHostMetrics, SCRIPTS, serverDriver, type SiteRecord } from "../src/index";
import { computeContract } from "./contract";
import { done, memoryBroker, must, ok, refuses } from "./helpers";
import { simServer } from "./sim-server";

const SECRETS = {
  "site/owner": "owner-secret-0123456789abcdef0123456789",
  "site/tick": "tick-secret-0123456789abcdef0123456789ab",
  "site/db": "postgres://enid_s_x:db-pass-0123456789abcdef@db:5432/enid_s_x",
};
const SCRIPTS_BY_TEXT = Object.fromEntries(Object.entries(SCRIPTS).map(([k, v]) => [v, k]));
const broker = memoryBroker({ ...SECRETS });
const refs = { ENID_OWNER_SECRET: "site/owner", ENID_TICK_SECRET: "site/tick", ENID_DATABASE_URL: "site/db" };
const make = (sim = simServer(), extra: Partial<Parameters<typeof serverDriver>[0]> = {}) => ({
  sim,
  driver: serverDriver({ remote: sim.remote, secrets: broker, platformDomain: "sites.test", allowImageTags: true, ...extra }),
});
const records = (sim: ReturnType<typeof simServer>): SiteRecord[] =>
  [...sim.files.entries()].filter(([p]) => p.endsWith("/site.json")).map(([, f]) => JSON.parse(f.content) as SiteRecord);
const approvedOn = (sim: ReturnType<typeof simServer>) => async () => {
  const map = /map \{query\.domain\} \{enid_approved\} \{\n([\s\S]*?)\t\}/.exec(sim.caddyfile())?.[1] ?? "";
  return [...map.matchAll(/^\t\t(\S+) yes$/gm)].map((m) => m[1] ?? "");
};
/** No secret value appears in any argument the driver sent. */
const noSecretInArgs = (sim: ReturnType<typeof simServer>) => {
  for (const c of sim.commands)
    for (const v of Object.values(SECRETS))
      assert.ok(!c.argv.some((a) => a.includes(v)), `a secret was passed as an argument: ${c.argv[0]} ${c.argv[1]}`);
};

/* ---------- the contract ---------- */
{
  const { sim, driver } = make();
  await computeContract(
    {
      driver,
      platformDomain: "sites.test",
      image: "enid/site:1",
      secrets: refs,
      approved: approvedOn(sim),
      label: "server driver (simulated)",
    },
    ["site-a", "site-b"],
  );
  noSecretInArgs(sim);
  ok("over the whole contract, no secret value was ever a command-line argument");
}

/* ---------- what createSite sends ---------- */
{
  const { sim, driver } = make();
  const handle = await driver.createSite({
    id: "site-a",
    image: "enid/site:1",
    settings: { ENID_ORG_ID: "org" },
    secrets: refs,
    resources: { memoryMb: 768, cpus: 1.5, pids: 300 },
  });
  assert.deepEqual(handle, { id: "site-a", hostname: "site-a.sites.test", uid: 200000, port: 20000 });
  assert.equal(sim.users.get("enid-site-a"), 200000);
  const web = must(sim.containers.get("enid-site-a-web")).args;
  const flag = (name: string) => web.filter((_, i) => web[i - 1] === name);
  assert.deepEqual(flag("--user"), ["200000:200000"], "the container runs as the site's own user");
  assert.deepEqual(flag("--cap-drop"), ["ALL"]);
  assert.deepEqual(flag("--security-opt"), ["no-new-privileges=true"]);
  assert.ok(web.includes("--read-only"));
  assert.deepEqual(flag("--publish"), ["127.0.0.1:20000:3000"], "the port is published on loopback only");
  assert.deepEqual(flag("--memory"), ["768m"]);
  assert.deepEqual(flag("--memory-swap"), ["768m"]);
  assert.deepEqual(flag("--cpus"), ["1.5"]);
  assert.deepEqual(flag("--pids-limit"), ["300"]);
  assert.deepEqual(flag("--network"), ["enid-site-a"], "a network of its own");
  assert.deepEqual(flag("--env-file"), ["/srv/enid/sites/site-a/env"]);
  assert.deepEqual(flag("--tmpfs"), [
    "/tmp:rw,noexec,nosuid,nodev,size=128m,mode=0700,uid=200000,gid=200000",
    "/app/.next/cache:rw,noexec,nosuid,nodev,size=128m,mode=0700,uid=200000,gid=200000",
  ]);
  assert.ok(
    !web.some((a) => /^(-v|--volume|--mount|--privileged|--cap-add|--pid|--ipc|--userns)$/.test(a)),
    "no volume, privilege, or shared namespace",
  );
  assert.deepEqual(
    web.slice(web.indexOf("--")),
    ["--", "enid/site:1", "start"],
    "the image comes after --, so it is never read as an option",
  );
  ok(
    "the web container: the site's own user, every capability dropped, no new privileges, read-only, limits, a loopback port, its own network",
  );

  const env = must(sim.files.get("/srv/enid/sites/site-a/env"));
  assert.equal(env.mode, "600");
  assert.equal(
    env.content,
    `ENID_DATABASE_URL=${SECRETS["site/db"]}\nENID_ORG_ID=org\nENID_OWNER_SECRET=${SECRETS["site/owner"]}\nENID_TICK_SECRET=${SECRETS["site/tick"]}\n`,
  );
  const tick = must(sim.files.get("/srv/enid/sites/site-a/tick.env"));
  assert.equal(
    tick.content,
    `ENID_TICK_SECRET=${SECRETS["site/tick"]}\nENID_TICK_URL=http://enid-site-a-web:3000/_enid/tick\n`,
    "the tick holds its one secret only",
  );
  const state = must(sim.files.get("/srv/enid/sites/site-a/site.json"));
  for (const v of Object.values(SECRETS)) assert.ok(!state.content.includes(v), "the state file holds references, never secrets");
  assert.equal(must(sim.containers.get("enid-site-a-tick")).args.at(-1), "tick");
  noSecretInArgs(sim);
  ok(
    "secrets reach the server only in its 0600 environment files, on standard input; the tick gets one secret; the state holds references",
  );

  const { sim: s2, driver: d2 } = make();
  await d2.createSite({ id: "site-a", image: "enid/site:1", secrets: { ENID_OWNER_SECRET: "site/owner" } });
  assert.ok(!s2.containers.has("enid-site-a-tick") && !s2.files.has("/srv/enid/sites/site-a/tick.env"), "no tick without ENID_TICK_SECRET");
  ok("a site without ENID_TICK_SECRET gets no tick container");
}

/* ---------- refusals before anything is written ---------- */
{
  const { sim, driver } = make();
  const before = sim.commands.length;
  const bads: Parameters<typeof driver.createSite>[0][] = [
    { id: "site-a", image: "--privileged" },
    { id: "site;rm", image: "enid/site:1" },
    { id: "site-a", image: "enid/site:1", settings: { ENID_RESOURCE: "x\nENID_OWNER_SECRET=mine" } },
    { id: "site-a", image: "enid/site:1", settings: { LD_PRELOAD: "/tmp/x.so" } },
    { id: "site-a", image: "enid/site:1", secrets: { ENID_OWNER_SECRET: "the actual secret value" } },
  ];
  for (const bad of bads) await refuses(driver.createSite(bad), "invalid_input");
  assert.equal(sim.commands.length, before, "nothing was sent to the server");
  const { sim: pinnedSim, driver: pinned } = make(simServer(), { allowImageTags: false });
  await refuses(pinned.createSite({ id: "site-a", image: "enid/site:1" }), "invalid_input", /pinned by digest/);
  assert.equal(pinnedSim.commands.length, 0);
  ok(
    "bad ids, images, environment names, multi-line settings, and inline secrets are refused before any command; production images need a digest",
  );

  broker.set("site/evil", "value-with\nENID_ADMIN=1");
  const e = await refuses(
    driver.createSite({ id: "site-e", image: "enid/site:1", secrets: { ENID_OWNER_SECRET: "site/evil" } }),
    "invalid_input",
    /ENID_OWNER_SECRET/,
  );
  assert.ok(!e.message.includes("value-with"), "the message does not hold the value");
  assert.ok(!sim.files.has("/srv/enid/sites/site-e/env"), "no environment file was written");
  assert.ok(!sim.containers.has("enid-site-e-web"));
  ok("a secret with a newline is refused without writing the environment or starting anything, and without echoing it");
}

/* ---------- hostnames and the Caddyfile ---------- */
{
  const { sim, driver } = make();
  await driver.createSite({ id: "site-a", image: "enid/site:1", secrets: refs });
  await driver.createSite({ id: "site-b", image: "enid/site:1", secrets: refs });
  await driver.addDomain("site-a", "www.riverside.example");
  const before = sim.caddyfile();
  for (const h of ["www.riverside.example\n:80 {", "WWW.EXAMPLE.COM", "203.0.113.5", "evil.example }"])
    await refuses(driver.addDomain("site-b", h), "invalid_input");
  assert.equal(sim.caddyfile(), before, "the Caddyfile is unchanged");
  assert.deepEqual(approvedHostnames(records(sim).map((r) => ({ ...r, port: 1 }))), [
    "site-a.sites.test",
    "site-b.sites.test",
    "www.riverside.example",
  ]);
  ok("hostnames that could change the Caddyfile never reach it");

  sim.dns.set("www.riverside.example", ["203.0.113.10"]);
  const { driver: withIps } = make(sim, { publicAddresses: ["203.0.113.10"] });
  assert.equal((await withIps.domainStatus("site-a", "www.riverside.example")).dns, "points_here");
  sim.dns.set("www.riverside.example", ["198.51.100.1"]);
  assert.equal((await withIps.domainStatus("site-a", "www.riverside.example")).dns, "elsewhere");
  sim.dns.delete("www.riverside.example");
  assert.equal((await withIps.domainStatus("site-a", "www.riverside.example")).dns, "missing");
  assert.equal((await withIps.domainStatus("site-a", "www.riverside.example")).certificate, false);
  sim.certificates.add("www.riverside.example");
  assert.equal((await withIps.domainStatus("site-a", "www.riverside.example")).certificate, true);
  ok("domain status: DNS against the server's addresses, and whether Caddy holds the certificate");

  sim.failCaddyWith("Error: adapting config: bad directive");
  await refuses(driver.addDomain("site-b", "shop.example.com"), "server", /bad directive/);
  sim.failCaddyWith(undefined);
  ok("a failed Caddy reload is reported with Caddy's own message");

  await driver.suspendSite("site-a");
  assert.match(
    sim.caddyfile(),
    // The driver passes its platform domain, so the site's own hostname answers with HSTS and
    // includeSubDomains, and its custom domain with HSTS for itself alone, paused or not.
    /# Site site-a \(suspended\)\n[^\n]+\{\n\ttls \{\n\t\ton_demand\n\t\}\n\t@own host site-a\.[a-z.]+\n\theader @own \{\n\t\tStrict-Transport-Security "max-age=31536000; includeSubDomains"\n\t\tdefer\n\t\}\n\t@custom host www\.riverside\.example\n\theader @custom \{\n\t\tStrict-Transport-Security "max-age=31536000"\n\t\tdefer\n\t\}\n\trespond "This site is paused\." 503/,
  );
  assert.equal(must(sim.containers.get("enid-site-a-web")).state, "exited");
  ok("suspend: the site answers paused and its containers stop");
}

/* ---------- delete: routing first ---------- */
{
  const { sim, driver } = make();
  await driver.createSite({ id: "site-a", image: "enid/site:1", secrets: refs });
  const from = sim.commands.length;
  await driver.deleteSite("site-a");
  const steps = sim.commands
    .slice(from)
    .map((c) => c.argv.slice(4))
    .map((argv) => (argv[0] === "sh" ? Object.entries(SCRIPTS_BY_TEXT).find(([t]) => t === argv[2])?.[1] : argv[1]));
  assert.deepEqual(
    steps,
    ["readAll", "caddy", "remove", "purge"],
    "routing is removed before the containers, then the network, secrets, and user",
  );
  assert.equal(sim.users.has("enid-site-a"), false);
  assert.equal([...sim.files.keys()].filter((p) => p.startsWith("/srv/enid/sites/site-a")).length, 0, "its secrets are gone");
  assert.equal(sim.containers.size, 0);
  assert.doesNotMatch(sim.caddyfile(), /site-a/);
  ok("delete removes routing first, then the containers, then the network, secrets, and user");
}

/* ---------- failures half way (fixes from the review) ---------- */
{
  const { sim, driver } = make(simServer(), { reservedDomains: ["enid.example"] });
  await driver.createSite({ id: "site-a", image: "enid/site:1", secrets: refs });
  await refuses(driver.addDomain("site-a", "console.enid.example"), "invalid_input", /reserved/);
  await refuses(driver.addDomain("site-a", "enid.example"), "invalid_input", /reserved/);
  ok("a reserved domain of the operator's, and every name under it, cannot be added");

  sim.failCaddyWith("Error: reload failed");
  await refuses(driver.addDomain("site-a", "www.riverside.example"), "server", /reload failed/);
  assert.ok(!records(sim)[0]?.hostnames.includes("www.riverside.example"), "a failed reload leaves the hostname out of the state");
  sim.failCaddyWith(undefined);
  await driver.addDomain("site-a", "www.riverside.example");
  assert.ok((await approvedOn(sim)()).includes("www.riverside.example"), "adding again after the failure approves it");
  ok("addDomain writes Caddy before the state, so a failed reload is retried, not silently skipped");

  sim.failCaddyWith("Error: reload failed");
  await refuses(driver.removeDomain("site-a", "www.riverside.example"), "server", /reload failed/);
  assert.ok(records(sim)[0]?.hostnames.includes("www.riverside.example"), "a failed reload leaves the hostname in the state");
  sim.failCaddyWith(undefined);
  await driver.removeDomain("site-a", "www.riverside.example");
  assert.ok(!records(sim)[0]?.hostnames.includes("www.riverside.example"));
  assert.ok(!(await approvedOn(sim)()).includes("www.riverside.example"), "removing again after the failure takes it off the ask list");
  assert.doesNotMatch(sim.caddyfile(), /riverside/);
  ok("removeDomain writes Caddy before the state, so a failed reload is retried, not left half done");

  sim.failCaddyWith("Error: reload failed");
  await refuses(driver.suspendSite("site-a"), "server");
  assert.equal(must(sim.containers.get("enid-site-a-web")).state, "exited", "the site stopped even though Caddy could not be updated");
  await refuses(driver.deleteSite("site-a"), "server", /reload failed/);
  assert.equal(sim.containers.size, 0, "its containers are gone");
  assert.equal(sim.users.has("enid-site-a"), false, "its user is gone");
  assert.equal([...sim.files.keys()].filter((p) => p.startsWith("/srv/enid/sites/site-a")).length, 0, "its secrets are gone");
  sim.failCaddyWith(undefined);
  ok("a Caddy failure does not keep a suspended site running, nor stop a delete from removing the site");
}
{
  const { sim, driver } = make();
  await driver.createSite({ id: "site-a", image: "enid/site:1", secrets: refs });
  const tick = must(sim.containers.get("enid-site-a-tick")).args;
  assert.ok(!tick.includes("--add-host") && !tick.includes("--publish"), "the tick has no route to the database and no port");
  await driver.updateSite("site-a", { secrets: { ENID_OWNER_SECRET: "site/owner" } });
  assert.equal(sim.files.has("/srv/enid/sites/site-a/tick.env"), false, "the old tick secret is removed with the tick");
  assert.equal(sim.containers.has("enid-site-a-tick"), false);
  ok("the tick gets no database route; taking its secret away removes its environment file and container");
}

/* ---------- logs ---------- */
{
  const { sim, driver } = make();
  await driver.createSite({ id: "site-a", image: "enid/site:1", secrets: refs });
  must(sim.containers.get("enid-site-a-web")).logs.push(
    "ready",
    `connecting to ${SECRETS["site/db"]}`,
    `owner=${encodeURIComponent(SECRETS["site/owner"])}`,
  );
  assert.deepEqual(await driver.logs("site-a", { lines: 10 }), ["ready", "connecting to [secret]", "owner=[secret]"]);
  await refuses(driver.logs("site-a", { lines: 0 }), "invalid_input");
  ok("logs come back with every secret of the site replaced");
}

/* ---------- state read back is parsed ---------- */
{
  const { sim, driver } = make();
  sim.files.set("/srv/enid/sites/x/site.json", { content: '{"id":"site-x","slot":0,"evil":true}', mode: "600" });
  await refuses(driver.status("site-x"), "invalid_input", /site state read from the server/);
  sim.files.set("/srv/enid/sites/x/site.json", { content: "not json", mode: "600" });
  await refuses(driver.status("site-x"), "conflict", /not JSON/);
  ok("state read back from the server is parsed strictly");
}

/* ---------- per-host metrics: only on a Caddy that bounds them ---------- */
{
  // Caddy's own builds, then Debian's package (trixie-backports prints "2.11.2", without the "v").
  for (const line of ["v2.11.0 h1:x", "v2.11.9 h1:bhZt=", "v2.12.0", "v3.0.1 h1:y", "2.11.2", "2.11.2\n", "2.12.0"]) assert.ok(caddySupportsPerHostMetrics(line), line);
  for (const line of ["v2.10.2 h1:x", "v2.9.1", "v1.0.4", "v2.11.0-beta.1 h1:x", "2.6.2", "2.11.0-beta.1", "vv2.11.0", "", "caddy: command not found"])
    assert.ok(!caddySupportsPerHostMetrics(line), `refused: "${line}"`);

  const off = make();
  await off.driver.createSite({ id: "site-a", image: "enid/site:1" });
  assert.doesNotMatch(off.sim.caddyfile(), /metrics/, "off by default");
  assert.ok(!off.sim.commands.some((c) => c.argv.includes(SCRIPTS.caddyVersion)), "and Caddy's version is not asked");

  const on = make(simServer(), { caddy: { perHostMetrics: true } });
  await on.driver.createSite({ id: "site-a", image: "enid/site:1" });
  assert.match(on.sim.caddyfile(), /^\tadmin localhost:2019\n\tmetrics \{\n\t\tper_host\n\t\}\n/m);
  assert.doesNotMatch(on.sim.caddyfile(), /observe_catchall_hosts/);

  const old = make(simServer(), { caddy: { perHostMetrics: true } });
  old.sim.setCaddyVersion("v2.10.2 h1:abc");
  await old.driver.createSite({ id: "site-a", image: "enid/site:1" });
  assert.match(old.sim.caddyfile(), /site-a\.sites\.test/, "the site is still served");
  assert.doesNotMatch(old.sim.caddyfile(), /metrics/, "but an older Caddy gets no per-host metrics");
  await old.driver.suspendSite("site-a");
  await old.driver.deleteSite("site-a");
  assert.doesNotMatch(old.sim.caddyfile(), /site-a/, "and nothing else is held up by them");
  ok("per-host metrics are written only when asked for, and only when Caddy reports 2.11 or later; otherwise the file is written without them");
}

done("server-driver.test.ts");
