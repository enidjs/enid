/**
 * A site's own keys (BUILD_PLAN M4-8; threats T-10 and T-20): made with nothing to set up, rotated
 * with an overlap, revoked at once, decided by decide(), audited, and never readable: not in the
 * store, the published keys, the list, or the audit log.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/site-keys.test.ts
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PEER_KEYS_TTL_MS, SITE_KEY_OVERLAP_MS, type AuditEvent, type SiteKeyStore } from "@enidjs/core";
import {
  KeyError,
  PolicyDeniedError,
  SiteKeyError,
  memorySiteKeys,
  readKeySet,
  readSignature,
  signRequest,
  signatureMatches,
  siteKeyBroker,
  siteKeyService,
  staticKeys,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const root = () => randomBytes(32).toString("base64");
const denied = (reason: string) => (e: Error) => e instanceof PolicyDeniedError && e.reason === reason;
const failed = (status: number) => (e: Error) => e instanceof SiteKeyError && e.status === status;

function world(options: { roots?: string[]; store?: SiteKeyStore; clock?: { t: number } } = {}) {
  const clock = options.clock ?? { t: Date.parse("2026-12-22T12:00:00Z") };
  const now = () => new Date(clock.t);
  const control = new MemoryStore();
  control.bootstrap(P);
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["graph.read", "links.manage"], stepUp: true });
  const idle = dir.add({ type: "user", id: "idle" }, { role: "owner", granted: ["graph.read", "links.manage"] });
  const editor = dir.add({ type: "user", id: "editor" }, { role: "editor", granted: ["graph.read", "pages.write", "publish"] });
  const agent = dir.add({ type: "agent", id: "helper" }, { granted: ["graph.read", "links.manage"], autonomy: "L3" });
  const peer = dir.add({ type: "app", id: "hotel.example" }, { granted: ["graph.read", "links.manage"], linkAccess: "live" });
  const store = options.store ?? memorySiteKeys(now);
  const audit: AuditEvent[] = [];
  const roots = options.roots ?? [root()];
  const keys = siteKeyService({
    projectId: P,
    store,
    broker: () => siteKeyBroker(P, roots),
    control,
    policy: dir,
    audit: async (e) => void audit.push(e),
    now,
  });
  const ids = async () => (await keys.jwks())?.keys.map((k) => k.kid) ?? [];
  return { clock, now, control, dir, owner, idle, editor, agent, peer, store, audit, roots, keys, ids };
}

await test("a new site has a key the first time it is needed, and keeps it", async () => {
  const w = world();
  assert.equal(await w.keys.ready(), true);
  const [first, ...rest] = await w.ids();
  assert.ok(first && rest.length === 0);
  assert.deepEqual(await w.ids(), [first]);
  assert.deepEqual(
    w.audit.map((e) => [e.actor.type, e.action, e.decision, e.reason, e.target]),
    [["system", "site_key.create", "allow", "first_key", first]],
  );
});

await test("many first needs at once make one key", async () => {
  const w = world();
  await Promise.all(Array.from({ length: 20 }, () => w.keys.ready()));
  assert.equal((await w.store.siteKeys(P)).length, 1);
  assert.equal(w.audit.length, 1);
});

await test("a request signed by the service verifies with the keys the site publishes", async () => {
  const w = world();
  const request = { method: "POST", url: "https://table.example/_enid/a2a", body: new TextEncoder().encode("{}") };
  const { headers } = await signRequest(request, { from: "https://hotel.example", signer: w.keys.sign, now: w.now });
  const read = await readSignature({ ...request, headers: new Headers(headers) }, { site: "https://table.example", now: w.now });
  const key = (await readKeySet(await w.keys.jwks())).get(read.keyId);
  assert.ok(key, "the key id is the published key's thumbprint");
  assert.equal(await signatureMatches(read, key.x), true);
});

await test("the private key is nowhere: not in the store, the published keys, the list, the audit log, or an error", async () => {
  const w = world();
  await w.keys.ready();
  await w.keys.rotate(w.owner);
  const kept = await w.store.siteKeys(P);
  const broker = await siteKeyBroker(P, w.roots);
  const seen = JSON.stringify([kept, await w.keys.jwks(), await w.keys.list(w.owner), w.audit]);
  for (const k of kept) {
    const seed = await broker.use(k.secretRef, async (v) => v);
    assert.equal(Buffer.from(seed, "base64url").length, 32);
    for (const form of ["base64url", "base64", "hex"] as const) assert.ok(!seen.includes(Buffer.from(seed, "base64url").toString(form)));
  }
  assert.ok(!seen.includes(w.roots[0] as string));
  assert.ok(
    !JSON.stringify([await w.keys.jwks(), await w.keys.list(w.owner), w.audit]).includes("site-key."),
    "the reference stays in the store",
  );
  assert.deepEqual(Object.keys((await w.keys.jwks())?.keys[0] ?? {}).sort(), ["alg", "crv", "kid", "kty", "use", "x"]);
});

await test("a stolen database is not enough: the same reference gives other keys with another root secret or project", async () => {
  const w = world();
  await w.keys.ready();
  const ref = (await w.store.siteKeys(P))[0]?.secretRef as string;
  await assert.rejects(
    (await siteKeyBroker(P, [root()])).use(ref, async (v) => v),
    failed(500),
  );
  const here = await (await siteKeyBroker(P, w.roots)).use(ref, async (v) => v);
  const there = await (await siteKeyBroker("another-site", w.roots)).use(ref, async (v) => v);
  assert.notEqual(here, there);
  for (const bad of ["", "ENID_RECORDS_KEY", `${ref}x`, ref.replace("site-key", "other")])
    await assert.rejects(
      (await siteKeyBroker(P, w.roots)).use(bad, async (v) => v),
      failed(500),
      bad,
    );
  for (const bad of ["short", "!!!", randomBytes(16).toString("base64"), randomBytes(48).toString("base64")])
    await assert.rejects(siteKeyBroker(P, [bad]), (e: Error) => failed(500)(e) && !e.message.includes(bad), bad);
});

await test("a key that seals records makes the site's key too, and the same one however it is written", async () => {
  // Bytes whose base64 has "+" and "/", so the other alphabet differs.
  const plain = Buffer.concat([Buffer.from([0xfb, 0xff, 0xbe]), randomBytes(29)]).toString("base64");
  const last = plain[42] as string;
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const written = {
    "without its =": plain.slice(0, 43),
    "with a line break inside": `${plain.slice(0, 20)}\n${plain.slice(20)}`,
    "with a Windows line break, a tab and a space inside": `${plain.slice(0, 9)}\r\n${plain.slice(9, 30)}\t ${plain.slice(30)}`,
    "with space around it": `  ${plain}\n`,
    "with its two unused bits set": `${plain.slice(0, 42)}${abc[abc.indexOf(last) + 1]}=`,
  };
  const sealing = (await (await staticKeys([plain])).current()).id;
  const broker = await siteKeyBroker(P, [plain]);
  const ref = broker.create() as string;
  const seed = await broker.use(ref, async (v) => v);
  for (const [how, text] of Object.entries(written)) {
    assert.equal((await (await staticKeys([text])).current()).id, sealing, how);
    const same = await siteKeyBroker(P, [text]);
    assert.equal(same.isCurrent(ref), true, how);
    assert.equal(await same.use(ref, async (v) => v), seed, how);
    // As an old key, with another in use now.
    const later = await siteKeyBroker(P, [root(), text]);
    assert.equal(later.isCurrent(ref), false, how);
    assert.equal(await later.use(ref, async (v) => v), seed, how);
    assert.ok(await (await staticKeys([root(), text])).byId(sealing), how);
  }
  // Written another way after a restart: nothing changes for the sites that know this one.
  const w = world({ roots: [plain] });
  const ids = await w.ids();
  assert.deepEqual(await world({ roots: [written["without its ="]], store: w.store, clock: w.clock }).ids(), ids);
  // What one refuses, the other refuses.
  for (const bad of ["", "short", "!!!", plain.replace(/\+/g, "-").replace(/\//g, "_"), plain.slice(0, 40), `${plain}${plain}`]) {
    await assert.rejects(staticKeys([bad]), KeyError, bad);
    await assert.rejects(siteKeyBroker(P, [bad]), failed(500), bad);
  }
});

await test("rotating: the new key signs, the old one is published for 24 hours, then revoked for good", async () => {
  const w = world();
  const [old] = await w.ids();
  w.clock.t += 1000;
  const { keys } = await w.keys.rotate(w.owner);
  const fresh = keys[0]?.keyId as string;
  assert.deepEqual(
    keys.map((k) => [k.keyId, k.status]),
    [
      [fresh, "active"],
      [old, "retiring"],
    ],
  );
  assert.equal(keys[1]?.publishedUntil, new Date(w.clock.t + SITE_KEY_OVERLAP_MS).toISOString());
  await w.keys.sign((id) => {
    assert.equal(id, fresh);
    return new Uint8Array(1);
  });
  assert.deepEqual(await w.ids(), [fresh, old]);
  w.clock.t += SITE_KEY_OVERLAP_MS - 1;
  assert.deepEqual(await w.ids(), [fresh, old]);
  w.clock.t += 1;
  assert.equal((await w.keys.list(w.owner)).keys[1]?.status, "revoked", "said at once, before anyone reads the published keys");
  assert.deepEqual(await w.ids(), [fresh]);
  await w.ids();
  assert.equal((await w.store.siteKeys(P))[1]?.status, "revoked");
  assert.equal(w.audit.filter((e) => e.reason === "overlap_ended").length, 1, "the end of the overlap is audited once");
});

await test("a key replaced twice still ends 24 hours after its own replacement", async () => {
  const w = world();
  const [a] = await w.ids();
  await w.keys.rotate(w.owner);
  w.clock.t += SITE_KEY_OVERLAP_MS / 2;
  const b = (await w.keys.list(w.owner)).keys[0]?.keyId;
  await w.keys.rotate(w.owner);
  const c = (await w.keys.list(w.owner)).keys[0]?.keyId;
  assert.deepEqual(await w.ids(), [c, b, a]);
  w.clock.t += SITE_KEY_OVERLAP_MS / 2;
  assert.deepEqual(await w.ids(), [c, b]);
});

await test("two rotations at once make one new key; the second is told so", async () => {
  const w = world();
  await w.keys.ready();
  const results = await Promise.allSettled([w.keys.rotate(w.owner), w.keys.rotate(w.owner)]);
  const lost = results.filter((r) => r.status === "rejected");
  assert.equal(lost.length, 1);
  assert.ok(failed(409)((lost[0] as PromiseRejectedResult).reason as Error));
  const kept = await w.store.siteKeys(P);
  assert.deepEqual(kept.map((k) => k.status).sort(), ["active", "retiring"]);
});

await test("revoking the active key takes it away at once and replaces it, without a recent sign-in", async () => {
  const w = world();
  const [old] = await w.ids();
  const r = await w.keys.revoke(w.idle, old as string);
  assert.equal(r.refusedEverywhereBy, new Date(w.clock.t + PEER_KEYS_TTL_MS).toISOString());
  const ids = await w.ids();
  assert.equal(ids.length, 1);
  assert.notEqual(ids[0], old);
  assert.equal(r.keys.find((k) => k.keyId === old)?.status, "revoked");
  // A retiring key too, and a second time changes nothing.
  await w.keys.rotate(w.owner);
  await w.keys.revoke(w.idle, ids[0] as string);
  assert.ok(!(await w.ids()).includes(ids[0] as string));
  await w.keys.revoke(w.idle, ids[0] as string);
  assert.equal(w.audit.at(-1)?.reason, "already_revoked");
  await assert.rejects(w.keys.revoke(w.idle, "A".repeat(43)), failed(404));
});

await test("only someone who may manage connections changes the keys, and every refusal is audited", async () => {
  const w = world();
  const [key] = await w.ids();
  const before = await w.store.siteKeys(P);
  const stranger = { type: "user", id: "stranger" } as const;
  await assert.rejects(w.keys.rotate(w.idle), denied("step_up_required"));
  assert.equal(w.audit.at(-1)?.reason, "step_up_required");
  for (const ref of [w.editor, w.agent, w.peer, stranger]) {
    const n = w.audit.length;
    await assert.rejects(w.keys.rotate(ref), PolicyDeniedError, `rotate as ${ref.id}`);
    assert.deepEqual([w.audit.length, w.audit.at(-1)?.decision, w.audit.at(-1)?.action], [n + 1, "deny", "site_key.rotate"]);
  }
  for (const ref of [w.editor, stranger]) {
    await assert.rejects(w.keys.revoke(ref, key as string), PolicyDeniedError, `revoke as ${ref.id}`);
    assert.deepEqual([w.audit.at(-1)?.decision, w.audit.at(-1)?.target], ["deny", key]);
  }
  await assert.rejects(w.keys.list(stranger), PolicyDeniedError);
  assert.deepEqual(await w.store.siteKeys(P), before, "nothing changed");
});

await test("a frozen site makes, rotates, and revokes nothing, and goes on publishing the key it has", async () => {
  const w = world();
  await w.control.setFrozen(P, true);
  assert.equal(await w.keys.ready(), false);
  assert.equal(await w.keys.jwks(), null);
  await w.control.setFrozen(P, false);
  const [key] = await w.ids();
  await w.control.setFrozen(P, true);
  assert.deepEqual(await w.ids(), [key]);
  await assert.rejects(w.keys.rotate(w.owner), denied("project_frozen"));
  await assert.rejects(w.keys.revoke(w.owner, key as string), denied("project_frozen"));
});

await test("changing the root secret replaces the key by itself, with the overlap", async () => {
  const w = world();
  const [old] = await w.ids();
  const next = root();
  const after = world({ roots: [next, ...w.roots], store: w.store, clock: w.clock });
  const ids = await after.ids();
  assert.equal(ids.length, 2);
  assert.equal(ids[1], old);
  assert.deepEqual([after.audit[0]?.action, after.audit[0]?.reason], ["site_key.create", "root_secret_changed"]);
  // The old secret is thrown away: the site signs as before.
  const later = world({ roots: [next], store: w.store, clock: w.clock });
  await later.keys.sign((id) => {
    assert.equal(id, ids[0]);
    return new Uint8Array(1);
  });
});

await test("without a root secret the site has no keys, and says what to set", async () => {
  const w = world({ roots: [] });
  assert.equal(await w.keys.ready(), false);
  assert.equal(await w.keys.jwks(), null);
  await assert.rejects(w.keys.rotate(w.owner), (e: Error) => failed(409)(e) && /ENID_RECORDS_KEY/.test(e.message));
  await assert.rejects(
    w.keys.sign(() => new Uint8Array(1)),
    failed(503),
  );
  assert.equal((await w.store.siteKeys(P)).length, 0);
});

console.log(`\n${passed} site key tests passed`);
