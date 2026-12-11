/**
 * Visitors in development (Track A3): with `visitors` set and enid dev's ENID_DEV=1, createEnidApp
 * serves Enid Auth for the app's own customers beside devAuth. Security-critical:
 *
 *   - a visitor signs up with the link the terminal mailer prints, and gets a visitor session that
 *     reaches their own records and nothing of the operator API;
 *   - devAuth's people keep their sign-in (the enid_dev_user cookie), decided by devAuth;
 *   - Enid Auth signs in visitors only: a staff session in its store is not accepted, and the
 *     owner secret mints no invite in development (no owner enrollment);
 *   - without `visitors`, Enid Auth stays off in development, as before; and production never
 *     takes this path (devAuth and the dev store refuse it).
 *
 * Also: the app template's graph (create-enid-app --template app) is valid, compiles, and has no
 * quality finding. Run: ENID_DEV=1 tsx test/dev-visitors.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAgainstHost, createRegistry, graphFrom, pageQualityFindings, type Instance } from "@enidjs/core";
import { compileTree, PRIMITIVES } from "@enidjs/react";
import { hashSecret } from "@enidjs/auth";
import type { IdentityStore } from "@enidjs/identity";
import { appGraph } from "../../create-enid-app/src/app";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const ORIGIN = "http://localhost:3000";
const CSRF = "c".repeat(43);
const dir = mkdtempSync(join(tmpdir(), "enid-dev-visitors-"));
const params = (path: string) => ({ params: Promise.resolve({ path: (path.split("?")[0] as string).split("/").filter(Boolean) }) });

// The terminal mailer prints with console.log: keep what it prints.
const printed: string[] = [];
const log = console.log.bind(console);
console.log = (...a: unknown[]) => {
  const line = a.map(String).join(" ");
  if (line.includes("[enid] Mail to")) printed.push(line);
  else log(...a);
};

type App = ReturnType<typeof createEnidApp>;
const STORE = join(dir, "store.json");
const app: App = createEnidApp({
  projectId: "todo",
  devStoreFile: STORE,
  resource: ORIGIN,
  inline: false,
  initialGraph: () => appGraph() as never,
  visitors: { signUp: true },
});
await app.ready;

class Jar {
  readonly cookies = new Map<string, string>([["__Host-enid-csrf", CSRF]]);
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  keep(r: Response) {
    for (const c of r.headers.getSetCookie()) {
      const pair = c.split(";")[0] as string;
      const eq = pair.indexOf("=");
      if (/Max-Age=0\b/.test(c)) this.cookies.delete(pair.slice(0, eq));
      else this.cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return r;
  }
}
const post = async (a: App, jar: Jar, path: string, body: unknown = {}, extra: Record<string, string> = {}) =>
  jar.keep(
    await a.POST(
      new Request(`${ORIGIN}/_enid/${path}`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          cookie: jar.header(),
          "x-enid-csrf": CSRF,
          "content-type": "application/json",
          ...extra,
        },
        body: JSON.stringify(body),
      }),
      params(path),
    ),
  );
const get = async (a: App, jar: Jar, path: string) =>
  jar.keep(await a.GET(new Request(`${ORIGIN}/_enid/${path}`, { headers: { cookie: jar.header() } }), params(path)));
/** The token in the last link the terminal mailer printed for this address. */
const linkFor = async (email: string) => {
  for (let i = 0; i < 50; i++) {
    const line = [...printed].reverse().find((l) => l.includes(`Mail to ${email} `));
    const m = line ? /\/_enid\/sign-in\/email#t=([A-Za-z0-9_-]+)/.exec(line) : null;
    if (m) return m[1] as string;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`No link printed for ${email}.`);
};
const signUp = async (email: string) => {
  const jar = new Jar();
  assert.equal((await post(app, jar, "auth/email/start", { email })).status, 202);
  const verified = await post(app, jar, "auth/email/verify", { token: await linkFor(email) });
  assert.equal(verified.status, 200, await verified.clone().text());
  assert.ok(jar.cookies.has("__Host-enid-session"));
  return jar;
};

try {
  await test("the app template's graph is one valid version whose pages compile and have no quality finding", () => {
    const g = appGraph();
    const r = graphFrom(g as never);
    assert.ok(r.ok, r.ok ? "" : r.finding.message);
    const registry = createRegistry(PRIMITIVES);
    const nodes = Object.entries(g).map(([id, n]) => ({ id, type: n.type, data: n.data }));
    assert.deepEqual(checkAgainstHost(registry, nodes as never), [], "only the primitives, used as they are defined");
    for (const page of ["home", "todos", "todo"]) {
      const data = g[page]?.data as { slots: Record<string, Instance[]> };
      const compiled = compileTree(registry, data.slots, { imageHosts: [] }, page);
      assert.ok(compiled.ok, compiled.ok ? "" : compiled.findings.map((f) => f.message).join("; "));
      assert.deepEqual(pageQualityFindings(page, data as never), [], page);
    }
  });

  await test("a visitor signs up with the link the terminal mailer prints, and is a visitor: their records, not the operator API", async () => {
    const page = await get(app, new Jar(), "sign-in");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Email me a link/, "the terminal is a mailer, so email sign-up is offered");
    const ann = await signUp("ann@example.com");
    const line = printed.find((l) => l.includes("ann@example.com")) ?? "";
    assert.match(line, /development: not sent/);
    assert.match(line, new RegExp(`${ORIGIN}/_enid/sign-in/email#t=`), "the link is built from the site's address");
    // Their own records, through the records actions.
    const created = await post(
      app,
      ann,
      "api/actions/records.create",
      { input: { collection: "todos", values: { title: "Buy oat milk" } } },
      { "idempotency-key": "key-ann-0000000001" },
    );
    assert.equal(created.status, 200, await created.clone().text());
    // Nothing of the operator API, and no change to the app.
    assert.equal((await get(app, ann, "api/graph/nodes")).status >= 400, true, "the graph is staff's");
    const change = await post(app, ann, "api/change-sets", {
      intent: "A visitor's change",
      ops: [{ op: "setProp", nodeId: "home", instanceId: "heading", prop: "text", value: "Mine now" }],
    });
    assert.equal(change.status, 403, `a visitor proposes nothing: ${await change.clone().text()}`);
    assert.match(await change.text(), /capability_not_granted/, "a visitor holds no grant");
  });

  await test("devAuth's people keep their sign-in beside it, and a visitor's session is not one of theirs", async () => {
    const owner = new Jar();
    owner.cookies.set("enid_dev_user", "owner");
    assert.equal((await get(app, owner, "api/graph/nodes")).status, 200, "the dev owner reads the graph");
    const nobody = new Jar();
    nobody.cookies.set("enid_dev_user", "mallory");
    assert.ok((await get(app, nobody, "api/graph/nodes")).status >= 400, "an unknown dev user is nobody");
    const forged = new Jar();
    forged.cookies.set("__Host-enid-session", `enid_s_${"A".repeat(43)}`);
    const r = await post(
      app,
      forged,
      "api/actions/records.create",
      { input: { collection: "todos", values: { title: "x" } } },
      { "idempotency-key": "key-forged-000000001" },
    );
    assert.equal(r.status, 401, "a made-up session is nobody");
  });

  await test("Enid Auth signs in visitors only here: a staff session in its store is refused, and the owner secret mints no invite", async () => {
    const identity = (globalThis as { __enidDevIdentity?: Map<string, IdentityStore> }).__enidDevIdentity?.get(`${STORE} todo`);
    assert.ok(identity, "the dev identity store is kept per dev store file and project");
    const staff = await identity.createAccount({ kind: "staff", role: "owner", email: "owner@example.com", displayName: "" });
    const token = `enid_s_${"B".repeat(43)}`;
    await identity.createSession({
      accountId: staff.id,
      kind: "staff",
      method: "passkey",
      hash: await hashSecret(token),
      ttlMs: 3_600_000,
      userAgent: "test",
    });
    const jar = new Jar();
    jar.cookies.set("__Host-enid-session", token);
    assert.ok((await get(app, jar, "api/graph/nodes")).status >= 400, "a staff session from Enid Auth does not reach the operator API");
    const saved = process.env.ENID_OWNER_SECRET;
    process.env.ENID_OWNER_SECRET = "o".repeat(40);
    try {
      const other = createEnidApp({
        projectId: "todo2",
        devStoreFile: join(dir, "store2.json"),
        resource: ORIGIN,
        inline: false,
        visitors: { signUp: true },
      });
      await other.ready;
      const invite = await post(other, new Jar(), "auth/owner/invite", undefined, { "x-enid-owner-secret": "o".repeat(40) });
      assert.ok(invite.status >= 400, `no owner enrollment in development (${invite.status})`);
    } finally {
      if (saved === undefined) delete process.env.ENID_OWNER_SECRET;
      else process.env.ENID_OWNER_SECRET = saved;
    }
  });

  await test("without visitors, Enid Auth stays off in development, as before", async () => {
    const plain = createEnidApp({ projectId: "plain", devStoreFile: join(dir, "plain.json"), resource: ORIGIN, inline: false });
    await plain.ready;
    const r = await post(plain, new Jar(), "auth/email/start", { email: "ann@example.com" });
    assert.equal(r.status, 404);
    assert.match(await r.text(), /Enid Auth is off/);
  });

  await test("production never takes this path: visitors with no auth and no owner secret still refuse to start", () => {
    const saved = { ...process.env };
    Object.assign(process.env, { NODE_ENV: "production", ENID_RESOURCE: "https://app.example", ENID_TRUSTED_PROXIES: "1" });
    delete process.env.ENID_OWNER_SECRET;
    try {
      assert.throws(
        () => createEnidApp({ projectId: "prod", inline: false, visitors: { signUp: true } }),
        /needs storage and auth in production/,
      );
    } finally {
      process.env = saved;
    }
  });
} finally {
  console.log = log;
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} tests passed`);
process.exit(0);
