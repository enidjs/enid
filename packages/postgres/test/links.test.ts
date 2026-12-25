/**
 * Connections with other sites in the PostgreSQL adapter (BUILD_PLAN M4-9; migration 0032; threat
 * T-22), as the application role: one connection per site, limits that hold when requests arrive
 * together, terms that cannot be changed, an end that is final, the database's own refusals, and
 * nothing of it for another organization. The store in memory (@enidjs/server) is held to the same.
 * Security-critical: never weaken a case here to make a change pass.
 * Needs real PostgreSQL: ENID_TEST_DB=postgres tsx test/links.test.ts (see harness.mjs)
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { LINK_LIMITS, type NewSiteLink, type SiteLinkStore } from "@enidjs/core";
import { SiteLinkStorageError, connectAsApp, migrate, postgresAdapter } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
if (db.engine !== "postgres") throw new Error("links.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
console.log(`# engine: ${db.label}`);

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const first = async <R>(sql: string, params: unknown[] = []) => {
  const [row] = (await db.query(sql, params)).rows as R[];
  assert.ok(row, `no row from: ${sql}`);
  return row;
};
await migrate({
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, p: readonly unknown[] = []) => (await db.query(sql, [...p])).rows as R[],
});
const org = async (name: string) => (await first<{ id: string }>(`insert into orgs (name) values ($1) returning id`, [name])).id;
const project = async (o: string, slug: string) =>
  (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, $2, $2) returning id`, [o, slug])).id;
const A = await org("Links A");
const B = await org("Links B");
const [pA, pA2, pB] = [await project(A, "links-a"), await project(A, "links-a2"), await project(B, "links-b")];
const app = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 10 });
const store = postgresAdapter(app, A);
const storeB = postgresAdapter(app, B);

const DAY = 86_400_000;
const now = new Date();
const later = (ms: number) => new Date(now.getTime() + ms);
const terms = (peer: string, more: Partial<NewSiteLink> = {}): NewSiteLink => ({
  peer,
  request: randomUUID(),
  askedBy: "peer",
  peerName: "Table",
  scopes: ["rooms.check"],
  peerActions: [{ id: "table.check", description: "Check table availability", dataClasses: ["business"] }],
  dataClasses: ["business"],
  expiresAt: later(30 * DAY).toISOString(),
  ...more,
});
const one = async (s: SiteLinkStore, p: string, peer: string) => {
  const l = await s.siteLink(p, peer);
  assert.ok(l, `no connection with ${peer}`);
  return l;
};
const connect = async (peer: string, more: Partial<NewSiteLink> = {}) => {
  const t = terms(peer, more);
  assert.equal(await store.askForLink(pA, t, null, now), "stored");
  const l = await one(store, pA, peer);
  assert.equal(await store.activateLink(pA, { id: l.id, request: t.request, askedBy: t.askedBy }, "user:o", now), true);
  return one(store, pA, peer);
};

/* ---------- its life ---------- */
{
  const t = terms("table.example");
  assert.equal(await store.siteLink(pA, "table.example"), null);
  assert.equal(await store.askForLink(pA, t, null, now), "stored");
  const asked = await one(store, pA, "table.example");
  const { id, ...rest } = asked;
  assert.deepEqual(rest, {
    ...t,
    status: "requested",
    askedAt: now.toISOString(),
    approvedBy: null,
    approvedAt: null,
    endedBy: null,
    endedAt: null,
    toldAt: null,
  });
  assert.equal(await store.askForLink(pA, t, null, later(5)), "stored", "the same request again changes nothing");
  assert.deepEqual(await one(store, pA, "table.example"), asked);
  for (const other of [
    { scopes: ["rooms.check", "guests.read"] },
    { dataClasses: ["business", "personal"] as NewSiteLink["dataClasses"] },
    { expiresAt: later(31 * DAY).toISOString() },
    { peerActions: [] },
  ])
    assert.equal(await store.askForLink(pA, { ...t, ...other }, null, now), "other_terms", JSON.stringify(other));

  // Only this request, as asked by this side, in this project, goes live.
  const live = { id, request: t.request, askedBy: "peer" as const };
  assert.equal(await store.activateLink(pA, { ...live, request: randomUUID() }, "user:o", now), false);
  assert.equal(await store.activateLink(pA, { ...live, askedBy: "us" }, null, now), false, "the asking site cannot answer for this one");
  assert.equal(await store.activateLink(pA2, live, "user:o", now), false);
  assert.equal(await store.activateLink(pA, live, "user:o", later(LINK_LIMITS.waitingDays * DAY)), false, "a request that lapsed");
  assert.equal((await one(store, pA, "table.example")).status, "requested");
  const presses = await Promise.all(Array.from({ length: 6 }, () => store.activateLink(pA, live, "user:o", now)));
  assert.equal(presses.filter(Boolean).length, 1, "pressed six times at once, it goes live once");
  const active = await one(store, pA, "table.example");
  assert.deepEqual([active.status, active.approvedBy, active.approvedAt], ["active", "user:o", now.toISOString()]);
  await store.toldLink(pA, live, now);
  assert.equal((await one(store, pA, "table.example")).toldAt, now.toISOString());

  assert.equal(await store.askForLink(pA, terms("table.example"), null, now), "connected", "other terms wait until it is ended");
  assert.equal(await store.endLink(pA, { id, request: randomUUID() }, "peer", now), false, "an end names its request");
  assert.equal(await store.endLink(pA, live, "peer", now), true);
  assert.equal(await store.endLink(pA, live, "us", now), false, "over once");
  const over = await one(store, pA, "table.example");
  assert.deepEqual([over.status, over.endedBy, over.endedAt, over.toldAt], ["revoked", "peer", now.toISOString(), null]);
  assert.equal(await store.activateLink(pA, live, "user:o", now), false, "what is over does not come back");
  assert.equal(await store.askForLink(pA, t, null, now), "stored", "nor by sending the old request again");
  assert.equal((await one(store, pA, "table.example")).status, "revoked");

  const again = terms("table.example");
  assert.equal(await store.askForLink(pA, again, null, later(1000)), "stored");
  const fresh = await one(store, pA, "table.example");
  assert.deepEqual(
    [fresh.id, fresh.request, fresh.status, fresh.approvedBy, fresh.approvedAt, fresh.endedBy],
    [id, again.request, "requested", null, null, null],
  );
  ok("a connection is asked for, goes live once, ends for good, and starts again only as a new request");
}

/* ---------- both sides asking ---------- */
{
  assert.equal(await store.askForLink(pA, terms("both.example"), null, now), "stored");
  assert.equal(await store.askForLink(pA, terms("both.example", { askedBy: "us" }), "user:o", now), "they_asked");
  const gone = later((LINK_LIMITS.waitingDays + 1) * DAY);
  assert.equal(
    await store.askForLink(pA, terms("both.example", { askedBy: "us", expiresAt: later(60 * DAY).toISOString() }), "user:o", gone),
    "stored",
    "their request lapsed",
  );
  assert.deepEqual([(await one(store, pA, "both.example")).askedBy, (await one(store, pA, "both.example")).approvedBy], ["us", "user:o"]);
  const mine = await one(store, pA, "both.example");
  assert.equal(await store.activateLink(pA, { id: mine.id, request: mine.request, askedBy: "us" }, null, gone), true);
  assert.equal((await one(store, pA, "both.example")).approvedBy, "user:o", "whoever asked is who agreed on this site");
  ok("a waiting request from the other site is answered before asking it for something else");
}

/* ---------- limits, also when they arrive together ---------- */
{
  const flood = await Promise.all(Array.from({ length: 12 }, () => store.askForLink(pA, terms("loud.example"), null, now)));
  assert.deepEqual(
    [flood.filter((r) => r === "stored").length, flood.filter((r) => r === "too_many_today").length],
    [LINK_LIMITS.asksPerDay, 12 - LINK_LIMITS.asksPerDay],
  );
  assert.equal(
    await store.askForLink(pA, terms("loud.example"), null, later(DAY - 1000)),
    "too_many_today",
    "24 hours from the first of them",
  );
  const [{ asks }] = (await db.query(`select asks from links where peer = 'loud.example'`)).rows as [{ asks: number }];
  assert.equal(asks, LINK_LIMITS.asksPerDay);
  assert.equal(await store.askForLink(pA, terms("loud.example"), null, later(DAY)), "stored");
  assert.equal(await store.askForLink(pA2, terms("loud.example"), null, now), "stored", "counted for each project apart");

  const results = await Promise.all(Array.from({ length: 60 }, (_, i) => store.askForLink(pA2, terms(`s${i}.example`), null, now)));
  // loud.example waits in this project too.
  assert.equal(results.filter((r) => r === "stored").length, LINK_LIMITS.waiting - 1);
  assert.ok(results.every((r) => r === "stored" || r === "too_many_waiting"));
  assert.equal(
    await store.askForLink(pA2, terms("mine.example", { askedBy: "us" }), "user:o", now),
    "stored",
    "strangers never use up the owner's own",
  );
  assert.equal(
    await store.askForLink(
      pA2,
      terms("patient.example", { expiresAt: later(60 * DAY).toISOString() }),
      null,
      later(LINK_LIMITS.waitingDays * DAY),
    ),
    "stored",
    "requests that lapsed no longer count",
  );
  ok("five requests a day from one site and fifty waiting in all, however many arrive at once");
}

/* ---------- the list ---------- */
{
  const p = await project(A, "links-list");
  const at = later(DAY);
  const expiresAt = later(30 * DAY).toISOString();
  const put = (prefix: string, n: number, set: string, askedAt: Date, more: { expires?: Date; askedBy?: "us" | "peer" } = {}) =>
    app.withTenant(A, async (tx) => {
      await tx.query(
        `insert into links (org_id, project_id, peer, request_id, asked_by, asked_at, expires_at, scopes, data_classes)
         select $1, $2, $3 || n || '.example', gen_random_uuid(), $7, $5::timestamptz + n * interval '1 millisecond', $6::timestamptz, array['rooms.check'], array['business']
           from generate_series(1, $4::int) n`,
        [A, p, prefix, n, askedAt.toISOString(), (more.expires ?? new Date(expiresAt)).toISOString(), more.askedBy ?? "peer"],
      );
      if (set) await tx.query(`update links set ${set} where project_id = $1 and peer like $2`, [p, `${prefix}%`]);
    });
  const ACTIVE = "status = 'active', approved_by = 'user:o', approved_at = now()";
  await put("live", 520, ACTIVE, now);
  await put("asks", 3, "", later(1000));
  await put("mine", 2, "", later(2000), { askedBy: "us" });
  // Everything that is over is newer: ended, run out after it was live, and never answered in time.
  await put("ended", 500, "status = 'revoked', ended_by = 'peer', revoked_at = now()", later(3000));
  await put("short", 40, "", later(4000), { expires: later(5000) });
  await put("past", 5, ACTIVE, later(6000), { expires: later(7000) });
  const list = await store.siteLinks(p, at);
  const kinds = (from: number, to?: number) => [...new Set(list.slice(from, to).map((l) => l.peer.replace(/\d+\.example$/, "")))];
  assert.deepEqual(kinds(0, 520), ["live"]);
  assert.deepEqual(kinds(520, 525), ["mine", "asks"]);
  assert.deepEqual(kinds(525), ["past", "short", "ended"]);
  assert.equal(list.length, 525 + LINK_LIMITS.listedOver, "only what is over is cut");
  assert.deepEqual([list[0]?.peer, list[519]?.peer], ["live520.example", "live1.example"], "newest first");
  assert.ok(list.some((l) => l.peer === "live7.example" && l.request.length === 36));
  // What the time decides is read at the time asked about.
  const lapsed = await store.siteLinks(p, later((LINK_LIMITS.waitingDays + 1) * DAY));
  assert.equal(lapsed.length, 520 + LINK_LIMITS.listedOver, "a request nobody answered is over");
  assert.ok(lapsed.slice(0, 520).every((l) => l.status === "active"));
  ok("live connections and waiting requests are always listed, however many others are over");
}

/* ---------- the database refuses by itself ---------- */
{
  const l = await connect("guard.example");
  const asApp = (sql: string, params: unknown[] = []) => app.withTenant(A, (tx) => tx.query(sql, params));
  const refuses = async (what: string, set: string, why: RegExp) =>
    assert.rejects(asApp(`update links set ${set} where id = $1`, [l.id]), why, what);
  await refuses("wider scopes", `scopes = array['rooms.check','everything']`, /terms of a connection are fixed/);
  await refuses("another class of data", `data_classes = array['business','personal']`, /terms of a connection are fixed/);
  await refuses("a later end", `expires_at = expires_at + interval '1 day'`, /terms of a connection are fixed/);
  await refuses("another site", `peer = 'evil.example'`, /stays with its site/);
  await refuses("new terms while live", `request_id = gen_random_uuid(), status = 'requested', approved_at = null`, /is live: end it/);
  await refuses("new terms already live", `request_id = gen_random_uuid(), scopes = array['x']`, /waits to be approved/);
  const w = await (async () => {
    await store.askForLink(pA, terms("unapproved.example"), null, now);
    return one(store, pA, "unapproved.example");
  })();
  await assert.rejects(asApp(`update links set status = 'active' where id = $1`, [w.id]), /links_live_is_approved/);
  await refuses("back to waiting", `status = 'requested'`, /never back/);
  assert.equal(await store.endLink(pA, l, "us", now), true);
  await refuses("live again", `status = 'active'`, /never back/);
  await assert.rejects(asApp(`delete from links where id = $1`, [l.id]), /permission denied/);
  const insert = (more: Record<string, string>) => {
    const row: Record<string, string> = {
      org_id: `'${A}'`,
      project_id: `'${pA}'`,
      peer: `'raw${Math.random().toString(36).slice(2)}.example'`,
      request_id: "gen_random_uuid()",
      asked_by: "'peer'",
      expires_at: "now() + interval '1 day'",
      ...more,
    };
    return asApp(`insert into links (${Object.keys(row).join(", ")}) values (${Object.values(row).join(", ")})`);
  };
  await insert({});
  await assert.rejects(insert({ status: "'active'", approved_by: "'user:o'", approved_at: "now()" }), /starts as a request/);
  await assert.rejects(insert({ request_id: "null" }), /links_names_request/);
  await assert.rejects(insert({ expires_at: "now() + interval '9000 hours'" }), /links_at_most_a_year/);
  await assert.rejects(insert({ data_classes: "array['secret']" }), /violates check constraint/);
  await assert.rejects(insert({ peer_name: "E'two\\nlines'" }), /violates check constraint/);
  await assert.rejects(insert({ scopes: "(select array_agg('a' || n) from generate_series(1, 51) n)" }), /links_at_most_50_actions/);
  await assert.rejects(insert({ org_id: `'${B}'` }), /row-level security/);
  ok("the database holds the rules whatever code writes: fixed terms, no way back, no connection born live");
}

/* ---------- another organization ---------- */
{
  const l = await connect("private.example");
  assert.deepEqual(await storeB.siteLinks(pA, now), []);
  assert.equal(await storeB.siteLink(pA, "private.example"), null);
  assert.equal(await storeB.endLink(pA, l, "us", now), false);
  assert.equal(await storeB.activateLink(pA, { ...l, askedBy: "peer" }, "user:x", now), false);
  await assert.rejects(storeB.askForLink(pA, terms("x.example"), null, now), /foreign key|row-level security/);
  assert.equal((await one(store, pA, "private.example")).status, "active");
  await assert.rejects(store.siteLink("not-a-uuid", "x"), SiteLinkStorageError);
  assert.ok((await store.siteLinks(pA, now)).some((x) => x.peer === "private.example"));
  ok("another organization sees none of it and changes none of it");
}

/* ---------- the same organization ---------- */
{
  const own = async (s: typeof store, p: string) => {
    const x = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
    const keyId = createHash("sha256").update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest("base64url");
    const active = (await s.siteKeys(p)).find((k) => k.status === "active")?.keyId ?? null;
    assert.ok(
      await s.replaceActiveSiteKey(
        p,
        { keyId, publicJwk: { kty: "OKP", crv: "Ed25519", x, kid: keyId, use: "sig", alg: "Ed25519" }, secretRef: "site-key.a.b" },
        active,
        "revoked",
      ),
    );
    return keyId;
  };
  const [sister, self, stranger] = [await own(store, pA2), await own(store, pA), await own(storeB, pB)];
  assert.equal(await store.sameOrganizationKey(pA, sister), true);
  assert.equal(await store.sameOrganizationKey(pA, self), false, "a site is not its own sister");
  assert.equal(await store.sameOrganizationKey(pA, stranger), false, "a key of another organization");
  assert.equal(await store.sameOrganizationKey(pA, "nobody"), false);
  await own(store, pA2);
  assert.equal(await store.sameOrganizationKey(pA, sister), false, "a key that was revoked proves nothing");
  ok("a site is of the same organization only by a key this organization holds for another of its projects");
}

await app.close();
await db.close();
console.log(`\n${passed} tests passed`);
