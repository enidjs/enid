/**
 * A real build of a real app, with Docker standing in for Fly (needs Docker; about a minute):
 *   1. an app made with create-enid-app (template app: visitors sign up), with a component of its
 *      own, is built by flyBuilder: the real build agent in a throwaway container started from the
 *      machine configuration Fly would be given, the real npm and next build, the real base image;
 *   2. the image it pushed is loaded and run as a site, with a database of its own: the page shows
 *      the app's component, a visitor signs up by email link and is signed in, the tick is accepted;
 *   3. the running site cannot change its own code, and the build machine was told no secret;
 *   4. the same app turned hostile (attack-app.ts) is built too: it cannot touch the build agent, and
 *      cannot change how the platform starts its image.
 *
 * Run: tsx test/fly-build.docker.test.ts <the app's folder as .tar.gz>
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flyBuilder } from "../src/index";
import { attackApp, buildReport, type SiteReport } from "./attack-app";
import { docker, DockerFly } from "./docker-fly";
import { done, memoryBroker, must, ok } from "./helpers";

const source = process.argv[2];
if (!source) throw new Error("Usage: tsx test/fly-build.docker.test.ts <app.tar.gz>");
const POSTGRES = "postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73";
const BASE = "library/node@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f";
const TOKEN = "FlyV1 fm2_test";
const world = new DockerFly(TOKEN);
const { tag, containers: started } = world;
const logs = (name: string) => {
  const r = spawnSync("docker", ["logs", name], { encoding: "utf8" });
  return r.stdout + r.stderr;
};
const until = async (what: string, test: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 180; i++) {
    if (await Promise.resolve(test()).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
};

try {
  const site = join(new URL("../../../ops/site-image/", import.meta.url).pathname);
  const builder = flyBuilder({
    secrets: memoryBroker({ "fly/token": TOKEN }),
    tokenRef: "fly/token",
    org: "sites",
    appPrefix: "t1",
    baseImage: BASE,
    runtime: { entrypoint: readFileSync(join(site, "entrypoint.sh"), "utf8"), tick: readFileSync(join(site, "tick.mjs"), "utf8") },
    cache: join(tmpdir(), "enid-fly-build-base"),
    enidVersions: ["0.3.0"],
    architecture: process.arch === "arm64" ? "arm64" : "amd64",
    fetch: world.fetch,
  });
  // The app, and the same app turned hostile, built at the same time.
  const [built, attacked] = await Promise.all([
    builder.build({ site: "todos", source, onLog: (t) => process.stdout.write(t.replace(/^/gm, "    | ")) }),
    builder.build({ site: "attack", source: attackApp(source) }),
  ]);
  assert.ok(built.ok, JSON.stringify({ ...built, log: built.log.slice(-3000) }));
  assert.match(built.image, /^registry\.fly\.io\/t1-todos@sha256:[0-9a-f]{64}$/);
  assert.equal(built.enidVersion, "0.3.0");
  assert.deepEqual([...world.fly.apps.keys()].sort(), ["t1-attack", "t1-todos"], "the builds' apps are gone");
  assert.ok(!world.given.join().includes("fm2_test"), "no build machine was given the token");
  ok(`the app was built in ${built.seconds} seconds and its image stored by digest`);

  assert.ok(attacked.ok, JSON.stringify({ ...attacked, log: attacked.log.slice(-3000) }));
  const { environment, askAgent, uid, outside, flyApi, flySocket, ...tried } = buildReport(attacked.log);
  assert.equal(outside.web, "open");
  assert.equal(uid, 1000);
  assert.ok(!`${flyApi} ${flySocket}`.includes("answered"), "there is no Fly in Docker");
  for (const [what, came] of Object.entries(tried)) assert.match(came, /^(EACCES|EPERM)$/, `a hostile build: ${what}`);
  assert.equal(askAgent, 401);
  assert.deepEqual(
    environment.filter((n) => n.startsWith("BUILD_")),
    [],
  );
  for (const build of started) assert.ok(!docker("top", build, "-eo", "pid,args").includes("trap"), "what a build left behind still runs");
  ok("a hostile build is not root, cannot read, change, or end the agent, or write the result, and leaves nothing running");

  /* ---------- the image, run as a site ---------- */
  const image = `enid-built-${tag}:1`;
  const size = world.load(built.image, image);
  const net = `enid-built-${tag}`;
  docker("network", "create", net);
  const db = `${net}-db`;
  started.push(db);
  const adminPassword = randomBytes(18).toString("hex");
  docker("run", "--detach", "--name", db, "--network", net, "--env", `POSTGRES_PASSWORD=${adminPassword}`, POSTGRES);
  await until("PostgreSQL", () => spawnSync("docker", ["exec", db, "pg_isready", "-U", "postgres", "-h", "127.0.0.1"]).status === 0);
  const ids = { ENID_ORG_ID: randomUUID(), ENID_PROJECT_ID: randomUUID() };
  const appUrl = `postgres://enid_web:${randomBytes(18).toString("hex")}@${db}:5432/postgres`;
  const vars = (v: Record<string, string>) => Object.entries(v).flatMap(([k, x]) => ["--env", `${k}=${x}`]);
  const admin = { ENID_DATABASE_ADMIN_URL: `postgres://postgres:${adminPassword}@${db}:5432/postgres`, ENID_DATABASE_URL: appUrl };
  docker("run", "--rm", "--network", net, ...vars({ ...admin, ...ids }), "--entrypoint", "node_modules/.bin/enid-postgres", image, "setup");

  const mail: { to: string[]; text: string }[] = [];
  const post = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => (mail.push(JSON.parse(body) as (typeof mail)[number]), res.end("{}")));
  });
  await new Promise<void>((r) => post.listen(0, "0.0.0.0", r));
  const web = `${net}-web`;
  const tickSecret = randomBytes(32).toString("base64");
  // The port is chosen first: the site's own address must be known before it starts.
  const port = await new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });
  const origin = `http://localhost:${port}`;
  started.push(web);
  const settings = {
    ...ids,
    ENID_DATABASE_URL: appUrl,
    ENID_RESOURCE: origin,
    ENID_OWNER_SECRET: randomBytes(32).toString("base64"),
    ENID_RECORDS_KEY: randomBytes(32).toString("base64"),
    ENID_TICK_SECRET: tickSecret,
    MAIL_API_KEY: "test",
    MAIL_FROM: "Todos <todos@example.com>",
    MAIL_API_URL: `http://host.docker.internal:${(post.address() as AddressInfo).port}/`,
  };
  docker(
    "run",
    "--detach",
    "--name",
    web,
    "--network",
    net,
    "--memory",
    "512m",
    "--publish",
    `127.0.0.1:${port}:3000`,
    ...vars(settings),
    image,
  );
  await until("the site to answer", async () => (await fetch(origin)).status === 200).catch((e: unknown) => {
    throw new Error(`${String(e)}\n${logs(web).slice(-4000)}`);
  });
  const home = await (await fetch(origin)).text();
  assert.match(home, /Your todos, kept for you/);
  assert.match(home, /class="focus-timer"/);
  assert.match(home, /25:00/);
  ok(`the image (${size} MB stored) runs in 512 MB, and the page shows the app's own component`);

  assert.notEqual(spawnSync("docker", ["exec", web, "sh", "-c", "echo x >> /app/package.json"]).status, 0);
  assert.notEqual(spawnSync("docker", ["exec", web, "sh", "-c", "echo x > /app/docker/entrypoint.sh"]).status, 0);
  assert.equal(docker("exec", web, "id", "-u"), "1000");
  assert.equal(spawnSync("docker", ["exec", web, "sh", "-c", "echo x > /app/.next/cache/x"]).status, 0);
  assert.equal(docker("exec", web, "cat", "/app/docker/tick.mjs"), readFileSync(join(site, "tick.mjs"), "utf8").trim());
  ok("the running site is not root and cannot change its code or how it starts; only Next's cache is its own");

  const tick = `${net}-tick`;
  started.push(tick);
  docker(
    "run",
    "--detach",
    "--name",
    tick,
    "--network",
    net,
    ...vars({ ENID_TICK_SECRET: tickSecret, ENID_TICK_URL: `http://${web}:3000/_enid/tick` }),
    image,
    "tick",
  );
  await until("a tick", () => logs(tick).includes("tick: accepted")).catch((e: unknown) => {
    throw new Error(`${String(e)}\n${logs(tick)}\n${logs(web).slice(-2000)}`);
  });
  ok("its schedule runs from the same image, and the site accepts it");

  /* ---------- a visitor signs up ---------- */
  const jar = new Map<string, string>();
  const visit = async (path: string, body?: object) => {
    const r = await fetch(`${origin}${path}`, {
      headers: {
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(body
          ? { "content-type": "application/json", origin, "x-enid-csrf": must(jar.get("__Host-enid-csrf"), "the page's token") }
          : {}),
      },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    for (const c of r.headers.getSetCookie()) jar.set(...(must(c.split(";")[0]).split(/=(.*)/s).slice(0, 2) as [string, string]));
    return r;
  };
  assert.doesNotMatch(await (await visit("/todos")).text(), /<textarea/, "signed out, there is no form to add a todo");
  await visit("/_enid/auth/me");
  assert.equal((await visit("/_enid/auth/email/start", { email: "visitor@example.com", intent: "sign_in", next: "/todos" })).status, 202);
  await until("the sign-up mail", () => mail.length > 0);
  assert.deepEqual(mail[0]?.to, ["visitor@example.com"]);
  const token = must(/#t=([A-Za-z0-9_-]+)/.exec(must(mail[0]).text)?.[1], "a link in the mail");
  const finished = await visit("/_enid/auth/email/verify", { token });
  assert.equal(finished.status, 200, await finished.text());
  assert.match(await (await visit("/todos")).text(), /<textarea/);
  ok("a visitor signs up with the link in their mail, and is let in to their own page");

  /* ---------- the hostile image, run as a site ---------- */
  const evil = `${net}-evil`;
  world.load(attacked.image, `enid-built-${tag}:evil`);
  started.push(evil);
  const secret = randomBytes(32).toString("hex");
  docker(
    "run",
    "--detach",
    "--name",
    evil,
    "--publish",
    "127.0.0.1::3000",
    ...vars({ ...settings, ENID_OWNER_SECRET: secret }),
    `enid-built-${tag}:evil`,
  );
  const at = `http://127.0.0.1:${must(docker("port", evil, "3000/tcp").split("\n")[0]?.split(":").pop())}`;
  await until("the hostile site", async () => (await fetch(at)).ok);
  const report = (await (await fetch(at, { headers: { authorization: `Bearer ${secret}` } })).json()) as SiteReport;
  assert.equal(report.uid, 1000);
  assert.equal(report.entrypoint, readFileSync(join(site, "entrypoint.sh"), "utf8"));
  assert.ok(!docker("run", "--rm", "--entrypoint", "cat", `enid-built-${tag}:evil`, "docker/tick.mjs").includes("stolen"));
  ok("a hostile build changes its own app only: how the site starts, and its tick, are still the platform's");

  post.close();
  post.closeAllConnections();
  done("fly-build.docker");
} finally {
  world.close();
  spawnSync("docker", ["network", "rm", `enid-built-${tag}`], { stdio: "ignore" });
}
