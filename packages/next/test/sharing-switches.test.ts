/**
 * The owner's switches for connected sites (M4-10; threats T-15, T-22): a restaurant and a hotel, whose
 * code says nothing of sharing, turn on free times, customers, and the hotel form's box by buttons alone.
 * Off is refused from the next call on, a visitor's details go only to the site whose box they ticked,
 * and a switch is a change like any other: decided, recorded, and undone.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/sharing-switches.test.ts
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { sharedAction } from "@enidjs/core";
import {
  devAuth,
  devStore,
  formService,
  memoryDrafts,
  memorySiteKeys,
  open,
  recordContext,
  staticKeys,
  type PinnedRequest,
  type TransportResponse,
} from "@enidjs/server";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { createEnidApp, type EnidAppOptions } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const ORIGIN = "http://localhost:3000";
const TOKEN = "f".repeat(43);
const at = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });
const clock = { t: Date.now() };
const now = () => new Date(clock.t);

type Store = Awaited<ReturnType<typeof devStore>>;
interface Site {
  domain: string;
  projectId: string;
  app: ReturnType<typeof createEnidApp>;
  store: Store;
  keys: Awaited<ReturnType<typeof staticKeys>>;
}
const sites = new Map<string, Site>();
const siteNetwork = {
  resolve: async () => [{ address: "93.184.216.34", family: 4 as const }],
  transport: async (r: PinnedRequest): Promise<TransportResponse> => {
    const { app } = sites.get(r.host) as Site;
    const path = r.path.replace(/^\/_enid\//, "");
    const request = new Request(`http://127.0.0.1:3000${r.path}`, {
      method: r.method,
      headers: r.headers,
      ...(r.body ? { body: new Uint8Array(r.body) } : {}),
    });
    const res = await (r.method === "GET" ? app.GET(request, at(path)) : app.POST(request, at(path)));
    return { status: res.status, headers: [...res.headers], body: new Uint8Array(await res.arrayBuffer()) };
  },
};
async function make(domain: string, graph: Record<string, { type: string; data: object }>, more: Partial<EnidAppOptions> = {}) {
  const root = randomBytes(32).toString("base64");
  const projectId = domain.split(".")[0] as string;
  const vars = { ENID_RESOURCE: `https://${domain}`, ENID_RECORDS_KEY: root };
  const store = await devStore();
  store.clock = now;
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    const app = createEnidApp({
      projectId,
      storage: Object.assign(store, memorySiteKeys(now)),
      auth: devAuth({
        users: [
          { id: "owner", role: "owner", stepUp: true },
          { id: "idle", role: "owner" },
          { id: "editor", role: "editor" },
        ],
      }),
      inline: false,
      initialGraph: () => ({ ...starterGraph({ demo: false }), ...graph }) as never,
      embeds: STARTER_EMBEDS,
      siteNetwork,
      clock: now,
      ...more,
    });
    await app.ready;
    const site: Site = { domain, projectId, app, store, keys: await staticKeys([root]) };
    sites.set(domain, site);
    return site;
  } finally {
    for (const [k, v] of Object.entries(before))
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
  }
}
const fields = {
  date: { type: "date", label: "Day" },
  time: {
    type: "enum",
    label: "Time",
    options: [
      { value: "18-00", label: "18:00" },
      { value: "19-00", label: "7 pm" },
    ],
  },
  party: { type: "number", label: "How many of you?", min: 1, max: 6, integer: true },
  name: { type: "text", label: "Your name" },
  email: { type: "email", label: "Email" },
  phone: { type: "tel", label: "Phone" },
  message: { type: "longtext", label: "Anything else" },
};
const bookings = { type: "collection", data: { name: "bookings", label: "Table bookings", fields, oneFor: ["date", "time"] } };
const table = await make("table.example", { "collection:bookings": bookings });
const bar = await make("bar.example", { "collection:bookings": bookings });
const hotel = await make("hotel.example", {
  "collection:stays": {
    type: "collection",
    data: {
      name: "stays",
      label: "Stays",
      fields: {
        day: { ...fields.date, label: "Which day?" },
        name: fields.name,
        email: fields.email,
        phone: fields.phone,
        message: fields.message,
        note: { type: "enum", label: "Staff note", setBy: "staff", startsAs: "secret", options: [{ value: "secret", label: "secret" }] },
      },
    },
  },
  "form:stay": {
    type: "form",
    data: {
      title: "Ask for a room",
      collection: "stays",
      steps: [
        {
          id: "one",
          fields: [
            { field: "day", required: true },
            { field: "name", required: true },
            { field: "email", required: true },
            { field: "phone" },
            { field: "message" },
          ],
        },
      ],
      consent: { text: "You may contact me about my stay.", version: "1" },
    },
  },
});

/* ---------- the owners ---------- */

const page = async (s: Site) =>
  (
    await s.app.GET(new Request(`${ORIGIN}/_enid/connected-sites`, { headers: { cookie: "enid_dev_user=owner" } }), at("connected-sites"))
  ).text();
const press = async (s: Site, verb: string, given: Record<string, string | string[]>, who: string | null = "owner", csrf = TOKEN) => {
  const path = `connected-sites/${verb}`;
  const body = new URLSearchParams([["csrf", csrf], ...Object.entries(given).flatMap(([k, v]) => [v].flat().map((x) => [k, x]))]);
  const res = await s.app.POST(
    new Request(`${ORIGIN}/_enid/${path}`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
        cookie: `__Host-enid-approvals=${TOKEN}${who ? `; enid_dev_user=${who}` : ""}`,
      },
      body: body.toString(),
    }),
    at(path),
  );
  return { status: res.status, text: plain(await res.text()) };
};
const plain = (h: string) =>
  h
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
const share = (s: Site, what: "times" | "customers", on: boolean, collection = "bookings") =>
  press(s, "share", { what, collection, on: on ? "1" : "0" });
const pass = (site: string, on: boolean, who = "owner") => press(hotel, "pass", { site, form: "form:stay", on: on ? "1" : "0" }, who);
const requestOf = async (s: Site, other: Site) => {
  const forms = (await page(s)).split("<form").filter((f) => f.includes(`name="site" value="${other.domain}"`));
  return forms.map((f) => /name="request" value="([0-9a-f-]{36})"/.exec(f)?.[1]).find(Boolean) as string;
};
async function connect(from: Site, to: Site, use: string[]) {
  assert.equal((await press(from, "ask", { site: to.domain, use, days: "90" })).status, 200);
  assert.equal((await press(to, "approve", { site: from.domain, request: await requestOf(to, from) })).status, 200);
}
const LEAD = "network.lead.v1";
const FREE = "network.availability.v1";
const day = new Date(clock.t + 5 * 86_400_000).toISOString().slice(0, 10);
const times = async (to: string, party?: number) => {
  const r = await hotel.app.sites.call(to, "network/availability@1", { date: day, ...(party ? { party } : {}) });
  return r.ok ? r.output.times : r.reason;
};
const open_ = async (s: Site) => (await s.store.listOpen(s.projectId, { status: "awaiting_approval", limit: 50 })).items.length;
const kept = async (s: Site, collection: string) => {
  const rows = await s.store.listRecords(s.projectId, { collection, limit: 100 });
  return Promise.all(
    rows.map(async (r) => ({
      ...r,
      person: r.pii
        ? (JSON.parse(await open(s.keys, r.pii, recordContext(s.projectId, collection, r.idempotencyKey))) as Record<string, string>)
        : {},
    })),
  );
};

/* ---------- the hotel's visitors ---------- */

const live = async () => (await hotel.store.getPublishedVersion(hotel.projectId, "production")) as string;
const forms = formService({
  storage: hotel.store,
  records: hotel.store,
  drafts: memoryDrafts(),
  control: hotel.store,
  keys: hotel.keys,
  now,
  passesTo: async (site) =>
    (await hotel.app.sites.list()).some((c) => c.site === site && c.actions.some((a) => a.format === "network/lead@1")),
});
const seen = async (draftId: string | null = null) =>
  forms.view(hotel.projectId, { formId: "form:stay", version: await live(), draftId, returnPath: "/" });
const send = async (more: Record<string, string>, version?: string) =>
  forms.submit(hotel.projectId, {
    formId: "form:stay",
    fields: {
      _v: version ?? (await live()),
      _step: "one",
      _final: "1",
      _consent: "on",
      day,
      name: "Ana",
      email: "ana@example.com",
      message: "By the sea",
      ...more,
    },
    draftId: null,
    client: "203.0.113.7",
    published: await live(),
    preview: null,
    returnPath: "/",
  });
const deliver = () => hotel.app.outbox.runDue(hotel.projectId);

await test("everything is off to begin with: nothing is offered, and no form has a box", async () => {
  for (const s of [table, bar]) {
    const text = plain(await page(s));
    assert.match(text, /Tell connected sites which times are free Off/);
    assert.match(text, /Take customers from connected sites Off/);
  }
  assert.match((await press(hotel, "look", { site: "table.example" })).text, /It offers nothing yet|Neither site offers anything/);
  assert.equal((await seen())?.passOn, undefined);
  assert.match(plain(await page(hotel)), /which times are free Off .*Your site cannot do this yet\. Two people can book/);
});

await test("only someone who may publish it turns a switch, and a refused press leaves nothing behind", async () => {
  const before = await live();
  assert.equal((await press(table, "share", { what: "times", collection: "bookings", on: "1" }, "owner", "x".repeat(43))).status, 403);
  assert.notEqual((await press(table, "share", { what: "times", collection: "bookings", on: "1" }, null)).status, 200);
  const idle = await press(table, "share", { what: "times", collection: "bookings", on: "1" }, "idle");
  assert.equal(idle.status, 403);
  assert.match(idle.text, /first confirm it is you/);
  assert.equal(await open_(table), 0, "a sign-in that is too old leaves no change behind");
  assert.equal((await press(table, "share", { what: "times", collection: "bookings", on: "1" }, "editor")).status, 403);
  assert.equal((await press(table, "share", { what: "times", collection: "bookings", on: "1", largestParty: "900" })).status, 400);
  assert.equal((await press(table, "share", { what: "everything", collection: "bookings", on: "1" })).status, 400);
  assert.equal((await press(table, "share", { what: "times", collection: "nothing", on: "1" })).status, 409);
  assert.equal((await press(hotel, "share", { what: "times", collection: "stays", on: "1" })).status, 409, "it has no times");
  assert.equal(await live(), before);
  assert.match((await press(hotel, "look", { site: "table.example" })).text, /It offers nothing yet|Neither site offers anything/);
});

await test("on is a published change; it gives nothing until both owners connect; off is refused at the next call", async () => {
  const was = await table.store.getPublishedVersion("table", "production");
  assert.match((await share(table, "times", true)).text, /On\. Sites you connect with can ask which times are free/);
  assert.notEqual(await table.store.getPublishedVersion("table", "production"), was);
  assert.match(plain(await page(table)), /which times are free On .*It is on for “Table bookings”/);
  assert.equal(await times("table.example"), "not_connected");
  await connect(hotel, table, [FREE]);
  assert.deepEqual(await times("table.example"), ["18:00", "19:00"]);
  assert.deepEqual(await times("table.example", 6), ["18:00", "19:00"], "the form's largest party is the largest here");
  assert.deepEqual(await times("table.example", 7), []);
  assert.match((await share(table, "times", false)).text, /Off\. No other site/);
  assert.equal(typeof (await times("table.example")), "string", "refused, though the sites are still connected");
  assert.match(plain(await page(table)), /You turned this off, so it cannot use it now/);
  await share(table, "times", true);
  assert.deepEqual(await times("table.example"), ["18:00", "19:00"]);
});

await test("turning one thing on turns on nothing else: customers stay refused until their own switch is on", async () => {
  assert.equal((await press(hotel, "ask", { site: "table.example", use: [LEAD], days: "90" })).status === 200, false);
  assert.equal((await pass("table.example", true)).status, 409, "a form cannot offer a site that takes nobody");
  await share(table, "customers", true);
  await share(bar, "customers", true);
  await press(hotel, "end", { site: "table.example", request: await requestOf(hotel, table) });
  await connect(hotel, table, [FREE, LEAD]);
  await connect(hotel, bar, [LEAD]);
});

await test("a form's box names the site, is not ticked, and sends nothing unless the visitor ticks it", async () => {
  assert.equal((await pass("table.example", true, "editor")).status, 403);
  assert.equal((await seen())?.passOn, undefined);
  for (const cs of (await hotel.store.listOpen("hotel", { status: "awaiting_approval", limit: 9 })).items)
    assert.match(cs.intent, /table\.example/);
  assert.equal((await pass("table.example", true)).status, 200);
  assert.deepEqual(
    (await seen())?.passOn?.map((p) => [p.site, p.text]),
    [["table.example", "Also send this to table.example, so they can get in touch with me."]],
  );
  assert.equal((await send({})).status, 303);
  await deliver();
  assert.equal((await kept(hotel, "stays")).length, 1);
  assert.equal((await kept(table, "bookings")).length, 0);
});

await test("a ticked box sends that person there, with the words they ticked, and to no other site", async () => {
  // The second box is not on this form, so nobody agreed to it.
  await send({ "_pass_table.example": "on", "_pass_bar.example": "on", phone: "+1 555 0100" });
  assert.equal((await deliver()).failed, 0);
  const [there] = await kept(table, "bookings");
  assert.equal(there?.person.name, "Ana");
  assert.equal(there?.person.email, "ana@example.com");
  assert.match(there?.person.message ?? "", /Which day\? \d.*\nPhone: \+1 555 0100\n\nBy the sea/s);
  assert.doesNotMatch(there?.person.message ?? "", /secret/, "what the visitor did not write is not sent");
  assert.deepEqual(there?.data, {}, "it holds no time there");
  assert.equal(there?.consent?.text, "Also send this to table.example, so they can get in touch with me.");
  assert.equal(there?.source, "site:hotel.example");
  assert.equal((await kept(bar, "bookings")).length, 0);
  await deliver();
  assert.equal((await kept(table, "bookings")).length, 1, "once");

  // The consent is that site's alone, whoever asks for it.
  const mine = (await kept(hotel, "stays")).find((r) => r.consent?.passOn);
  const unticked = (await kept(hotel, "stays")).find((r) => !r.consent?.passOn);
  const lead = { person: { name: "Ana", email: "ana@example.com" } };
  const ask = async (site: string, record: string | undefined) => {
    const r = await hotel.app.sites.call(site, "network/lead@1", lead, { consent: { record: record as string, passOn: true } });
    return r.ok ? "sent" : r.error;
  };
  assert.match(await ask("bar.example", mine?.id), /did not tick the box to send their details to bar\.example/);
  assert.match(await ask("table.example", unticked?.id), /did not tick the box/);
  const other = await hotel.app.sites.call("bar.example", "network/lead@1", lead, {
    consent: { record: mine?.id as string, versions: [mine?.consent?.passOn?.[0]?.version ?? ""] },
  });
  assert.equal(other.ok, false, "nor by naming the box's wording as a version");
});

await test("the box alone is an agreement to that site only, not to the form's own wording", async () => {
  assert.equal((await send({ _consent: "", "_pass_table.example": "on" })).status, 303);
  assert.equal((await kept(hotel, "stays")).length, 2, "the form's own consent is still required");
});

await test("once it is off, or the connection ends, the box is gone, and a page opened before does not send", async () => {
  const opened = await live();
  assert.equal((await pass("table.example", false)).status, 200);
  assert.equal((await seen())?.passOn, undefined);
  const n = (await kept(hotel, "stays")).length;
  const out = await send({ "_pass_table.example": "on" }, opened);
  assert.equal(out.status, 303);
  assert.equal((await seen(out.status === 303 ? out.draftId : null))?.notice, "changed", "they are told, and may send it without");
  assert.equal((await kept(hotel, "stays")).length, n);
  assert.equal((await pass("table.example", true)).status, 200);
  assert.equal((await seen())?.passOn?.length, 1);
  await press(hotel, "end", { site: "table.example", request: await requestOf(hotel, table) });
  assert.equal((await seen())?.passOn, undefined);
  assert.equal((await pass("table.example", false)).status, 200, "it can be turned off without a connection");
});

await test("a customer who could not be sent is kept, and the owner is told", async () => {
  assert.equal((await pass("bar.example", true)).status, 200);
  await share(bar, "customers", false);
  await send({ "_pass_bar.example": "on" });
  for (let i = 0; i < 30; i++) {
    await deliver();
    clock.t += 3_600_000;
  }
  assert.equal((await kept(bar, "bookings")).length, 0);
  const needs = await hotel.app.GET(new Request(`${ORIGIN}/_enid/needs`, { headers: { cookie: "enid_dev_user=owner" } }), at("needs"));
  assert.match(plain(await needs.text()), /A customer asked you to send their details to a connected site, and it did not work/);
});

await test("what the code names is on until its owner turns it off, and an action of the app's own is left alone", async () => {
  const named = await make("named.example", { "collection:bookings": bookings }, { links: { referrals: { collection: "bookings" } } });
  assert.match(plain(await page(named)), /Take customers from connected sites On/);
  await share(named, "customers", false);
  assert.match(plain(await page(named)), /Take customers from connected sites Off/);
  assert.doesNotMatch((await press(hotel, "look", { site: "named.example" })).text, /customer/i);
  const own = sharedAction("network/availability@1", {
    run: async ({ input }: { input: { date: string } }) => ({ date: input.date, times: ["12:00"] }),
  } as never);
  const mine = await make(
    "mine.example",
    { "collection:bookings": bookings },
    { conventions: { components: [], actions: [own], agents: [], provides: { components: [], actions: [own.id], agents: [] } } as never },
  );
  assert.doesNotMatch(plain(await page(mine)), /Tell connected sites which times are free/);
  await connect(hotel, mine, [FREE]);
  assert.deepEqual(await times("mine.example"), ["12:00"]);
});

console.log(`\n${passed} tests passed`);
