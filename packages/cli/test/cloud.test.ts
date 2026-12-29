/**
 * enid login, logout, and deploy against a fake hosting service and a fake site.
 * Run: tsx test/cloud.test.ts
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { packApp, sourceFiles } from "../src/app-source";
import { writeSnapshot, type SnapshotNode } from "../src/files";
import { main, type Io } from "../src/main";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const CLOUD = "https://cloud.example";
const OWNER = "eco_" + "O".repeat(43);
const SITE_TOKEN = "site-token-" + "S".repeat(20);
const page = (text: string): SnapshotNode => ({
  id: "home",
  type: "page",
  data: { title: "Home", slots: { main: [{ id: "h", component: "text@1", props: { text } }] } },
});
const ROUTE: SnapshotNode = { id: "route:/", type: "route", data: { page: "home" } };

type Answer = (body: unknown, url: URL) => [number, unknown];
/** A fake service and site: answers by "METHOD host/path" (a list is used in turn, the last one kept). */
function fake(table: Record<string, Answer | Answer[]>) {
  const calls: { key: string; search: string; auth: string | null; body: unknown; redirect: RequestInit["redirect"] }[] = [];
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = `${init?.method ?? "GET"} ${url.host}${url.pathname}`;
    const body = init?.body instanceof Uint8Array ? init.body : init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ key, search: url.search, auth: new Headers(init?.headers).get("authorization"), body, redirect: init?.redirect });
    const entry = table[key];
    const answer = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry;
    if (!answer) return Response.json({ error: `no fake for ${key}` }, { status: 404 });
    const [status, json] = answer(body, url);
    return Response.json(json, { status });
  }) as typeof fetch;
  return { calls, fetchFn };
}

async function project(files: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "enid-deploy-"));
  for (const [f, content] of Object.entries(files)) {
    await mkdir(join(dir, f, ".."), { recursive: true });
    await writeFile(join(dir, f), content);
  }
  return dir;
}

async function run(argv: string[], fetchFn: typeof fetch, cwd: string, config: string, env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const io: Io = {
    env: { ENID_CONFIG_DIR: config, ...env },
    cwd,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    fetch: fetchFn,
    open: (u) => opened.push(u),
    sleep: async () => undefined,
  };
  const code = await main(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n"), opened };
}

const signedIn = async (config: string) => {
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "cloud.json"), JSON.stringify({ cloud: CLOUD, token: OWNER, email: "alice@a.example" }));
};

await test("login: a code approved in the dashboard; the token is kept private and never printed", async () => {
  const cwd = await project();
  const config = join(cwd, "config");
  const none = fake({});
  assert.equal((await run(["login", "--cloud", "http://cloud.example"], none.fetchFn, cwd, config)).code, 2, "https only");
  assert.equal(none.calls.length, 0);
  // No address: Nidlo's. ENID_CLOUD_URL, then --cloud, take its place.
  await run(["login"], none.fetchFn, cwd, config);
  assert.equal(none.calls[0]?.key, "POST cloud.nidlo.io/owner-api/login");
  await run(["login"], none.fetchFn, cwd, config, { ENID_CLOUD_URL: "https://other.example" });
  assert.equal(none.calls[1]?.key, "POST other.example/owner-api/login");
  await run(["login", "--cloud", "https://flag.example"], none.fetchFn, cwd, config, { ENID_CLOUD_URL: "https://other.example" });
  assert.equal(none.calls[2]?.key, "POST flag.example/owner-api/login");
  assert.ok(!existsSync(join(config, "cloud.json")), "a failed sign-in saves nothing");
  none.calls.length = 0;

  const { calls, fetchFn } = fake({
    "POST cloud.example/owner-api/login": () => [
      201,
      {
        code: "ABCD-EFGH",
        poll: "P".repeat(43),
        approveUrl: `${CLOUD}/dashboard/cli`,
        intervalSeconds: 3,
        expiresInSeconds: 600,
      },
    ],
    "POST cloud.example/owner-api/login/poll": [
      () => [202, { status: "waiting for approval" }],
      () => [200, { token: OWNER, email: "alice@a.example", expiresAt: "2027-03-01T00:00:00Z" }],
    ],
  });
  const r = await run(["login", "--cloud", "https://cloud.example/"], fetchFn, cwd, config);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.opened, [`${CLOUD}/dashboard/cli`]);
  assert.match(r.err, /Type this code there: ABCD-EFGH/);
  assert.match(r.out, /Signed in to https:\/\/cloud\.example as alice@a\.example/);
  assert.ok(!`${r.out}${r.err}`.includes(OWNER), "the token is never printed");
  assert.match(String((calls[0]?.body as { label: string }).label), /^enid CLI on /);
  assert.ok(calls.every((c) => c.redirect === "error"));
  const file = join(config, "cloud.json");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { cloud: CLOUD, token: OWNER, email: "alice@a.example" });
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600, "only the owner can read it");

  // A sign-in link outside the service's own address is not opened.
  const odd = fake({
    "POST cloud.example/owner-api/login": () => [
      201,
      { code: "ABCD-EFGH", poll: "P".repeat(43), approveUrl: "https://evil.example/approve" },
    ],
  });
  const bad = await run(["login"], odd.fetchFn, cwd, config);
  assert.deepEqual([bad.code, bad.opened.length], [1, 0]);
  await rm(cwd, { recursive: true, force: true });
});

await test("logout: the token is revoked on the service and forgotten here", async () => {
  const cwd = await project();
  const config = join(cwd, "config");
  await signedIn(config);
  const { calls, fetchFn } = fake({ "POST cloud.example/owner-api/logout": () => [200, { revoked: true }] });
  const r = await run(["logout"], fetchFn, cwd, config);
  assert.equal(r.code, 0);
  assert.deepEqual([calls[0]?.key, calls[0]?.auth], ["POST cloud.example/owner-api/logout", `Bearer ${OWNER}`]);
  assert.ok(!(await readFile(join(config, "cloud.json"), "utf8")).includes(OWNER));
  await rm(cwd, { recursive: true, force: true });
});

const APP = {
  "package.json": '{"name":"shop"}',
  "components/Hero.tsx": "export default function Hero() { return null; }",
  ".gitignore": "private/\n",
  ".env.local": "ENID_OWNER_SECRET=x",
  ".env.example": "ENID_OWNER_SECRET=",
  "private/notes.txt": "not for anyone",
  "node_modules/x/index.js": "x",
  ".next/BUILD_ID": "x",
};
const unpack = promisify(execFile);
/** What a packed app holds, as the system's own tar reads it. */
async function contents(packed: Uint8Array): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), "enid-packed-"));
  await writeFile(join(dir, "app.tar.gz"), packed);
  const { stdout } = await unpack("tar", ["-tzf", join(dir, "app.tar.gz")]);
  await rm(dir, { recursive: true, force: true });
  return stdout.trim().split("\n").sort();
}
const APP_SITE = {
  id: "my-shop",
  kind: "app",
  status: "running",
  url: "https://my-shop.apps.example",
  api: "https://my-shop.apps.example/_enid/api",
};
const version =
  (state: string, more: object = {}): Answer =>
  () => [200, { id: "v1", state, says: state, message: null, finishedAt: null, url: APP_SITE.url, log: "", next: 0, more: false, ...more }];

await test("deploy: an app with its own code is made, sent as Git sees it, and followed until it is live", async () => {
  const cwd = await project(APP);
  const config = join(cwd, "private");
  await signedIn(config);
  const { calls, fetchFn } = fake({
    "GET cloud.example/owner-api/sites/my-shop": () => [404, { error: "none" }],
    "POST cloud.example/owner-api/apps": () => [201, APP_SITE],
    "POST cloud.example/owner-api/sites/my-shop/builds": () => [201, { id: "v1", state: "queued" }],
    "GET cloud.example/owner-api/sites/my-shop/builds/v1": [
      version("queued"),
      () => [503, { error: "restarting" }],
      version("building", { log: "> next bu", next: 1, more: true }),
      version("building", { log: "ild\n\u001b[31mred", next: 2 }),
      version("live", { next: 2, finishedAt: "2026-12-29T00:00:00Z" }),
    ],
  });
  const r = await run(["deploy", "--site", "my-shop"], fetchFn, cwd, config);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, "Live: https://my-shop.apps.example");
  assert.match(r.err, /> next build/, "a line that came in two pieces is one line");
  assert.ok(!r.err.includes("\u001b"), "the log cannot control the terminal");
  assert.deepEqual(calls.find((c) => c.key.endsWith("/apps"))?.body, { app: "my-shop" });
  const packed = calls.find((c) => c.key === "POST cloud.example/owner-api/sites/my-shop/builds");
  assert.equal(packed?.auth, `Bearer ${OWNER}`);
  assert.deepEqual(await contents(packed?.body as Uint8Array), [".env.example", ".gitignore", "components/Hero.tsx", "package.json"]);
  assert.deepEqual(
    calls.filter((c) => c.key.endsWith("/v1")).map((c) => c.search),
    ["?after=0", "?after=0", "?after=0", "?after=1", "?after=2"],
  );
  assert.equal(JSON.parse(await readFile(join(cwd, ".enid", "deploy.json"), "utf8")).site, "my-shop");
  await rm(cwd, { recursive: true, force: true });
});

await test("deploy: a version that did not go live says why, and the command fails", async () => {
  const cwd = await project(APP);
  const config = join(cwd, "private");
  await signedIn(config);
  const { calls, fetchFn } = fake({
    "GET cloud.example/owner-api/sites/my-shop": () => [200, APP_SITE],
    "POST cloud.example/owner-api/sites/my-shop/builds": () => [201, { id: "v1", state: "queued" }],
    "GET cloud.example/owner-api/sites/my-shop/builds/v1": version("failed", {
      message: "Your app did not build.",
      finishedAt: "2026-12-29T00:00:00Z",
    }),
  });
  const r = await run(["deploy", "--site", "my-shop"], fetchFn, cwd, config);
  assert.equal(r.code, 1);
  assert.match(r.err, /Your app did not build\./);
  assert.equal(r.out, "");
  assert.ok(!calls.some((c) => c.key.endsWith("/apps")), "one that exists is not made again");
  await rm(cwd, { recursive: true, force: true });
});

await test("deploy: a file that looks like a key stops an app before anything is sent, and the key is not shown", async () => {
  // Put together here, so that no scanner reads this file as holding one.
  const key = ["sk", "ant", "api03", "A".repeat(40)].join("-");
  const cwd = await project({ ...APP, "lib/client.ts": `const k = "${key}";`, id_ed25519: "x" });
  const config = join(cwd, "private");
  await signedIn(config);
  const { calls, fetchFn } = fake({ "GET cloud.example/owner-api/sites/my-shop": () => [404, {}] });
  const r = await run(["deploy", "--site", "my-shop"], fetchFn, cwd, config);
  assert.equal(r.code, 1);
  assert.match(r.err, /lib\/client\.ts/);
  assert.match(r.err, /id_ed25519/);
  assert.ok(!r.err.includes(key));
  assert.ok(!calls.some((c) => c.key.startsWith("POST")));
  await rm(cwd, { recursive: true, force: true });
});

await test("deploy: an app's code is never sent to a site without any, nor to a service that hosts none", async () => {
  const cwd = await project(APP);
  const config = join(cwd, "private");
  await signedIn(config);
  const site = fake({ "GET cloud.example/owner-api/sites/my-site": () => [200, { ...APP_SITE, id: "my-site", kind: "site" }] });
  const r = await run(["deploy", "--site", "my-site"], site.fetchFn, cwd, config);
  assert.equal(r.code, 1);
  assert.match(r.err, /my-site is a site without any/);
  assert.equal(site.calls.length, 1);
  const older = fake({ "GET cloud.example/owner-api/sites/my-shop": () => [404, {}] });
  const o = await run(["deploy", "--site", "my-shop"], older.fetchFn, cwd, config);
  assert.equal(o.code, 1);
  assert.match(o.err, /does not host apps with their own code yet/);
  await rm(cwd, { recursive: true, force: true });
});

await test("packing: a repository's rules, a long path, a link, and a folder a repository ignores", async () => {
  const long = `components/${"deep/".repeat(30)}Hero.tsx`;
  const cwd = await project({ ...APP, [long]: "x", "inner/package.json": "{}", "inner/a.txt": "a" });
  const git = (...args: string[]) => unpack("git", args, { cwd });
  await git("init", "--quiet");
  const packed = await packApp(cwd);
  assert.ok((await contents(packed.data)).includes(long));
  assert.deepEqual((await packApp(cwd)).data, packed.data, "the same files make the same bytes");
  await writeFile(join(cwd, ".gitignore"), "private/\ninner/\n");
  assert.deepEqual(await sourceFiles(join(cwd, "inner")), ["a.txt", "package.json"]);
  await symlink("package.json", join(cwd, "linked.json"));
  await assert.rejects(packApp(cwd), /linked\.json is a symbolic link/);
  await rm(cwd, { recursive: true, force: true });
});

await test("deploy: needs the graph files and a sign-in, and says how to get each", async () => {
  const cwd = await project();
  const config = join(cwd, "config");
  const { calls, fetchFn } = fake({});
  const noGraph = await run(["deploy", "--site", "my-site"], fetchFn, cwd, config);
  assert.equal(noGraph.code, 2);
  assert.match(noGraph.err, /enid pull/);
  await writeSnapshot(join(cwd, "graph"), "local-1", [page("Hi"), ROUTE]);
  const out = await run(["deploy", "--site", "my-site"], fetchFn, cwd, config);
  assert.equal(out.code, 2);
  assert.match(out.err, /enid login/);
  assert.equal(calls.length, 0);
  await rm(cwd, { recursive: true, force: true });
});

await test("deploy: the first run starts the site through checkout, waits, and proposes the graph with a preview link", async () => {
  const cwd = await project();
  const config = join(cwd, "config");
  await signedIn(config);
  await writeSnapshot(join(cwd, "graph"), "local-1", [page("Hello from my laptop"), ROUTE]);
  const checkout = `${CLOUD}/checkout/0b6f2a0e-1111-4222-8333-444455556666`;
  const site = { url: "https://new-site.sites.example", api: "https://new-site.sites.example/_enid/api" };
  const { calls, fetchFn } = fake({
    "GET cloud.example/owner-api/sites/new-site": [
      () => [404, { error: "You have no site named new-site." }],
      () => [200, { id: "new-site", status: "awaiting payment", checkoutUrl: checkout }],
      () => [200, { id: "new-site", status: "starting" }],
      () => [200, { id: "new-site", status: "running", ...site }],
    ],
    "GET cloud.example/owner-api/plans": () => [200, { plans: [{ id: "growth", name: "Growth" }] }],
    "POST cloud.example/owner-api/sites": () => [201, { id: "new-site", status: "awaiting payment", checkoutUrl: checkout }],
    "POST cloud.example/owner-api/sites/new-site/token": () => [
      201,
      { token: SITE_TOKEN, scopes: ["graph.read"], expiresInSeconds: 900, site: { id: "new-site", ...site } },
    ],
    "GET new-site.sites.example/_enid/api/graph/nodes": () => [
      200,
      { version: "v1", nodes: [page("Welcome"), ROUTE, { id: "policy:site", type: "policy", data: { rules: [] } }] },
    ],
    "POST new-site.sites.example/_enid/api/change-sets": () => [201, { id: "cs-1", status: "approved" }],
    "POST new-site.sites.example/_enid/api/change-sets/cs-1/preview": () => [
      200,
      { url: "/_enid/preview?version=v2&path=/", version: "v2" },
    ],
  });
  const r = await run(["deploy", "--site", "new-site"], fetchFn, cwd, config);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.opened, [checkout], "the checkout opens in the browser");
  assert.deepEqual(calls.find((c) => c.key === "POST cloud.example/owner-api/sites")?.body, { site: "new-site", plan: "growth" });
  assert.match(r.out, /new-site: https:\/\/new-site\.sites\.example/);
  assert.match(r.out, /Preview: https:\/\/new-site\.sites\.example\/_enid\/preview\?version=v2&path=\//);
  assert.match(r.out, /enid deploy --prod/);
  // The owner token only to the service; the site token only to the site.
  for (const c of calls) assert.equal(c.auth, c.key.includes("cloud.example") ? `Bearer ${OWNER}` : `Bearer ${SITE_TOKEN}`, c.key);
  const cs = calls.find((c) => c.key.endsWith("/change-sets"))?.body as { base: string; ops: { nodeId: string }[] };
  assert.equal(cs.base, "v1", "based on the site's version");
  assert.ok(cs.ops.length > 0);
  assert.ok(!cs.ops.some((op) => op.nodeId === "policy:site"), "the site's own policy is left alone");
  assert.equal(calls.filter((c) => c.key.endsWith("/publish")).length, 0, "not published without --prod");
  assert.deepEqual(JSON.parse(await readFile(join(cwd, ".enid", "deploy.json"), "utf8")), {
    cloud: CLOUD,
    site: "new-site",
    pending: "cs-1",
  });
  assert.ok(!`${r.out}${r.err}`.includes(SITE_TOKEN) && !`${r.out}${r.err}`.includes(OWNER), "no token is printed");
  await rm(cwd, { recursive: true, force: true });
});

await test("deploy --prod: publishes, remembers the version, and bases the next deploy on it; a site edit since is a conflict", async () => {
  const cwd = await project();
  const config = join(cwd, "config");
  await signedIn(config);
  await mkdir(join(cwd, ".enid"), { recursive: true });
  await writeFile(join(cwd, ".enid", "deploy.json"), JSON.stringify({ cloud: CLOUD, site: "my-site" }));
  await writeSnapshot(join(cwd, "graph"), "local-1", [page("New words"), ROUTE]);
  const site = { url: "https://www.my-site.example", api: "https://my-site.sites.example/_enid/api" };
  let changeSet: () => [number, unknown] = () => [201, { id: "cs-2", status: "approved" }];
  const { calls, fetchFn } = fake({
    "GET cloud.example/owner-api/sites/my-site": () => [200, { id: "my-site", status: "running", ...site }],
    "POST cloud.example/owner-api/sites/my-site/token": () => [201, { token: SITE_TOKEN, site: { id: "my-site", ...site } }],
    "GET my-site.sites.example/_enid/api/graph/nodes": (_b, url) => [
      200,
      { version: url.searchParams.get("version") ?? "v7", nodes: [page("Old words"), ROUTE] },
    ],
    "POST my-site.sites.example/_enid/api/change-sets": () => changeSet(),
    "POST my-site.sites.example/_enid/api/change-sets/cs-2/preview": () => [200, { url: "/_enid/preview?version=v8", version: "v8" }],
    "POST my-site.sites.example/_enid/api/change-sets/cs-2/publish": () => [200, { status: "published", version: "v8" }],
  });
  const r = await run(["deploy", "--prod", "--intent", "New words on the home page"], fetchFn, cwd, config);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Live: https:\/\/www\.my-site\.example \(version v8\)/);
  assert.equal((calls.find((c) => c.key.endsWith("/change-sets"))?.body as { intent: string }).intent, "New words on the home page");
  assert.equal(JSON.parse(await readFile(join(cwd, ".enid", "deploy.json"), "utf8")).deployed, "v8");

  // The next deploy reads the site at the version it published, so the site's own edits since are its to report.
  calls.length = 0;
  await writeSnapshot(join(cwd, "graph"), "local-1", [page("Newer words"), ROUTE]);
  changeSet = () => [409, { id: "cs-3", status: "conflict", findings: [{ message: 'Node "home" changed since v8.' }] }];
  const again = await run(["deploy", "--prod"], fetchFn, cwd, config);
  assert.equal(again.code, 1);
  assert.equal(calls.find((c) => c.key.endsWith("/graph/nodes"))?.search, "?version=v8");
  assert.equal((calls.find((c) => c.key.endsWith("/change-sets"))?.body as { base: string }).base, "v8");
  assert.match(again.err, /changed on the site/);
  assert.match(again.err, /Node "home" changed since v8/);
  assert.equal(calls.filter((c) => c.key.endsWith("/publish")).length, 0);
  await rm(cwd, { recursive: true, force: true });
});

await test("deploy: nothing to send, a site that takes no deploys, and a checkout link off the service's address", async () => {
  const cwd = await project();
  const config = join(cwd, "config");
  await signedIn(config);
  await writeSnapshot(join(cwd, "graph"), "local-1", [page("Same"), ROUTE]);
  const site = { url: "https://same.sites.example", api: "https://same.sites.example/_enid/api" };
  const same = fake({
    "GET cloud.example/owner-api/sites/same": () => [200, { id: "same", status: "running", ...site }],
    "POST cloud.example/owner-api/sites/same/token": () => [201, { token: SITE_TOKEN, site: { id: "same", ...site } }],
    "GET same.sites.example/_enid/api/graph/nodes": () => [200, { version: "v3", nodes: [page("Same"), ROUTE] }],
  });
  const r = await run(["deploy", "--site", "same"], same.fetchFn, cwd, config);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Nothing to deploy/);
  assert.equal(same.calls.filter((c) => c.key.endsWith("/change-sets")).length, 0);

  const paused = fake({ "GET cloud.example/owner-api/sites/same": () => [200, { id: "same", status: "paused: subscription ended" }] });
  const p = await run(["deploy", "--site", "same"], paused.fetchFn, cwd, config);
  assert.equal(p.code, 1);
  assert.match(p.err, /takes no deploys/);

  const odd = fake({
    "GET cloud.example/owner-api/sites/odd-one": () => [
      200,
      { id: "odd-one", status: "awaiting payment", checkoutUrl: "https://evil.example/pay" },
    ],
  });
  const o = await run(["deploy", "--site", "odd-one"], odd.fetchFn, cwd, config);
  assert.deepEqual([o.code, o.opened.length], [1, 0]);

  const which = fake({ "GET cloud.example/owner-api/sites": () => [200, { sites: [{ id: "same" }, { id: "other" }] }] });
  const fresh = await project();
  await writeSnapshot(join(fresh, "graph"), "local-1", [page("Same"), ROUTE]);
  const w = await run(["deploy"], which.fetchFn, fresh, config);
  await rm(fresh, { recursive: true, force: true });
  assert.equal(w.code, 2);
  assert.match(w.err, /--site <name>: one of yours \(same, other\)/);
  assert.equal((await run(["deploy", "--site", "Bad_Name"], which.fetchFn, cwd, config)).code, 2);
  await rm(cwd, { recursive: true, force: true });
});

await test("deploy: with no earlier deploy, the site's own pages stay unless --prune; a published change set becomes the base", async () => {
  const cwd = await project();
  const config = join(cwd, "config");
  await signedIn(config);
  await writeSnapshot(join(cwd, "graph"), "local-1", [page("Mine"), ROUTE]);
  const site = { url: "https://kept.sites.example", api: "https://kept.sites.example/_enid/api" };
  const ownersPage = { id: "about", type: "page", data: { title: "About", slots: { main: [] } } };
  const { calls, fetchFn } = fake({
    "GET cloud.example/owner-api/sites/kept": () => [200, { id: "kept", status: "running", ...site }],
    "POST cloud.example/owner-api/sites/kept/token": () => [201, { token: SITE_TOKEN, site: { id: "kept", ...site } }],
    "GET kept.sites.example/_enid/api/graph/nodes": (_b, url) => [
      200,
      { version: url.searchParams.get("version") ?? "v5", nodes: [page("Theirs"), ROUTE, ownersPage] },
    ],
    "POST kept.sites.example/_enid/api/change-sets": () => [201, { id: "cs-9", status: "approved" }],
    "POST kept.sites.example/_enid/api/change-sets/cs-9/preview": () => [200, { url: "/_enid/preview?version=v6", version: "v6" }],
    "GET kept.sites.example/_enid/api/change-sets/cs-9": () => [200, { id: "cs-9", status: "published", resultVersion: "v6" }],
  });
  const deletes = () =>
    ((calls.filter((c) => c.key.endsWith("/change-sets")).at(-1)?.body as { ops: { op: string; nodeId: string }[] }).ops ?? []).filter(
      (op) => op.op === "deleteNode",
    );
  const r = await run(["deploy", "--site", "kept"], fetchFn, cwd, config);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(deletes(), [], "the owner's About page stays");
  assert.match(r.err, /Kept on the site, not in .*: about\. To delete them too: enid deploy --prune/);
  // The change set was published from the site since: the next deploy is based on its version.
  calls.length = 0;
  const next = await run(["deploy"], fetchFn, cwd, config);
  assert.equal(next.code, 0, next.err);
  assert.equal(calls.find((c) => c.key.endsWith("/graph/nodes"))?.search, "?version=v6");
  assert.equal((calls.find((c) => c.key.endsWith("/change-sets"))?.body as { base: string }).base, "v6");
  const link = JSON.parse(await readFile(join(cwd, ".enid", "deploy.json"), "utf8"));
  assert.equal(link.deployed, "v6");
  // Explicitly asked: --prune deletes it.
  await writeFile(join(cwd, ".enid", "deploy.json"), JSON.stringify({ cloud: CLOUD, site: "kept" }));
  calls.length = 0;
  assert.equal((await run(["deploy", "--prune"], fetchFn, cwd, config)).code, 0);
  assert.deepEqual(deletes(), [{ op: "deleteNode", nodeId: "about" }]);
  await rm(cwd, { recursive: true, force: true });
});

await test("deploy: a version the site no longer has falls back, and the service's words are printed without terminal escapes", async () => {
  const cwd = await project();
  const config = join(cwd, "config");
  await signedIn(config);
  await mkdir(join(cwd, ".enid"), { recursive: true });
  await writeFile(join(cwd, ".enid", "deploy.json"), JSON.stringify({ cloud: CLOUD, site: "gone", deployed: "v1" }));
  await writeSnapshot(join(cwd, "graph"), "local-1", [page("New"), ROUTE]);
  const site = { url: "https://gone.sites.example", api: "https://gone.sites.example/_enid/api" };
  const { fetchFn } = fake({
    "GET cloud.example/owner-api/sites/gone": () => [200, { id: "gone", status: "running", ...site }],
    "POST cloud.example/owner-api/sites/gone/token": () => [201, { token: SITE_TOKEN, site: { id: "gone", ...site } }],
    "GET gone.sites.example/_enid/api/graph/nodes": (_b, url) =>
      url.searchParams.get("version")
        ? [404, { error: "No such version.", code: "version.missing" }]
        : [200, { version: "v4", nodes: [page("Old"), ROUTE] }],
    "POST gone.sites.example/_enid/api/change-sets": () => [
      422,
      { id: "cs-x", status: "invalid", findings: [{ message: "bad \u001b[31mred\u001b[0m" }] },
    ],
  });
  const r = await run(["deploy"], fetchFn, cwd, config);
  assert.equal(r.code, 1);
  assert.match(r.err, /no longer has version v1/);
  assert.match(r.err, /bad {2}\[31mred \[0m/);
  assert.ok(!r.err.includes("\u001b"), "no escape character reaches the terminal");
  await rm(cwd, { recursive: true, force: true });
});

await test("--site: history and rollback on a hosted site with the enid login sign-in, no ENID_URL or ENID_TOKEN", async () => {
  const cwd = await project();
  const config = join(cwd, "config");
  const site = { url: "https://my-site.host.example", api: "https://my-site.host.example/_enid/api" };
  const versions = [
    { id: "v2", createdAt: "2026-12-17", liveIn: ["production"], intent: "enid deploy" },
    { id: "v1", createdAt: "2026-12-16", liveIn: [], intent: "first" },
  ];
  const { calls, fetchFn } = fake({
    "POST cloud.example/owner-api/sites/my-site/token": () => [201, { token: SITE_TOKEN, site: { id: "my-site", ...site } }],
    "GET my-site.host.example/_enid/api/versions": () => [200, { versions }],
    "POST my-site.host.example/_enid/api/rollback": (body) => [200, { live: (body as { version: string }).version }],
  });

  // Not signed in: told how, and nothing is sent.
  const out = await run(["history", "--site", "my-site"], fetchFn, cwd, config);
  assert.equal(out.code, 2);
  assert.match(out.err, /enid login/);
  assert.equal(calls.length, 0);

  await signedIn(config);
  const h = await run(["history", "--site", "my-site"], fetchFn, cwd, config);
  assert.equal(h.code, 0, h.err);
  assert.match(h.out, /^v2\t2026-12-17\tproduction\tenid deploy/);
  const r = await run(["rollback", "v1", "--site", "my-site"], fetchFn, cwd, config);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(calls.at(-1)?.body, { version: "v1" });
  // The owner token goes only to the service; the short-lived site token only to the site.
  for (const c of calls) assert.equal(c.auth, c.key.includes("cloud.example") ? `Bearer ${OWNER}` : `Bearer ${SITE_TOKEN}`, c.key);
  assert.ok(![h, r].some((x) => `${x.out}${x.err}`.includes(SITE_TOKEN) || `${x.out}${x.err}`.includes(OWNER)), "no token is printed");

  // Not a site name, or both --site and --url: refused before anything is sent.
  calls.length = 0;
  assert.equal((await run(["history", "--site", "../etc"], fetchFn, cwd, config)).code, 2);
  assert.equal((await run(["history", "--site", "my-site", "--url", "https://x.example"], fetchFn, cwd, config)).code, 2);
  assert.equal(calls.length, 0);

  // A service that puts the site's API somewhere other than <site>/_enid/api: refused, the site token goes nowhere.
  const odd = fake({
    "POST cloud.example/owner-api/sites/my-site/token": () => [
      201,
      { token: SITE_TOKEN, site: { id: "my-site", url: site.url, api: "https://elsewhere.example/api" } },
    ],
  });
  const bad = await run(["history", "--site", "my-site"], odd.fetchFn, cwd, config);
  assert.equal(bad.code, 1);
  assert.equal(odd.calls.length, 1, "only the token request");
  const plain = fake({
    "POST cloud.example/owner-api/sites/my-site/token": () => [
      201,
      { token: SITE_TOKEN, site: { id: "my-site", url: site.url, api: "http://my-site.host.example/_enid/api" } },
    ],
  });
  assert.equal((await run(["history", "--site", "my-site"], plain.fetchFn, cwd, config)).code, 1, "https only");
  assert.equal(plain.calls.length, 1);
  await rm(cwd, { recursive: true, force: true });
});

console.log(`${passed} passed`);
