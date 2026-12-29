/**
 * create-enid-app --template marketing (BUILD_PLAN M3-14): the marketing starter as a new app that
 * runs in production with docker compose up. This checks the files it writes and the container
 * entrypoint's refusal to start without its values (review focus 4); tools/starter-e2e.mjs runs
 * the whole thing in Docker (A3.1).
 *
 * create-enid-app --template blank (Nidlo v1): the blank starter with the same production
 * setup; tools/pack-install.test.mjs builds it from the packed packages and serves its page.
 *
 * create-enid-app --template app (Track A3): a todo app as graph data in enid/app.json, with
 * visitors' sign-up on and the same production setup; packages/next/test/app-starter.test.ts runs
 * it on next dev, from sign-up to an agent's change.
 * Run: tsx test/template.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, main } from "../src/main";
import { APP_HOME, appGraph } from "../src/app";
import { BUILTIN_INSTALLS } from "../src/agents";
import { STARTERS } from "../src/starters";
import { siteNameOf, websiteGraph } from "../src/website";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const root = mkdtempSync(join(tmpdir(), "enid-template-"));
const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");

/** Runs the entrypoint's check with exactly this environment (and a PATH). */
function check(dir: string, vars: Record<string, string>, scope?: "app" | "setup") {
  return spawnSync("sh", [join(dir, "docker/entrypoint.sh"), "check", ...(scope ? [scope] : [])], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...vars },
  });
}
/** The environment without these names. */
const without = (vars: Record<string, string>, ...names: string[]) =>
  Object.fromEntries(Object.entries(vars).filter(([k]) => !names.includes(k)));
const FULL = {
  POSTGRES_PASSWORD: "a".repeat(64),
  ENID_DB_PASSWORD: "b".repeat(64),
  ENID_ORG_ID: "0b7e4f63-5c51-4c43-9d43-3f1e2b9d7a10",
  ENID_PROJECT_ID: "6d2f0c1a-8e7b-4b5e-a1c2-9f3d4e5a6b70",
  ENID_RECORDS_KEY: "c".repeat(44),
  ENID_TICK_SECRET: "d".repeat(44),
  ENID_OWNER_SECRET: "e".repeat(44),
  ENID_PREVIEW_SECRET: "f".repeat(44),
  ENID_RESOURCE: "http://localhost:3000",
  ENID_TRUSTED_PROXIES: "1",
};

try {
  const plain = join(root, "plain-site");
  const site = join(root, "my-site");
  const plainFiles = await createApp(plain, { template: "minimal" });
  const files = await createApp(site, { template: "marketing", enidVersion: "^0.2.0" });
  const blank = join(root, "blank-site");
  const blankFiles = await createApp(blank, { template: "blank", enidVersion: "^0.2.0" });
  const todo = join(root, "todo-app");
  const appFiles = await createApp(todo, { template: "app", enidVersion: "^0.2.0" });

  await test("the marketing template writes the app plus its seed, Docker files, and starter assets", () => {
    const extra = files.filter((f) => !plainFiles.includes(f));
    assert.deepEqual(extra.sort(), [
      ".dockerignore",
      ".env.example",
      ".gitattributes",
      "Dockerfile",
      "actions/testimonials.ts",
      "compose.yaml",
      "docker/entrypoint.sh",
      "enid/agents.ts",
      "enid/seed.ts",
      "public/hero.svg",
    ]);
    // enid/site.ts and proxy.ts are the template's own, written before enid init (which leaves them).
    for (const f of ["enid/site.ts", "proxy.ts"]) assert.ok(files.includes(f), f);
    assert.ok(!plainFiles.some((f) => f === "Dockerfile" || f === "enid/seed.ts"), "a plain app has no Docker files or seed");
  });

  // That starterGraph() starts the state pages noindex with draft facts is pinned in packages/starter-marketing/test.
  await test("the seed is starterGraph() and the Site Manager; the app uses PostgreSQL and the public address in production only", () => {
    const seed = read(site, "enid/seed.ts");
    assert.match(seed, /import \{ starterGraph \} from "@enidjs\/starter-marketing";/);
    assert.match(seed, /import \{ siteAgents \} from "\.\/agents";/);
    assert.match(seed, /export const initialGraph = \(\) => \(\{ \.\.\.starterGraph\(\), \.\.\.siteAgents \}\);/);
    // The one agent its owner talks to: it reads and proposes page changes, and publishes nothing.
    const agents = read(site, "enid/agents.ts");
    assert.deepEqual(agents.match(/"agent:[a-z-]+"/g), ['"agent:site-manager"']);
    assert.match(agents, /agent: "enid\.site-manager@1\.0\.0", grants: \["graph\.read","pages\.write"\], autonomy: "L1"/);
    const config = read(site, "enid/site.ts");
    assert.match(config, /initialGraph,/);
    assert.match(config, /embeds: STARTER_EMBEDS/);
    assert.match(config, /postgresAdapter\(await connectAsApp\(database\), orgId\)/);
    // next dev reads .env too, so dev must not reach the production database or claim its address.
    assert.match(config, /const database = production \? process\.env\.ENID_DATABASE_URL : undefined;/);
    assert.match(config, /\.\.\.\(production \? \{\} : \{ resource: `http:\/\/localhost:/);
    assert.match(read(site, "proxy.ts"), /enidProxy\(\{ imageHosts: \[\], embeds: STARTER_EMBEDS \}\)/, "the CSP allows the same players");
    const pkg = JSON.parse(read(site, "package.json")) as { dependencies: Record<string, string>; scripts: Record<string, string> };
    assert.equal(pkg.dependencies["@enidjs/starter-marketing"], "^0.2.0");
    assert.equal(pkg.dependencies["@enidjs/postgres"], "^0.2.0");
    assert.equal(pkg.dependencies["@enidjs/next"], "^0.2.0");
    assert.equal(pkg.scripts.setup, "enid-postgres setup");
  });

  await test("the hero image and the cite action are the reference site's", () => {
    for (const file of ["public/hero.svg", "actions/testimonials.ts"]) {
      const reference = fileURLToPath(new URL(`../../../apps/example-marketing/${file}`, import.meta.url));
      assert.equal(read(site, file), readFileSync(reference, "utf8"), file);
    }
    // enid init generates the conventions, so the app registers the action.
    assert.match(read(site, "enid.gen.ts"), /file: "actions\/testimonials\.ts"/);
  });

  await test("compose: PostgreSQL 17 with a volume and a healthcheck; setup, then the app; the tick every minute", () => {
    const compose = read(site, "compose.yaml");
    assert.match(compose, /^ {2}db:\n {4}image: postgres:17\n/m);
    assert.match(compose, /- db:\/var\/lib\/postgresql\/data/);
    assert.match(compose, /^volumes:\n {2}db:/m);
    assert.match(compose, /pg_isready -h 127\.0\.0\.1 /, "healthy only once the real server listens on TCP");
    assert.match(compose, /^x-site: &site\n {2}image: my-site-site\n {2}pull_policy: never$/m, "one image, built by check");
    assert.match(compose, /^ {2}setup:[\s\S]*?command: \["setup"\][\s\S]*?condition: service_healthy/m);
    assert.match(compose, /^ {2}app:[\s\S]*?command: \["start"\][\s\S]*?setup:\n {8}condition: service_completed_successfully/m);
    assert.match(compose, /^ {2}tick:[\s\S]*?command: \["tick"\]/m);
    assert.match(read(site, "docker/entrypoint.sh"), /sleep 60/);
    // The admin password reaches only the database and the one-shot setup, never the running app.
    const app = /^ {2}app:\n([\s\S]*?)(?=^ {2}\w+:\n)/m.exec(compose)?.[1] ?? "";
    assert.ok(app.length > 0, "the app service is in compose.yaml");
    assert.doesNotMatch(app, /POSTGRES_PASSWORD|ENID_DATABASE_ADMIN_URL/);
    // And setup gets only what it needs: no secret of the running app.
    const setup = /^ {2}setup:\n([\s\S]*?)(?=^ {2}\w+:\n)/m.exec(compose)?.[1] ?? "";
    assert.match(setup, /POSTGRES_PASSWORD/);
    assert.doesNotMatch(setup, /ENID_OWNER_SECRET|ENID_TICK_SECRET|ENID_RECORDS_KEY|ENID_PREVIEW_SECRET/);
    // Audit 4: the app gets its own preview secret from .env, so a preview lasts across restarts.
    assert.match(app, /^ {6}ENID_PREVIEW_SECRET: \$\{ENID_PREVIEW_SECRET:-\}$/m);
    // N3: the app's port is published on this machine only, never on every interface (Docker's
    // published ports go around ufw, and a direct client could write its own X-Forwarded-For).
    assert.match(app, /^ {4}ports:\n {6}- "127\.0\.0\.1:\$\{ENID_PORT:-3000\}:3000"$/m);
    assert.equal([...compose.matchAll(/^ {4}ports:/gm)].length, 1, "no other service publishes a port");
  });

  await test("secrets stay out of git and out of the image", () => {
    assert.match(read(site, ".gitignore"), /^\.env$/m);
    assert.match(read(site, ".gitignore"), /^\.enid\/\*\.identity\.\*\.json$/m, "dev visitor accounts stay out of git");
    const ignore = read(site, ".dockerignore");
    for (const line of ["node_modules", ".next", ".env", ".env.*", "!.env.example", ".npmrc", ".enid", ".git"])
      assert.ok(ignore.split("\n").includes(line), `.dockerignore has ${line}`);
    const example = read(site, ".env.example");
    for (const name of Object.keys(FULL)) assert.match(example, new RegExp(`^${name}=$`, "m"), `.env.example lists ${name}, empty`);
  });

  await test("with nothing set, the entrypoint stops and lists every value with how to make it", () => {
    const r = check(site, {});
    assert.equal(r.status, 1, r.stdout + r.stderr);
    for (const name of Object.keys(FULL)) assert.match(r.stderr, new RegExp(`^ {2}${name} `, "m"), `lists ${name}`);
    assert.match(r.stderr, /ENID_RECORDS_KEY +openssl rand -base64 32/);
    assert.match(r.stderr, /ENID_OWNER_SECRET +openssl rand -base64 32/);
    assert.match(r.stderr, /ENID_TICK_SECRET +openssl rand -base64 32/);
    assert.match(r.stderr, /ENID_PREVIEW_SECRET +openssl rand -base64 32/);
    assert.match(r.stderr, /POSTGRES_PASSWORD +openssl rand -hex 32/);
    assert.match(r.stderr, /ENID_ORG_ID +uuidgen/);
    assert.match(r.stderr, /cp \.env\.example \.env/);
  });

  await test("with one value missing, it names only that one; with all set, it passes", () => {
    const r = check(site, without(FULL, "ENID_OWNER_SECRET"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^ {2}ENID_OWNER_SECRET /m);
    assert.doesNotMatch(r.stderr, /^ {2}ENID_RECORDS_KEY /m);
    assert.equal(check(site, { ...FULL, ENID_TICK_SECRET: "   " }).status, 1, "blank counts as unset");
    const all = check(site, FULL);
    assert.equal(all.status, 0, all.stderr);
  });

  await test("the running app's check does not ask for the admin password, which it never holds", () => {
    const app = without(FULL, "POSTGRES_PASSWORD");
    assert.equal(check(site, app, "app").status, 0);
    assert.equal(check(site, app).status, 1, "setup still needs it");
  });

  await test("setup's check needs only the database values and the ids", () => {
    const r = check(
      site,
      without(
        FULL,
        "ENID_OWNER_SECRET",
        "ENID_TICK_SECRET",
        "ENID_PREVIEW_SECRET",
        "ENID_RECORDS_KEY",
        "ENID_RESOURCE",
        "ENID_TRUSTED_PROXIES",
      ),
      "setup",
    );
    assert.equal(r.status, 0, r.stderr);
  });

  await test("a value that is set but not valid is named, with what it must be", () => {
    const bad = (vars: Record<string, string>, name: string, why: RegExp) => {
      const r = check(site, { ...FULL, ...vars });
      assert.equal(r.status, 1, `${name} should be refused`);
      assert.match(r.stderr, new RegExp(`^ {2}${name} +${why.source}`, "m"));
    };
    // A password goes into a URL: / # ? % would break it, so only letters and digits are taken.
    bad({ ENID_DB_PASSWORD: `${"x".repeat(30)}/#?%` }, "ENID_DB_PASSWORD", /must be 24 to 128 letters and digits\. openssl rand -hex 32/);
    bad({ POSTGRES_PASSWORD: "short" }, "POSTGRES_PASSWORD", /must be 24 to 128 letters and digits/);
    bad({ ENID_OWNER_SECRET: "x".repeat(31) }, "ENID_OWNER_SECRET", /is shorter than 32 characters\. openssl rand -base64 32/);
    bad({ ENID_TICK_SECRET: "x".repeat(10) }, "ENID_TICK_SECRET", /is shorter than 32 characters/);
    bad({ ENID_ORG_ID: "my-org" }, "ENID_ORG_ID", /is not a UUID\. uuidgen/);
    bad(
      { ENID_RESOURCE: "https://www.example.com/site" },
      "ENID_RESOURCE",
      /must be an address like https:\/\/www\.example\.com, with no path/,
    );
    for (const hops of ["0", "17", "one", "1.5"])
      bad({ ENID_TRUSTED_PROXIES: hops }, "ENID_TRUSTED_PROXIES", /must be a number from 1 to 16\. the number of proxies/);
    assert.equal(
      check(site, without(FULL, "ENID_TRUSTED_PROXIES"), "app").status,
      1,
      "the app needs it: the rate limits read the visitor's address from it",
    );
    assert.equal(check(site, { ...FULL, ENID_ORG_ID: FULL.ENID_ORG_ID.toUpperCase() }).status, 0, "uuidgen's capitals are fine");
  });

  await test("main takes --template marketing and refuses an unknown template", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { cwd: root, out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    assert.equal(await main(["cli-site", "--template", "marketing"], io), 0, err.join("\n"));
    assert.match(out.join("\n"), /docker compose up/);
    assert.equal(await main(["other-site", "--template=shop"], io), 2);
    assert.match(
      err.join("\n"),
      /Unknown template "shop"\. The templates are: website, restaurant, salon, trades, marketing, blank, app, minimal\./,
    );
    assert.equal(await main(["third-site", "--template"], io), 2);
    assert.match(err.join("\n"), /--template needs a value: website, restaurant, salon, trades, marketing, blank, app, minimal\./);
    assert.equal(await main(["fourth-site", "--enid-version="], io), 2);
    assert.match(err.join("\n"), /--enid-version needs a range, e\.g\. --enid-version=\^0\.1\.0\./);
  });

  /* ---------- the starters for a kind of business ---------- */

  for (const starter of STARTERS)
    await test(`--template ${starter.id}: its graph and pictures, the built-in agents, and what a connected site may ask for`, async () => {
      const dir = join(root, `corner-${starter.id}`);
      const out: string[] = [];
      const io = { cwd: root, out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
      assert.equal(await main([`corner-${starter.id}`, "--template", starter.id], io), 0, out.join("\n"));
      const name = siteNameOf(`corner-${starter.id}`);
      assert.deepEqual(JSON.parse(read(dir, "enid/starter.json")), JSON.parse(JSON.stringify(starter.graph(name))));
      for (const [file, svg] of Object.entries(starter.images)) assert.equal(read(dir, `public/${file}`), svg);
      assert.match(read(dir, "enid/seed.ts"), /\.\.\.builtinAgents/);
      const config = read(dir, "enid/site.ts");
      for (const [what, { collection }] of Object.entries(starter.links))
        assert.ok(config.includes(`${what}: { collection: "${collection}" }`), `${what} in enid/site.ts`);
      assert.ok(JSON.parse(read(dir, "package.json")).dependencies["@enidjs/postgres"], "production runs on PostgreSQL");
      assert.match(read(dir, "README.md"), /## What you start with[\s\S]*Ready to connect with other sites/);
      for (const page of Object.values(starter.graph(name)).filter((x) => x.type === "page")) {
        const seo = (page.data as { seo: { title: string; description: string } }).seo;
        assert.ok(seo.title.length >= 10 && seo.title.length <= 60, seo.title);
        assert.ok(seo.description.length >= 50 && seo.description.length <= 160, seo.description);
      }
    });

  /* ---------- the website template, the default ---------- */

  await test("with no --template, the website: its graph, the built-in agents, a seed, and the Docker files", async () => {
    const dir = join(root, "corner-studio");
    const made = await createApp(dir, { enidVersion: "^0.2.0" });
    const extra = made.filter((f) => !plainFiles.includes(f));
    assert.deepEqual(extra.sort(), [
      ".dockerignore",
      ".env.example",
      ".gitattributes",
      "Dockerfile",
      "compose.yaml",
      "docker/entrypoint.sh",
      "enid/agents.ts",
      "enid/seed.ts",
      "enid/starter.json",
    ]);
    // The starter is the project's own data: the graph websiteGraph() builds, named for the folder.
    assert.equal(siteNameOf("corner-studio"), "Corner Studio");
    assert.deepEqual(JSON.parse(read(dir, "enid/starter.json")), JSON.parse(JSON.stringify(websiteGraph("Corner Studio"))));
    const seed = read(dir, "enid/seed.ts");
    assert.match(seed, /import starter from "\.\/starter\.json"/);
    assert.match(seed, /import \{ builtinAgents \} from "\.\/agents"/);
    assert.match(seed, /\.\.\.builtinAgents/);
    const config = read(dir, "enid/site.ts");
    assert.match(config, /initialGraph,/);
    assert.match(config, /titleTemplate: "%s \| Corner Studio"/);
    assert.match(config, /process\.env\.NODE_ENV === "production"/);
    const pkg = JSON.parse(read(dir, "package.json"));
    assert.ok(pkg.dependencies["@enidjs/postgres"], "production runs on PostgreSQL");
    assert.match(read(dir, "README.md"), /## What you start with/);
  });

  await test("the built-in agents are installed at L1 with only the grants each needs, and never publish or manage agents", () => {
    const agents = read(join(root, "corner-studio"), "enid/agents.ts");
    assert.equal(BUILTIN_INSTALLS.length, 3);
    for (const install of BUILTIN_INSTALLS) {
      assert.match(agents, new RegExp(`"${install.node}"`), install.node);
      assert.match(agents, new RegExp(`agent: "${install.agent.replaceAll(".", "\\.")}"`), install.agent);
      assert.ok(agents.includes(`grants: ${JSON.stringify(install.grants)}`), `${install.node} grants`);
      for (const never of ["publish", "agents.manage", "modules.write", "components.write", "secrets.manage"]) {
        assert.ok(!(install.grants as readonly string[]).includes(never), `${install.node} has no ${never}`);
      }
    }
    assert.equal(agents.match(/autonomy: "L1"/g)?.length, 3, "every install proposes; a person publishes");
    assert.doesNotMatch(agents, /autonomy: "L[23]"/);
  });

  await test("the website's pages have a unique title and description the SEO scan accepts, and no colour outside the theme", () => {
    const graph = websiteGraph("Corner Studio");
    const pages = Object.values(graph).filter((n) => n.type === "page");
    assert.ok(pages.length >= 4);
    const titles = new Set<string>();
    const descriptions = new Set<string>();
    for (const page of pages) {
      const seo = (page.data as { seo: { title: string; description: string } }).seo;
      assert.ok(seo.title.length >= 10 && seo.title.length <= 60, seo.title);
      assert.ok(seo.description.length >= 50 && seo.description.length <= 160, seo.description);
      titles.add(seo.title);
      descriptions.add(seo.description);
    }
    assert.equal(titles.size, pages.length);
    assert.equal(descriptions.size, pages.length);
    const { theme, ...rest } = graph;
    assert.ok(theme);
    assert.doesNotMatch(JSON.stringify(rest), /#[0-9a-fA-F]{3,8}\b|rgb\(|style/, "colours come from the theme");
  });

  await test("main makes the website by default and points at the agents", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { cwd: root, out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    assert.equal(await main(["cli-website"], io), 0, err.join("\n"));
    assert.match(out.join("\n"), /npx enid agents/);
    assert.match(out.join("\n"), /docker compose up/);
    assert.match(read(join(root, "cli-website"), "enid/seed.ts"), /builtinAgents/);
  });

  /* ---------- the blank template ---------- */

  await test("the blank template writes the app plus its seed and the Docker files, and keeps enid init's proxy", () => {
    const extra = blankFiles.filter((f) => !plainFiles.includes(f));
    assert.deepEqual(extra.sort(), [
      ".dockerignore",
      ".env.example",
      ".gitattributes",
      "Dockerfile",
      "compose.yaml",
      "docker/entrypoint.sh",
      "enid/seed.ts",
    ]);
    // Its enid/site.ts is its own, written before enid init; its proxy.ts is the one init writes.
    assert.match(read(blank, "enid/site.ts"), /create-enid-app --template blank/);
    assert.equal(read(blank, "proxy.ts"), read(plain, "proxy.ts"), "no players to allow: the plain app's proxy");
    assert.doesNotMatch(read(blank, "proxy.ts"), /embeds/);
  });

  await test("the blank seed is blankGraph(); the app uses PostgreSQL and the public address in production only", () => {
    const seed = read(blank, "enid/seed.ts");
    assert.match(seed, /import \{ blankGraph \} from "@enidjs\/starter-blank";/);
    assert.match(seed, /export const initialGraph = \(\) => blankGraph\(\);/);
    const config = read(blank, "enid/site.ts");
    assert.match(config, /initialGraph,/);
    assert.doesNotMatch(config, /embeds|starter-marketing|Riverside/, "no players and no sample business");
    assert.match(config, /seo: \{ siteName: "blank-site", titleTemplate: "%s \| blank-site" \}/, "named after the app");
    assert.match(config, /postgresAdapter\(await connectAsApp\(database\), orgId\)/);
    assert.match(config, /const database = production \? process\.env\.ENID_DATABASE_URL : undefined;/);
    assert.match(config, /\.\.\.\(production \? \{\} : \{ resource: `http:\/\/localhost:/);
    const pkg = JSON.parse(read(blank, "package.json")) as { dependencies: Record<string, string>; scripts: Record<string, string> };
    assert.equal(pkg.dependencies["@enidjs/starter-blank"], "^0.2.0");
    assert.equal(pkg.dependencies["@enidjs/postgres"], "^0.2.0");
    assert.equal(pkg.dependencies["@enidjs/starter-marketing"], undefined);
    assert.equal(pkg.scripts.setup, "enid-postgres setup");
    assert.match(read(blank, ".gitignore"), /^\.env$/m);
    assert.match(read(blank, "README.md"), /docker compose up/);
    // Every starter says how to put it online: sign in, deploy, see versions, roll back.
    for (const step of [
      /npx enid login/,
      /npx enid deploy graph --site <name> --prod/,
      /npx enid history --site <name>/,
      /npx enid rollback <version> --site <name>/,
    ])
      assert.match(read(blank, "README.md"), step);
    assert.doesNotMatch(read(blank, "README.md"), /placeholder copy|state pages/, "nothing of the marketing starter's README");
  });

  await test("the blank template's production files are the marketing template's, but for its name and template", () => {
    for (const file of [".dockerignore", ".env.example", ".gitattributes", "Dockerfile", "compose.yaml", "docker/entrypoint.sh"]) {
      const same = read(blank, file).replaceAll("--template blank", "--template marketing").replaceAll("blank-site-site", "my-site-site");
      assert.equal(same, read(site, file), file);
    }
    assert.match(read(blank, "compose.yaml"), /^ {2}image: blank-site-site$/m, "its own image");
  });

  await test("the blank template's entrypoint refuses to start without its values, and passes with them", () => {
    const none = check(blank, {});
    assert.equal(none.status, 1);
    for (const name of Object.keys(FULL)) assert.match(none.stderr, new RegExp(`^ {2}${name} `, "m"), `lists ${name}`);
    assert.equal(check(blank, without(FULL, "ENID_RECORDS_KEY")).status, 1);
    const all = check(blank, FULL);
    assert.equal(all.status, 0, all.stderr);
    assert.equal(check(blank, without(FULL, "POSTGRES_PASSWORD"), "app").status, 0, "the app never holds the admin password");
  });

  await test("main takes --template blank and says how to run it in production", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { cwd: root, out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    assert.equal(await main(["cli-blank", "--template=blank"], io), 0, err.join("\n"));
    assert.match(out.join("\n"), /docker compose up/);
    assert.match(read(join(root, "cli-blank"), "enid/seed.ts"), /blankGraph/);
    const plainOut: string[] = [];
    assert.equal(await main(["cli-plain", "--template", "minimal"], { ...io, out: (l: string) => plainOut.push(l) }), 0);
    assert.doesNotMatch(plainOut.join("\n"), /docker compose up/, "a plain app has no production setup to run");
  });

  /* ---------- the app template ---------- */

  await test("the app template writes the app plus its graph, seed, mailer, and the Docker files, and keeps enid init's proxy", () => {
    const extra = appFiles.filter((f) => !plainFiles.includes(f));
    assert.deepEqual(extra.sort(), [
      ".dockerignore",
      ".env.example",
      ".gitattributes",
      "Dockerfile",
      "compose.yaml",
      "docker/entrypoint.sh",
      "enid/app.json",
      "enid/mailer.ts",
      "enid/seed.ts",
    ]);
    assert.match(read(todo, "enid/site.ts"), /create-enid-app --template app/);
    assert.equal(read(todo, "proxy.ts"), read(plain, "proxy.ts"), "no players to allow: the plain app's proxy");
  });

  await test("the app is graph data: enid/app.json is appGraph(), the todos collection is each visitor's own, and nothing is personal", () => {
    const graph = JSON.parse(read(todo, "enid/app.json")) as ReturnType<typeof appGraph>;
    assert.deepEqual(graph, appGraph());
    assert.deepEqual(Object.keys(graph).sort(), [
      "collection:todos",
      "form:todo",
      "form:todo-new",
      "home",
      "route:/",
      "route:/todos",
      "route:/todos/:id",
      "todo",
      "todos",
    ]);
    const todos = graph["collection:todos"]?.data as { access: unknown; fields: Record<string, { type: string; personal?: boolean }> };
    assert.deepEqual(todos.access, { visitor: { create: "own", read: "own", update: "own", archive: "own" } });
    assert.deepEqual(Object.keys(todos.fields).sort(), ["done", "notes", "title"]);
    for (const [name, f] of Object.entries(todos.fields)) assert.equal(f.personal, false, `${name} is marked not personal`);
    const text = JSON.stringify(graph);
    // The pages bind the record to the route's id, list only the visitor's own, and post to the records routes.
    assert.match(text, /"mine":true/);
    assert.match(text, /"record":\{"\$param":"id"\}/);
    assert.match(text, /"owner":"visitor"/);
    assert.match(text, /"action":"archive"/);
    assert.equal((graph.todos?.data as { noindex?: boolean }).noindex, true, "one visitor's data is never indexed");
    assert.equal((graph.todo?.data as { noindex?: boolean }).noindex, true);
    assert.doesNotMatch(text, /https?:\/\/|"src"|<[a-z]/i, "no links off the site, no images, no markup");
    assert.match(text, new RegExp(APP_HOME.heading));
    // Each call is a new copy.
    const first = appGraph();
    (first["collection:todos"]?.data as { name: string }).name = "changed";
    assert.equal((appGraph()["collection:todos"]?.data as { name: string }).name, "todos");
  });

  await test("the app's site turns visitors' sign-up on, takes the mailer only when one is set, and uses PostgreSQL in production only", () => {
    const config = read(todo, "enid/site.ts");
    assert.match(config, /visitors: \{ signUp: true \},/);
    assert.match(config, /\.\.\.\(mailer \? \{ mailer \} : \{\}\),/);
    assert.match(config, /seo: \{ siteName: "todo-app", titleTemplate: "%s \| todo-app" \}/);
    assert.match(config, /const database = production \? process\.env\.ENID_DATABASE_URL : undefined;/);
    assert.match(read(todo, "enid/mailer.ts"), /export const mailer: Mailer \| undefined = undefined;/);
    assert.match(read(todo, "enid/seed.ts"), /import app from "\.\/app\.json";/);
    const pkg = JSON.parse(read(todo, "package.json")) as { dependencies: Record<string, string>; scripts: Record<string, string> };
    assert.equal(pkg.dependencies["@enidjs/postgres"], "^0.2.0");
    assert.equal(pkg.dependencies["@enidjs/starter-blank"], undefined);
    assert.equal(pkg.scripts.setup, "enid-postgres setup");
    assert.match(read(todo, "README.md"), /## The todo app/);
    assert.match(read(todo, "README.md"), /enid\/mailer\.ts/);
  });

  await test("the app template's production files are the marketing template's, but for its name and template", () => {
    for (const file of [".dockerignore", ".env.example", ".gitattributes", "Dockerfile", "compose.yaml", "docker/entrypoint.sh"]) {
      const same = read(todo, file).replaceAll("--template app", "--template marketing").replaceAll("todo-app-site", "my-site-site");
      assert.equal(same, read(site, file), file);
    }
    assert.equal(check(todo, FULL).status, 0);
  });

  await test("main takes --template app", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { cwd: root, out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    assert.equal(await main(["cli-app", "--template", "app"], io), 0, err.join("\n"));
    assert.match(out.join("\n"), /docker compose up/);
    assert.match(read(join(root, "cli-app"), "enid/app.json"), /collection:todos/);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`\n${passed} tests passed`);
