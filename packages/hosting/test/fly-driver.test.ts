/**
 * The Fly driver on a simulated Fly (sim-fly.ts): the contract every ComputeDriver keeps, then what
 * is particular to Fly and matters most, since a site there runs its owner's own code:
 *   a private network for each site; outgoing ports limited before any machine starts; secrets only
 *   as Fly secrets, and only ENID_TICK_SECRET for the tick; no request ever wakes a suspended site;
 *   nothing on Fly believed about what a site may hold; the token kept out of errors; steps that
 *   failed part way finished by running them again.
 *
 * Run: tsx test/fly-driver.test.ts
 */
import assert from "node:assert/strict";
import { egressPolicy, checkEgressPorts, guestFor } from "../src/fly-app";
import { flyDriver, memorySiteStore, type FlyDriverOptions, type SiteStore } from "../src/index";
import { computeContract } from "./contract";
import { done, memoryBroker, must, ok, refuses } from "./helpers";
import { SimFly } from "./sim-fly";

const digest = (c: string) => `registry.fly.io/t1-images@sha256:${c.repeat(64)}`;
const TOKEN = "FlyV1 fm2_test";
const values = () => ({
  "fly/token": TOKEN,
  "site/tick": "tick-secret-0123456789-0123456789-0123",
  "site/db": "postgres://site:very-secret-password@db.example/site",
});
const secrets = { ENID_TICK_SECRET: "site/tick", ENID_DATABASE_URL: "site/db" };
const site = (id: string) => ({ id, image: digest("a"), settings: { ENID_RESOURCE: `https://${id}.apps.example` }, secrets });

function setup(over: Partial<FlyDriverOptions> = {}, fly = new SimFly()) {
  const store = over.store ?? memorySiteStore();
  const broker = memoryBroker(values());
  const options: FlyDriverOptions = {
    secrets: broker,
    tokenRef: "fly/token",
    store,
    org: "sites",
    appPrefix: "t1",
    platformDomain: "apps.example",
    egressPorts: [5432],
    fetch: fly.fetch,
    sleep: async () => {},
    ...over,
  };
  return { fly, store, broker, options, driver: flyDriver(options) };
}

/* ---------- the contract ---------- */
{
  const { fly, driver } = setup();
  await computeContract(
    {
      driver,
      platformDomain: "apps.example",
      image: digest("a"),
      secrets,
      approved: async () => [...fly.apps.values()].filter((a) => a.leaving === undefined).flatMap((a) => [...a.certificates]),
      label: "fly driver",
      server: false,
    },
    ["riverside", "hilltop"],
  );
}

/* ---------- each site alone ---------- */
{
  const { fly, driver } = setup();
  await driver.createSite(site("one"));
  await driver.createSite(site("two"));
  const [a, b] = [fly.app("t1-one"), fly.app("t1-two")];
  assert.deepEqual([a.network, b.network], ["t1-one", "t1-two"], "a network each, never the shared one");
  assert.equal(a.org, "sites");
  for (const app of [a, b]) {
    const policy = must(app.policies[0]);
    assert.deepEqual(policy, { ...egressPolicy([80, 443, 5432]), id: policy.id });
    assert.equal(app.policies.length, 1);
    assert.equal(app.machines.length, 2);
    assert.ok(
      app.machines.every((m) => m.policed),
      "no machine started before the policy was there",
    );
  }
  ok("each site has its own private network, and its outgoing ports are limited before a machine starts");

  const web = must(fly.machine("t1-one", "web"));
  const tick = must(fly.machine("t1-one", "tick"));
  const shown = JSON.stringify([web, tick]);
  for (const v of Object.values(values())) assert.ok(!shown.includes(v), "a secret is not in a machine's configuration");
  assert.deepEqual(Object.fromEntries(a.secrets), { ENID_TICK_SECRET: values()["site/tick"], ENID_DATABASE_URL: values()["site/db"] });
  assert.deepEqual(tick.config.processes, [
    { cmd: ["tick"], ignore_app_secrets: true, secrets: [{ env_var: "ENID_TICK_SECRET", name: "ENID_TICK_SECRET" }] },
  ]);
  assert.deepEqual(tick.config.env, { ENID_TICK_URL: "https://t1-one.fly.dev/_enid/tick" });
  assert.equal(tick.config.services, undefined, "the tick machine takes no traffic");
  ok("secrets are Fly secrets, never configuration, and the tick machine is given only its own");

  const [service] = web.config.services as { autostart: boolean; autostop: string; ports: { port: number; force_https?: boolean }[] }[];
  assert.equal(must(service).autostart, false);
  assert.equal(must(service).autostop, "off");
  assert.equal(must(service).ports.find((p) => p.port === 80)?.force_https, true);
  assert.deepEqual(web.config.env, { ENID_RESOURCE: "https://one.apps.example", PORT: "3000", ENID_TRUSTED_PROXIES: "2" });
  assert.deepEqual(web.config.guest, { cpu_kind: "shared", cpus: 1, memory_mb: 512 });
  assert.equal(a.ips.filter((i) => i.shared).length, 1);
  assert.equal(a.ips.length, 2);
  ok("the web machine is reached over HTTPS, and no request starts it");
}

/* ---------- a store that gives records back with their keys in another order ---------- */
{
  const kept = memorySiteStore();
  const sorted = (v: unknown): unknown =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, x]) => [k, sorted(x)]),
        )
      : v;
  const { fly, driver } = setup({ store: { ...kept, all: async () => (await kept.all()).map(sorted) } });
  const spec = { ...site("one"), settings: { ZED: "1", ABC: "2" } };
  await driver.createSite(spec);
  const from = fly.requests.length;
  await driver.createSite(spec);
  await driver.resumeSite("one");
  assert.ok(!fly.changes(from).some((c) => c.includes("/machines")), "nothing changed, so nothing restarts");
  ok("a create can be run again whatever order the database keeps its keys in");
}

/* ---------- the way to the database ---------- */
{
  const fly = new SimFly();
  fly.apps.set("t1db", { ...blank("t1db"), network: "default" });
  const { driver } = setup({ databaseApp: "t1db" }, fly);
  await driver.createSite(site("one"));
  await driver.createSite(site("two"));
  await driver.updateSite("one", { image: digest("b") });
  const networks = () => fly.app("t1db").ips.map((i) => i.network);
  assert.deepEqual(networks(), ["t1-one", "t1-two"], "one private address in each site's own network, and no public one");
  await driver.deleteSite("one");
  assert.deepEqual(networks(), ["t1-two"]);
  for (const databaseApp of ["t1-one", "Db", "a/b", ""])
    assert.throws(() => setup({ databaseApp }), /is not a Fly app name|one a site could have/, databaseApp);
  ok("each site reaches the database app by a private address of its own, removed with the site");
}

/* ---------- what Fly says is not believed ---------- */
{
  const { fly, driver } = setup();
  fly.apps.set("t1-taken", { ...blank("t1-taken"), org: "someone-else" });
  await refuses(driver.createSite(site("taken")), "conflict", /not one this driver made/);
  fly.apps.set("t1-shared", { ...blank("t1-shared"), network: "default" });
  await refuses(driver.createSite(site("shared")), "conflict", /not on a network of its own/);
  assert.equal(fly.app("t1-shared").machines.length, 0);
  fly.app("t1-taken").org = "someone-else";
  await refuses(driver.deleteSite("taken"), "conflict", /was not deleted/);
  assert.ok(fly.apps.has("t1-taken"));
  ok("an app in another organization, or on the shared network, is refused and never deleted");

  // A looser policy, and a stray one that opens everything: both put right before anything starts.
  await driver.createSite(site("odd"));
  const app = fly.app("t1-odd");
  must(app.policies[0]).rules = [{ action: "allow", direction: "egress", ports: [{ protocol: "tcp", port: 25 }] }];
  app.policies.push({ id: "stray", name: "open", selector: { all: true }, rules: [] });
  const from = fly.requests.length;
  await driver.createSite(site("odd"));
  assert.equal(
    fly.changes(from).filter((c) => c.endsWith("/stop")).length,
    2,
    "stopped while it is put right: a machine keeps the policy it started with",
  );
  assert.ok(app.machines.every((m) => m.state === "started"));
  assert.equal(app.policies.length, 1);
  assert.deepEqual(must(app.policies[0]).rules, egressPolicy([80, 443, 5432]).rules);
  ok("a changed or added network policy is put right on the next step");
}
{
  // Fly takes the policy but it does not show: nothing may start.
  const fly = new SimFly();
  const { driver } = setup({
    fetch: async (url, init) => {
      if (init.method === "POST" && url.endsWith("/network_policies")) return Response.json({ id: "np1" }, { status: 201 });
      return fly.fetch(url, init);
    },
  });
  await refuses(driver.createSite(site("open")), "server", /its machines were not started/);
  assert.equal(fly.app("t1-open").machines.length, 0);
  ok("with no network policy in place, no machine is started");
}

/* ---------- suspend ---------- */
{
  const { fly, driver } = setup();
  await driver.createSite(site("one"));
  await driver.suspendSite("one");
  const app = fly.app("t1-one");
  assert.ok(app.machines.every((m) => m.state === "stopped"));
  const from = fly.requests.length;
  await driver.updateSite("one", { image: digest("b") });
  await driver.createSite({ ...site("one"), image: digest("b") });
  await driver.addDomain("one", "www.owner.example");
  assert.ok(
    app.machines.every((m) => m.state === "stopped"),
    "an update, a create, or a domain does not start it",
  );
  assert.ok(!fly.changes(from).some((c) => c.includes("/machines")), "its machines are not touched");
  await driver.resumeSite("one");
  assert.ok(
    app.machines.every((m) => m.state === "started" && m.config.image === digest("b")),
    "resumed with what changed",
  );
  ok("a suspended site stays stopped through every other step, and resumes with what changed");

  // One machine that cannot be told to stop does not keep the other up, and is told again.
  const ids = app.machines.map((m) => m.id);
  fly.fault(new RegExp(`POST .*/${ids[0]}/stop$`), { status: 408, times: 1 });
  await driver.suspendSite("one");
  assert.ok(app.machines.every((m) => m.state === "stopped"));
  await driver.resumeSite("one");
  fly.fault(new RegExp(`POST .*/${ids[0]}/stop$`), { status: 408, times: 10 });
  await refuses(driver.suspendSite("one"), "server", /still running on Fly.*408/);
  assert.deepEqual(
    app.machines.map((m) => m.state),
    ["started", "stopped"],
  );
  assert.equal((await driver.status("one")).state, "suspended", "it is recorded before Fly is asked");
  await driver.suspendSite("one");
  assert.ok(app.machines.every((m) => m.state === "stopped"));
  ok("a suspend that failed at Fly is recorded, and finished by running it again");
}
{
  // A machine that keeps running after it was told to stop is said, not hidden.
  const fly = new SimFly();
  const { driver } = setup({
    fetch: async (url, init) => (init.method === "POST" && url.endsWith("/stop") ? Response.json({ ok: true }) : fly.fetch(url, init)),
  });
  await driver.createSite(site("busy"));
  await refuses(driver.suspendSite("busy"), "server", /still running on Fly/);
  ok("a machine that does not stop makes suspend fail");
}

/* ---------- running again ---------- */
{
  const { fly, driver } = setup();
  await driver.createSite(site("one"));
  let from = fly.requests.length;
  await driver.createSite(site("one"));
  await driver.updateSite("one", { image: digest("a") });
  assert.ok(!fly.changes(from).some((c) => /\/machines/.test(c)), "nothing restarts when nothing changed");
  from = fly.requests.length;
  await driver.updateSite("one", { settings: { ENID_RESOURCE: "https://one.apps.example", ENID_X: "1" } });
  const [web, tick] = [must(fly.machine("t1-one", "web")), must(fly.machine("t1-one", "tick"))];
  assert.deepEqual(
    fly.changes(from).filter((c) => /\/machines/.test(c)),
    [`POST /apps/t1-one/machines/${web.id}`],
    "only the machine that changed is updated",
  );
  assert.equal(fly.app("t1-one").machines.length, 2);
  assert.notEqual(tick.id, web.id);
  ok("a step that changes nothing restarts nothing, and a change restarts only what it touches");

  // Root in a machine can write that machine's labels, so nothing written there may decide what is up to date.
  assert.deepEqual(web.config.metadata, { enid_site: "one" }, "what the machine was made from is not kept on the machine");
  web.config.metadata = Object.fromEntries(["enid_site", "enid_config", "enid_made"].map((k) => [k, "forged"]));
  await driver.updateSite("one", { resources: { memoryMb: 256, cpus: 1 } });
  assert.equal((must(fly.machine("t1-one", "web")).config.guest as { memory_mb: number }).memory_mb, 256);
  from = fly.requests.length;
  await driver.updateSite("one", { image: digest("a") });
  assert.ok(!fly.changes(from).some((c) => /\/machines/.test(c)), "and the next step that changes nothing restarts nothing");
  ok("labels a site writes on its own machine are not believed");
}
{
  // The update reached Fly and its answer was lost; the owner then goes back to what they had.
  const { fly, driver } = setup();
  await driver.createSite(site("one"));
  const memory = () => (must(fly.machine("t1-one", "web")).config.guest as { memory_mb: number }).memory_mb;
  const before = memory();
  fly.fault(/POST .*\/machines\/[^/]+$/, { status: 500, lose: true, times: 1 });
  await refuses(driver.updateSite("one", { resources: { memoryMb: 256, cpus: 1 } }), "server");
  assert.equal(memory(), 256);
  await driver.updateSite("one", { resources: { memoryMb: before, cpus: 1 } });
  assert.equal(memory(), before);
  ok("a change whose answer was lost can be taken back");
}
{
  const { fly, broker, driver } = setup();
  await driver.createSite(site("one"));
  const from = fly.requests.length;
  broker.set("site/db", "postgres://site:rotated@db.example/site");
  await driver.updateSite("one", { settings: { ENID_RESOURCE: "https://one.apps.example" } });
  const web = must(fly.machine("t1-one", "web"));
  const sent = must(fly.requests.slice(from).find((r) => r.method === "POST" && r.url.endsWith(`/machines/${web.id}`)));
  assert.equal(sent.body.min_secrets_version, fly.app("t1-one").version, "the machine must start with the new secrets");
  await driver.updateSite("one", { secrets: { ENID_TICK_SECRET: "site/tick" } });
  assert.deepEqual([...fly.app("t1-one").secrets.keys()], ["ENID_TICK_SECRET"], "a secret the site no longer has is taken off Fly");
  ok("a new secret value reaches the machine, and an old secret is removed");
}
for (const step of [/POST \/v1\/apps$/, /POST .*network_policies/, /POST .*secrets/, /POST .*certificates\/acme/, /POST .*\/machines$/]) {
  for (const lose of [false, true]) {
    const { fly, driver } = setup();
    fly.fault(step, { status: 500, lose, times: 1 });
    await refuses(driver.createSite(site("one")), "server");
    await driver.createSite(site("one"));
    const app = fly.app("t1-one");
    assert.equal(app.machines.length, 2, `${step} ${lose ? "lost" : "failed"}`);
    assert.equal(app.policies.length, 1);
    assert.equal(app.ips.length, 2);
    assert.equal((await driver.status("one")).state, "running");
  }
}
ok("a create that failed at any step, or whose answer was lost, is finished by running it again");

/* ---------- hostnames ---------- */
{
  const { driver, fly } = setup({ reservedDomains: ["platform.example"] });
  await driver.createSite(site("one"));
  await driver.createSite(site("two"));
  const [x, y] = await Promise.allSettled([driver.addDomain("one", "www.owner.example"), driver.addDomain("two", "www.owner.example")]);
  assert.deepEqual([x.status, y.status].sort(), ["fulfilled", "rejected"], "two sites asking at once: one holds it");
  await refuses(driver.addDomain("one", "login.platform.example"), "invalid_input");
  await refuses(driver.addDomain("one", "t1-two.fly.dev"), "invalid_input");
  await refuses(driver.addDomain("one", "t1-two.flycast"), "invalid_input");
  const holder = x.status === "fulfilled" ? "one" : "two";
  let s = await driver.domainStatus(holder, "www.owner.example");
  assert.equal(s.certificate, false);
  assert.deepEqual(s.records, [
    { type: "A", name: "www.owner.example", value: "66.241.125.10" },
    { type: "AAAA", name: "www.owner.example", value: "2a09:8280:1::1" },
    { type: "TXT", name: "_fly-ownership.www.owner.example", value: "app-abc123" },
  ]);
  assert.equal(s.dns, "missing");
  fly.pointed.add("www.owner.example");
  s = await driver.domainStatus(holder, "www.owner.example");
  assert.deepEqual([s.dns, s.certificate], ["points_here", true]);
  // The certificate goes first: if that fails, no other site may take the name yet.
  fly.fault(/DELETE .*certificates/, { status: 400 });
  await refuses(driver.removeDomain(holder, "www.owner.example"), "server");
  await refuses(driver.addDomain(holder === "one" ? "two" : "one", "www.owner.example"), "conflict");
  ok("a hostname is held by one site at a time, and its owner is told which DNS records to set");
}

/* ---------- status and logs ---------- */
{
  const { fly, driver } = setup();
  await driver.createSite(site("one"));
  fly.site = () => 503;
  assert.equal((await driver.status("one")).answered, 503);
  must(fly.machine("t1-one", "web")).state = "stopped";
  const down = await driver.status("one");
  assert.deepEqual([down.state, down.web.state, down.answered], ["failing", "exited", null]);
  must(fly.machine("t1-one", "web")).state = "a-state-of-tomorrow";
  assert.equal((await driver.status("one")).state, "failing", "a state this driver does not know is not called running");
  must(fly.machine("t1-one", "web")).state = "started";

  const web = must(fly.machine("t1-one", "web"));
  fly.logs.set(web.id, ["one", `connecting to ${values()["site/db"]}`, "three"]);
  const lines = await driver.logs("one", { lines: 2 });
  assert.equal(lines.length, 2);
  assert.ok(!lines.join().includes("very-secret-password"));
  assert.ok(lines[1]?.endsWith("three"));
  assert.ok(must(fly.requests.at(-1)).url.startsWith("https://api.fly.io/api/v1/apps/t1-one/logs?instance="));
  await driver.stopAgents("one");
  await refuses(driver.logs("one", { container: "tick" }), "not_found", /does not exist/);
  ok("status and logs: what is down is said, and secret values are taken out of log lines");
}

/* ---------- the token, and Fly's answers ---------- */
{
  const { fly, driver } = setup();
  fly.fault(/GET .*\/apps\/t1-one$/, { status: 403, body: JSON.stringify({ error: `bad token ${TOKEN}\n\u001b[31mfm2_test` }) });
  const e = await refuses(driver.createSite(site("one")), "server", /fly\/token/);
  assert.ok(!e.message.includes("fm2_test"), e.message);
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u001f]/.test(e.message));
  fly.fault(/POST .*secrets/, { status: 400, body: JSON.stringify({ error: `bad value ${values()["site/db"]}` }) });
  const f = await refuses(driver.createSite(site("one")), "server");
  assert.ok(!f.message.includes("very-secret-password") && !f.message.includes("bad value"));
  assert.ok(fly.requests.every((r) => /^https:\/\/(api\.machines\.dev|api\.fly\.io)\//.test(r.url)));
  ok("no error repeats the token or a secret");

  fly.fault(/GET .*\/apps\/t1-one$/, { status: 429, times: 3 });
  await driver.createSite(site("one"));
  fly.fault(/GET .*\/machines$/, { status: 200, body: "<html>" });
  await refuses(driver.status("one"), "server", /not JSON/);
  fly.fault(/GET .*\/machines$/, { status: 200, body: '[{"id":"../../x"}]' });
  await refuses(driver.status("one"), "server", /shape/);
  ok("Fly's limits are waited out, and an answer that makes no sense is an error");
}
{
  const redirects: (string | undefined)[] = [];
  const fly = new SimFly();
  const { driver } = setup({ fetch: (url, init) => (redirects.push(init.redirect), fly.fetch(url, init)) });
  await driver.createSite(site("one"));
  assert.ok(redirects.length > 0 && redirects.every((r) => r === "error"), "the token never follows a redirect");
  const empty = setup({ secrets: memoryBroker({ ...values(), "fly/token": "\n" }) });
  await refuses(empty.driver.createSite(site("one")), "invalid_input", /fly tokens create org/);
  ok("the token goes to Fly's API only, and an empty one is refused with what to store");
}

/* ---------- what is refused ---------- */
{
  const { driver, store, fly } = setup();
  await refuses(driver.createSite({ ...site("one"), image: "registry.fly.io/x:latest" }), "invalid_input", /pinned by digest/);
  await refuses(driver.createSite({ ...site("one"), extra: 1 } as never), "invalid_input");
  await refuses(driver.createSite({ ...site("one"), id: "../x" }), "invalid_input");
  await refuses(driver.deleteSite("../../apps"), "invalid_input");
  await refuses(driver.createSite({ ...site("one"), resources: { memoryMb: 32768, cpus: 1, pids: 100 } }), "invalid_input");
  assert.equal((await store.all()).length, 0);
  assert.equal(fly.requests.length, 0, "refused before Fly is asked anything");
  await refuses(() => setup({ appPrefix: "a-b" }).driver, "invalid_input");
  await refuses(() => setup({ org: "a/b" }).driver, "invalid_input");
  for (const p of [25, 465, 587, 2525, 0, 70000]) await refuses(() => setup({ egressPorts: [p] }).driver, "invalid_input", /outgoing port/);
  assert.deepEqual(checkEgressPorts([5432, 443]), [80, 443, 5432]);
  const bad: SiteStore = { all: async () => [{ id: "one", hostnames: "all" }], put: async () => {}, remove: async () => {} };
  await refuses(setup({ store: bad }).driver.status("one"), "invalid_input", /store/);
  assert.deepEqual(guestFor({ memoryMb: 300, cpus: 0.5 }), { cpu_kind: "shared", cpus: 1, memory_mb: 512 });
  assert.deepEqual(guestFor({ memoryMb: 512, cpus: 3 }), { cpu_kind: "shared", cpus: 4, memory_mb: 1024 });
  assert.deepEqual(guestFor({ memoryMb: 3000, cpus: 1 }), { cpu_kind: "shared", cpus: 2, memory_mb: 3072 });
  ok("bad input is refused before anything is asked of Fly; mail ports are never opened");
}

/* ---------- delete ---------- */
{
  const { fly, driver, store } = setup();
  await driver.createSite(site("one"));
  fly.fault(/DELETE .*\/apps\/t1-one$/, { status: 400 });
  await refuses(driver.deleteSite("one"), "server");
  assert.equal((await store.all()).length, 1, "still recorded, so it can be deleted again");
  await driver.deleteSite("one");
  assert.ok(!fly.apps.has("t1-one"));
  assert.equal((await store.all()).length, 0);
  ok("a site is forgotten only once its app is gone from Fly");
}

function blank(name: string) {
  return {
    name,
    org: "sites",
    network: name,
    machines: [],
    secrets: new Map<string, string>(),
    version: 0,
    ips: [],
    certificates: new Set<string>(),
    policies: [],
  };
}

done("fly-driver");
