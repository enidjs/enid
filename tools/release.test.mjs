/**
 * The release tools themselves (BUILD_PLAN M2-9), found by rehearsing 0.1.0:
 *   - tools/publish.mjs publishes every package in packages/, dependencies first (it once listed
 *     them by hand and left out @enidjs/starter-marketing, which the marketing template needs);
 *   - tools/release-check.mjs --publish checks the range create-enid-app writes, not only enid
 *     init's, and refuses a tag push from a private repository (npm refuses its provenance);
 *   - release.yml rehearses by hand without the npm environment, and publishes only from a tag;
 *   - tools/publish.mjs asks npm before uploading and prints npm's reason when it refuses trusted
 *     publishing (0.2.1 failed with a bare "ENEEDAUTH need auth").
 * release-check.mjs is run against small fixture repositories, each with one planted mistake.
 * Run: node tools/release.test.mjs (in pnpm test, as part of test:release).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { publishOrder, trustedPublishingProblem } from "./publish.mjs";
import { parseYaml } from "./yaml.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`ok  ${name}`);
};
const scratch = mkdtempSync(join(tmpdir(), "enid-release-test-"));
const write = (root, path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const manifestOf = (dir) => JSON.parse(readFileSync(join(repo, "packages", dir, "package.json"), "utf8"));

try {
  /* ---------- publishOrder: every package, dependencies first ---------- */
  const dirs = readdirSync(join(repo, "packages"), { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(repo, "packages", d.name, "package.json")))
    .map((d) => d.name);
  const order = publishOrder(repo);
  assert.deepEqual([...order].sort(), [...dirs].sort(), "tools/publish.mjs must publish every directory in packages/");
  assert.ok(order.includes("starter-marketing"), "create-enid-app --template marketing depends on @enidjs/starter-marketing");
  const dirOf = new Map(order.map((d) => [manifestOf(d).name, d]));
  for (const [i, dir] of order.entries()) {
    const m = manifestOf(dir);
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"])
      for (const dep of Object.keys(m[field] ?? {}))
        if (dirOf.has(dep) && dirOf.get(dep) !== dir)
          assert.ok(order.indexOf(dirOf.get(dep)) < i, `${m.name} is published before its dependency ${dep}`);
  }
  ok(`publishOrder: all ${order.length} packages, each after the packages it depends on`);

  const fake = join(scratch, "order");
  const pkg = (dir, name, dependencies = {}) => write(fake, `packages/${dir}/package.json`, JSON.stringify({ name, dependencies }));
  pkg("a", "@x/a", { "@x/c": "workspace:*", zod: "^4" });
  pkg("b", "@x/b");
  pkg("c", "@x/c", { "@x/b": "workspace:*" });
  mkdirSync(join(fake, "packages/notes")); // no package.json: not a package
  assert.deepEqual(publishOrder(fake), ["b", "c", "a"]);
  pkg("b", "@x/b", { "@x/a": "workspace:*" });
  assert.throws(() => publishOrder(fake), /cycle/);
  ok("publishOrder: a chain is ordered, a directory without package.json is skipped, a cycle is refused");

  /* ---------- release-check --publish, on fixture repositories ---------- */
  const NOTICE = "**Pre-1.0.** Early development.\n";
  const fixture = (name, change = {}) => {
    const root = join(scratch, name);
    for (const [dir, n] of [
      ["cli", "@enidjs/cli"],
      ["create-enid-app", "create-enid-app"],
    ]) {
      const manifest = {
        name: n,
        version: "0.1.0",
        license: "Apache-2.0",
        files: ["src"],
        engines: { node: ">=24" },
        repository: { type: "git", url: "git+https://github.com/enidjs/enid.git", directory: `packages/${dir}` },
        ...(change.noHomepage ? {} : { homepage: "https://enidjs.org" }),
        publishConfig: { access: "public" },
      };
      write(root, `packages/${dir}/package.json`, JSON.stringify(manifest));
      write(root, `packages/${dir}/README.md`, NOTICE);
    }
    write(root, "README.md", NOTICE);
    write(root, "SPEC.md", "Run `npx @enidjs/cli init`.\n");
    write(root, "packages/next/docs/quickstart.md", "Run `npx @enidjs/cli init`.\n");
    write(root, "packages/core/src/constants.ts", "// O1: closed\n");
    write(root, "packages/cli/src/init.ts", 'const version = options.enidVersion ?? "^0.1.0";\n');
    write(root, "packages/create-enid-app/src/main.ts", change.createRange ?? 'const version = options.enidVersion ?? "^0.1.0";\n');
    write(root, "SECURITY.md", "Email [security@example.test](mailto:security@example.test).\n\n| 0.1.x | Yes |\n");
    write(root, "CODE_OF_CONDUCT.md", "Report to [conduct@example.test](mailto:conduct@example.test).\n");
    write(root, "event.json", JSON.stringify({ repository: { full_name: "enidjs/enid", private: change.private ?? false } }));
    mkdirSync(join(root, "tools"), { recursive: true });
    copyFileSync(join(repo, "tools/release-check.mjs"), join(root, "tools/release-check.mjs"));
    return root;
  };
  const check = (root, eventName = "push") => {
    // Only what the check reads from Actions, so a run inside CI tests the fixture, not the CI's tag.
    const ACTIONS = new Set(["GITHUB_ACTIONS", "GITHUB_REF_TYPE", "GITHUB_REF_NAME"]);
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !ACTIONS.has(k))),
      GITHUB_REPOSITORY: "enidjs/enid",
      RELEASE_TAG: "v0.1.0",
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: join(root, "event.json"),
    };
    const r = spawnSync(process.execPath, [join(root, "tools/release-check.mjs"), "--publish"], { cwd: root, encoding: "utf8", env });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  };

  const good = check(fixture("good"));
  assert.equal(good.status, 0, `a complete fixture must pass:\n${good.out}`);
  assert.match(good.out, /ready to publish 0\.1\.0/);
  ok("release-check --publish passes a complete repository");

  const stale = check(fixture("stale-range", { createRange: 'const version = options.enidVersion ?? "^0.0.0";\n' }));
  assert.notEqual(stale.status, 0);
  assert.match(stale.out, /packages\/create-enid-app\/src\/main\.ts writes "\^0\.0\.0".*must be "\^0\.1\.0"/);
  ok("release-check --publish refuses a create-enid-app that writes another release's range");

  const priv = fixture("private", { private: true });
  const pushed = check(priv, "push");
  assert.notEqual(pushed.status, 0);
  assert.match(pushed.out, /enidjs\/enid is private.*Make it public/);
  assert.equal(check(priv, "workflow_dispatch").status, 0, "a hand-run rehearsal of a private repository is allowed");
  ok("release-check --publish refuses a tag push from a private repository, and allows the rehearsal");

  const bare = check(fixture("no-homepage", { noHomepage: true }));
  assert.notEqual(bare.status, 0);
  assert.match(bare.out, /packages\/cli\/package\.json: set "homepage" to an https address/);
  ok("release-check --publish refuses a package without an https homepage");

  /* ---------- release-prepare: version, repository, and --homepage on every package ---------- */
  const prep = join(scratch, "prepare");
  write(prep, "packages/a/package.json", JSON.stringify({ name: "@x/a", version: "0.0.0", private: true }));
  write(prep, "packages/b/package.json", JSON.stringify({ name: "create-x", version: "0.0.0", private: true }));
  mkdirSync(join(prep, "tools"), { recursive: true });
  copyFileSync(join(repo, "tools/release-prepare.mjs"), join(prep, "tools/release-prepare.mjs"));
  const prepare = (...args) =>
    spawnSync(process.execPath, [join(prep, "tools/release-prepare.mjs"), "--version", "0.1.0", "--repo", "enidjs/enid", ...args], {
      encoding: "utf8",
    });
  assert.equal(prepare("--homepage", "http://enidjs.org").status, 2, "a homepage that is not https is refused");
  assert.equal(prepare("--homepage", "https://enidjs.org").status, 0);
  const a = JSON.parse(readFileSync(join(prep, "packages/a/package.json"), "utf8"));
  const b = JSON.parse(readFileSync(join(prep, "packages/b/package.json"), "utf8"));
  assert.deepEqual(
    { version: a.version, private: a.private, homepage: a.homepage, access: a.publishConfig?.access, repository: a.repository },
    {
      version: "0.1.0",
      private: undefined,
      homepage: "https://enidjs.org",
      access: "public",
      repository: { type: "git", url: "git+https://github.com/enidjs/enid.git", directory: "packages/a" },
    },
  );
  assert.equal(b.homepage, "https://enidjs.org");
  assert.equal(b.publishConfig, undefined, "an unscoped package is public already");
  assert.equal(prepare().status, 0);
  assert.equal(
    JSON.parse(readFileSync(join(prep, "packages/a/package.json"), "utf8")).homepage,
    "https://github.com/enidjs/enid/tree/main/packages/a#readme",
    "without --homepage, each package's README on GitHub",
  );
  ok("release-prepare sets the version, repository, and access, and --homepage (https only) on every package");

  /* ---------- release.yml: rehearse by hand, publish only from a tag ---------- */
  const wf = parseYaml(readFileSync(join(repo, ".github/workflows/release.yml"), "utf8"));
  const { rehearse, publish } = wf.jobs;
  assert.match(publish.if ?? "", /github\.event_name == 'push'/, "the publish job runs only on a push");
  assert.match(publish.if ?? "", /refs\/tags\/v/, "the publish job runs only from a v* tag");
  assert.equal(publish.environment, "npm");
  assert.ok(!JSON.stringify(publish.steps).includes("DRY_RUN"), "the publish job never dry-runs: the rehearse job does");
  assert.match(rehearse?.if ?? "", /workflow_dispatch/, "a hand run rehearses");
  assert.equal(rehearse.environment, undefined, "the rehearsal needs no environment: the npm environment admits only v* tags");
  assert.equal(rehearse.permissions, undefined, "the rehearsal takes only the workflow's read permission (no id-token)");
  assert.ok(!JSON.stringify(rehearse).includes("secrets."), "the rehearsal uses no secret");
  const step = rehearse.steps.find((s) => s.run === "node tools/publish.mjs");
  assert.equal(step?.env?.DRY_RUN, "1", "the rehearsal runs tools/publish.mjs with DRY_RUN=1");
  assert.equal(rehearse.needs, "verify");
  ok("release.yml: a hand run rehearses without the npm environment; only a v* tag publishes");
  /* ---------- trusted publishing: npm's reason, not "need auth" ---------- */
  {
    const env = {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      GITHUB_REPOSITORY: "enidjs/enid",
    };
    const fakeFetch = (exchange) => {
      const calls = [];
      const fetch = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        if (String(url).startsWith("https://actions.example/")) {
          return { ok: true, status: 200, json: async () => ({ value: "github-id-token" }) };
        }
        return exchange;
      };
      return { calls, fetch };
    };

    const accepted = fakeFetch({ ok: true, status: 201, json: async () => ({ token: "npm-publish-token" }) });
    assert.equal(await trustedPublishingProblem("@enidjs/core", { env, fetch: accepted.fetch }), null);
    const [idCall, exchangeCall] = accepted.calls;
    assert.equal(new URL(idCall.url).searchParams.get("audience"), "npm:registry.npmjs.org", "the OIDC token is asked for npm's audience");
    assert.equal(idCall.init.headers.authorization, "Bearer request-token");
    assert.equal(
      exchangeCall.url,
      "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@enidjs%2fcore",
      "a scoped name is escaped as npm escapes it",
    );
    assert.equal(exchangeCall.init.method, "POST");
    assert.equal(exchangeCall.init.headers.authorization, "Bearer github-id-token");

    const refused = fakeFetch({ ok: false, status: 404, json: async () => ({ message: "No matching trusted publisher found" }) });
    const problem = await trustedPublishingProblem("@enidjs/core", { env, fetch: refused.fetch });
    assert.match(problem, /@enidjs\/core: npm refused trusted publishing \(HTTP 404: No matching trusted publisher found\)/);
    assert.match(problem, /repository enidjs\/enid, workflow release\.yml, environment npm/, "the message says what to set on npmjs.com");
    assert.ok(!problem.includes("github-id-token") && !problem.includes("request-token"), "no token reaches the message");

    const noBody = fakeFetch({
      ok: false,
      status: 401,
      json: async () => {
        throw new SyntaxError("not JSON");
      },
    });
    assert.match(
      await trustedPublishingProblem("create-enid-app", { env, fetch: noBody.fetch }),
      /create-enid-app: npm refused trusted publishing \(HTTP 401\)/,
    );

    const noIdentity = await trustedPublishingProblem("@enidjs/core", {
      env: {},
      fetch: async () => assert.fail("nothing is fetched without an OIDC identity"),
    });
    assert.match(noIdentity, /id-token: write/);
    ok("publish.mjs: asks npm before uploading, and a refusal says what to set on npmjs.com, without a token");
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`\n${passed} checks passed`);
