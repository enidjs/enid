/**
 * Two whole apps with different owners exchange a referral and a question (BUILD_PLAN M4-10; A4.4 to
 * A4.7; threats T-15, T-20 to T-23). A florist and a courier connect with the owner's page alone. The
 * courier only named a collection, and the florist which fields to pass on: neither has code for the
 * other, and no model runs. Then everything that must be refused is, and is audited.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/site-exchanges.test.ts
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { LINK_LIMITS, defineAction } from "@enidjs/core";
import {
  devAuth,
  devStore,
  memorySiteKeys,
  open,
  recordContext,
  referTo,
  seal,
  signRequest,
  siteKeyBroker,
  siteKeyService,
  staticKeys,
  type PinnedRequest,
  type SiteSigner,
  type TransportResponse,
} from "@enidjs/server";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { z } from "zod";
import { createEnidApp, type EnidAppOptions } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const ORIGIN = "http://localhost:3000";
const FORM = "f".repeat(43);
const CSRF = "c".repeat(43);
const at = (path: string) => ({ params: Promise.resolve({ path: (path.split("?")[0] as string).split("/") }) });
/** The sites' clock: some limits are counted by the minute and the day. */
const clock = { t: Date.now() };
const now = () => new Date(clock.t);
/** What happens to the answers on the way back. */
const network = { loseAnswers: false };

type Store = Awaited<ReturnType<typeof devStore>>;
/** A model both sites are set up to use. It counts who asks. */
let modelCalls = 0;
const model = createServer((_req, res) => {
  modelCalls++;
  res.writeHead(500).end();
});
await new Promise<void>((done) => model.listen(0, "127.0.0.1", done));
const { port } = model.address() as AddressInfo;
interface Site {
  domain: string;
  projectId: string;
  app: ReturnType<typeof createEnidApp>;
  store: Store;
  keys: Awaited<ReturnType<typeof staticKeys>>;
  sign: SiteSigner;
}
const sites = new Map<string, Site>();
const siteNetwork = {
  resolve: async (host: string) => {
    if (!sites.has(host)) throw new Error(`ENOTFOUND ${host}`);
    return [{ address: "93.184.216.34", family: 4 as const }];
  },
  transport: async (r: PinnedRequest): Promise<TransportResponse> => {
    const { app } = sites.get(r.host) as Site;
    const path = r.path.replace(/^\/_enid\//, "");
    const request = new Request(`http://127.0.0.1:3000${r.path}`, {
      method: r.method,
      headers: r.headers,
      ...(r.body ? { body: new Uint8Array(r.body) } : {}),
    });
    const res = await (r.method === "GET" ? app.GET(request, at(path)) : app.POST(request, at(path)));
    if (network.loseAnswers && path.startsWith("links/actions/")) throw new Error("ECONNRESET");
    return { status: res.status, headers: [...res.headers], body: new Uint8Array(await res.arrayBuffer()) };
  },
};

async function make(domain: string, siteName: string, collection: object, more: Partial<EnidAppOptions>): Promise<Site> {
  const root = randomBytes(32).toString("base64");
  const projectId = domain.split(".")[0] as string;
  const vars = { ENID_RESOURCE: `https://${domain}`, ENID_RECORDS_KEY: root };
  const keyStore = memorySiteKeys(now);
  const broker = siteKeyBroker(projectId, [root]);
  const { sign } = siteKeyService({
    projectId,
    store: keyStore,
    broker: () => broker,
    control: { isFrozen: async () => false },
    policy: { policyContext: async () => null },
    audit: async () => undefined,
    now,
  });
  const store = await devStore();
  store.clock = now;
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    const app = createEnidApp({
      projectId,
      storage: Object.assign(store, keyStore),
      auth: devAuth({ users: [{ id: "owner", role: "owner", stepUp: true }] }),
      inline: false,
      initialGraph: () => ({ ...starterGraph({ demo: true }), "collection:mine": { type: "collection", data: collection as never } }),
      embeds: STARTER_EMBEDS,
      seo: { siteName },
      siteNetwork,
      models: {
        providers: { counting: { api: "openai", url: `http://127.0.0.1:${port}/v1`, local: true } },
        models: { m: { provider: "counting", model: "m" } },
        tiers: { 3: "m", 4: "m" },
      },
      clock: now,
      ...more,
    });
    await app.ready;
    const site = { domain, projectId, app, store, keys: await staticKeys([root]), sign };
    sites.set(domain, site);
    return site;
  } finally {
    for (const [k, v] of Object.entries(before))
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
  }
}

const slots = [
  { value: "09-00", label: "9 am" },
  { value: "14-00", label: "2 pm" },
];
const courier = await make(
  "courier.example",
  "Swift Couriers",
  {
    name: "delivery",
    fields: {
      name: { type: "text", label: "Name" },
      email: { type: "email", label: "Email" },
      date: { type: "date", label: "Day" },
      time: { type: "enum", label: "Time", options: slots },
    },
    oneFor: ["date", "time"],
  },
  { links: { referrals: { collection: "delivery" }, availability: { collection: "delivery" } } },
);
const actions = [
  defineAction({
    id: "courier.times",
    description: "Ask the courier which times are free",
    input: z.object({ day: z.iso.date() }),
    output: z.object({ times: z.array(z.string()) }).strict(),
    requires: "graph.read",
    objectives: { p95Ms: 500, errorRate: 0.01 },
    run: async ({ input, ctx }) => {
      const r = await ctx.sites?.call("courier.example", "network/availability@1", { date: input.day });
      return { times: r?.ok ? r.output.times : [] };
    },
  }),
];
const florist = await make(
  "florist.example",
  "Rose & Thorn",
  {
    name: "order",
    fields: {
      name: { type: "text", label: "Name" },
      email: { type: "email", label: "Email" },
      card: { type: "longtext", label: "What the card says" },
      day: { type: "date", label: "Day" },
      slot: { type: "enum", label: "Time", options: slots },
    },
  },
  {
    conventions: { components: [], actions, agents: [], provides: { components: [], actions: ["courier.times"], agents: [] } },
    deliveries: {
      "send-to-courier": {
        collections: ["order"],
        deliver: referTo({
          site: "courier.example",
          consentVersions: ["share-1"],
          fields: { name: "name", email: "email", date: "day", time: "slot" },
        }),
      },
    },
  },
);

/* ---------- the owners' page ---------- */

const page = async (s: Site) =>
  (
    await s.app.GET(new Request(`${ORIGIN}/_enid/connected-sites`, { headers: { cookie: "enid_dev_user=owner" } }), at("connected-sites"))
  ).text();
const press = async (s: Site, verb: string, fields: [string, string][]) => {
  const path = `connected-sites/${verb}`;
  const res = await s.app.POST(
    new Request(`${ORIGIN}/_enid/${path}`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
        cookie: `__Host-enid-approvals=${FORM}; enid_dev_user=owner`,
      },
      body: new URLSearchParams([["csrf", FORM], ...fields]).toString(),
    }),
    at(path),
  );
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 400));
  return text;
};
const plain = (h: string) =>
  h
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
/** The request the page's buttons for that site name. */
const requestOf = async (s: Site, other: Site) => {
  const forms = (await page(s)).split("<form").filter((f) => f.includes(`name="site" value="${other.domain}"`));
  return forms.map((f) => /name="request" value="([0-9a-f-]{36})"/.exec(f)?.[1]).find(Boolean) as string;
};
async function connect(use: string[], from = florist, to = courier) {
  await press(from, "look", [["site", to.domain]]);
  await press(from, "ask", [["site", to.domain], ...use.map((u): [string, string] => ["use", u]), ["days", "90"]]);
  await press(to, "approve", [
    ["site", from.domain],
    ["request", await requestOf(to, from)],
  ]);
}
const end = async (s: Site, other: Site) =>
  press(s, "end", [
    ["site", other.domain],
    ["request", await requestOf(s, other)],
  ]);

/* ---------- what happens on the sites ---------- */

const words = "You may pass my name and email on to the courier who brings my order.";
/** An order, stored with its delivery job as the florist's form stores one. */
async function order(o: { name: string; day: string; slot: string; consent?: { version: string } | null }): Promise<string> {
  const idempotencyKey = randomBytes(18).toString("base64url");
  const personal = { name: o.name, email: "ana@example.com", card: "To my love" };
  const stored = await florist.store.insertRecord({
    projectId: florist.projectId,
    collection: "order",
    data: { day: o.day, slot: o.slot },
    pii: await seal(florist.keys, JSON.stringify(personal), recordContext(florist.projectId, "order", idempotencyKey)),
    consent: o.consent === null ? null : { text: words, version: o.consent?.version ?? "share-1", acceptedAt: now().toISOString() },
    source: "form:form:order@v1",
    idempotencyKey,
    deleteAfter: null,
    jobs: [{ kind: "send-to-courier", payload: { collection: "order" } }],
  });
  return stored.id;
}
const deliver = () => florist.app.outbox.runDue(florist.projectId);
const deliveries = async () => {
  const rows = await courier.store.listRecords(courier.projectId, { collection: "delivery", limit: 500 });
  return Promise.all(
    rows.map(async (r) => ({
      ...r.data,
      ...(r.pii
        ? (JSON.parse(await open(courier.keys, r.pii, recordContext(courier.projectId, "delivery", r.idempotencyKey))) as object)
        : {}),
      consent: r.consent,
      source: r.source,
    })),
  );
};
const times = async (day: string) => {
  const r = await florist.app.sites.call("courier.example", "network/availability@1", { date: day });
  return r.ok ? r.output.times : r.reason;
};
const inDays = (n: number) => new Date(clock.t + n * 86_400_000).toISOString().slice(0, 10);
const audited = (s: Site) => s.store.audit.filter((e) => e.projectId === s.projectId);

/** A signed call as the florist would send it, for what its own code never sends. */
async function message(action: string, body: unknown, over: { signer?: Site; as?: string; to?: string } = {}) {
  const raw = new TextEncoder().encode(JSON.stringify(body));
  const { headers } = await signRequest(
    { method: "POST", url: `https://${over.to ?? "courier.example"}/_enid/links/actions/${action}`, body: raw },
    { from: over.as ?? "https://florist.example", signer: (over.signer ?? florist).sign, now },
  );
  return {
    send: async (changed?: unknown) => {
      const path = `links/actions/${action}`;
      const res = await courier.app.POST(
        new Request(`http://127.0.0.1:3000/_enid/${path}`, {
          method: "POST",
          headers,
          body: changed === undefined ? raw : new TextEncoder().encode(JSON.stringify(changed)),
        }),
        at(path),
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
  };
}
const referral = (more: object = {}) => ({
  v: 1,
  key: `k-${randomUUID()}`,
  input: { person: { name: "Eve", email: "eve@example.com" } },
  consent: { ref: randomUUID(), text: words, version: "share-1", acceptedAt: now().toISOString() },
  ...more,
});

const LEAD = "network.lead.v1";
const FREE = "network.availability.v1";

await test("A4.4: from the first look to a referral that arrived, with both owners' buttons and no code for each other", async () => {
  const started = Date.now();
  assert.equal(await times(inDays(3)), "not_connected");
  const seen = plain(await press(florist, "look", [["site", "courier.example"]]));
  assert.match(seen, /Pass on a customer: their name, how to reach them, and what they want/);
  assert.match(seen, /Ask which times are free on a day/);
  await press(florist, "ask", [
    ["site", "courier.example"],
    ["use", LEAD],
    ["use", FREE],
    ["days", "90"],
  ]);
  assert.equal(await times(inDays(3)), "not_connected", "asking gives nothing");
  assert.match(plain(await page(courier)), /personal information about people, and only about those who agreed to it/);
  await press(courier, "approve", [
    ["site", "florist.example"],
    ["request", await requestOf(courier, florist)],
  ]);

  assert.deepEqual(await times(inDays(3)), ["09:00", "14:00"]);
  await order({ name: "Ana Ruiz", day: inDays(3), slot: "09-00" });
  assert.deepEqual(await deliver(), { sent: 1, failed: 0, dead: 0, stale: 0 });
  const [got, ...others] = await deliveries();
  assert.deepEqual(others, []);
  assert.deepEqual(got, {
    name: "Ana Ruiz",
    email: "ana@example.com",
    date: inDays(3),
    time: "09-00",
    consent: { text: words, version: "share-1", acceptedAt: now().toISOString() },
    source: "site:florist.example",
  });
  assert.deepEqual(await times(inDays(3)), ["14:00"], "that time is gone, and who has it is not said");
  assert.ok(Date.now() - started < 15 * 60_000);
});

await test("the site's own actions ask as well, and an ordinary action route opens none of what connected sites may call", async () => {
  const run = async (s: Site, id: string, input: unknown) => {
    const path = `api/actions/${id}`;
    const res = await s.app.POST(
      new Request(`${ORIGIN}/_enid/${path}`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "idempotency-key": `k-${randomUUID()}`,
          cookie: `__Host-enid-csrf=${CSRF}; enid_dev_user=owner`,
          "x-enid-csrf": CSRF,
        },
        body: JSON.stringify({ input }),
      }),
      at(path),
    );
    return { status: res.status, body: JSON.stringify(await res.json()) };
  };
  const asked = await run(florist, "courier.times", { day: inDays(4) });
  assert.equal(asked.status, 200, asked.body);
  assert.match(asked.body, /"times":\["09:00","14:00"\]/);
  // Not even an owner stores a referral by hand: it needs another site's signature and consent.
  const byHand = await run(courier, LEAD, { person: { name: "Eve", email: "eve@example.com" } });
  assert.equal(byHand.status, 403, byHand.body);
  assert.match(byHand.body, /Only a connected site passes a customer on/);
  assert.equal((await deliveries()).length, 1);
});

await test("A4.5: asking and referring again and again uses no model", async () => {
  for (let i = 0; i < 5; i++) assert.deepEqual(await times(inDays(5 + i)), ["09:00", "14:00"]);
  await order({ name: "Bo", day: inDays(5), slot: "09-00" });
  await order({ name: "Cy", day: inDays(6), slot: "14-00" });
  assert.equal((await deliver()).sent, 2);
  assert.equal(modelCalls, 0);
  for (const s of [florist, courier])
    assert.deepEqual(
      s.store.costs.filter((c) => /token|model/.test(c.kind)),
      [],
      s.domain,
    );
});

await test("no answer is not an answer: it is tried again with the same key, and stored once", async () => {
  const before = (await deliveries()).length;
  await order({ name: "Dee", day: inDays(7), slot: "09-00" });
  network.loseAnswers = true;
  assert.deepEqual(await deliver(), { sent: 0, failed: 1, dead: 0, stale: 0 });
  network.loseAnswers = false;
  assert.equal((await deliveries()).length, before + 1, "it had arrived");
  clock.t += 3_600_000;
  assert.equal((await deliver()).sent, 1);
  assert.equal((await deliveries()).length, before + 1);
});

await test("a referral the courier could not take is taken once it can, on the next try", async () => {
  const before = (await deliveries()).length;
  // Two florist orders for one time: the second waits until the courier's first is gone.
  await order({ name: "Eli", day: inDays(40), slot: "09-00" });
  assert.equal((await deliver()).sent, 1);
  await order({ name: "Fin", day: inDays(40), slot: "09-00" });
  assert.equal((await deliver()).failed, 1);
  const [first] = (await courier.store.listRecords(courier.projectId, { collection: "delivery", limit: 500 })).filter(
    (r) => r.data.date === inDays(40),
  );
  assert.ok(first);
  const day = inDays(40);
  const kept = courier.store.records.find((r) => r.id === first.id);
  assert.ok(kept);
  kept.archivedAt = now().toISOString();
  clock.t += 3_600_000;
  assert.equal((await deliver()).sent, 1);
  const live = (await deliveries()) as { name?: string; date?: string }[];
  assert.ok(live.some((r) => r.date === day && r.name === "Fin"));
  assert.ok(live.length > before);
});

await test("A4.7: nobody's details cross without their consent: none leave, and a message without it is refused there", async () => {
  const before = await deliveries();
  const crossed = () => audited(courier).filter((e) => e.action === "site.request" && e.target === LEAD).length;
  const seen = crossed();
  await order({ name: "Fay", day: inDays(8), slot: "09-00", consent: null });
  await order({ name: "Gil", day: inDays(8), slot: "09-00", consent: { version: "news-1" } });
  assert.equal((await deliver()).sent, 2, "not agreeing is not an error");
  assert.equal(crossed(), seen, "nothing left the florist");

  const { consent, ...without } = referral();
  void consent;
  const r = await (await message(LEAD, without)).send();
  assert.equal(r.status, 403);
  assert.equal(
    audited(courier)
      .filter((e) => e.action === "site.request")
      .at(-1)?.reason,
    "no_live_link:consent_missing",
  );
  for (const bad of [{ ref: "none" }, { text: "" }, { acceptedAt: "today" }, { by: "the florist" }])
    assert.equal((await (await message(LEAD, referral({ consent: { ...referral().consent, ...bad } }))).send()).status, 400);
  assert.deepEqual(await deliveries(), before);
});

await test("A4.6: forged, wrong key, changed, expired, replayed, out of scope, and in another's name: each refused and audited", async () => {
  const before = await deliveries();
  const refusals = () => audited(courier).filter((e) => e.action === "site.request" && e.decision === "deny").length;
  const evil = await make("evil.example", "Rose & Thorn", { name: "x", fields: { a: { type: "text", label: "A" } } }, {});
  const refused = async (what: string, status: number, send: () => Promise<{ status: number }>) => {
    clock.t += 60_000;
    const n = refusals();
    assert.equal((await send()).status, status, what);
    assert.ok(refusals() > n, `${what} is in the audit log`);
  };
  await refused("signed by another site in the florist's name", 401, async () =>
    (await message(LEAD, referral(), { signer: evil })).send(),
  );
  await refused("a site that is not connected", 403, async () =>
    (await message(LEAD, referral(), { signer: evil, as: "https://evil.example" })).send(),
  );
  await refused("signed for another site", 401, async () => (await message(LEAD, referral(), { to: "evil.example" })).send());
  await refused("changed on the way", 401, async () => (await message(LEAD, referral())).send(referral()));
  await refused("too old", 401, async () => {
    const m = await message(LEAD, referral());
    clock.t += 10 * 60_000;
    return m.send();
  });
  await refused("an action nobody agreed to", 403, async () => (await message("network.lead.v1.vip", referral())).send());
  await refused("on another site's behalf", 400, async () => (await message(LEAD, referral({ onBehalfOf: "evil.example" }))).send());
  assert.deepEqual(await deliveries(), before);
  await refused("sent twice", 409, async () => {
    const m = await message(LEAD, referral());
    assert.equal((await m.send()).status, 200);
    return m.send();
  });
  assert.equal((await deliveries()).length, before.length + 1, "once");
});

await test("a referral is not passed on: what came from another site does not leave again, whatever the courier may refer", async () => {
  const depot = await make(
    "depot.example",
    "The Depot",
    { name: "job", fields: { name: { type: "text", label: "Name" }, email: { type: "email", label: "Email" } } },
    { links: { referrals: { collection: "job" } } },
  );
  await connect([LEAD], courier, depot);
  const refer = (id: string, version: string) =>
    courier.app.sites.call(
      "depot.example",
      "network/lead@1",
      { person: { name: "Ana Ruiz", email: "ana@example.com" } },
      { consent: { record: id, versions: [version] } },
    );
  const [passed] = await courier.store.listRecords(courier.projectId, { collection: "delivery", limit: 1 });
  assert.ok(passed?.consent);
  const no = await refer(passed.id, passed.consent.version);
  assert.deepEqual([no.ok, !no.ok && no.reason, !no.ok && no.mayHaveArrived], [false, "consent_missing", false]);
  assert.deepEqual(await depot.store.listRecords(depot.projectId, { collection: "job", limit: 5 }), []);
  // The same words agreed to on the courier's own form are its own to use.
  const ownKey = randomBytes(18).toString("base64url");
  const own = await courier.store.insertRecord({
    projectId: courier.projectId,
    collection: "delivery",
    data: {},
    pii: await seal(
      courier.keys,
      JSON.stringify({ name: "Ana Ruiz", email: "ana@example.com" }),
      recordContext(courier.projectId, "delivery", ownKey),
    ),
    consent: passed.consent,
    source: "form:form:delivery@v1",
    idempotencyKey: ownKey,
    deleteAfter: null,
    jobs: [],
  });
  assert.equal((await refer(own.id, passed.consent.version)).ok, true);
  assert.equal((await depot.store.listRecords(depot.projectId, { collection: "job", limit: 5 })).length, 1);
});

await test("one site refers so many a day, and no more", async () => {
  const [first] = await courier.store.listRecords(courier.projectId, { collection: "delivery", limit: 1 });
  assert.ok(first);
  clock.t += 86_400_000;
  let last = 200;
  let taken = 0;
  while (last === 200 && taken <= LINK_LIMITS.referralsPerDay) {
    clock.t += 1000;
    last = (await (await message(LEAD, referral())).send()).status;
    if (last === 200) taken++;
  }
  assert.deepEqual([taken, last], [LINK_LIMITS.referralsPerDay, 403]);
  assert.equal(
    audited(courier)
      .filter((e) => e.action === "site.request")
      .at(-1)?.reason,
    "too_many_referrals",
  );
  clock.t += 60_000;
  assert.deepEqual(await times(inDays(9)), ["09:00", "14:00"], "questions are still answered");
  clock.t += 86_400_000;
  assert.equal((await (await message(LEAD, referral())).send()).status, 200);
});

await test("a connection without referrals gives none, and one button stops everything at once", async () => {
  clock.t += 60_000;
  await end(courier, florist);
  assert.equal(await times(inDays(3)), "not_connected");
  const n = (await deliveries()).length;
  assert.equal((await (await message(LEAD, referral())).send()).status, 403);
  await connect([FREE]);
  assert.deepEqual(await times(inDays(9)), ["09:00", "14:00"]);
  await order({ name: "Hal", day: inDays(9), slot: "09-00" });
  assert.equal((await deliver()).failed, 1, "kept for the florist to see, and not sent");
  assert.equal((await (await message(LEAD, referral())).send()).status, 403);
  assert.equal((await deliveries()).length, n);
  await end(florist, courier);
  assert.equal(await times(inDays(9)), "not_connected");
  assert.equal((await (await message(FREE, { v: 1, key: `k-${randomUUID()}`, input: { date: inDays(9) } })).send()).status, 403);
});

model.close();
console.log(`\n${passed} tests passed`);
