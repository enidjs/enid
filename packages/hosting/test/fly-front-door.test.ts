/**
 * The Fly driver behind the platform's own front door (security-critical), on a simulated Fly:
 *   an app has no public address, so nobody can go around the front door; nothing a visitor or an
 *   owner is given names the provider; a new version gets visitors only once it answers, and one
 *   that does not leaves the live one untouched; going back is a start, not a build; a suspended app
 *   stays stopped, whatever else fails.
 *
 * Run: tsx test/fly-front-door.test.ts
 */
import assert from "node:assert/strict";
import { appLines } from "../src/fly-driver";
import {
  flyDriver,
  HostingError,
  memorySiteStore,
  serverDriver,
  type AppRoute,
  type FlyDriverOptions,
  type FrontDoor,
  type Upstream,
} from "../src/index";
import { computeContract } from "./contract";
import { done, memoryBroker, must, ok, refuses } from "./helpers";
import { SimFly, type SimMachine } from "./sim-fly";
import { simServer } from "./sim-server";

const digest = (c: string) => `registry.fly.io/t1-images@sha256:${c.repeat(64)}`;
const values = () => ({
  "fly/token": "FlyV1 fm2_test",
  "site/tick": "tick-secret-0123456789-0123456789-0123",
  "site/db": "postgres://site:very-secret-password@db.example/site",
});
const secrets = { ENID_TICK_SECRET: "site/tick", ENID_DATABASE_URL: "site/db" };
const site = (id: string, image = digest("a")) => ({ id, image, settings: { ENID_RESOURCE: `https://${id}.apps.example` }, secrets });

/** A front door in memory: it reaches a machine only as the real one does, by the app's private address and a port. */
function memoryDoor(fly: SimFly) {
  const routes = new Map<string, AppRoute>();
  const log: string[] = [];
  /** What each image answers. Default 200; null: nothing. */
  const answers = new Map<string, number | null>();
  let broken: Error | undefined;
  const at = (u: Upstream): SimMachine | undefined => {
    const app = [...fly.apps.values()].find((a) => a.ips.some((i) => i.ip === u.address));
    return app?.machines.find(
      (m) =>
        m.state === "started" &&
        (m.config.services as { ports: { port: number }[] }[] | undefined)?.some((s) => s.ports.some((p) => p.port === u.port)),
    );
  };
  const door: FrontDoor = {
    async route(r) {
      if (broken) throw broken;
      const other = [...routes.values()].find((x) => x.id !== r.id && x.hostnames.some((h) => r.hostnames.includes(h)));
      if (other || r.hostnames.includes("www.a-site.example")) throw new HostingError("conflict", "That hostname is another site's.");
      routes.set(r.id, structuredClone(r));
      log.push(`${r.id} ${r.suspended ? "paused" : (r.upstream?.port ?? "not live")}`);
    },
    async unroute(id) {
      routes.delete(id);
    },
    async probe(u) {
      const m = at(u);
      return m ? (answers.has(m.config.image as string) ? (answers.get(m.config.image as string) ?? null) : 200) : null;
    },
    domainStatus: async (id, hostname) => ({ hostname, site: id, approved: true, dns: "points_here", certificate: true }),
  };
  /** The image a visitor of this app gets, or what they are told instead. */
  const visit = (id: string) => {
    const r = routes.get(id);
    if (!r) return "nothing";
    if (r.suspended) return "paused";
    return r.upstream ? ((at(r.upstream)?.config.image as string | undefined) ?? "not answering") : "not live";
  };
  return { door, routes, log, answers, visit, breakWith: (e?: Error) => void (broken = e) };
}

function setup(over: Partial<FlyDriverOptions> = {}, fly = new SimFly()) {
  const front = memoryDoor(fly);
  const broker = memoryBroker(values());
  const store = over.store ?? memorySiteStore();
  const driver = flyDriver({
    secrets: broker,
    tokenRef: "fly/token",
    store,
    org: "sites",
    appPrefix: "t1",
    platformDomain: "apps.example",
    egressPorts: [5432],
    fetch: fly.fetch,
    sleep: async () => {},
    frontDoor: front.door,
    ...over,
  });
  return { fly, broker, store, driver, ...front };
}

/* ---------- the contract every compute driver keeps ---------- */
{
  const { driver, routes } = setup();
  await computeContract(
    {
      driver,
      platformDomain: "apps.example",
      image: digest("a"),
      secrets,
      approved: async () => [...routes.values()].flatMap((r) => r.hostnames),
      label: "fly driver behind a front door",
      server: false,
    },
    ["riverside", "hilltop"],
  );
}

/* ---------- no way around the front door ---------- */
{
  const { fly, driver, routes, visit } = setup();
  await driver.createSite(site("one"));
  const app = fly.app("t1-one");
  assert.equal(app.ips.length, 1);
  assert.match(must(app.ips[0]).ip, /^fdaa:/);
  assert.equal(must(app.ips[0]).network, "", "on the organization's own network, which only the front door has joined");
  assert.equal(app.certificates.size, 0);
  const web = must(fly.machine("t1-one", "web"));
  const [service] = web.config.services as { autostart: boolean; ports: unknown[] }[];
  assert.deepEqual(must(service).ports, [{ port: 8001, handlers: ["http"] }]);
  assert.equal(must(service).autostart, false);
  assert.equal((web.config.env as Record<string, string>).ENID_TRUSTED_PROXIES, "3", "the visitor's address is third from the right");
  assert.deepEqual(must(fly.machine("t1-one", "tick")).config.env, { ENID_TICK_URL: "https://one.apps.example/_enid/tick" });
  assert.deepEqual(routes.get("one"), {
    id: "one",
    hostnames: ["one.apps.example"],
    upstream: { address: must(app.ips[0]).ip, port: 8001 },
    suspended: false,
  });
  assert.equal(visit("one"), digest("a"));
  assert.doesNotMatch(JSON.stringify([...routes.values()]), /fly/i);
  ok("an app has a private address only, and visitors reach it through the front door");

  // Addresses it was given some other way go, and its private one is not made twice.
  app.ips.push({ ip: "66.241.125.10", shared: true }, { ip: "2a09:8280:1::9" });
  await driver.updateSite("one", { settings: { ENID_RESOURCE: "https://one.apps.example", ENID_X: "1" } });
  assert.deepEqual(
    app.ips.map((i) => i.ip.slice(0, 5)),
    ["fdaa:"],
  );
  ok("a public address is taken away");
}

/* ---------- a new version ---------- */
{
  const { fly, driver, answers, visit, log } = setup();
  await driver.createSite(site("one"));
  const first = must(fly.machine("t1-one", "web"));
  const from = fly.requests.length;
  await driver.updateSite("one", { image: digest("b") });
  const second = must(fly.machine("t1-one", "web-b"));
  assert.equal(visit("one"), digest("b"));
  assert.deepEqual([first.state, second.state], ["stopped", "started"], "the version before is kept, stopped");
  assert.equal(first.config.image, digest("a"), "and was never changed");
  assert.equal((await driver.status("one")).image, digest("b"));
  assert.equal(must(fly.machine("t1-one", "tick")).config.image, digest("b"));
  const steps = fly.changes(from).filter((c) => c.includes("/machines"));
  assert.ok(
    steps.findIndex((c) => c.endsWith("/machines")) < steps.findIndex((c) => c.endsWith(`/${first.id}/stop`)),
    "the old one stops last",
  );
  ok("a new version starts beside the live one, and gets visitors once it answers");

  for (const [bad, answer, why] of [
    ["c", 500, /not put live: it answers with an error \(500\).*still live/],
    ["d", null, /not put live: it did not answer in time.*still live/],
  ] as const) {
    answers.set(digest(bad), answer);
    const routed = log.length;
    const e = await refuses(
      driver.updateSite("one", { image: digest(bad), settings: { ENID_RESOURCE: "https://one.apps.example", BAD: "1" } }),
      "unhealthy",
      why,
    );
    assert.doesNotMatch(e.message, /fly/i);
    assert.equal(visit("one"), digest("b"), "visitors still get the version before");
    assert.equal(second.state, "started");
    assert.equal(must(fly.machine("t1-one", "web")).state, "stopped", "the version that failed is not left running");
    assert.equal(log.length, routed, "the front door was not touched");
    assert.equal((await driver.status("one")).image, digest("b"));
    assert.equal((await driver.status("one")).state, "running");
  }
  const before = fly.requests.length;
  await driver.resumeSite("one");
  assert.ok(!fly.changes(before).some((c) => c.includes("/machines")), "the record went back to what is live, so nothing is left to do");
  ok("a version that does not answer is stopped, and the live one was never touched");

  // Back to the version before: it is still there, so it only has to start.
  await driver.updateSite("one", { image: digest("e") });
  const undo = fly.requests.length;
  await driver.updateSite("one", { image: digest("b"), settings: { ENID_RESOURCE: "https://one.apps.example" } });
  assert.equal(visit("one"), digest("b"));
  assert.deepEqual(
    fly.changes(undo).filter((c) => /\/machines\/m\d+\/start$|\/machines$/.test(c)).length,
    1,
    "one start, and no machine made",
  );
  ok("going back to the version before is a start");
}
{
  const { fly, driver, answers } = setup();
  await driver.createSite(site("one"));
  answers.set(digest("b"), null);
  fly.crashing.add(digest("b"));
  fly.logs.set("*", ["hello", `cannot reach ${values()["site/db"]}`]);
  const e = await refuses(driver.updateSite("one", { image: digest("b") }), "unhealthy", /keeps stopping right after it starts/);
  assert.equal(e.lines.length, 2);
  assert.ok(must(e.lines[0]).endsWith("hello"));
  assert.ok(!e.lines.join().includes("very-secret-password"), "what it printed is given, without its secrets");
  ok("a version that keeps crashing is refused early, with what it printed");
}
{
  // The first version of a new app: visitors are told it is not live yet, never shown an error.
  const { driver, answers, visit, log } = setup();
  answers.set(digest("a"), null);
  await refuses(driver.createSite(site("one")), "unhealthy", /not put live/);
  assert.equal(visit("one"), "not live");
  assert.deepEqual(log, ["one not live"]);
  assert.equal((await driver.status("one")).state, "failing");
  await driver.updateSite("one", { image: digest("b") });
  assert.equal(visit("one"), digest("b"));
  assert.equal((await driver.status("one")).state, "running");
  ok("a first version that does not answer leaves the app not live, and the next one puts it live");
}
for (const step of [/POST .*\/machines$/, /POST .*\/machines\/m\d+\/stop$/, /GET .*\/machines$/, /POST .*secrets/]) {
  for (const lose of [false, true]) {
    const { fly, driver, visit } = setup();
    await driver.createSite(site("one"));
    fly.fault(step, { status: 400, lose, times: 1 });
    await driver.updateSite("one", { image: digest("b") }).catch(() => undefined);
    assert.ok([digest("a"), digest("b")].includes(visit("one")), "visitors always get one version or the other");
    await driver.updateSite("one", { image: digest("b") });
    assert.equal(visit("one"), digest("b"), `${step} ${lose}`);
    assert.equal(fly.app("t1-one").machines.filter((m) => m.name !== "tick" && m.state === "started").length, 1);
    assert.equal(fly.app("t1-one").machines.length, 3);
  }
}
ok("a switch cut off at any step leaves one version live, and running it again finishes it");
{
  const { driver, visit, breakWith } = setup();
  await driver.createSite(site("one"));
  breakWith(new HostingError("server", "the front door did not answer"));
  await refuses(driver.updateSite("one", { image: digest("b") }), "server");
  assert.equal(visit("one"), digest("a"));
  assert.equal((await driver.status("one")).image, digest("a"), "the status says what visitors get, not what was asked for");
  breakWith();
  await driver.updateSite("one", { image: digest("b") });
  assert.equal(visit("one"), digest("b"));
  ok("a front door that cannot be told leaves the version before live");
}

/* ---------- paused ---------- */
{
  const { fly, driver, visit, breakWith, answers } = setup();
  await driver.createSite(site("one"));
  await driver.suspendSite("one");
  const all = () => fly.app("t1-one").machines.map((m) => m.state);
  assert.equal(visit("one"), "paused");
  assert.ok(all().every((s) => s === "stopped"));
  await driver.updateSite("one", { image: digest("b") });
  assert.ok(
    all().every((s) => s === "stopped"),
    "a new version waits until it is resumed",
  );
  assert.equal(visit("one"), "paused");
  await driver.resumeSite("one");
  assert.equal(visit("one"), digest("b"));

  await driver.suspendSite("one");
  answers.set(digest("c"), null);
  await driver.updateSite("one", { image: digest("c") });
  await refuses(driver.resumeSite("one"), "unhealthy", /still live/);
  assert.equal(visit("one"), digest("b"), "resumed with a version that does not answer: the one before comes back");

  breakWith(new HostingError("server", "the front door did not answer"));
  await refuses(driver.suspendSite("one"), "server", /front door/);
  assert.ok(
    all().every((s) => s === "stopped"),
    "stopped all the same",
  );
  breakWith();
  ok("a paused app says so and runs nothing, even when the front door cannot be told");
}

/* ---------- failures on the platform's side, and a live version that hangs ---------- */
{
  const { fly, driver, visit } = setup();
  await driver.createSite(site("one"));
  fly.fault(/POST .*\/machines$/, { status: 500, times: 20 });
  await driver.updateSite("one", { image: digest("b") }).then(
    () => assert.fail("it should fail"),
    () => undefined,
  );
  fly.faults.length = 0;
  await driver.addDomain("one", "www.owner.example");
  await driver.resumeSite("one");
  assert.equal(visit("one"), digest("a"), "a version that failed is not put live later by something else");
  ok("a version that failed on the platform's side is not left in the record");

  await driver.suspendSite("one");
  fly.fault(/POST .*\/machines\/m\d+\/start$/, { status: 500, times: 20 });
  await driver.resumeSite("one").catch(() => undefined);
  assert.notEqual(visit("one"), "paused");
  fly.faults.length = 0;
  await driver.resumeSite("one");
  assert.equal(visit("one"), digest("a"));
  ok("an app whose resume failed is not left saying it is paused");
}
{
  const { fly, driver, visit, answers } = setup();
  await driver.createSite(site("one"));
  answers.set(digest("a"), null);
  const from = fly.requests.length;
  await refuses(driver.resumeSite("one"), "unhealthy", /was started, but/);
  assert.deepEqual(
    fly.changes(from).flatMap((c) => /\/(start|stop)$/.exec(c)?.[1] ?? []),
    ["stop", "start"],
  );
  answers.set(digest("a"), 200);
  const again = fly.requests.length;
  await driver.resumeSite("one");
  assert.ok(!fly.changes(again).some((c) => /\/(start|stop)$/.test(c)), "one that answers is left alone");
  assert.equal(visit("one"), digest("a"));
  ok("a live version that runs and does not answer is started again");
}

/* ---------- hostnames, and deleting ---------- */
{
  const { fly, driver, routes, visit } = setup();
  await driver.createSite(site("one"));
  const d = await driver.addDomain("one", "www.owner.example");
  assert.deepEqual([d.dns, d.certificate], ["points_here", true]);
  assert.equal(d.records, undefined, "no record of the provider's is asked of an owner");
  assert.deepEqual(must(routes.get("one")).hostnames, ["one.apps.example", "www.owner.example"]);
  await refuses(driver.addDomain("one", "www.a-site.example"), "conflict");
  assert.deepEqual((await driver.status("one")).hostnames, ["one.apps.example", "www.owner.example"], "a refused hostname is not held");
  await driver.removeDomain("one", "www.owner.example");
  assert.deepEqual(must(routes.get("one")).hostnames, ["one.apps.example"]);
  assert.ok(!fly.requests.some((r) => r.url.includes("/certificates")));
  await driver.deleteSite("one");
  assert.equal(visit("one"), "nothing");
  assert.ok(!fly.apps.has("t1-one"));
  ok("hostnames and certificates are the front door's, never the provider's");
}

/* ---------- what an owner reads in the logs ---------- */
{
  const line = (message: string, provider = "app") => ({ timestamp: "2026-12-28T23:59:26Z", message, meta: { event: { provider } } });
  const G = "\u001b[32m INFO\u001b[0m ";
  const seen = appLines([
    line("Pulling container image docker-hub-mirror.fly.io/library/node@sha256:8e12", "runner"),
    line("Configuring firecracker", "runner"),
    line("2026-12-28T23:59:17.718006789 [01MAZHG5HFV003SBE3XDWCNSDT:main] Running Firecracker v1.17.0"),
    line('2026-12-28T23:59:17.718277403 [01MAZHG5HFV003SBE3XDWCNSDT:main] Listening on API socket ("/fc.sock").'),
    line(`${G}Starting init (commit: e0785f4b)...`),
    line("\u001b[33m WARN\u001b[0m could not enable checksum offload 0x15 on eth0"),
    line(`${G}Preparing to run: \`/entrypoint.sh start\` as root`),
    line(`${G}[fly api proxy] listening at /.fly/api`),
    line("2026/12/28 23:59:18 INFO SSH listening listen_address=[fdaa:162:b234:a7b:895:18f4:b65c:2]:22"),
    line("Health check 'up' on port 3000 has failed.", "health"),
    line("starting up"),
    line("Error: DATABASE_URL is missing"),
    line(`${G}Main child exited normally with code: 1`),
    line(`${G}Starting clean up.`),
    line("[    3.466016] reboot: Restarting system"),
  ]);
  assert.deepEqual(
    seen.map((l) => l.replace("2026-12-28T23:59:26Z ", "")),
    ["starting up", "Error: DATABASE_URL is missing", "The app stopped (exit code 1)."],
  );
  ok("the logs are the app's own lines: nothing the provider's machine prints around them");
}

/* ---------- the real front door: a server's Caddy ---------- */
{
  const fly = new SimFly();
  const server = simServer();
  const at: Upstream[] = [];
  const front = serverDriver({
    remote: server.remote,
    secrets: memoryBroker(values()),
    platformDomain: "sites.test",
    appsDomain: "apps.example",
    publicAddresses: ["203.0.113.4"],
    allowImageTags: true,
  });
  await front.createSite({ id: "a-site", image: "ghcr.io/x/site:1", settings: {}, secrets });
  const door: FrontDoor = { ...front.frontDoor, probe: (u, path) => (at.push(u), front.frontDoor.probe(u, path)) };
  const { driver } = setup({ frontDoor: door }, fly);
  await driver.createSite(site("one"));
  const address = must(fly.app("t1-one").ips[0]).ip;
  assert.ok(server.caddyfile().includes(`\treverse_proxy http://[${address}]:8001 {`));
  assert.ok(server.caddyfile().includes("one.apps.example yes"), "its certificate may be asked for");
  assert.doesNotMatch(server.caddyfile().replaceAll("-Fly-*", ""), /fly/i);
  assert.deepEqual(at[0], { address, port: 8001 });

  // A change to a site writes the same file, apps included.
  await front.updateSite("a-site", { settings: { ENID_X: "1" } });
  await front.addDomain("a-site", "www.site-owner.example");
  assert.ok(server.caddyfile().includes(`http://[${address}]:8001`), "a site's change keeps the apps' routes");
  await refuses(driver.addDomain("one", "www.site-owner.example"), "conflict");
  await refuses(front.addDomain("a-site", "one.apps.example"), "invalid_input");
  await refuses(front.addDomain("a-site", "two.apps.example"), "invalid_input");
  await driver.addDomain("one", "www.app-owner.example");
  await refuses(front.addDomain("a-site", "www.app-owner.example"), "conflict");
  await refuses(
    front.frontDoor.route({ id: "a-site", hostnames: ["a-site.apps.example"], upstream: null, suspended: false }),
    "conflict",
    /is a site/,
  );
  await driver.updateSite("one", { image: digest("b") });
  assert.ok(server.caddyfile().includes(`http://[${address}]:8002`));

  // Curl's 000 is no answer at all.
  server.answerAppsWith((url) => (url.includes(":8001/") ? "000" : "200"));
  await refuses(driver.updateSite("one", { image: digest("d") }), "unhealthy", /did not answer/);
  server.answerAppsWith(() => "200");

  // Caddy refuses the file: the route it had is the route it keeps.
  server.failCaddyWith("adapting config: no");
  await refuses(driver.updateSite("one", { image: digest("c") }), "server");
  server.failCaddyWith(undefined);
  await front.updateSite("a-site", { settings: { ENID_X: "2" } });
  assert.ok(server.caddyfile().includes(`http://[${address}]:8002`), "a refused route is not written by the next change to a site");

  await driver.suspendSite("one");
  assert.match(server.caddyfile(), /# App one \(suspended\)[\s\S]*?respond "This site is paused\." 503/);
  assert.ok(!server.caddyfile().includes(address));
  await driver.deleteSite("one");
  assert.doesNotMatch(server.caddyfile(), /one\.apps\.example/);
  assert.ok(![...server.files.keys()].some((f) => f.endsWith("/apps/one.json")));
  ok("on a real server's Caddy: sites and apps share one file, and neither can take the other's hostnames");

  const none = serverDriver({ remote: server.remote, secrets: memoryBroker(values()), platformDomain: "sites.test" });
  await refuses(none.frontDoor.route({ id: "one", hostnames: ["one.apps.example"], upstream: null, suspended: false }), "unsupported");
  for (const appsDomain of ["sites.test", "apps.sites.test", "not a domain"])
    await refuses(
      () => serverDriver({ remote: server.remote, secrets: memoryBroker(values()), platformDomain: "sites.test", appsDomain }),
      "invalid_input",
    );
  for (const address of ["10.0.0.1", "fdab::1", "fdaa:1::1]:80 {\n}", "2a09:8280:1::1"])
    await refuses(
      front.frontDoor.route({ id: "one", hostnames: ["one.apps.example"], upstream: { address, port: 80 }, suspended: false }),
      "invalid_input",
    );
  await refuses(front.frontDoor.probe({ address: "fdaa:1::1", port: 80 }, "/$(id)"), "invalid_input");
  ok("the front door goes only to private addresses, and the apps' domain is never the platform's");
}

done("fly-front-door");
