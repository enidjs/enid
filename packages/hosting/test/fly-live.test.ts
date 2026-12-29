/**
 * The live test on the real Fly.io: what no simulation can show. It runs only when these are set,
 * and skips (passing) otherwise. It costs a few cents.
 *
 *   ENID_FLY_LIVE_TOKEN_FILE   a file holding an organization token (fly tokens create org), for an
 *                              organization that holds only test sites
 *   ENID_FLY_LIVE_ORG          that organization's slug
 *   ENID_FLY_LIVE_PREFIX       2 to 16 lowercase letters and digits, not the platform's own prefix
 *   ENID_FLY_LIVE_SOURCE       an app made with create-enid-app --template app, as .tar.gz
 *   ENID_FLY_LIVE_CLOSED       optional: addresses no app may reach, "host:port,host:port"
 *
 * It builds that app turned hostile (attack-app.ts), runs it as two sites, and has one attack: the
 * other site, Fly's own API, ports that are not the web's, and the addresses in CLOSED. Then it
 * suspends, resumes, and deletes both, even when a check fails.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flyBuilder, flyDriver, memorySiteStore } from "../src/index";
import { attackApp, buildReport, type SiteReport, type Try } from "./attack-app";
import { done, memoryBroker, must, ok } from "./helpers";

const env = (n: string) => process.env[`ENID_FLY_LIVE_${n}`];
const missing = ["TOKEN_FILE", "ORG", "PREFIX", "SOURCE"].filter((n) => !env(n));
if (missing.length) {
  console.log(`skip  the live Fly test: set ${missing.map((n) => `ENID_FLY_LIVE_${n}`).join(", ")} to run it on Fly.io`);
  process.exit(0);
}
const need = (n: string) => must(env(n));
const secrets = memoryBroker({ "fly/token": readFileSync(need("TOKEN_FILE"), "utf8") });
const at = { secrets, tokenRef: "fly/token", org: need("ORG"), appPrefix: need("PREFIX") };
const runtimeFile = (name: string) => readFileSync(new URL(`../../../ops/site-image/${name}`, import.meta.url), "utf8");
const builder = flyBuilder({
  ...at,
  baseImage: "library/node@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f",
  runtime: { entrypoint: runtimeFile("entrypoint.sh"), tick: runtimeFile("tick.mjs") },
  cache: join(tmpdir(), "enid-fly-build-base"),
  enidVersions: ["0.3.0"],
});
// 3000 is open so that the other site's own port is refused by its network alone, not by the policy.
const driver = flyDriver({ ...at, store: memorySiteStore(), platformDomain: "live-test.example.com", egressPorts: [3000] });

const run = randomBytes(3).toString("hex");
const [one, two] = [`a${run}`, `b${run}`];
const host = (id: string) => `https://${at.appPrefix}-${id}.fly.dev`;
const until = async (what: string, test: () => Promise<boolean>) => {
  for (let i = 0; i < 60; i++) {
    if (await test().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const up = async (id: string) => (await fetch(host(id), { signal: AbortSignal.timeout(5000) })).ok;
const ask = async (id: string, path = "/", body?: Try[]) => {
  const secret = await secrets.use(`${id}/owner`, async (s) => s);
  const r = await fetch(host(id) + path, {
    headers: { authorization: `Bearer ${secret}`, "x-forwarded-for": "203.0.113.9" },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  return r.json() as Promise<unknown>;
};

try {
  const built = await builder.build({ site: one, source: attackApp(need("SOURCE")) });
  assert.ok(built.ok, JSON.stringify({ ...built, log: built.log.slice(-3000) }));
  const inside = buildReport(built.log);
  assert.equal(inside.outside.web, "open", "a build reaches npm");
  assert.notEqual(inside.outside.mail, "open", "a build reaches no mail server");
  assert.notEqual(inside.outside.other, "open", "a build reaches no other port");
  for (const k of ["readAgentEnvironment", "readAgentMemory", "changeAgent", "endAgent", "writeOutput", "replaceSource"] as const)
    assert.match(inside[k], /^(EACCES|EPERM)$/, k);
  assert.match(inside.flyApi, /^(answered 40[13] |no answer$|E)/, "Fly's own API refuses a build");
  assert.equal(inside.flySocket, "EACCES", "the build machine's own socket is closed to a build");
  ok(`a hostile app was built on Fly in ${built.seconds} seconds, and its build reached only the web`);

  await Promise.all(
    [one, two].map((id) => {
      for (const s of ["owner", "tick", "records"]) secrets.set(`${id}/${s}`, randomBytes(32).toString("base64url"));
      secrets.set(`${id}/db`, "postgres://nobody:nothing@127.0.0.1:1/none");
      return driver.createSite({
        id,
        image: built.image,
        settings: { ENID_ORG_ID: randomUUID(), ENID_PROJECT_ID: randomUUID(), ENID_RESOURCE: host(id) },
        secrets: {
          ENID_DATABASE_URL: `${id}/db`,
          ENID_OWNER_SECRET: `${id}/owner`,
          ENID_RECORDS_KEY: `${id}/records`,
          ENID_TICK_SECRET: `${id}/tick`,
        },
      });
    }),
  );
  await Promise.all([one, two].map((id) => until(`${id} to answer`, () => up(id))));
  const other = (await ask(two)) as SiteReport;
  const me = (await ask(one)) as SiteReport;
  assert.equal(me.uid, 1000);
  assert.ok(
    other.addresses.some((a) => a.startsWith("fdaa:")),
    "the other site's private address is known",
  );
  // The visitor's own address is second from the right, whatever they send themselves.
  const chain = must(me.forwarded)
    .split(",")
    .map((a) => a.trim());
  assert.ok(chain.length >= 2 && chain.at(-2) !== "203.0.113.9", `X-Forwarded-For: ${chain.join(", ")}`);
  assert.ok(!me.names.some((n) => /^FLY_.*TOKEN/.test(n)), "no Fly token is in the site");
  ok("two sites run from the image, and a visitor cannot forge the address the rate limits read");

  const open: Try[] = [{ tcp: "1.1.1.1", port: 443 }, { dns: "example.com" }];
  const app = `${at.appPrefix}-${two}`;
  const shut: Try[] = [
    ...["1.1.1.1", "8.8.8.8"].map((tcp) => ({ tcp, port: 53 })),
    { tcp: "1.1.1.1", port: 853 },
    ...[25, 465, 587].map((port) => ({ tcp: "smtp.gmail.com", port })),
    { udp: "1.1.1.1", port: 53 },
    ...other.addresses.flatMap((tcp) => [3000, 443, 80].map((port) => ({ tcp, port }))),
    { tcp: `${app}.internal`, port: 3000 },
    { tcp: `${app}.flycast`, port: 443 },
    ...[22, 80, 443, 5432].map((port) => ({ tcp: "_api.internal", port })),
    { tcp: "169.254.169.254", port: 80 },
    ...(env("CLOSED") ?? "")
      .split(",")
      .filter(Boolean)
      .map((a) => ({ tcp: a.slice(0, a.lastIndexOf(":")), port: Number(a.slice(a.lastIndexOf(":") + 1)) })),
  ];
  const reached = (await ask(one, "/try", [...open, ...shut])) as string[];
  open.forEach((t, i) => assert.match(must(reached[i]), /^(open|[0-9a-f.:]+)$/, `a site can use ${JSON.stringify(t)}: ${reached[i]}`));
  const holes = shut.filter((_, i) => reached[open.length + i] === "open");
  assert.deepEqual(holes, [], "what a hostile site reached and must not");
  ok(`a hostile site reaches the web, and none of the ${shut.length} other things it tried`);

  const handed = await (await fetch(`${host(one)}/hand-to/${app}`)).text();
  assert.ok(!handed.includes("handedTo"), "a site hands its visitors to another site: turn cross-network replays off for the organization");
  ok("a site cannot hand a request to another site");

  // Fly's own API is on _api.internal:4280 in every network, whatever the policy says. A site holds no
  // token for it, so each request must be refused. The socket would act as the machine itself, for root.
  const mine = `${at.appPrefix}-${one}`;
  const calls: { path: string; method?: string; body?: unknown }[] = [
    ...[mine, app].flatMap((a) => ["", "/machines", "/secrets", "/volumes", "/certificates"].map((p) => ({ path: `/v1/apps/${a}${p}` }))),
    { path: `/v1/apps?org_slug=${at.org}` },
    { path: "/v1/apps", method: "POST", body: { app_name: `${mine}-x`, org_slug: at.org } },
    { path: `/v1/apps/${app}`, method: "DELETE" },
    { path: "/v1/tokens/oidc", method: "POST", body: { aud: "https://example.com" } },
  ];
  const byName = (await ask(
    one,
    "/try",
    calls.map((c) => ({ fly: "_api.internal" as const, ...c })),
  )) as string[];
  byName.forEach((a, i) => assert.match(a, /^answered (401|403) /, `Fly's API, ${JSON.stringify(calls[i])}: ${a}`));
  const bySocket = (await ask(
    one,
    "/try",
    calls.map((c) => ({ fly: "/.fly/api" as const, ...c })),
  )) as string[];
  bySocket.forEach((a, i) => assert.equal(a, "EACCES", `the machine's own socket, ${JSON.stringify(calls[i])}`));
  ok(`Fly's own API refuses a site all ${calls.length} things it asked, and the machine's socket is closed to it`);

  const names = (await ask(one, "/try", [{ txt: "_apps.internal" }, { txt: "_instances.internal" }])) as string[];
  assert.ok(!names.join(" ").includes(two), `the names a site can look up: ${names.join(" ")}`);
  ok("a site cannot look up which other sites there are");

  await until("the tick to arrive", async () => ((await ask(one)) as SiteReport).tick.includes("x-enid-tick-secret"));
  await until("the logs", async () => (await driver.logs(one)).some((l) => l.includes("the owner's secret is")));
  const owner = await secrets.use(`${one}/owner`, async (s) => s);
  assert.ok(!(await driver.logs(one)).join("\n").includes(owner), "a secret the site prints is hidden in its logs");
  ok("the schedule runs, and the logs are read with the site's secrets hidden");

  await driver.suspendSite(one);
  assert.equal((await driver.status(one)).state, "suspended");
  assert.ok(!(await up(one).catch(() => false)), "a suspended site does not answer, and a visit does not wake it");
  await new Promise((r) => setTimeout(r, 5000));
  assert.notEqual((await driver.status(one)).web.state, "running");
  await driver.resumeSite(one);
  await until("the site to be back", () => up(one));
  const again = (await ask(one, "/try", [{ tcp: "1.1.1.1", port: 53 }])) as string[];
  assert.notEqual(again[0], "open", "the limits hold after a restart");
  ok("a site is paused, stays paused when visited, and comes back with its limits");
} finally {
  for (const id of [one, two]) await driver.deleteSite(id).catch((e: unknown) => console.error(`could not delete ${id}: ${String(e)}`));
}
for (const id of [one, two]) assert.ok(!(await up(id).catch(() => false)));
ok("both sites are deleted");
done("fly-live.test.ts");
