/**
 * Requests from other sites (BUILD_PLAN M4-8; SPEC §11.3; threats T-11, T-20, T-21): forged, signed
 * with another key, expired, sent twice, and out of policy are all refused and audited; the
 * sender's keys come from its own domain, through the egress guard, and nowhere else.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/peers.test.ts
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { LINK_LIMITS, PEER_KEYS_TTL_MS, type AuditEvent, type ExchangeStore, type NewExchange, type VerifiedRequest } from "@enidjs/core";
import {
  PeerKeysError,
  keyThumbprint,
  peerKeys,
  readKeySet,
  signRequest,
  signedRequests,
  type Judgement,
  type PinnedRequest,
  type TransportResponse,
} from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const HOTEL = "hotel.example";
const TABLE = "https://table.example";
const PUBLIC = "93.184.216.34";
const bytes = (s: string) => new TextEncoder().encode(s);

async function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x as string;
  const kid = await keyThumbprint(x);
  return { privateKey, jwk: { kty: "OKP", crv: "Ed25519", x, kid, use: "sig", alg: "Ed25519" } };
}
const hotelKey = await keyPair();

/** A site and what reaches it. It is connected with the sites in `connected`; the others are strangers to it. */
function world(connected: readonly string[] = [HOTEL]) {
  const clock = { t: Date.parse("2026-12-22T12:00:00Z") };
  const now = () => new Date(clock.t);
  const audit: AuditEvent[] = [];
  const sent: PinnedRequest[] = [];
  const exchanges: NewExchange[] = [];
  const timers: (() => void)[] = [];
  const net = {
    dns: { [HOTEL]: [PUBLIC] } as Record<string, string[]>,
    answer: (): Partial<TransportResponse> & { text?: string } => ({ text: JSON.stringify({ keys: net.keys }) }),
    keys: [hotelKey.jwk] as unknown[],
  };
  const store: ExchangeStore = {
    acceptedExchanges: async () => 0,
    async recordExchange(_project, e) {
      if (exchanges.some((x) => x.peer === e.peer && x.nonce === e.nonce)) return false;
      exchanges.push(e);
      return true;
    },
  };
  const log = async (e: AuditEvent) => void audit.push(e);
  const known = async (domain: string) => connected.includes(domain);
  const keys = peerKeys({
    projectId: "table",
    resolve: async (host) => {
      const found = net.dns[host] ?? (host.endsWith(".strangers.example") ? [PUBLIC] : null);
      if (!found) throw new Error(`ENOTFOUND ${host}`);
      return found.map((address) => ({ address, family: address.includes(":") ? (6 as const) : (4 as const) }));
    },
    transport: async (req) => {
      sent.push(req);
      const { text, ...res } = net.answer();
      return { status: 200, headers: [["content-type", "application/json"]], body: bytes(text ?? ""), ...res };
    },
    audit: log,
    now,
    known,
  });
  const door = signedRequests({
    projectId: "table",
    site: TABLE,
    keys,
    exchanges: store,
    known,
    audit: log,
    now,
    schedule: (fn) => void timers.push(fn),
  });
  const judged: VerifiedRequest[] = [];
  let verdict: Judgement = { allow: true, reason: "allowed" };
  const judge = async (r: VerifiedRequest) => {
    judged.push(r);
    return verdict;
  };
  const request = { method: "POST", url: `${TABLE}/_enid/a2a`, body: bytes('{"question":"Table for six on Friday?"}') };
  const sign = async (o: { key?: KeyObject; kid?: string; from?: string; validSeconds?: number } = {}) =>
    (
      await signRequest(request, {
        from: o.from ?? `https://${HOTEL}`,
        now,
        signer: async (data) => new Uint8Array(nodeSign(null, data(o.kid ?? hotelKey.jwk.kid), o.key ?? hotelKey.privateKey)),
        ...(o.validSeconds ? { validSeconds: o.validSeconds } : {}),
      })
    ).headers;
  const receive = (headers: Record<string, string>, over: Partial<typeof request> = {}) =>
    door.receive({ ...request, ...over, headers: new Headers(headers) }, "table.availability", judge);
  /** The last audit row written by the front of the door (not the egress guard's). */
  const last = () => audit.filter((e) => e.action === "site.request").at(-1);
  return { clock, audit, sent, exchanges, timers, net, keys, judged, sign, receive, last, rule: (v: Judgement) => (verdict = v) };
}
type World = ReturnType<typeof world>;
const refused = async (w: World, headers: Record<string, string>, status: number, code: string, over = {}) => {
  const before = w.judged.length;
  const r = await w.receive(headers, over);
  assert.deepEqual([r.ok, !r.ok && r.status, !r.ok && r.code], [false, status, code]);
  assert.ok(!r.ok && r.error.length > 20, "says what to fix");
  if (code !== "replayed" && code !== "denied") assert.equal(w.judged.length, before, "policy is not asked about an unproven sender");
  return r;
};

await test("a request from a site is known by its domain, recorded, and audited", async () => {
  const w = world();
  const r = await w.receive(await w.sign());
  assert.ok(r.ok);
  assert.deepEqual(
    [r.request.peer, r.request.keyId, r.request.action, r.request.bodyDigestOk],
    [HOTEL, hotelKey.jwk.kid, "table.availability", true],
  );
  assert.equal(w.sent[0]?.host, HOTEL);
  assert.equal(w.sent[0]?.path, "/_enid/jwks.json");
  assert.equal(w.sent[0]?.address, PUBLIC);
  assert.deepEqual([w.exchanges[0]?.peer, w.exchanges[0]?.status, w.exchanges[0]?.direction], [HOTEL, "accepted", "inbound"]);
  assert.deepEqual([w.last()?.actor, w.last()?.decision], [{ type: "app", id: HOTEL, tier: "identified" }, "allow"]);
});

await test("forged, unsigned, changed, expired, and wrong-key requests are refused and audited, never as the site they name", async () => {
  const w = world();
  const thief = await keyPair();
  const good = await w.sign();
  await refused(w, {}, 401, "not_signed");
  assert.equal(w.last()?.reason, "not_signed");
  // Another key under the hotel's key id, and another key under its own id.
  await refused(w, await w.sign({ key: thief.privateKey }), 401, "wrong_signature");
  await refused(w, await w.sign({ key: thief.privateKey, kid: thief.jwk.kid }), 401, "unknown_key");
  await refused(w, good, 401, "body_changed", { body: bytes("{}") });
  await refused(w, good, 401, "wrong_signature", { url: `${TABLE}/_enid/other` });
  // Signed by the hotel's real key, but naming another site as the sender.
  w.net.dns["bank.example"] = [PUBLIC];
  w.net.keys = [];
  await refused(w, await w.sign({ from: "https://bank.example" }), 401, "unknown_key");
  await refused(w, await w.sign({ from: TABLE }), 401, "own_site");
  w.clock.t += 121_000;
  await refused(w, good, 401, "expired");
  const rows = w.audit.filter((e) => e.action === "site.request");
  assert.equal(rows.length, 8);
  for (const e of rows) assert.deepEqual([e.decision, e.actor.id, e.actor.type], ["deny", "unverified", "external-agent"]);
  assert.equal(w.exchanges.length, 0, "an unproven request uses up no nonce");
});

await test("a request sent again is refused, also when copies arrive at once or policy said no", async () => {
  const w = world();
  const h = await w.sign();
  assert.equal((await w.receive(h)).ok, true);
  await refused(w, h, 409, "replayed");
  assert.deepEqual([w.last()?.reason, w.last()?.decision, w.last()?.actor.id], ["replayed", "deny", HOTEL]);
  const again = await w.sign();
  const all = await Promise.all(Array.from({ length: 10 }, () => w.receive(again)));
  assert.equal(all.filter((r) => r.ok).length, 1, "of ten copies, one is accepted");
  w.rule({ allow: false, reason: "capability_not_granted" });
  const no = await w.sign();
  await refused(w, no, 403, "denied");
  assert.deepEqual([w.last()?.reason, w.exchanges.at(-1)?.status], ["capability_not_granted", "denied"]);
  w.rule({ allow: true, reason: "allowed" });
  await refused(w, no, 409, "replayed");
});

await test("the keys come from the site's own domain only: no private address, redirect, or oversized answer", async () => {
  for (const address of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "::ffff:10.0.0.5"]) {
    const w = world();
    w.net.dns[HOTEL] = [address];
    await refused(w, await w.sign(), 503, "keys_unavailable");
    assert.equal(w.sent.length, 0, `${address}: nothing is sent`);
  }
  const answers: [string, ReturnType<World["net"]["answer"]>][] = [
    ["a redirect", { status: 302, headers: [["location", "https://evil.example/jwks.json"]] }],
    ["an error", { status: 500, text: "{}" }],
    ["not JSON", { text: "<html>" }],
    ["not a key set", { text: '{"keys":"all"}' }],
    ["an extra member", { text: '{"keys":[],"admin":true}' }],
    ["51 keys", { text: JSON.stringify({ keys: Array(51).fill(hotelKey.jwk) }) }],
  ];
  for (const [what, answer] of answers) {
    const w = world();
    w.net.answer = () => answer;
    await refused(w, await w.sign(), 503, "keys_unavailable");
    assert.equal(w.sent.length, 1, what);
  }
});

await test("a published key that is not exactly a site key is not believed", async () => {
  const x = Buffer.alloc(32).toString("base64url"); // a point of small order: anyone can "sign" for it
  const weak = { ...hotelKey.jwk, x, kid: await keyThumbprint(x) };
  const signBit = Buffer.alloc(32);
  signBit[0] = 1;
  signBit[31] = 0x80;
  const x2 = signBit.toString("base64url");
  const other = await keyPair();
  const set = await readKeySet({
    keys: [
      weak,
      { ...hotelKey.jwk, x: x2, kid: await keyThumbprint(x2) },
      { ...other.jwk, kid: hotelKey.jwk.kid }, // another key under this one's id
      { ...hotelKey.jwk, d: x },
      { kty: "RSA", n: "x", e: "AQAB" },
      other.jwk,
    ],
  });
  assert.deepEqual([...set.keys()], [other.jwk.kid]);
  await assert.rejects(readKeySet([]), PeerKeysError);
});

await test("keys are kept five minutes, then read again: a revoked key stops working, and unreadable keys stop everything", async () => {
  const w = world();
  assert.equal((await w.receive(await w.sign())).ok, true);
  assert.equal((await w.receive(await w.sign())).ok, true);
  assert.equal(w.sent.length, 1, "read once");
  w.net.keys = [];
  w.clock.t += PEER_KEYS_TTL_MS - 1;
  assert.equal((await w.receive(await w.sign())).ok, true);
  w.clock.t += 1;
  await refused(w, await w.sign(), 401, "unknown_key");
  // Down: nothing is accepted, even with a key read before.
  const d = world();
  assert.equal((await d.receive(await d.sign())).ok, true);
  d.net.answer = () => ({ status: 503 });
  d.clock.t += PEER_KEYS_TTL_MS;
  await refused(d, await d.sign(), 503, "keys_unavailable");
  await refused(d, await d.sign(), 503, "keys_unavailable");
  assert.equal(d.sent.length, 2, "and it is not asked again for 30 seconds");
  d.net.answer = () => ({ text: JSON.stringify({ keys: d.net.keys }) });
  d.clock.t += 30_000;
  assert.equal((await d.receive(await d.sign())).ok, true);
});

await test("a site that rotated is accepted with its new key, and made-up key ids cause at most one read in 30 seconds", async () => {
  const w = world();
  assert.equal((await w.receive(await w.sign())).ok, true);
  const next = await keyPair();
  w.net.keys = [next.jwk, hotelKey.jwk];
  w.clock.t += 30_000;
  assert.equal((await w.receive(await w.sign({ key: next.privateKey, kid: next.jwk.kid }))).ok, true);
  const reads = w.sent.length;
  for (let i = 0; i < 20; i++) await refused(w, await w.sign({ kid: (await keyPair()).jwk.kid }), 401, "unknown_key");
  assert.equal(w.sent.length, reads);
  assert.equal((await w.receive(await w.sign())).ok, true, "and the real site is not held up");
});

await test("naming many made-up sites causes a bounded number of reads", async () => {
  const w = world();
  w.net.answer = () => ({ status: 404 });
  for (let i = 0; i < 100; i++) await refused(w, await w.sign({ from: `https://s${i}.strangers.example` }), 503, "keys_unavailable");
  assert.equal(w.sent.length, 30);
});

await test("sites with no connection here write a bounded number of rows, each and together, and hold up no connected one", async () => {
  // Each has its own domain and publishes a real key, so every request is truly from its sender.
  const from = (i: number) => `https://s${i}.strangers.example`;
  const alone = world([]);
  for (let i = 0; i < LINK_LIMITS.strangerPerMinute; i++) assert.equal((await alone.receive(await alone.sign())).ok, true);
  for (let i = 0; i < 50; i++) await refused(alone, await alone.sign(), 429, "too_many");
  assert.equal(alone.exchanges.length, LINK_LIMITS.strangerPerMinute);
  assert.equal(alone.audit.length, LINK_LIMITS.strangerPerMinute + 10, "and its refusals are bounded as all are");
  assert.equal((await alone.receive(await alone.sign({ from: from(1) }))).ok, true, "one that asks too much takes nothing from another");

  const w = world();
  for (let round = 0; round < 5; round++) for (let i = 0; i < 20; i++) await w.receive(await w.sign({ from: from(i) }));
  assert.equal(w.exchanges.length, LINK_LIMITS.strangersPerMinute);
  assert.equal(w.audit.length, LINK_LIMITS.strangersPerMinute + 10);
  for (let i = 0; i < LINK_LIMITS.perMinute; i++)
    assert.equal((await w.receive(await w.sign())).ok, true, "the connected site has its own share");
  await refused(w, await w.sign(), 429, "too_many");
  w.clock.t += 60_000;
  assert.equal((await w.receive(await w.sign({ from: from(19) }))).ok, true, "and a new site is heard a minute later");
});

await test("looking the same strangers up again is bounded too", async () => {
  const w = world();
  w.net.answer = () => ({ status: 404 });
  const round = async () => {
    for (let i = 0; i < 40; i++) await refused(w, await w.sign({ from: `https://s${i}.strangers.example` }), 503, "keys_unavailable");
  };
  await round();
  assert.equal(w.sent.length, 30);
  w.clock.t += 30_000;
  await round();
  assert.equal(w.sent.length, 30, "in the same minute");
  w.clock.t += 30_000;
  await round();
  assert.equal(w.sent.length, 60);
});

await test("made-up sites never keep a connected site's keys from being read, after a restart or when the list is full", async () => {
  // A site that just started, asked first by a crowd.
  const w = world();
  const stranger = async (i: number) => void (await w.receive(await w.sign({ from: `https://s${i}.strangers.example` })));
  const readsOfHotel = () => w.sent.filter((r) => r.host === HOTEL).length;
  for (let i = 0; i < 200; i++) await stranger(i);
  assert.equal((await w.receive(await w.sign())).ok, true);
  assert.equal(readsOfHotel(), 1);
  // The hotel's keys and those of 999 strangers: full. Only the first 30 strangers are older than the hotel's.
  for (let i = 1000, kept = 30; kept < 999; i++, kept++) {
    if (kept % 30 === 0) w.clock.t += 60_000;
    await stranger(i);
  }
  assert.equal((await w.receive(await w.sign())).ok, true);
  const reads = readsOfHotel();
  const before = w.sent.length;
  for (let i = 5000; i < 5060; i++) {
    if (i % 30 === 20) w.clock.t += 60_000;
    await stranger(i);
  }
  assert.equal(w.sent.length, before + 60, "sixty more were read, so sixty had to go, the hotel's turn among them");
  // Its keys are still here: it is heard even when it cannot be asked for them.
  w.net.answer = () => ({ status: 503 });
  assert.equal((await w.receive(await w.sign())).ok, true);
  assert.equal(readsOfHotel(), reads);
});

await test("a refusal tells the sender nothing of this site's network", async () => {
  const w = world([]);
  w.net.dns["inside.strangers.example"] = ["10.0.0.5"];
  const r = await refused(w, await w.sign({ from: "https://inside.strangers.example" }), 503, "keys_unavailable");
  assert.ok(!r.ok && !/10\.0\.0\.5|private|blocked/i.test(r.error), !r.ok ? r.error : "");
  assert.ok(
    w.audit.some((e) => e.action === "net.fetch" && e.decision === "deny"),
    "the audit log has it",
  );
  w.net.answer = () => {
    throw new Error("connect ECONNREFUSED 10.9.8.7:443");
  };
  const down = await refused(w, await w.sign(), 503, "keys_unavailable");
  assert.ok(!down.ok && !/10\.9|ECONN/.test(down.error));
});

await test("a flood of refusals writes a bounded number of audit rows, then one with the count", async () => {
  const w = world();
  for (let i = 0; i < 500; i++) await w.receive({});
  assert.equal(w.audit.length, 10);
  for (const run of w.timers.splice(0)) run();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.audit.length, 11);
  assert.match(w.audit.at(-1)?.reason ?? "", /^refusals_not_audited 490 since /);
});

console.log(`\n${passed} peer request tests passed`);
