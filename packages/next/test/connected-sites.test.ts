/**
 * Connections between sites in whole apps (BUILD_PLAN M4-9; T-11, T-22, T-23): two apps with
 * different owners connect from the owner's page alone, one asks the other a question with no model
 * and no code for each other, and one button ends it. The page and the API refuse everybody else,
 * and what the other site says of itself is only ever text.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/connected-sites.test.ts
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { defineAction } from "@enidjs/core";
import {
  devAuth,
  devStore,
  memorySiteKeys,
  signRequest,
  siteKeyBroker,
  siteKeyService,
  type PinnedRequest,
  type SiteSigner,
  type TransportResponse,
} from "@enidjs/server";
import { STARTER_EMBEDS, starterGraph } from "@enidjs/starter-marketing";
import { z } from "zod";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const ORIGIN = "http://localhost:3000";
const FORM = "f".repeat(43);
const CSRF = "c".repeat(43);
type App = ReturnType<typeof createEnidApp>;
const apps = new Map<string, App>();
/** Each site's own signer, over the same keys its app uses. */
const signers = new Map<string, SiteSigner>();
const at = (path: string) => ({ params: Promise.resolve({ path: (path.split("?")[0] as string).split("/") }) });

/** The network between the sites: DNS that knows both, and https that hands a request to the other app. */
const siteNetwork = {
  resolve: async (host: string) => {
    if (!apps.has(host)) throw new Error(`ENOTFOUND ${host}`);
    return [{ address: "93.184.216.34", family: 4 as const }];
  },
  transport: async (r: PinnedRequest): Promise<TransportResponse> => {
    const app = apps.get(r.host) as App;
    const path = r.path.replace(/^\/_enid\//, "");
    // As a proxy hands it on: to this machine, over http.
    const request = new Request(`http://127.0.0.1:3000${r.path}`, {
      method: r.method,
      headers: r.headers,
      ...(r.body ? { body: new Uint8Array(r.body) } : {}),
    });
    const res = await (r.method === "GET" ? app.GET(request, at(path)) : app.POST(request, at(path)));
    return { status: res.status, headers: [...res.headers], body: new Uint8Array(await res.arrayBuffer()) };
  },
};

async function make(domain: string, siteName: string, actions: ReturnType<typeof question>[]): Promise<App> {
  const root = randomBytes(32).toString("base64");
  const projectId = domain.split(".")[0] as string;
  const vars = { ENID_RESOURCE: `https://${domain}`, ENID_RECORDS_KEY: root };
  const keyStore = memorySiteKeys();
  const broker = siteKeyBroker(projectId, [root]);
  signers.set(
    domain,
    siteKeyService({
      projectId,
      store: keyStore,
      broker: () => broker,
      control: { isFrozen: async () => false },
      policy: { policyContext: async () => null },
      audit: async () => undefined,
    }).sign,
  );
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    const app = createEnidApp({
      projectId,
      storage: Object.assign(await devStore(), keyStore),
      auth: devAuth({
        users: [
          { id: "owner", role: "owner", stepUp: true },
          { id: "idle", role: "owner" },
          { id: "editor", role: "editor" },
        ],
      }),
      inline: false,
      initialGraph: () => starterGraph({ demo: true }),
      embeds: STARTER_EMBEDS,
      seo: { siteName },
      conventions: { components: [], actions, agents: [], provides: { components: [], actions: actions.map((a) => a.id), agents: [] } },
      siteNetwork,
    });
    await app.ready;
    apps.set(domain, app);
    return app;
  } finally {
    for (const [k, v] of Object.entries(before))
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
  }
}
const question = (id: string, description: string) =>
  defineAction({
    id,
    description,
    input: z.object({ party: z.number().int().min(1).max(20), day: z.string().max(20) }),
    output: z.object({ free: z.boolean() }).strict(),
    requires: "graph.read",
    expose: "linked",
    dataClasses: ["business"],
    objectives: { p95Ms: 500, errorRate: 0.01 },
    run: ({ input }) => ({ free: input.party <= 6 }),
  });
const hotel = await make("hotel.example", "Harbor Hotel", [question("rooms.check", "Check whether a room is free")]);
const table = await make("table.example", 'Table <script>alert("x")</script>', [
  question("table.check", "Check whether a <b>table</b> is free"),
]);

const get = (app: App, path: string, who: string | null = "owner") =>
  app.GET(new Request(`${ORIGIN}/_enid/${path}`, who ? { headers: { cookie: `enid_dev_user=${who}` } } : {}), at(path));
const page = async (app: App, who?: string) => (await get(app, "connected-sites", who)).text();
const press = async (
  app: App,
  verb: string,
  fields: [string, string][],
  who: string | null = "owner",
  over: { csrf?: string; origin?: string } = {},
) => {
  const path = `connected-sites/${verb}`;
  const origin = over.origin ?? ORIGIN;
  const res = await app.POST(
    new Request(`${ORIGIN}/_enid/${path}`, {
      method: "POST",
      headers: {
        origin,
        "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        "content-type": "application/x-www-form-urlencoded",
        cookie: `__Host-enid-approvals=${FORM}${who ? `; enid_dev_user=${who}` : ""}`,
      },
      body: new URLSearchParams([["csrf", over.csrf ?? FORM], ...fields]).toString(),
    }),
    at(path),
  );
  return { status: res.status, text: await res.text() };
};
const api = async (app: App, path: string, who: string | null, body: unknown) => {
  const res = await app.POST(
    new Request(`${ORIGIN}/_enid/${path}`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        cookie: `__Host-enid-csrf=${CSRF}${who ? `; enid_dev_user=${who}` : ""}`,
        "x-enid-csrf": CSRF,
      },
      body: JSON.stringify(body),
    }),
    at(path),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
type View = { site: string; request: string; state: string };
const list = async (app: App) => ((await (await get(app, "api/links")).json()) as { connections: View[] }).connections;
const plain = (h: string) =>
  h
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

/** A question from one site to the other, signed with the asker's own key. */
async function askSite(to: string, id: string, input: unknown) {
  const body = new TextEncoder().encode(JSON.stringify({ v: 1, key: `k-${randomBytes(12).toString("hex")}`, input }));
  const url = `https://${to}/_enid/links/actions/${id}`;
  const { headers } = await signRequest(
    { method: "POST", url, body },
    { from: "https://hotel.example", signer: signers.get("hotel.example") as SiteSigner },
  );
  const path = `links/actions/${id}`;
  const res = await (apps.get(to) as App).POST(
    new Request(`http://127.0.0.1:3000/_enid/${path}`, { method: "POST", headers, body }),
    at(path),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

await test("two owners connect with buttons alone, and the page says in plain words what each site may do", async () => {
  assert.match(plain(await page(hotel)), /not connected with any other site/);
  const offer = await press(hotel, "look", [["site", "table.example"]]);
  assert.equal(offer.status, 200);
  assert.match(
    plain(offer.text),
    /What your site wants to use there “Check whether a &lt;b&gt;table&lt;\/b&gt; is free” \(business information/,
  );
  const asked = await press(hotel, "ask", [
    ["site", "table.example"],
    ["use", "table.check"],
    ["offer", "rooms.check"],
    ["days", "90"],
  ]);
  assert.equal(asked.status, 200);
  assert.match(plain(asked.text), /Sent\. table\.example can use nothing until its owner approves\./);
  assert.equal((await askSite("table.example", "table.check", { party: 6, day: "Friday" })).status, 403, "not approved yet");

  const needs = (await (await get(table, "api/needs")).json()) as {
    items: { kind: string; title: string; detail: string; press: { link: string } }[];
  };
  const item = needs.items.find((i) => i.kind === "site_asks");
  assert.ok(item && item.press.link === "/_enid/connected-sites");
  assert.ok(!`${item.title}${item.detail}`.includes("hotel"), "the list goes out by email, so it carries no outside words");

  const seen = await page(table);
  assert.match(plain(seen), /hotel\.example wants to connect with your site It calls itself “Harbor Hotel”\./);
  assert.match(
    plain(seen),
    /If you approve, it can use this on your site: Check whether a &lt;b&gt;table&lt;\/b&gt; is free And your site can use this there: “Check whether a room is free”/,
  );
  const request = /name="request" value="([0-9a-f-]{36})"/.exec(seen)?.[1] as string;
  const approved = await press(table, "approve", [
    ["site", "hotel.example"],
    ["request", request],
  ]);
  assert.match(plain(approved.text), /You are connected with hotel\.example\./);
  assert.deepEqual([(await list(hotel))[0]?.state, (await list(table))[0]?.state], ["connected", "connected"]);

  assert.deepEqual(await askSite("table.example", "table.check", { party: 6, day: "Friday" }), {
    status: 200,
    body: { v: 1, output: { free: true }, replayed: false },
  });
  assert.equal((await askSite("table.example", "table.check", { party: 6 })).status, 400, "the action's own schema");
});

await test("what another site says of itself is only text: no markup, no script, and headers that allow none", async () => {
  const res = await get(hotel, "connected-sites");
  const h = await res.text();
  assert.ok(!/<script|<b>/i.test(h), "their words are escaped");
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

await test("the page's buttons work for its owner alone: not signed in, an editor, another site's page, a stale sign-in, extra fields", async () => {
  const [l] = await list(table);
  assert.ok(l);
  const end: [string, string][] = [
    ["site", "hotel.example"],
    ["request", l.request],
  ];
  assert.ok([303, 401].includes((await press(table, "end", end, null)).status));
  assert.equal((await press(table, "end", end, "editor")).status, 403);
  assert.equal((await press(table, "end", end, "owner", { csrf: "x".repeat(43) })).status, 403);
  assert.equal((await press(table, "end", end, "owner", { origin: "https://evil.example" })).status, 403);
  assert.equal((await press(table, "end", [...end, ["force", "1"]])).status, 400);
  assert.equal((await press(table, "end", [...end, ["site", "x.example"]])).status, 400);
  assert.equal((await press(table, "publish", end)).status, 404);
  assert.equal(
    (
      await press(table, "end", [
        ["site", "hotel.example"],
        ["request", "-".repeat(36)],
      ])
    ).status,
    409,
  );
  const stale = await press(
    table,
    "ask",
    [
      ["site", "hotel.example"],
      ["use", "rooms.check"],
    ],
    "idle",
  );
  assert.equal(stale.status, 403);
  assert.match(plain(stale.text), /first confirm it is you/);
  assert.equal((await list(table))[0]?.state, "connected");
});

await test("the API does the same for the CLI and tools, strictly, and shows nothing to strangers", async () => {
  assert.equal((await get(table, "api/links", null)).status, 401);
  for (const [path, who, body, status] of [
    ["api/links", null, { site: "hotel.example" }, 401],
    ["api/links", "editor", { site: "hotel.example", use: ["rooms.check"], offer: [] }, 403],
    ["api/links", "idle", { site: "hotel.example", use: ["rooms.check"], offer: [] }, 403],
    ["api/links", "owner", { site: "hotel.example", use: ["rooms.check"], offer: [], approve: true }, 400],
    ["api/links", "owner", { site: "hotel.example", use: "rooms.check" }, 400],
    ["api/links", "owner", { site: "hotel.example", use: ["rooms.check"], offer: [] }, 409],
    ["api/links/look", "owner", { site: "http://127.0.0.1" }, 400],
    ["api/links/look", "owner", { site: "nobody.example" }, 502],
    ["api/links/approve", "owner", { site: "hotel.example" }, 400],
    ["api/links/end", "owner", { site: "nobody.example", request: "0".repeat(36) }, 404],
    ["api/links/publish", "owner", {}, 404],
  ] as const)
    assert.equal((await api(table, path, who, body)).status, status, `${path} ${who} ${JSON.stringify(body)}`);
  assert.equal((await api(table, "api/links/look", "owner", { site: "hotel.example" })).body.calledItself, "Harbor Hotel");
});

await test("a signature is the only way in: a signed-in owner, a token, or nothing at all gets no answer from a site's door", async () => {
  for (const path of ["links/offer", "links/request", "links/ended", "links/actions/table.check"]) {
    for (const headers of [{}, { cookie: "enid_dev_user=owner" }, { authorization: "Bearer x" }] as Record<string, string>[]) {
      const res = await table.POST(new Request(`${ORIGIN}/_enid/${path}`, { method: "POST", headers, body: '{"v":1}' }), at(path));
      assert.equal(res.status, 401, path);
    }
  }
  const big = await table.POST(
    new Request(`${ORIGIN}/_enid/links/offer`, { method: "POST", body: "x".repeat(300 * 1024) }),
    at("links/offer"),
  );
  assert.equal(big.status, 413);
  // The ordinary action route does not open an action that only connected sites may call.
  assert.equal((await api(table, "api/actions/table.check", null, { input: { party: 2, day: "Friday" } })).status, 401);
});

await test("one button ends it, and the very next question is refused", async () => {
  const [l] = await list(table);
  assert.ok(l);
  assert.equal((await askSite("table.example", "table.check", { party: 2, day: "Friday" })).status, 200);
  const ended = await press(
    table,
    "end",
    [
      ["site", "hotel.example"],
      ["request", l.request],
    ],
    "idle",
  );
  assert.match(plain(ended.text), /Done\. hotel\.example can use nothing here from now on\./);
  assert.equal((await askSite("table.example", "table.check", { party: 2, day: "Friday" })).status, 403);
  assert.match(plain(await page(hotel)), /It ended the connection on/);
});

await test("another site learns that this one cannot answer, never how it is set up", async () => {
  // A storage that keeps no connections; made first, since production refuses to make a development one.
  const storage = await devStore();
  const vars = { NODE_ENV: "production", ENID_RESOURCE: "https://bare.example", ENID_TRUSTED_PROXIES: "1", ENID_RECORDS_KEY: undefined };
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (values: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(values))
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
  };
  set(vars);
  const lines: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    const bare = createEnidApp({
      projectId: "bare",
      storage,
      auth: { authenticate: async () => null, policyContext: async () => null },
      inline: false,
      initialGraph: () => starterGraph({ demo: true }),
      embeds: STARTER_EMBEDS,
    });
    await bare.ready;
    apps.set("bare.example", bare);
    for (let i = 0; i < 5; i++) {
      const r = await askSite("bare.example", "table.check", { party: 2, day: "Friday" });
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, { error: "This site could not answer. Try again later, with a new signature." });
    }
  } finally {
    console.error = real;
    apps.delete("bare.example");
    set(before);
  }
  assert.equal(lines.filter((l) => /keeps no connections/.test(l)).length, 1, "the server's log says why, once a minute at most");
});

await test("the test network is refused in production", async () => {
  const before = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: "production" });
  try {
    assert.throws(() => createEnidApp({ siteNetwork }), /siteNetwork is for tests/);
  } finally {
    if (before === undefined) Reflect.deleteProperty(process.env, "NODE_ENV");
    else Object.assign(process.env, { NODE_ENV: before });
  }
});

console.log(`\n${passed} tests passed`);
