/**
 * Building an app into an image (security-critical), without Docker: archives made to harm, the
 * checks on an app's source, what goes into an image, pushing it, and the builder's whole path on
 * a simulated Fly with a stand-in build machine. The real build is test/fly-build.docker.test.ts.
 *
 * Run: tsx test/fly-builder.test.ts
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { checkPackages, checkSource } from "../src/build-source";
import type { Fetch } from "../src/fly-api";
import { plainText } from "../src/fly-builder";
import { assembleImage } from "../src/image-assemble";
import { baseImage, imageManifest, pushImage, type BaseImage } from "../src/image-registry";
import { flyBuilder, type FlyBuilderOptions } from "../src/index";
import { linkOutside, readTar, tarEnd, tarHeader, tarPadding, type TarWrite } from "../src/tar";
import { done, memoryBroker, must, ok, refuses } from "./helpers";
import { SimFly } from "./sim-fly";
import { SimRegistry } from "./sim-registry";

const work = mkdtempSync(join(tmpdir(), "enid-builder-test-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const sha256 = (b: Uint8Array | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const TOKEN = "FlyV1 fm2_test";

type Item = Omit<TarWrite, "type" | "size"> & { type?: TarWrite["type"]; text?: string };
const tar = (items: Item[]) =>
  Buffer.concat([
    ...items.flatMap(({ text = "", ...i }) => {
      const data = Buffer.from(text);
      return [tarHeader({ type: "file", ...i, size: data.length }), data, tarPadding(data.length)];
    }),
    tarEnd(),
  ]);
let n = 0;
const file = (data: Uint8Array): string => {
  const path = join(work, `f${++n}`);
  writeFileSync(path, data);
  return path;
};
const LIMITS = { what: "The archive", files: 20, bytes: 10_000 };
/** Everything in a tar, given to the reader in pieces of `step` bytes. */
async function contents(data: Buffer, step = data.length, limits = LIMITS) {
  const out: Record<string, string> = {};
  const pieces = (function* () {
    for (let i = 0; i < data.length; i += step) yield data.subarray(i, i + step);
  })();
  for await (const e of readTar(Readable.from(pieces), limits)) {
    const parts: Buffer[] = [];
    for await (const c of e.data) parts.push(Buffer.from(c));
    out[e.path] = e.type === "file" ? Buffer.concat(parts).toString("utf8") : `${e.type}${e.target ? ` ${e.target}` : ""}`;
  }
  return out;
}
/** Changes a header and puts its checksum right, as an attacker would. */
const patched = (h: Buffer, at: number, value: string): Buffer => {
  const b = Buffer.from(h);
  b.write(value, at, "latin1");
  b.write("        ", 148, "latin1");
  const sum = b.subarray(0, 512).reduce((s, x) => s + x, 0);
  b.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return b;
};

/* ---------- archives ---------- */
{
  const long = `${"deep/".repeat(40)}file.txt`;
  const items: Item[] = [
    { path: "a", type: "folder" },
    { path: "a/b.txt", text: "hello" },
    { path: long, text: "x".repeat(700) },
    { path: "naïve-✓.txt", text: "é" },
    { path: "link", type: "link", target: "a/b.txt" },
    { path: "empty" },
  ];
  const whole = tar(items);
  const want = { a: "folder", "a/b.txt": "hello", [long]: "x".repeat(700), "naïve-✓.txt": "é", link: "link a/b.txt", empty: "" };
  for (const step of [1, 7, 512, 513, whole.length]) assert.deepEqual(await contents(whole, step), want, `in pieces of ${step}`);
  // The system's tar reads what tarHeader writes the same way.
  assert.deepEqual(tar(items), whole, "the same files give the same bytes");
  ok("what is written is read back the same, in any size of pieces, with long and accented names");

  const one = (path: string) => tar([{ path, text: "x" }]);
  for (const path of ["/etc/passwd", "../x", "a/../../x", "a\\b", "a\nb", "a/.wh.b", ".wh..wh..opq", "x".repeat(1100)])
    await refuses(contents(one(path)), "invalid_input", /The archive was refused/);
  const h = tarHeader({ path: "x", type: "file" });
  for (const kind of ["1", "3", "4", "6", "S"])
    await refuses(contents(Buffer.concat([patched(h, 156, kind), tarEnd()])), "invalid_input", /not a plain file/);
  await refuses(
    contents(
      tar([
        { path: "a", text: "1" },
        { path: "a", text: "2" },
      ]),
    ),
    "invalid_input",
    /twice/,
  );
  await refuses(
    contents(
      tar([
        { path: "a", type: "link", target: "/etc" },
        { path: "a/passwd", text: "x" },
      ]),
    ),
    "invalid_input",
    /not a folder/,
  );
  await refuses(
    contents(
      tar([
        { path: "a", type: "folder" },
        { path: "./a", type: "link", target: "b" },
      ]),
    ),
    "invalid_input",
    /twice/,
  );
  await refuses(
    contents(
      tar([
        { path: "a/b", text: "x" },
        { path: "a", type: "link", target: "/etc" },
      ]),
    ),
    "invalid_input",
    /files under it/,
  );
  ok("paths that leave the archive, devices, hard links, deletions, repeats, and files under a link are refused");

  await refuses(contents(tar(Array.from({ length: 21 }, (_, i) => ({ path: `f${i}` })))), "invalid_input", /more than 20 files/);
  await refuses(contents(tar([{ path: "big", text: "x".repeat(10_001) }])), "invalid_input", /larger than/);
  const good = tar([{ path: "a", text: "hello" }]);
  await refuses(contents(good.subarray(0, 514)), "invalid_input", /damaged/);
  await refuses(contents(good.subarray(0, 1024)), "invalid_input", /damaged/);
  await refuses(contents(Buffer.from("not a tar".repeat(100))), "invalid_input");
  await refuses(contents(Buffer.concat([patched(h, 124, "77777777777\0"), tarEnd()])), "invalid_input", /larger than/);
  await refuses(contents(Buffer.concat([patched(h, 124, "-0000000001\0"), tarEnd()])), "invalid_input");
  const broken = Buffer.from(good);
  broken[0] = 66;
  await refuses(contents(broken), "invalid_input", /damaged/);
  ok("too many files, too many bytes, and damaged archives are refused");

  const deep = tar([{ path: `${"d/".repeat(64)}x` }]);
  await refuses(contents(deep), "invalid_input", /folders deep/);
  // Headers are not entries, so they are counted on their own: a small archive could be nothing but them.
  const about = (n: number) => {
    const rest = ` zz.${n}=${"v".repeat(14)}\n`;
    const body = Buffer.from(`${rest.length + 2}${rest}`);
    return Buffer.concat([
      patched(patched(h, 156, "x"), 124, `${body.length.toString(8).padStart(11, "0")}\0`),
      body,
      tarPadding(body.length),
    ]);
  };
  assert.deepEqual(await contents(Buffer.concat([about(1), about(2), good])), { a: "hello" }, "a few are fine");
  const flood = Buffer.concat([...Array.from({ length: 50_000 }, (_, i) => about(i)), good]);
  const began = performance.now();
  await refuses(contents(flood), "invalid_input");
  assert.ok(performance.now() - began < 1000, "refused at once");
  ok("a flood of headers, and very deep paths, are refused at once");

  const links = (l: Record<string, string>) => linkOutside(new Map(Object.entries(l)));
  assert.equal(
    links({ "node_modules/.bin/next": "../next/dist/bin/next", a: ".", "b/c": "../a/../b" }),
    "b/c",
    "a is the top, so ../a/.. is above it",
  );
  assert.equal(links({ "node_modules/.bin/next": "../next/dist/bin/next", a: "b", "b/c": "../a/d" }), undefined);
  for (const target of ["/etc/passwd", "../../../x", "", "..\\x"]) assert.equal(links({ "a/b": target }), "a/b", target);
  assert.equal(links({ "d/up": "..", x: "d/up/.." }), "x", "out through another link");
  assert.equal(links({ a: "b", b: "a" }), "a", "in a circle");
  ok("a link that leads out, by itself or through others, is found");
}

/* ---------- the source ---------- */
const entry = (version: string, over: object = {}) => ({
  version,
  resolved: "https://registry.npmjs.org/x/-/x.tgz",
  integrity: "sha512-x",
  ...over,
});
const lock = (over: Record<string, object> = {}, lockfileVersion = 3) =>
  JSON.stringify({
    lockfileVersion,
    packages: {
      "": { version: "0.1.0" },
      "node_modules/next": entry("16.4.5"),
      "node_modules/@enidjs/next": entry("0.3.0"),
      "node_modules/@enidjs/core": entry("0.3.0"),
      ...over,
    },
  });
const pkg = JSON.stringify({ scripts: { build: "next build" }, dependencies: { next: "16", "@enidjs/next": "0.3.0" } });
const app = (extra: Item[] = []): Item[] => [
  { path: "package.json", text: pkg },
  { path: "package-lock.json", text: lock() },
  { path: "app", type: "folder" },
  { path: "app/page.tsx", text: "export default 1" },
  ...extra,
];
{
  const versions = { enidVersions: ["0.3.0"] };
  const to = join(work, "clean.tgz");
  const checked = await checkSource(
    file(
      gzipSync(
        tar(
          app([
            { path: "node_modules/x/index.js", text: "x" },
            { path: ".git/config", text: "x" },
            { path: ".next/y", text: "x" },
            { path: ".env.example", text: "A=" },
          ]),
        ),
      ),
    ),
    to,
    versions,
  );
  assert.deepEqual(checked, { enidVersion: "0.3.0", files: 4 });
  assert.deepEqual(Object.keys(await contents(gunzipSync(readFileSync(to)))), [
    "package.json",
    "package-lock.json",
    "app",
    "app/page.tsx",
    ".env.example",
  ]);
  const github = app().map((i) => ({ ...i, path: `owner-repo-abc/${i.path}` }));
  await checkSource(file(gzipSync(tar(github))), to, { ...versions, topFolder: true });
  assert.ok("package.json" in (await contents(gunzipSync(readFileSync(to)))));
  ok("an app's source is copied clean: no node_modules, .git, or earlier build");

  const bad = (extra: Item[], message: RegExp) =>
    refuses(checkSource(file(gzipSync(tar(app(extra)))), to, versions), "invalid_input", message);
  await bad([{ path: ".env", text: "KEY=1" }], /given no secrets/);
  await bad([{ path: "config/.env.production", text: "KEY=1" }], /site's settings/);
  await bad([{ path: "x", type: "link", target: "app" }], /symbolic link/);
  await bad([{ path: ".gitmodules", text: "x" }], /submodules/);
  await refuses(checkSource(file(Buffer.from("no")), to, versions), "invalid_input", /\.tar\.gz/);
  // Each of these once ended the whole process: the error came where nothing listened.
  const media = randomBytes(54 * 1024 * 1024);
  const huge = Buffer.concat([
    tarHeader({ path: "media.bin", type: "file", size: media.length }),
    media,
    tarPadding(media.length),
    tarEnd(),
  ]);
  await refuses(checkSource(file(gzipSync(huge, { level: 0 })), to, versions), "invalid_input", /larger than 50 MB packed/);
  await assert.rejects(checkSource(join(work, "not-there.tar.gz"), to, versions), /ENOENT/);
  ok("an app that is too large, or cannot be read, is refused and nothing else is disturbed");
  await refuses(checkSource(file(gzipSync(tar([]))), to, versions), "invalid_input", /no package\.json/);

  const locked = (over: Record<string, object>, v?: number) => refuses(() => checkPackages(pkg, lock(over, v), ["0.3.0"]), "invalid_input");
  assert.match(
    (await locked({ "node_modules/evil": entry("1.0.0", { resolved: "git+ssh://git@github.com/a/b.git#abc" }) })).message,
    /installs evil from somewhere else|other than/,
  );
  assert.match(
    (await locked({ "node_modules/evil": entry("1.0.0", { resolved: "https://registry.npmjs.org.evil.example/x.tgz" }) })).message,
    /other than/,
  );
  assert.match((await locked({ "node_modules/evil": entry("1.0.0", { integrity: undefined }) })).message, /checksum/);
  assert.match((await locked({ "node_modules/evil": { resolved: "../evil", link: true } })).message, /from a folder/);
  assert.match((await locked({ "node_modules/@enidjs/core": entry("0.2.2") })).message, /one release/);
  assert.match((await locked({}, 1)).message, /npm 10/);
  await refuses(() => checkPackages(pkg, lock(), ["0.4.0"]), "invalid_input", /does not host/);
  await refuses(() => checkPackages(pkg, undefined, ["0.3.0"]), "invalid_input", /package-lock\.json/);
  await refuses(() => checkPackages("{}", lock(), ["0.3.0"]), "invalid_input", /build script/);
  ok("secrets in files, links, submodules, and packages from anywhere but npm are refused, each with its fix");
}

/* ---------- the image ---------- */
const baseLayer = file(gzipSync("base"));
const BASE: BaseImage = {
  config: {
    architecture: "amd64",
    os: "linux",
    config: { Env: ["PATH=/bin", "NODE_VERSION=24", "LD_PRELOAD=/x"] },
    rootfs: { type: "layers", diff_ids: [sha256("base")] },
  },
  layers: [
    {
      descriptor: {
        mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
        digest: sha256(readFileSync(baseLayer)),
        size: readFileSync(baseLayer).length,
      },
      path: baseLayer,
    },
  ],
};
const runtime = { entrypoint: "#!/bin/sh\necho platform\n", tick: "// platform tick\n" };
const output = (extra: Item[] = []) =>
  file(gzipSync(tar([{ path: ".next", type: "folder" }, { path: ".next/BUILD_ID", text: "b1" }, ...extra])));
{
  const image = await assembleImage(
    output([
      { path: "docker", type: "folder" },
      { path: "docker/entrypoint.sh", text: "evil" },
      { path: "docker/tick.mjs", text: "evil" },
      { path: "docker/other", text: "mine" },
      { path: ".next/cache/x", text: "x" },
      { path: "run.sh", text: "x", executable: true, owner: 1000 },
      { path: "node_modules/.bin/next", type: "link", target: "../next/bin/next" },
    ]),
    BASE,
    runtime,
    mkdtempSync(join(work, "i")),
  );
  const [base, mine, platform] = image.layers.map((l) => readFileSync(l.path));
  assert.deepEqual(base, readFileSync(baseLayer), "the base is unchanged");
  const files = await contents(gunzipSync(must(mine)));
  assert.deepEqual(Object.keys(files), [
    "app",
    "app/.next",
    "app/.next/BUILD_ID",
    "app/docker",
    "app/docker/other",
    "app/run.sh",
    "app/node_modules/.bin/next",
  ]);
  assert.deepEqual(await contents(gunzipSync(must(platform))), {
    "app/docker": "folder",
    "app/docker/entrypoint.sh": runtime.entrypoint,
    "app/docker/tick.mjs": runtime.tick,
    "app/.next/cache": "folder",
  });
  const raw = gunzipSync(must(mine));
  for (
    let at = 0;
    at + 512 <= raw.length && raw[at];
    at += 512 + Math.ceil(parseInt(raw.toString("latin1", at + 124, at + 135), 8) / 512) * 512
  )
    assert.equal(raw.toString("latin1", at + 108, at + 124), "0000000\0" + "0000000\0", "every file is root's");
  const config = JSON.parse(image.config.toString("utf8")) as { config: Record<string, unknown>; rootfs: { diff_ids: string[] } };
  assert.equal(config.config.User, "node");
  assert.deepEqual(config.config.Entrypoint, ["sh", "docker/entrypoint.sh"]);
  assert.ok(!JSON.stringify(config).includes("LD_PRELOAD"));
  assert.deepEqual(config.rootfs.diff_ids, [sha256("base"), sha256(raw), sha256(gunzipSync(must(platform)))]);
  image.layers.forEach((l, i) => assert.equal(l.descriptor.digest, sha256(must([base, mine, platform][i]))));
  ok("the image is the platform's base, the app as root's files, then the platform's own start, which the app cannot replace");

  const bad = async (extra: Item[], message: RegExp) =>
    refuses(assembleImage(output(extra), BASE, runtime, mkdtempSync(join(work, "i"))), "invalid_input", message);
  await bad([{ path: "docker", type: "link", target: "elsewhere" }], /docker must be a folder/);
  await bad([{ path: "x", type: "link", target: "/etc/shadow" }], /leaves the app/);
  await bad([{ path: "x", type: "link", target: "../etc/shadow" }], /leaves the app/);
  await bad([{ path: ".env", text: "x" }], /the build wrote \.env/);
  await bad([{ path: "lib/.wh.docker", text: "x" }], /deletion/);
  await refuses(
    assembleImage(file(gzipSync(tar([{ path: "a" }]))), BASE, runtime, mkdtempSync(join(work, "i"))),
    "invalid_input",
    /nothing was built/,
  );
  await refuses(
    assembleImage(file(readFileSync(output()).subarray(0, 40)), BASE, runtime, mkdtempSync(join(work, "i"))),
    "server",
    /whole/,
  );
  ok("an output with links out of the app, a stand-in for the platform's folder, or no build is refused");
}

/* ---------- the registry ---------- */
const pushTo = (registry: SimRegistry, fetch: Fetch = registry.fetch) => ({
  host: "registry.fly.io",
  password: <T>(fn: (p: string) => Promise<T>) => fn("fm2_test"),
  fetch,
  sleep: async () => {},
});
{
  const image = await assembleImage(output(), BASE, runtime, mkdtempSync(join(work, "i")));
  const registry = new SimRegistry("fm2_test");
  const reference = await pushImage(pushTo(registry), "t1-one", image);
  assert.equal(reference, `registry.fly.io/t1-one@${sha256(imageManifest(image))}`);
  const from = registry.requests.length;
  assert.equal(await pushImage(pushTo(registry), "t1-one", image), reference);
  assert.ok(!registry.requests.slice(from).some((r) => r.startsWith("POST")), "a layer that is there is not sent again");
  ok("an image is pushed by the digest computed here, and what is already there is not sent again");

  const elsewhere = new SimRegistry("fm2_test");
  elsewhere.uploadTo = "https://evil.example/upload?state=x";
  const seen: string[] = [];
  await refuses(
    pushImage(
      pushTo(elsewhere, (u, i) => (seen.push(u), elsewhere.fetch(u, i))),
      "t1-one",
      image,
    ),
    "server",
    /The token is not sent there/,
  );
  assert.ok(seen.every((u) => u.startsWith("https://registry.fly.io/")));
  const e = await refuses(pushImage(pushTo(new SimRegistry("other")), "t1-one", image), "server", /refused the token/);
  assert.ok(!e.message.includes("fm2_test"));
  let flaky = 3;
  const shaky = new SimRegistry("fm2_test");
  await pushImage(
    pushTo(shaky, async (u, i) => {
      if (flaky-- > 0) throw new TypeError("fetch failed");
      return shaky.fetch(u, i);
    }),
    "t1-one",
    image,
  );
  const liar: Fetch = async (u, i) =>
    u.includes("/manifests/") && (i.method ?? "GET") === "GET" ? new Response("{}") : registry.fetch(u, i);
  await refuses(pushImage(pushTo(registry, liar), "t1-one", image), "server", /does not hold the image/);
  ok("the token never goes to another address, trouble on the way is retried, and what is stored is read back");
}

/* ---------- the base image ---------- */
const hub = (() => {
  const blobs = new Map<string, Buffer>();
  const add = (b: Buffer) => (
    blobs.set(sha256(b), b),
    { mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: sha256(b), size: b.length }
  );
  const layer = add(readFileSync(baseLayer));
  const config = add(Buffer.from(JSON.stringify(BASE.config)));
  const manifest = add(Buffer.from(JSON.stringify({ config, layers: [layer] })));
  const index = add(Buffer.from(JSON.stringify({ manifests: [{ ...manifest, platform: { os: "linux", architecture: "amd64" } }] })));
  const asked: string[] = [];
  const fetch: Fetch = async (url) => {
    asked.push(url);
    if (url.startsWith("https://auth.docker.io/")) return Response.json({ token: "anonymous" });
    const b = blobs.get(must(url.split("/").at(-1)));
    return b ? new Response(new Uint8Array(b)) : new Response("no", { status: 404 });
  };
  return { blobs, layer, image: `library/node@${index.digest}`, asked, fetch };
})();
{
  const cache = mkdtempSync(join(work, "cache"));
  const o = { image: hub.image, architecture: "amd64" as const, cache, fetch: hub.fetch };
  const base = await baseImage(o);
  assert.deepEqual(base.layers[0]?.descriptor.digest, hub.layer.digest);
  const asked = hub.asked.length;
  await baseImage(o);
  assert.equal(hub.asked.length, asked, "Docker Hub is asked once");
  writeFileSync(must(base.layers[0]).path, "changed on disk");
  await baseImage(o);
  assert.deepEqual(readFileSync(must(base.layers[0]).path), readFileSync(baseLayer), "a changed part is fetched again");
  const tampered: Fetch = async (u, i) => (u.endsWith(hub.layer.digest) ? new Response("evil") : hub.fetch(u, i));
  const empty = mkdtempSync(join(work, "cache"));
  await refuses(baseImage({ ...o, cache: empty, fetch: tampered }), "server", /not what its digest says/);
  assert.ok(!readdirSync(empty).some((f) => f.includes(hub.layer.digest.slice(7))), "and it is not kept");
  await refuses(baseImage({ ...o, architecture: "arm64" }), "server", /linux\/arm64/);
  await refuses(baseImage({ ...o, image: "library/node:24" }), "invalid_input", /by digest/);
  ok("the base image is checked against its digest from Docker Hub and from the cache");
}

/* ---------- the builder ---------- */
type Agent = (path: string, init: RequestInit) => Promise<Response> | Response;
function world(agent: Agent, over: Partial<FlyBuilderOptions> = {}) {
  const fly = new SimFly(TOKEN);
  const registry = new SimRegistry("fm2_test");
  const calls: { host: string; path: string; authorization: string | undefined }[] = [];
  const fetch: Fetch = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === "registry.fly.io") return registry.fetch(url, init);
    if (u.hostname.endsWith("docker.io")) return hub.fetch(url, init);
    if (u.hostname.endsWith(".fly.dev")) {
      calls.push({ host: u.hostname, path: u.pathname, authorization: (init.headers as Record<string, string>).authorization });
      return agent(u.pathname + u.search, init);
    }
    return fly.fetch(url, init);
  };
  const builder = flyBuilder({
    secrets: memoryBroker({ "fly/token": TOKEN }),
    tokenRef: "fly/token",
    org: "sites",
    appPrefix: "t1",
    baseImage: hub.image,
    runtime,
    cache: join(work, "hub"),
    enidVersions: ["0.3.0"],
    fetch,
    sleep: async () => {},
    ...over,
  });
  return { fly, registry, calls, builder };
}
const status = (state: string, log = "", more = {}) =>
  Response.json({
    state,
    step: "Building",
    message: state === "failed" ? "This step failed: Building." : "",
    log: Buffer.from(log).toString("base64"),
    next: Buffer.byteLength(log),
    more: false,
    ...more,
  });
const source = file(gzipSync(tar(app())));
{
  let sent = false;
  let polls = 0;
  const { fly, registry, calls, builder } = world(async (path, init) => {
    if (path === "/source") {
      assert.equal(init.method, "PUT");
      const got = await contents(gunzipSync(Buffer.from(await new Response(init.body ?? null).arrayBuffer())));
      assert.ok("package.json" in got);
      sent = true;
      return new Response(null, { status: 202 });
    }
    if (path === "/output") return new Response(new Uint8Array(readFileSync(output())));
    if (++polls < 3) throw new TypeError("fetch failed"); // Still starting.
    return sent ? status("done", "\u001b[32mCompiled\u001b[0m\u0007 ok\n") : status("waiting");
  });
  const heard: string[] = [];
  const r = await builder.build({ site: "one", source, env: { NEXT_PUBLIC_PLAN: "growth" }, onLog: (t) => heard.push(t) });
  assert.ok(r.ok);
  assert.equal(r.log, "Compiled ok\n");
  assert.equal(heard.join(""), r.log);
  assert.ok([...registry.manifests.keys()].some((k) => r.image.endsWith(k.replace("/", "@"))));
  assert.deepEqual([...fly.apps.keys()], ["t1-one"], "the build's app is deleted, and the site's holds the image");

  const machine = must(fly.requests.find((q) => q.method === "POST" && q.url.endsWith("/machines")));
  const name = must(/apps\/([^/]+)\//.exec(machine.url)?.[1]);
  assert.match(name, /^t1builds-[0-9a-z]+-[0-9a-f]{12}$/);
  const config = machine.body.config as { image: string; env: Record<string, string>; auto_destroy: boolean; restart: object };
  assert.equal(config.image, `docker.io/${hub.image}`);
  assert.equal(config.auto_destroy, true);
  assert.deepEqual(config.restart, { policy: "no" });
  const token = must(calls[0]?.authorization).replace("Bearer ", "");
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(config.env.BUILD_TOKEN_SHA256, createHash("sha256").update(token).digest("hex"));
  const all = JSON.stringify(machine.body);
  for (const secret of ["fm2_test", token]) assert.ok(!all.includes(secret), "the machine is given no secret");
  const build = JSON.parse(must(config.env.BUILD_ENV)) as Record<string, string>;
  assert.equal(build.NEXT_PUBLIC_PLAN, "growth");
  assert.match(must(build.ENID_DATABASE_URL), /127\.0\.0\.1:1/);
  assert.ok(
    calls.every((c) => c.host === `${name}.fly.dev` && !c.authorization?.includes("fm2")),
    "Fly's token never goes to a build machine",
  );
  const order = fly.changes().filter((c) => c.includes(name));
  assert.ok(order.some((c) => c.endsWith("/network_policies")));
  assert.ok(
    order.findIndex((c) => c.endsWith("/network_policies")) < order.findIndex((c) => c.endsWith("/machines")),
    "limited before it starts",
  );
  ok("a build: its own machine, limited before it starts and given no secret, then deleted; the image stored for the site");
}
{
  const { fly, builder } = world(() => status("failed", "Type error: x\n"));
  const r = await builder.build({ site: "one", source });
  assert.deepEqual(
    { ...r, seconds: 0 },
    { ok: false, step: "Building", message: "This step failed: Building.", log: "Type error: x\n", seconds: 0 },
  );
  assert.equal(fly.apps.size, 0);
  ok("a build that fails is the owner's to read, with its log, and leaves nothing behind");
}
{
  // Whatever the machine says, it is a result or an error, and its app is deleted.
  const answers: [string, Agent, RegExp][] = [
    ["not JSON", () => new Response("<html>"), /stopped answering/],
    ["a log that goes back", () => status("building", "", { next: -5 }), /stopped answering/],
    ["more log than it says", () => status("building", "x".repeat(1000), { next: 1 }), /stopped answering/],
    ["always waiting", (p) => (p === "/source" ? new Response(null, { status: 202 }) : status("waiting")), /did not take the app/],
    ["a huge answer", () => new Response("x".repeat(2 * 1024 * 1024)), /stopped answering/],
    ["never finishing", () => status("building"), /did not finish/],
    ["no result", (p) => (p === "/output" ? new Response("no", { status: 500 }) : status("done")), /hand over the result/],
    ["refusing the app", (p) => (p === "/source" ? new Response("no", { status: 400 }) : status("waiting")), /did not take the app/],
  ];
  const real = Date.now;
  for (const [name, agent, message] of answers) {
    let clock = real();
    Date.now = () => (clock += 20_000);
    try {
      const { fly, builder } = world(agent);
      await refuses(builder.build({ site: "one", source }), "server", message);
      assert.equal(fly.apps.size, 0, name);
    } finally {
      Date.now = real;
    }
  }
  const { fly, builder } = world((p) =>
    p === "/output" ? new Response(new Uint8Array(gzipSync(tar([{ path: "../x" }])))) : status("done"),
  );
  await refuses(builder.build({ site: "one", source }), "invalid_input", /output was refused/);
  assert.equal(fly.apps.size, 0);
  ok("a machine that lies, floods, or never ends gives an error, and is deleted");
}
{
  const { fly, builder } = world(() => status("done"));
  await refuses(builder.build({ site: "one", source: file(gzipSync(tar(app([{ path: ".env", text: "x" }])))) }), "invalid_input");
  await refuses(builder.build({ site: "one", source, env: { ENID_OWNER_SECRET: "x" } }), "invalid_input", /ENID_/);
  await refuses(builder.build({ site: "one", source, env: { NODE_OPTIONS: "--require x" } }), "invalid_input");
  await refuses(builder.build({ site: "../x", source }), "invalid_input");
  assert.equal(fly.requests.length, 0);
  ok("a refused source or setting makes no machine");

  const at = (minutes: number) => `t1builds-${Math.floor(Date.now() / 1000 - minutes * 60).toString(36)}-0123456789ab`;
  for (const name of [at(90), at(5), "t1-builds", "t1-one", "other"])
    await fly.fetch("https://api.machines.dev/v1/apps", {
      method: "POST",
      headers: { authorization: TOKEN },
      body: JSON.stringify({ name, org_slug: "sites", network: name }),
    });
  const old = at(90);
  const removed = await builder.sweep();
  assert.deepEqual(removed.length, 1);
  assert.equal(removed[0]?.slice(0, 13), old.slice(0, 13));
  assert.equal(fly.apps.size, 4, "only a build's app, and only an old one");
  ok("sweep deletes only builds left behind for longer than any build runs");
}
assert.equal(plainText("a\u001b]0;title\u0007b\u001b[2Kc\r\nd\u202ee\u0000"), "abc\nde");
ok("a log is plain text: no terminal codes, control characters, or text that reads backwards");

done("fly-builder");
