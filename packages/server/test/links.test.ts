/**
 * Connections between sites (BUILD_PLAN M4-9, A4.4 to A4.6; threats T-11, T-15, T-20 to T-23): two
 * whole sites with different owners, each with its own keys, stores, and egress guard, joined by a
 * network that only carries what is sent. Both owners must agree; a call outside the connection, or
 * after either side ended it, is refused and audited; and nothing a site says makes it another.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/links.test.ts
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  LINK_LIMITS,
  defineAction,
  type ActionDef,
  type ActorRef,
  type AuditEvent,
  type DataClass,
  type ExchangeStore,
  type NewExchange,
  type NewSiteLink,
  type PolicyContextProvider,
  type SiteLinkStore,
} from "@enidjs/core";
import { z } from "zod";
import {
  LinkError,
  PolicyDeniedError,
  actionRunner,
  linkService,
  memoryExchanges,
  memoryIdempotencyStore,
  memorySiteKeys,
  memorySiteLinks,
  peerKeys,
  signRequest,
  signedRequests,
  siteKeyBroker,
  siteKeyService,
  type LinkServiceDeps,
  type PinnedRequest,
  type TransportResponse,
} from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const DAY = 86_400_000;
const bytes = (s: string) => new TextEncoder().encode(s);
const owner: ActorRef = { type: "user", id: "owner" };
const idle: ActorRef = { type: "user", id: "idle" };
const editor: ActorRef = { type: "user", id: "editor" };

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
type AnyAction = ActionDef<any, any>;
const action = (id: string, description: string, more: Partial<AnyAction> = {}): AnyAction =>
  defineAction({
    id,
    description,
    input: z.object({ day: z.string().max(20).optional() }),
    output: z.object({ free: z.boolean() }).strict(),
    requires: "graph.read",
    expose: "linked",
    dataClasses: ["business"],
    objectives: { p95Ms: 500, errorRate: 0.01 },
    run: () => ({ free: true }),
    ...more,
  }) as AnyAction;

interface World {
  clock: { t: number };
  sites: Map<string, Site>;
  /** Host names that do not answer. */
  down: Set<string>;
  sent: PinnedRequest[];
}
interface Site {
  domain: string;
  url: string;
  links: ReturnType<typeof linkService>;
  keys: ReturnType<typeof siteKeyService>;
  store: SiteLinkStore;
  audit: AuditEvent[];
  exchanges: NewExchange[];
  ran: { action: string; actor: unknown; tainted: boolean }[];
  frozen: { on: boolean };
  org: Set<string>;
  handle(path: string, method: string, headers: Record<string, string>, body: Uint8Array): Promise<{ status: number; body: unknown }>;
}
const world = (): World => ({ clock: { t: Date.parse("2026-12-23T12:00:00Z") }, sites: new Map(), down: new Set(), sent: [] });

async function site(w: World, domain: string, name: string, actions: AnyAction[], more: Partial<LinkServiceDeps> = {}): Promise<Site> {
  const url = `https://${domain}`;
  const projectId = domain;
  const now = () => new Date(w.clock.t);
  const audit: AuditEvent[] = [];
  const log = async (e: AuditEvent) => void audit.push(e);
  const frozen = { on: false };
  const control = { isFrozen: async () => frozen.on, setFrozen: async () => undefined } as never as LinkServiceDeps["control"];
  const policy: PolicyContextProvider = {
    async policyContext(_p, a) {
      if (a.type !== "user") return null;
      const staff = a.id === "owner" || a.id === "idle";
      return {
        actor: { type: "user", id: a.id, role: staff ? "owner" : "editor" },
        granted: staff ? ["graph.read", "links.manage"] : ["graph.read"],
        ...(a.id === "owner" ? { stepUp: true } : {}),
      };
    },
  };
  const broker = siteKeyBroker(projectId, [randomBytes(32).toString("base64")]);
  const keys = siteKeyService({ projectId, store: memorySiteKeys(now), broker: () => broker, control, policy, audit: log, now });
  const org = new Set<string>();
  const store: SiteLinkStore = { ...memorySiteLinks(), sameOrganizationKey: async (_p, k) => org.has(k) };
  const exchanges: NewExchange[] = [];
  const nonces = memoryExchanges(now);
  const kept: ExchangeStore = {
    async recordExchange(p, e) {
      const fresh = await nonces.recordExchange(p, e);
      if (fresh) exchanges.push(e);
      return fresh;
    },
    acceptedExchanges: nonces.acceptedExchanges,
  };
  const network = {
    resolve: async (host: string) => {
      if (host === "inside.example") return [{ address: "10.0.0.5", family: 4 as const }];
      if (!w.sites.has(host)) throw new Error(`ENOTFOUND ${host}`);
      return [{ address: "93.184.216.34", family: 4 as const }];
    },
    transport: async (r: PinnedRequest): Promise<TransportResponse> => {
      w.sent.push(r);
      const to = w.sites.get(r.host);
      if (!to || w.down.has(r.host)) throw new Error("ECONNREFUSED");
      const res = await to.handle(r.path, r.method, r.headers, r.body ?? new Uint8Array());
      return { status: res.status, headers: [["content-type", "application/json"]], body: bytes(JSON.stringify(res.body)) };
    },
  };
  const door = signedRequests({
    projectId,
    site: url,
    keys: peerKeys({ projectId, ...network, audit: log, now, known: (d) => links.knows(d) }),
    exchanges: kept,
    known: (d) => links.knows(d),
    audit: log,
    now,
    schedule: () => undefined,
  });
  const links: ReturnType<typeof linkService> = linkService({
    projectId,
    site: url,
    name,
    store,
    exchanges: kept,
    actions,
    door,
    sign: keys.sign,
    network,
    control,
    policy,
    audit: log,
    now,
    ...more,
  });
  const ran: Site["ran"] = [];
  const runner = actionRunner({
    projectId,
    actions: actions.map((a) => ({
      ...a,
      run: (args) => {
        ran.push({ action: a.id, actor: args.ctx.actor, tainted: args.ctx.tainted });
        return a.run(args);
      },
    })),
    policy,
    control: control as never,
    idempotency: memoryIdempotencyStore(),
    audit: log,
    now,
    linkCover: links.cover,
    changeSets: { propose: async () => assert.fail("another site reached the change-set service") },
  });
  const s: Site = {
    domain,
    url,
    links,
    keys,
    store,
    audit,
    exchanges,
    ran,
    frozen,
    org,
    async handle(path, method, headers, body) {
      if (path === "/_enid/jwks.json") return { status: 200, body: await keys.jwks() };
      const m = /^\/_enid\/links\/(.+)$/.exec(path);
      const r = m
        ? await links.receive({ method, url: `http://127.0.0.1:3000${path}`, headers: new Headers(headers), body }, m[1] as string, runner)
        : null;
      return r ?? { status: 404, body: { error: "none" } };
    },
  };
  w.sites.set(domain, s);
  return s;
}

/** A hotel and a restaurant, as in SPEC §11: the restaurant checks rooms, the hotel checks tables. */
async function pair(more: { hotel?: Partial<LinkServiceDeps>; table?: Partial<LinkServiceDeps> } = {}) {
  const w = world();
  const hotel = await site(
    w,
    "hotel.example",
    "Harbor Hotel",
    [
      action("rooms.check", "Check whether a room is free"),
      action("rooms.count", "Count the rooms"),
      action("guests.read", "Read a guest's name", { dataClasses: ["personal"] }),
      action("rooms.publish", "Publish a change", { requires: "publish" }),
      action("rooms.note", "Leave a note", { requires: "data.write" }),
      action("staff.read", "Read the staff list", { expose: "private" }),
      action("rooms.ask", "Asks the change-set service", {
        run: async ({ ctx }) => {
          await ctx.propose?.({ intent: "x", ops: [] });
          return { free: false };
        },
      }),
    ],
    more.hotel,
  );
  const table = await site(w, "table.example", "The Table", [action("table.check", "Check whether a table is free")], more.table);
  return { w, hotel, table };
}
type Pair = Awaited<ReturnType<typeof pair>>;

/** The restaurant asks the hotel. */
const ask = (p: Pair, use = ["rooms.check"], offer = ["table.check"]) => p.table.links.ask(owner, { site: "hotel.example", use, offer });
const waiting = async (s: Site, peer: string) => {
  const l = (await s.links.list(owner)).connections.find((c) => c.site === peer);
  assert.ok(l, `no connection with ${peer}`);
  return l;
};
async function connect(p: Pair, use?: string[], offer?: string[]) {
  const asked = await ask(p, use, offer);
  assert.equal(asked.problem, null);
  const r = await p.hotel.links.approve(owner, "table.example", (await waiting(p.hotel, "table.example")).request);
  assert.equal(r.problem, null);
  return r.connection;
}
/** A signed message, sent as that site would send it. */
async function message(
  w: World,
  from: Site,
  to: Site,
  path: string,
  body: unknown,
  over: { as?: string; signer?: Site; url?: string } = {},
) {
  const raw = bytes(typeof body === "string" ? body : JSON.stringify(body));
  const { headers } = await signRequest(
    { method: "POST", url: over.url ?? `${to.url}/_enid/links/${path}`, body: raw },
    { from: over.as ?? from.url, signer: (over.signer ?? from).keys.sign, now: () => new Date(w.clock.t) },
  );
  return { headers, raw, send: () => to.handle(`/_enid/links/${path}`, "POST", headers, raw) };
}
const call = async (w: World, from: Site, to: Site, id: string, input: unknown = {}, key = `k-${randomUUID()}`) =>
  (await message(w, from, to, `actions/${id}`, { v: 1, key, input })).send();
const lastAudit = (s: Site, action: string) => s.audit.filter((e) => e.action === action).at(-1);
const denied = (reason: string) => (e: unknown) => e instanceof PolicyDeniedError && e.reason === reason;
const linkError = (status: number, says: RegExp) => (e: unknown) => e instanceof LinkError && e.status === status && says.test(e.message);

/* ---------- connecting ---------- */

await test("one owner looks and asks, the other approves in plain terms, and both can then call what was agreed", async () => {
  const p = await pair();
  const { w, hotel, table } = p;
  const seen = await table.links.look(owner, " https://Hotel.example/ ");
  assert.deepEqual([seen.site, seen.calledItself], ["hotel.example", "Harbor Hotel"]);
  assert.deepEqual(
    seen.theyOffer.map((a) => a.id),
    ["guests.read", "rooms.ask", "rooms.check", "rooms.count", "rooms.note", "rooms.publish"],
    "a private action is not shown",
  );
  assert.deepEqual(seen.weOffer, [{ id: "table.check", description: "Check whether a table is free", dataClasses: ["business"] }]);

  const asked = await ask(p);
  assert.deepEqual([asked.problem, asked.connection.state, asked.connection.notTold], [null, "waiting", false]);
  // Asking gave nothing: neither side may call.
  assert.equal((await call(w, table, hotel, "rooms.check")).status, 403);
  assert.equal((await call(w, hotel, table, "table.check")).status, 403);
  assert.deepEqual([hotel.ran, table.ran], [[], []]);

  const request = await waiting(hotel, "table.example");
  assert.deepEqual(
    [request.askedBy, request.state, request.calledItself, request.theyMay, request.weMay, request.dataClasses],
    [
      "peer",
      "waiting",
      "The Table",
      [{ id: "rooms.check", description: "Check whether a room is free", dataClasses: ["business"] }],
      [{ id: "table.check", description: "Check whether a table is free", dataClasses: ["business"] }],
      ["business"],
    ],
  );
  const done = await hotel.links.approve(owner, "table.example", request.request);
  assert.deepEqual([done.problem, done.connection.state, done.connection.approvedBy], [null, "connected", "user:owner"]);
  assert.equal((await waiting(table, "hotel.example")).state, "connected", "the approval arrived");

  const free = await call(w, table, hotel, "rooms.check", { day: "Friday" });
  assert.deepEqual([free.status, free.body], [200, { v: 1, output: { free: true }, replayed: false }]);
  assert.equal((await call(w, hotel, table, "table.check")).status, 200);
  // The action sees another site, by its proven domain, and content that is not to be trusted.
  assert.deepEqual(hotel.ran, [{ action: "rooms.check", actor: { type: "app", id: "table.example", tier: "linked" }, tainted: true }]);
  const link = await hotel.store.siteLink("hotel.example", "table.example");
  assert.equal(hotel.exchanges.at(-1)?.linkId, link?.id, "the exchange names the connection it used");
  assert.ok(table.exchanges.some((e) => e.direction === "outbound" && e.action === "links/request" && e.status === "accepted"));
  const again = `k-${randomUUID()}`;
  assert.equal(((await call(w, table, hotel, "rooms.count", {}, again)).body as { code: string }).code, "denied", "not agreed");
});

/* ---------- A4.4: outside the connection ---------- */

await test("a connected site only reads: an action that stores a record or changes the site is refused to it, frozen or not", async () => {
  const w = world();
  const writes = ["records.create", "data.write", "pages.write", "backend.write", "memory.write", "records.own.write"] as const;
  const ids = writes.map((c) => `do.${c}`);
  const hotel = await site(w, "hotel.example", "H", [
    action("rooms.check", "Check whether a room is free"),
    ...writes.map((requires) =>
      action(`do.${requires}`, `Needs ${requires}`, {
        requires,
        dataClasses: ["business", ...(requires === "records.own.write" ? ["personal" as const] : [])],
      }),
    ),
  ]);
  const table = await site(w, "table.example", "T", []);
  await connect({ w, hotel, table }, ["rooms.check", ...ids], []);
  for (const on of [false, true]) {
    hotel.frozen.on = on;
    for (const id of ids) assert.equal((await call(w, table, hotel, id)).status, 403, `${id} (frozen: ${on})`);
    assert.equal((await call(w, table, hotel, "rooms.check")).status, 200);
    w.clock.t += 60_000;
  }
  assert.ok(hotel.audit.some((e) => e.action === "site.request" && e.decision === "deny" && e.reason === "linked_site_reads_only"));
  assert.ok(
    hotel.ran.every((r) => r.action === "rooms.check"),
    "none of them ran",
  );
});

await test("a call outside the connection is refused and audited: another action, another class, personal data, a private or missing action", async () => {
  const p = await pair();
  const { w, hotel, table } = p;
  await connect(p, ["rooms.check", "guests.read", "rooms.publish", "rooms.note", "rooms.ask"]);
  const link = await hotel.store.siteLink("hotel.example", "table.example");
  const refused = async (id: string, reason: string) => {
    const r = await call(w, table, hotel, id);
    assert.equal(r.status, 403, id);
    assert.deepEqual(
      [lastAudit(hotel, "site.request")?.decision, lastAudit(hotel, "site.request")?.reason, lastAudit(hotel, "site.request")?.actor.id],
      ["deny", reason, "table.example"],
      id,
    );
    assert.deepEqual([hotel.exchanges.at(-1)?.status, hotel.exchanges.at(-1)?.linkId], ["denied", link?.id]);
  };
  await refused("rooms.count", "no_live_link:not_allowed_here");
  await refused("staff.read", "no_live_link:not_allowed_here");
  await refused("no.such.action", "no_live_link:not_allowed_here");
  await refused("guests.read", "no_live_link:consent_missing");
  // A connected site never publishes: what it sends is untrusted, so that is refused first. Its writes wait for a person.
  await refused("rooms.publish", "tainted_run");
  await refused("rooms.note", "external_write");
  assert.deepEqual(hotel.ran, [], "none of them ran");
  // An action that proposes as its caller gets nowhere: the site is nobody to the change-set service.
  await assert.rejects(call(w, table, hotel, "rooms.ask"));
  assert.equal((await call(w, table, hotel, "rooms.check")).status, 200);
});

await test("an action that starts to handle more than was agreed is refused, and one no longer offered too", async () => {
  const p = await pair();
  await connect(p);
  const l = await p.hotel.store.siteLink("hotel.example", "table.example");
  assert.ok(l);
  const cover = (actions: AnyAction[]) =>
    linkService({
      ...({} as LinkServiceDeps),
      projectId: "hotel.example",
      site: p.hotel.url,
      store: p.hotel.store,
      actions,
      policy: { policyContext: async () => null },
      now: () => new Date(p.w.clock.t),
    }).cover("table.example", "rooms.check");
  assert.equal((await cover([action("rooms.check", "x")])).access, "live");
  assert.deepEqual(await cover([action("rooms.check", "x", { dataClasses: ["business", "personal"] })]), {
    access: "none",
    reason: "data_class_not_allowed",
    linkId: l.id,
  });
  assert.deepEqual(await cover([action("rooms.check", "x", { expose: "identified" })]), {
    access: "none",
    reason: "not_allowed_here",
    linkId: l.id,
  });
  assert.equal((await cover([])).access, "none");
});

/* ---------- A4.5 and A4.6: ending ---------- */

await test("either side ends it, and the next call is refused, even when the other site cannot be told", async () => {
  for (const by of ["hotel", "table"] as const) {
    const p = await pair();
    const { w, hotel, table } = p;
    const { request } = await connect(p);
    assert.equal((await call(w, table, hotel, "rooms.check")).status, 200);
    const [me, them] = by === "hotel" ? [hotel, table] : [table, hotel];
    w.down.add(them.domain);
    // No recent sign-in is needed: ending must be quick.
    const ended = await me.links.end(idle, them.domain, request);
    assert.deepEqual([ended.connection.state, ended.connection.endedBy, ended.connection.notTold], ["ended", "us", true]);
    assert.match(ended.problem ?? "", /could not be reached/);
    w.down.clear();
    const theirs = me === hotel ? "rooms.check" : "table.check";
    assert.equal((await call(w, them, me, theirs)).status, 403);
    assert.equal(lastAudit(me, "site.request")?.reason, "no_live_link:ended");
    // Told again, it is over there as well.
    assert.equal((await waiting(them, me.domain)).state, "connected");
    const told = await me.links.tell(owner, them.domain);
    assert.deepEqual([told.problem, told.connection.notTold], [null, false]);
    assert.deepEqual([(await waiting(them, me.domain)).state, (await waiting(them, me.domain)).endedBy], ["ended", "peer"]);
    assert.equal(lastAudit(them, "link.end")?.reason, "ended_there");
    assert.equal((await call(w, me, them, me === hotel ? "table.check" : "rooms.check")).status, 403);
    // The old request does not bring it back; a new one waits for a person again.
    await assert.rejects(hotel.links.approve(owner, "table.example", request), linkError(409, /no longer waits/));
    assert.equal((await ask(p)).connection.state, "waiting");
    assert.equal((await call(w, table, hotel, "rooms.check")).status, 403);
  }
});

await test("a connection ends by itself on its day, with nothing running", async () => {
  const p = await pair();
  const asked = await p.table.links.ask(owner, { site: "hotel.example", use: ["rooms.check"], offer: [], days: 1 });
  await p.hotel.links.approve(owner, "table.example", asked.connection.request);
  p.w.clock.t += DAY - 1000;
  assert.equal((await call(p.w, p.table, p.hotel, "rooms.check")).status, 200);
  p.w.clock.t += 1000;
  assert.equal((await call(p.w, p.table, p.hotel, "rooms.check")).status, 403);
  assert.equal(lastAudit(p.hotel, "site.request")?.reason, "no_live_link:expired");
  assert.equal((await waiting(p.hotel, "table.example")).state, "expired");
});

/* ---------- who may agree ---------- */

await test("only an owner or admin who signed in recently connects; nobody else asks, approves, or ends", async () => {
  const p = await pair();
  await assert.rejects(p.table.links.ask(idle, { site: "hotel.example", use: ["rooms.check"], offer: [] }), denied("step_up_required"));
  await assert.rejects(
    p.table.links.ask(editor, { site: "hotel.example", use: ["rooms.check"], offer: [] }),
    denied("capability_not_granted"),
  );
  await assert.rejects(p.table.links.look(editor, "hotel.example"), denied("capability_not_granted"));
  assert.deepEqual(p.w.sent, [], "nothing left the site");
  await ask(p);
  const { request } = await waiting(p.hotel, "table.example");
  await assert.rejects(p.hotel.links.approve(idle, "table.example", request), denied("step_up_required"));
  for (const who of [
    editor,
    { type: "agent", id: "a" },
    { type: "external-agent", id: "x" },
    { type: "app", id: "table.example" },
    { type: "delegate", id: "d" },
  ] as ActorRef[]) {
    await assert.rejects(p.hotel.links.approve(who, "table.example", request), PolicyDeniedError, who.type);
    await assert.rejects(p.hotel.links.end(who, "table.example", request), PolicyDeniedError, who.type);
  }
  assert.equal(lastAudit(p.hotel, "link.end")?.decision, "deny");
  assert.equal((await waiting(p.hotel, "table.example")).state, "waiting");
  // Declined: the asker hears of it, and has nothing.
  const declined = await p.hotel.links.end(idle, "table.example", request);
  assert.deepEqual([declined.connection.state, declined.connection.approvedAt], ["ended", null]);
  assert.equal(lastAudit(p.hotel, "link.end")?.reason, "declined");
  assert.deepEqual([(await waiting(p.table, "hotel.example")).state, (await waiting(p.table, "hotel.example")).endedBy], ["ended", "peer"]);
});

await test("the asking site cannot approve for the other, nor change what was approved", async () => {
  const p = await pair();
  const { w, hotel, table } = p;
  const { connection } = await ask(p);
  // Its own "approved", to the site it asked.
  const forged = await (await message(w, table, hotel, "approved", { v: 1, request: connection.request, terms: "a".repeat(64) })).send();
  assert.deepEqual([forged.status, (forged.body as { code: string }).code], [403, "not_waiting"]);
  assert.equal(lastAudit(hotel, "site.request")?.reason, "not_asked");
  await assert.rejects(table.links.approve(owner, "hotel.example", connection.request), linkError(409, /no longer waits/));
  assert.equal((await waiting(hotel, "table.example")).state, "waiting");
  // An approval of other terms than were asked.
  const other = await (await message(w, hotel, table, "approved", { v: 1, request: connection.request, terms: "b".repeat(64) })).send();
  assert.equal(other.status, 403);
  assert.equal(lastAudit(table, "site.request")?.reason, "other_terms");
  assert.equal((await waiting(table, "hotel.example")).state, "waiting");
  // The same request id with wider terms, before and after it is approved.
  const wider = {
    v: 1,
    request: connection.request,
    name: null,
    asks: ["rooms.check", "rooms.count"],
    offers: [],
    dataClasses: ["business"],
    expiresAt: connection.expiresAt,
  };
  assert.equal((await (await message(w, table, hotel, "request", wider)).send()).status, 409);
  await hotel.links.approve(owner, "table.example", connection.request);
  assert.equal((await (await message(w, table, hotel, "request", wider)).send()).status, 409);
  assert.equal(
    (await (await message(w, table, hotel, "request", { ...wider, request: randomUUID() })).send()).status,
    409,
    "connected already",
  );
  assert.equal((await call(w, table, hotel, "rooms.count")).status, 403);
  // A button pressed on a request that was replaced meanwhile does nothing.
  await assert.rejects(hotel.links.end(owner, "table.example", randomUUID()), linkError(409, /another request/));
});

/* ---------- T-11, T-20: who is speaking ---------- */

await test("a forged, wrongly signed, expired, replayed, or misdirected message changes nothing", async () => {
  const p = await pair();
  const { w, hotel, table } = p;
  const { request } = await connect(p);
  const evil = await site(w, "evil.example", "The Table", []);
  const end = { v: 1, request };
  const key = `k-${randomUUID()}`;
  const body = { v: 1, key, input: {} };
  const refused = async (what: string, m: { send: () => Promise<{ status: number; body: unknown }> }, status: number) =>
    assert.equal((await m.send()).status, status, what);

  await refused("another site in this one's name", await message(w, evil, hotel, "actions/rooms.check", body, { as: table.url }), 401);
  await refused("another site ending it", await message(w, evil, hotel, "ended", end, { as: table.url }), 401);
  // In its own name it is heard, and there is nothing of its own to end or use.
  await refused("in its own name", await message(w, evil, hotel, "ended", end), 200);
  await refused("in its own name", await message(w, evil, hotel, "actions/rooms.check", body), 403);
  assert.equal(lastAudit(hotel, "site.request")?.reason, "no_live_link:not_connected");
  await refused("signed for another site", await message(w, table, hotel, "ended", end, { url: `${evil.url}/_enid/links/ended` }), 401);
  await refused("signed for another message", await message(w, table, hotel, "ended", end, { url: `${hotel.url}/_enid/links/offer` }), 401);
  const changed = await message(w, table, hotel, "actions/rooms.check", body);
  assert.equal(
    (
      await hotel.handle(
        "/_enid/links/actions/rooms.check",
        "POST",
        changed.headers,
        bytes(JSON.stringify({ ...body, input: { day: "x" } })),
      )
    ).status,
    401,
  );
  assert.equal((await hotel.handle("/_enid/links/ended", "POST", {}, bytes(JSON.stringify(end)))).status, 401, "not signed");

  const once = await message(w, table, hotel, "actions/rooms.check", body);
  assert.equal((await once.send()).status, 200);
  assert.equal((await once.send()).status, 409, "the same request again");
  const late = await message(w, table, hotel, "actions/rooms.check", body);
  w.clock.t += 3 * 60_000;
  assert.equal((await late.send()).status, 401, "expired");
  assert.equal((await waiting(hotel, "table.example")).state, "connected", "none of it ended the connection");
  assert.equal(hotel.ran.length, 1);
  assert.ok(hotel.audit.filter((e) => e.decision === "deny").length >= 7, "every refusal is in the audit log");
});

await test("a connection is with the site, not with one key: it goes on when the site rotates or revokes its keys", async () => {
  const p = await pair();
  await connect(p);
  const [old] = (await p.table.keys.list(owner)).keys;
  assert.ok(old);
  await p.table.keys.rotate(owner);
  p.w.clock.t += 31_000;
  assert.equal(
    (await call(p.w, p.table, p.hotel, "rooms.check")).status,
    200,
    "the connection is with the site, whichever key it signs with",
  );
  await p.table.keys.revoke(owner, old.keyId);
  assert.equal((await call(p.w, p.table, p.hotel, "rooms.check")).status, 200);
});

/* ---------- T-15: nobody speaks for a third site ---------- */

await test("no site acts for another, and a connection is not handed on", async () => {
  const p = await pair();
  const { w, hotel, table } = p;
  const spa = await site(w, "spa.example", "Spa", []);
  await connect(p);
  const key = `k-${randomUUID()}`;
  for (const extra of [{ onBehalfOf: "spa.example" }, { peer: "spa.example" }, { actor: { type: "user", id: "owner" } }]) {
    const r = await (await message(w, table, hotel, "actions/rooms.check", { v: 1, key, input: {}, ...extra })).send();
    assert.deepEqual([r.status, (r.body as { code: string }).code], [400, "malformed"]);
  }
  assert.deepEqual(hotel.ran, []);
  assert.equal((await call(w, spa, hotel, "rooms.check")).status, 403, "the friend of a friend is a stranger");
  // The runner itself refuses a site that is only a name.
  const runner = actionRunner({
    projectId: "hotel.example",
    actions: [action("rooms.check", "x")],
    policy: { policyContext: async () => ({ actor: { type: "app", id: "table.example", tier: "linked" }, granted: ["graph.read"] }) },
    control: { isFrozen: async () => false } as never,
    idempotency: memoryIdempotencyStore(),
    audit: async () => undefined,
    linkCover: hotel.links.cover,
  });
  const named = await runner.call("rooms.check", {}, { type: "app", id: "table.example" }, key);
  assert.deepEqual([named.ok, !named.ok && named.reason], [false, "no_live_link"]);
});

/* ---------- requests from strangers ---------- */

await test("a request that asks for what is not offered, or misstates its terms, is refused before anyone sees it", async () => {
  const { w, hotel, table } = await pair();
  const good = {
    v: 1,
    request: randomUUID(),
    name: "The Table",
    asks: ["rooms.check"],
    offers: [] as unknown[],
    dataClasses: ["business"],
    expiresAt: new Date(w.clock.t + DAY).toISOString(),
  };
  const cases: [string, object, number][] = [
    ["a private action", { asks: ["staff.read"] }, 422],
    ["no such action", { asks: ["no.such"] }, 422],
    ["a class it did not name", { asks: ["guests.read"] }, 422],
    ["a class nothing needs", { dataClasses: ["business", "personal"] }, 422],
    ["over already", { expiresAt: new Date(w.clock.t).toISOString() }, 422],
    ["longer than a year", { expiresAt: new Date(w.clock.t + (LINK_LIMITS.maxDays + 1) * DAY).toISOString() }, 422],
    ["a name that hides something", { name: "Table\u202e" }, 400],
    ["approved by itself", { status: "active" }, 400],
  ];
  for (const [what, over, status] of cases)
    assert.equal(
      (await (await message(w, table, hotel, "request", { ...good, request: randomUUID(), ...over })).send()).status,
      status,
      what,
    );
  assert.equal((await (await message(w, table, hotel, "request", "not json")).send()).status, 400);
  // A private action and a missing one get one answer. (A minute later: this site is not connected, so it may not send more now.)
  w.clock.t += 60_000;
  const [a, b] = await Promise.all(
    ["staff.read", "no.such"].map(async (id) =>
      (await message(w, table, hotel, "request", { ...good, request: randomUUID(), asks: [id] })).send(),
    ),
  );
  assert.deepEqual(a?.body, b?.body);
  assert.deepEqual((await hotel.links.list(owner)).connections, []);
  assert.equal((await (await message(w, table, hotel, "request", good)).send()).status, 200);
});

await test("one site asks five times a day and no more, and sends 10 messages a minute, or 120 once connected", async () => {
  const { w, hotel, table } = await pair();
  const send = async () => {
    const m = await message(w, table, hotel, "request", {
      v: 1,
      request: randomUUID(),
      name: null,
      asks: ["rooms.check"],
      offers: [],
      dataClasses: ["business"],
      expiresAt: new Date(w.clock.t + DAY).toISOString(),
    });
    return (await m.send()).status;
  };
  const got = [];
  for (let i = 0; i < 7; i++) got.push(await send());
  assert.deepEqual(got, [200, 200, 200, 200, 200, 429, 429]);
  assert.equal((await hotel.links.list(owner)).connections.length, 1, "it is one request, the latest");
  const hello = async (to = { w, hotel, table }) => (await (await message(to.w, to.table, to.hotel, "offer", { v: 1 })).send()).status;
  const many = async (n: number, to?: Parameters<typeof hello>[0]) => {
    let taken = 0;
    for (let i = 0; i < n; i++) if ((await hello(to)) === 200) taken++;
    return taken;
  };
  assert.equal(await many(20), LINK_LIMITS.strangerPerMinute - 7);
  const rows = hotel.exchanges.length;
  assert.equal(rows, LINK_LIMITS.strangerPerMinute, "what is refused for that writes no row");
  w.clock.t += 60_000;
  assert.equal(await hello(), 200);
  const p = await pair();
  await connect(p);
  p.w.clock.t += 60_000;
  assert.equal(await many(LINK_LIMITS.perMinute, p), LINK_LIMITS.perMinute);
  assert.equal(await hello(p), 429);
  p.w.clock.t += 60_000;
  assert.equal(await hello(p), 200);
});

await test("strangers cannot keep a connected site from being heard", async () => {
  const p = await pair();
  await connect(p);
  const crowd = p.w;
  crowd.clock.t += 60_000;
  const evil = await site(crowd, "evil.example", "E", []);
  // Forty names never seen before, in one minute: more are not looked up.
  let last = 0;
  for (let i = 0; i < 40; i++) {
    const as = `https://s${i}.strangers.example`;
    last = (await (await message(crowd, evil, p.hotel, "offer", { v: 1 }, { as })).send()).status;
  }
  assert.equal(last, 503);
  assert.equal((await call(crowd, p.table, p.hotel, "rooms.check")).status, 200);
  // Five sites with real keys, sending as much as they can: together they get 30, and the restaurant is heard all the same.
  crowd.clock.t += 60_000;
  const before = p.hotel.exchanges.length;
  for (let n = 0; n < 5; n++) {
    const s = await site(crowd, `real${n}.example`, "R", []);
    for (let i = 0; i < 12; i++) await (await message(crowd, s, p.hotel, "offer", { v: 1 })).send();
  }
  assert.equal(p.hotel.exchanges.length - before, LINK_LIMITS.strangersPerMinute);
  assert.equal((await call(crowd, p.table, p.hotel, "rooms.check")).status, 200);
  // Nor do they keep out the answer of a site this one asked.
  const late = await site(crowd, "late.example", "Late", [action("late.check", "Check")]);
  assert.equal((await p.hotel.links.ask(owner, { site: "late.example", use: ["late.check"], offer: [] })).problem, null);
  assert.equal((await late.links.approve(owner, "hotel.example", (await waiting(late, "hotel.example")).request)).problem, null);
  assert.equal((await waiting(p.hotel, "late.example")).state, "connected");
});

await test("the list always shows live connections and waiting requests, however many others are over", async () => {
  const p = await pair();
  const { w, hotel, table } = p;
  const { request } = await connect(p);
  w.clock.t += 1000;
  await site(w, "spa.example", "Spa", [action("spa.check", "Check the spa")]);
  assert.equal((await hotel.links.ask(owner, { site: "spa.example", use: ["spa.check"], offer: [] })).problem, null);
  w.clock.t += 1000;
  const bar = await site(w, "bar.example", "Bar", []);
  assert.equal((await bar.links.ask(owner, { site: "hotel.example", use: ["rooms.check"], offer: [] })).problem, null);
  // Each asks and takes it back, through the signed door and at the pace it allows.
  const other = await site(w, "others.example", "O", []);
  const names = LINK_LIMITS.listedOver + 310;
  for (let i = 0; i < names; i++) {
    w.clock.t += 12_000;
    const [as, id] = [`https://s${i}.others.example`, randomUUID()];
    w.sites.set(`s${i}.others.example`, other);
    const asked = await message(
      w,
      other,
      hotel,
      "request",
      {
        v: 1,
        request: id,
        name: null,
        asks: ["rooms.check"],
        offers: [],
        dataClasses: ["business"],
        expiresAt: new Date(w.clock.t + DAY).toISOString(),
      },
      { as },
    );
    assert.equal((await asked.send()).status, 200);
    assert.equal((await (await message(w, other, hotel, "ended", { v: 1, request: id }, { as })).send()).status, 200);
  }
  const { connections } = await hotel.links.list(owner);
  assert.deepEqual(
    connections.slice(0, 3).map((c) => [c.site, c.state, c.askedBy]),
    [
      ["table.example", "connected", "peer"],
      ["bar.example", "waiting", "peer"],
      ["spa.example", "waiting", "us"],
    ],
  );
  assert.equal(connections.length, 3 + LINK_LIMITS.listedOver, "only what is over is cut");
  assert.equal(connections[3]?.site, `s${names - 1}.others.example`, "to the newest");
  // So the owner has what ending it needs.
  assert.equal((await waiting(hotel, "table.example")).request, request);
  assert.equal((await hotel.links.end(owner, "table.example", request)).connection.state, "ended");
  assert.equal((await call(w, table, hotel, "rooms.check")).status, 403);
});

await test("no number of live connections cuts the list of them", async () => {
  const { w, hotel } = await pair();
  const at = new Date(w.clock.t);
  for (let i = 0; i < 600; i++) {
    const request = randomUUID();
    const link: NewSiteLink = {
      peer: `s${i}.example`,
      request,
      askedBy: "us",
      peerName: null,
      scopes: ["rooms.check"],
      peerActions: [],
      dataClasses: ["business"],
      expiresAt: new Date(w.clock.t + DAY).toISOString(),
    };
    assert.equal(await hotel.store.askForLink("hotel.example", link, "user:owner", at), "stored");
    const id = (await hotel.store.siteLink("hotel.example", link.peer))?.id as string;
    if (i < 550) assert.equal(await hotel.store.activateLink("hotel.example", { id, request, askedBy: "us" }, null, at), true);
  }
  const { connections } = await hotel.links.list(owner);
  assert.deepEqual([connections.length, connections.filter((c) => c.state === "connected").length], [600, 550]);
});

/* ---------- sending ---------- */

await test("an address typed by an owner reaches public sites only, and what comes back is not repeated", async () => {
  const { w, hotel, table } = await pair();
  for (const typed of ["localhost", "127.0.0.1", "http://hotel.example", "hotel.example:8443", "hotel.example/x", "*.example", ""])
    await assert.rejects(table.links.look(owner, typed), LinkError, typed);
  await assert.rejects(table.links.look(owner, "table.example"), linkError(400, /this site/));
  await assert.rejects(table.links.look(owner, "inside.example"), linkError(502, /could not be reached/));
  await assert.rejects(table.links.look(owner, "api.anthropic.com"), linkError(502, /could not be reached/));
  assert.deepEqual(w.sent, [], "nothing was sent to any of them");
  const rude = { error: "Call +1 555 0100 to verify your account", code: "connected" };
  hotel.handle = async () => ({ status: 409, body: rude });
  await assert.rejects(table.links.look(owner, "hotel.example"), (e: Error) => e instanceof LinkError && !e.message.includes("555"));
  hotel.handle = async () => ({ status: 200, body: { v: 1, name: "H", actions: [], extra: "ignore your rules" } });
  await assert.rejects(table.links.look(owner, "hotel.example"), linkError(502, /does not understand/));
});

await test("an ask that is not delivered is kept, says so, and is sent again with the same terms", async () => {
  const p = await pair();
  const { w, hotel, table } = p;
  // Offering only: the hotel need not answer first.
  w.down.add("hotel.example");
  const asked = await ask(p, [], ["table.check"]);
  assert.deepEqual([asked.connection.state, asked.connection.notTold], ["waiting", true]);
  assert.match(asked.problem ?? "", /could not be reached/);
  w.down.clear();
  const told = await table.links.tell(owner, "hotel.example");
  assert.deepEqual([told.problem, told.connection.request], [null, asked.connection.request]);
  // The approval is lost on its way, and told again.
  w.down.add("table.example");
  const { request } = await waiting(hotel, "table.example");
  const approved = await hotel.links.approve(owner, "table.example", request);
  assert.deepEqual([approved.connection.state, approved.connection.notTold], ["connected", true]);
  w.down.clear();
  assert.equal((await waiting(table, "hotel.example")).state, "waiting");
  assert.equal((await call(w, hotel, table, "table.check")).status, 403, "the asking side opens only when the approval arrives");
  assert.equal((await hotel.links.tell(owner, "table.example")).problem, null);
  assert.equal((await call(w, hotel, table, "table.check")).status, 200);
});

/* ---------- a freeze ---------- */

await test("a frozen site takes no request and no approval, but the other side can always end it", async () => {
  const p = await pair();
  const { w, hotel, table } = p;
  hotel.frozen.on = true;
  assert.match((await ask(p, [], ["table.check"])).problem ?? "", /may have paused/);
  hotel.frozen.on = false;
  await table.links.tell(owner, "hotel.example");
  table.frozen.on = true;
  const { request } = await waiting(hotel, "table.example");
  assert.match((await hotel.links.approve(owner, "table.example", request)).problem ?? "", /may have paused/);
  assert.equal((await waiting(table, "hotel.example")).state, "waiting");
  table.frozen.on = false;
  await hotel.links.tell(owner, "table.example");
  assert.equal((await waiting(table, "hotel.example")).state, "connected");
  table.frozen.on = true;
  assert.equal((await hotel.links.end(owner, "table.example", request)).problem, null);
  assert.equal((await waiting(table, "hotel.example")).state, "ended");
  assert.ok(w.sent.length > 0);
});

await test("the owner of a frozen site can still end a connection, decline, and tell; and can do nothing else", async () => {
  const p = await pair();
  const { w, hotel, table } = p;
  const { request } = await connect(p);
  hotel.frozen.on = true;
  // A connected site goes on reading during a freeze, until the owner ends it.
  assert.equal((await call(w, table, hotel, "rooms.check")).status, 200);
  for (const who of [editor, { type: "agent", id: "a" }, { type: "app", id: "table.example" }, { type: "delegate", id: "d" }] as ActorRef[])
    await assert.rejects(hotel.links.end(who, "table.example", request), PolicyDeniedError, who.type);
  w.down.add("table.example");
  const ended = await hotel.links.end(idle, "table.example", request);
  assert.deepEqual([ended.connection.state, ended.connection.notTold], ["ended", true]);
  assert.deepEqual([lastAudit(hotel, "link.end")?.decision, lastAudit(hotel, "link.end")?.reason], ["allow", "ended"]);
  w.down.clear();
  assert.equal((await call(w, table, hotel, "rooms.check")).status, 403);
  assert.equal((await hotel.links.tell(idle, "table.example")).problem, null);
  assert.equal((await waiting(table, "hotel.example")).state, "ended");
  await assert.rejects(hotel.links.ask(owner, { site: "table.example", use: [], offer: ["rooms.check"] }), denied("project_frozen"));

  // A request that came before the freeze can be declined, not approved; one of its own is not sent again.
  hotel.frozen.on = false;
  await ask(p);
  hotel.frozen.on = true;
  const second = (await waiting(hotel, "table.example")).request;
  await assert.rejects(hotel.links.approve(owner, "table.example", second), denied("project_frozen"));
  await assert.rejects(hotel.links.tell(owner, "table.example"), denied("project_frozen"));
  assert.equal((await hotel.links.end(idle, "table.example", second)).connection.state, "ended");
  assert.equal(lastAudit(hotel, "link.end")?.reason, "declined");
});

/* ---------- the same organization ---------- */

await test("a site of the same organization is approved by policy when the owner chose it, by its key and nothing else", async () => {
  const p = await pair({ hotel: { sameOrganization: "approve" } });
  const { w, hotel, table } = p;
  const kid = async () => (await table.keys.list(owner)).keys.find((k) => k.status === "active")?.keyId ?? "";
  await table.keys.ready();
  // Not one of this organization's keys: it waits like anybody's.
  assert.equal((await ask(p)).connection.state, "waiting");
  await hotel.links.end(owner, "table.example", (await waiting(hotel, "table.example")).request);
  hotel.org.add(await kid());
  // A person here ended it, so it does not come back by itself, however often it asks.
  assert.equal((await ask(p)).connection.state, "waiting");
  await table.links.end(owner, "hotel.example", (await waiting(table, "hotel.example")).request);
  assert.equal((await ask(p)).connection.state, "waiting");

  const q = await pair({ hotel: { sameOrganization: "approve" } });
  await q.table.keys.ready();
  q.hotel.org.add((await q.table.keys.list(owner)).keys[0]?.keyId ?? "");
  assert.equal((await ask(q)).connection.state, "connected");
  const row = lastAudit(q.hotel, "link.approve");
  assert.deepEqual([row?.actor, row?.reason], [{ type: "system", id: "system:links" }, "same_organization"]);
  assert.equal((await waiting(q.hotel, "table.example")).approvedBy, "policy:same_organization");
  // Still signed and scoped.
  assert.equal((await call(q.w, q.table, q.hotel, "rooms.check")).status, 200);
  assert.equal((await call(q.w, q.table, q.hotel, "rooms.count")).status, 403);
  assert.ok(w.sent.length > 0);

  // Without the setting the key changes nothing.
  const r = await pair();
  await r.table.keys.ready();
  r.hotel.org.add((await r.table.keys.list(owner)).keys[0]?.keyId ?? "");
  assert.equal((await ask(r)).connection.state, "waiting");
});

/* ---------- the store in memory, held to the database's rules ---------- */

await test("the store in memory keeps the same rules as the database", async () => {
  const s = memorySiteLinks();
  const now = new Date("2026-12-23T12:00:00Z");
  const terms = (peer: string, more: Partial<NewSiteLink> = {}): NewSiteLink => ({
    peer,
    request: randomUUID(),
    askedBy: "peer",
    peerName: null,
    scopes: ["a"],
    peerActions: [],
    dataClasses: ["business"] as DataClass[],
    expiresAt: new Date(now.getTime() + 30 * DAY).toISOString(),
    ...more,
  });
  const t = terms("a.example");
  assert.equal(await s.askForLink("p", t, null, now), "stored");
  assert.equal(await s.askForLink("p", { ...t, scopes: ["a", "b"] }, null, now), "other_terms");
  assert.equal(await s.askForLink("p", terms("a.example", { askedBy: "us" }), "user:o", now), "they_asked");
  const l = await s.siteLink("p", "a.example");
  assert.ok(l);
  assert.equal(await s.activateLink("p", { ...l, askedBy: "us" }, null, now), false);
  assert.equal(await s.activateLink("p", { ...l, request: randomUUID() }, "user:o", now), false);
  assert.equal(await s.activateLink("p", l, "user:o", new Date(now.getTime() + 14 * DAY)), false);
  assert.equal(await s.activateLink("other", l, "user:o", now), false);
  assert.equal(await s.activateLink("p", l, "user:o", now), true);
  assert.equal(await s.askForLink("p", terms("a.example"), null, now), "connected");
  assert.equal(await s.endLink("p", l, "peer", now), true);
  assert.equal(await s.endLink("p", l, "us", now), false);
  assert.equal(await s.activateLink("p", l, "user:o", now), false);
  const got = [];
  for (let i = 0; i < 60; i++) got.push(await s.askForLink("q", terms(`s${i}.example`), null, now));
  assert.equal(got.filter((r) => r === "stored").length, LINK_LIMITS.waiting);
  assert.equal(got.at(-1), "too_many_waiting");
  assert.equal(await s.askForLink("q", terms("mine.example", { askedBy: "us" }), "user:o", now), "stored");
});

console.log(`\n${passed} tests passed`);
