/**
 * The site's own keys in a whole app (BUILD_PLAN M4-8; T-10, T-20): /_enid/jwks.json with nothing
 * to set up, the agent card's pointer to it, and /_enid/api/site-keys for the owner. The published
 * answer is never cached, no route or log shows a private key, and a site that can keep no key says so.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/site-keys.test.ts
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { devAuth, devStore, memorySiteKeys, readKeySet, siteKeyBroker } from "@enidjs/server";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
/** The site's public address, which others know it by; its requests here come in on this machine (dev sign-in). */
const SITE = "https://hotel.example";
const ORIGIN = "http://localhost:3000";
const CSRF = "c".repeat(43);
const ROOT = randomBytes(32).toString("base64");
type App = ReturnType<typeof createEnidApp>;

/** An app made with these variables set, then put back. */
async function appWith(vars: Record<string, string | undefined>, options: Parameters<typeof createEnidApp>[0]): Promise<App> {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (values: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(values))
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
  };
  set(vars);
  try {
    const app = createEnidApp({ inline: false, initialGraph: () => starterGraph({ demo: true }), embeds: STARTER_EMBEDS, ...options });
    await app.ready;
    return app;
  } finally {
    set(before);
  }
}
const at = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });
const get = (app: App, path: string, who?: string) =>
  app.GET(new Request(`${ORIGIN}/_enid/${path}`, who ? { headers: { cookie: `enid_dev_user=${who}` } } : {}), at(path));
const post = (app: App, path: string, who: string | null, body: unknown, headers: Record<string, string> = {}) =>
  app.POST(
    new Request(`${ORIGIN}/_enid/${path}`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        cookie: `__Host-enid-csrf=${CSRF}${who ? `; enid_dev_user=${who}` : ""}`,
        "x-enid-csrf": CSRF,
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    at(path),
  );
const kids = async (app: App) => [...(await readKeySet(await (await get(app, "jwks.json")).json())).keys()];

const auth = devAuth({
  users: [
    { id: "owner", role: "owner", stepUp: true },
    { id: "idle", role: "owner" },
    { id: "editor", role: "editor" },
  ],
});
const keyStore = memorySiteKeys();
const storage = Object.assign(await devStore(), keyStore);
const app = await appWith({ ENID_RESOURCE: SITE, ENID_RECORDS_KEY: ROOT }, { projectId: "hotel", storage, auth });

await test("a site publishes its key with nothing to set up, and its agent card says where", async () => {
  const res = await get(app, "jwks.json");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/jwk-set+json");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const [kid, ...rest] = await kids(app);
  assert.ok(kid && rest.length === 0);
  const card = (await (await get(app, "agent-card.json")).json()) as { capabilities: { extensions?: { params: { jwksUrl: string } }[] } };
  assert.equal(card.capabilities.extensions?.[0]?.params.jwksUrl, `${SITE}/_enid/jwks.json`);
});

await test("the owner rotates and revokes; the published keys follow at once", async () => {
  const [old] = await kids(app);
  const rotated = await post(app, "api/site-keys/rotate", "owner", {});
  assert.equal(rotated.status, 200);
  const [next, still] = await kids(app);
  assert.notEqual(next, old);
  assert.equal(still, old);
  const revoked = await post(app, "api/site-keys/revoke", "idle", { keyId: old });
  assert.equal(revoked.status, 200, "no recent sign-in is needed to revoke");
  assert.match(((await revoked.json()) as { refusedEverywhereBy: string }).refusedEverywhereBy, /^\d{4}-/);
  assert.deepEqual(await kids(app), [next]);
  const list = (await (await get(app, "api/site-keys", "editor")).json()) as { keys: { keyId: string; status: string }[] };
  assert.deepEqual(
    list.keys.map((k) => [k.keyId, k.status]),
    [
      [next, "active"],
      [old, "revoked"],
    ],
  );
});

await test("nobody else changes them: not signed in, an editor, a stale sign-in, another site's page, or a wrong body", async () => {
  const before = await kids(app);
  const [kid] = before;
  assert.equal((await get(app, "api/site-keys")).status, 401);
  assert.equal((await post(app, "api/site-keys/rotate", null, {})).status, 401);
  assert.equal((await post(app, "api/site-keys/rotate", "editor", {})).status, 403);
  assert.equal((await post(app, "api/site-keys/revoke", "editor", { keyId: kid })).status, 403);
  const stale = await post(app, "api/site-keys/rotate", "idle", {});
  assert.ok([401, 403].includes(stale.status), String(stale.status));
  assert.match(await stale.text(), /step_up|sign in again|recent/i);
  const cross = await post(app, "api/site-keys/rotate", "owner", {}, { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
  assert.equal(cross.status, 403);
  assert.equal((await post(app, "api/site-keys/rotate", "owner", {}, { "x-enid-csrf": "" })).status, 403, "without the form token");
  for (const [path, body, status] of [
    ["api/site-keys/rotate", { force: true }, 400],
    ["api/site-keys/revoke", {}, 400],
    ["api/site-keys/revoke", { keyId: "short" }, 400],
    ["api/site-keys/revoke", { keyId: kid, extra: 1 }, 400],
    ["api/site-keys/revoke", { keyId: "A".repeat(43) }, 404],
    ["api/site-keys/publish", {}, 404],
    ["api/site-keys", {}, 404],
  ] as const)
    assert.equal((await post(app, path, "owner", body)).status, status, `${path} ${JSON.stringify(body)}`);
  assert.deepEqual(await kids(app), before);
});

await test("no route shows a private key, its reference, or the root secret", async () => {
  const seen = (
    await Promise.all([
      (await get(app, "jwks.json")).text(),
      (await get(app, "agent-card.json")).text(),
      (await get(app, "api/site-keys", "owner")).text(),
      (await post(app, "api/site-keys/rotate", "owner", {})).text(),
    ])
  ).join("\n");
  const broker = await siteKeyBroker("hotel", [ROOT]);
  for (const k of await keyStore.siteKeys("hotel")) assert.ok(!seen.includes(await broker.use(k.secretRef, async (v) => v)));
  assert.ok(!seen.includes("site-key.") && !seen.includes(ROOT) && !/"d"\s*:/.test(seen));
});

await test("in production, a storage that keeps no keys, or no root secret, means no keys and a plain 404", async () => {
  const production = { NODE_ENV: "production", ENID_RESOURCE: SITE, ENID_TRUSTED_PROXIES: "1" };
  for (const [what, vars, given] of [
    ["the storage", { ...production, ENID_RECORDS_KEY: ROOT }, await devStore()],
    ["the secret", { ...production, ENID_RECORDS_KEY: undefined }, Object.assign(await devStore(), memorySiteKeys())],
  ] as const) {
    const none = await appWith(vars, {
      projectId: "none",
      storage: given,
      auth: { authenticate: async () => null, policyContext: async () => null },
    });
    assert.equal((await get(none, "jwks.json")).status, 404, what);
    const card = (await (await get(none, "agent-card.json")).json()) as { capabilities: { extensions?: unknown } };
    assert.equal(card.capabilities.extensions, undefined, what);
  }
});

await test("a site on this machine has keys, and does not offer them to others in its card", async () => {
  const local = await appWith({ ENID_RESOURCE: undefined, ENID_RECORDS_KEY: ROOT }, { projectId: "local", storage: await devStore() });
  assert.equal((await get(local, "jwks.json")).status, 200);
  const card = (await (await get(local, "agent-card.json")).json()) as { capabilities: { extensions?: unknown } };
  assert.equal(card.capabilities.extensions, undefined);
});

console.log(`\n${passed} site key route tests passed`);
