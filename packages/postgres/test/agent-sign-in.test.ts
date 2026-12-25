/**
 * Migration 0031 and its store (R1-3; threats T-07, T-63, T-64): what a person allowed is exchanged
 * once, by one of any number of exchanges, and not at all once the person's agents were ended; a
 * refresh token is used once and never outlives its connection; and neither changes in any other way, as the application role.
 * Security-critical: never weaken a case here to make a change pass.
 * Run: tsx test/agent-sign-in.test.ts                        the database's own rules (PGlite)
 *      ENID_TEST_DB=postgres tsx test/agent-sign-in.test.ts  those, the store, and the migration beside a running site
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import type { AgentConnection, NewSignInCode } from "@enidjs/core";
import { connectAsApp, migrate, postgresAdapter, type MigrationSession } from "../src/index";
import { loadMigrations } from "../src/migrate";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
console.log(`# engine: ${db.label}`);
let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const session: MigrationSession = {
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, params: readonly unknown[] = []) => (await db.query(sql, [...params])).rows as R[],
};
const one = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as R;
const fails = async (sql: string, params: unknown[], pattern: RegExp) =>
  assert.rejects(db.query(sql, params), (e: Error) => {
    assert.match(e.message, pattern);
    return true;
  });
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomUUID());

const all = loadMigrations();
const at = all.findIndex((m) => m.file === "0031_agent_sign_in.sql");
assert.ok(at > 0);
await migrate(session, all.slice(0, at));
const org = async (name: string) => (await one<{ id: string }>(`insert into orgs (name) values ($1) returning id`, [name])).id;
const site = async (o: string, slug: string) =>
  (await one<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, $2, $2) returning id`, [o, slug])).id;
const A = await org("Org A");
const B = await org("Org B");
const pA = await site(A, "site-a");
const pA2 = await site(A, "site-a2");
const pB = await site(B, "site-b");
const CONNECT = `insert into agent_connections (org_id, project_id, actor_id, name, scopes, expires_at)
  values ($1, $2, 'owner', 'An agent', '{graph.read}', now() + interval '1 day') returning id::text as id`;
const minted = (await one<{ id: string }>(CONNECT, [A, pA])).id;

if (db.engine === "postgres") {
  const adminConfig = db.adminConfig;
  await test("0031 never holds one table while it waits for another, so it cannot deadlock with a running site", async () => {
    const file = all[at];
    assert.ok(file);
    const running = new pg.Client(adminConfig);
    const migrator = new pg.Client(adminConfig);
    await running.connect();
    await migrator.connect();
    const pid = (await migrator.query<{ pid: number }>(`select pg_backend_pid() as pid`)).rows[0]?.pid;
    const LOCKED = ["orgs", "projects", "agent_connections"];
    for (const held of LOCKED) {
      await running.query(`begin; set local lock_timeout = '1s'; lock table ${held} in row exclusive mode`);
      await migrator.query(`begin`);
      const migrated: Promise<string> = migrator.query(file.sql).then(
        () => "applied",
        (e: unknown) => (e as Error).message,
      );
      let seen = false;
      for (let i = 0; i < 200 && !seen; i++) {
        seen =
          (await db.query(`select 1 from pg_stat_activity where pid = $1 and wait_event = 'PgSleep'`, [pid as number])).rows.length > 0;
        if (!seen) await new Promise((done) => setTimeout(done, 10));
      }
      assert.ok(seen, `the migration waits for ${held}`);
      for (const next of LOCKED) await running.query(`lock table ${next} in row exclusive mode`);
      await running.query(`commit`);
      assert.equal(await migrated, "applied", held);
      await migrator.query(`rollback`);
    }
    await running.end();
    await migrator.end();
  });
}
await migrate(session, all);

await test("the database itself refuses every change but one use, as the application role", async () => {
  assert.equal((await one<{ c: string | null }>(`select client_id as c from agent_connections where id = $1`, [minted])).c, null);
  await db.exec(`set role enid_app; select set_config('enid.org_id', '${A}', false);`);
  try {
    const CODE = `insert into agent_sign_in_codes (org_id, project_id, actor_id, client_id, name, redirect_uri, code_challenge, scopes, code_hash, expires_at, audience, ends)
      values ($1, $2, 'owner', 'client', 'An agent', $3, $4, $5, $6, now() + $7::interval, 'https://site.example', 0) returning id::text as id`;
    const PERSON = `insert into agent_sign_in_people (org_id, project_id, actor_id, ends) values ($1, $2, $3, $4)`;
    await fails(PERSON, [A, pA, "owner", 2], /starts at 0 or 1/);
    await fails(PERSON, [B, pB, "owner", 0], /row-level security/);
    await db.query(PERSON, [A, pA, "owner", 0]);
    const S256 = "c".repeat(43);
    const TO = "https://agent.example/callback";
    const code = async () => (await one<{ id: string }>(CODE, [A, pA, TO, S256, "{graph.read,pages.write}", fresh(), "1 minute"])).id;
    await fails(CODE, [A, pA, TO, S256, "{graph.read}", fresh(), "61 seconds"], /agent_sign_in_codes_lifetime/);
    await fails(CODE, [A, pA, TO, "short", "{graph.read}", fresh(), "1 minute"], /code_challenge/);
    await fails(CODE, [A, pA, `${TO}?a=b c`, S256, "{graph.read}", fresh(), "1 minute"], /redirect_uri/);
    await fails(CODE, [A, pA, TO, S256, "{graph.read,publish}", fresh(), "1 minute"], /scopes/);
    await fails(CODE, [B, pB, TO, S256, "{graph.read}", fresh(), "1 minute"], /row-level security/);

    // A code is used once, for a connection of its own person and client, with no scope they did not allow.
    const SIGNED = `insert into agent_connections (org_id, project_id, actor_id, name, scopes, client_id, expires_at)
      values ($1, $2, $3, 'An agent', $4, $5, now() + interval '1 day') returning id::text as id`;
    const connection = async (person = "owner", scopes = "{graph.read}", client = "client") =>
      (await one<{ id: string }>(SIGNED, [A, pA, person, scopes, client])).id;
    const USE = `update agent_sign_in_codes set used_at = now(), connection_id = $2 where id = $1`;
    const c = await code();
    for (const wrong of [
      minted,
      await connection("editor"),
      await connection("owner", "{graph.read}", "another"),
      await connection("owner", "{graph.read,leads.read}"),
    ])
      await fails(USE, [c, wrong], /its own person and client/);
    const mine = await connection();
    await db.query(USE, [c, mine]);
    await fails(USE, [c, mine], /already used/);
    await fails(`update agent_sign_in_codes set scopes = '{graph.read}' where id = $1`, [c], /permission denied/);
    await fails(`delete from agent_sign_in_codes where id = $1`, [c], /permission denied/);
    await fails(`update agent_connections set client_id = 'other' where id = $1`, [mine], /permission denied/);

    // Once the person's agents are ended, a code from before is neither used nor stored, and the count never goes back.
    const early = await code();
    const COUNT = `update agent_sign_in_people set ends = ends + $1 where actor_id = 'owner'`;
    await fails(COUNT, [2], /goes up by one/);
    await db.query(COUNT, [1]);
    await fails(COUNT, [-1], /goes up by one/);
    await fails(USE, [early, await connection()], /ended after this sign-in code was allowed/);
    await fails(CODE, [A, pA, TO, S256, "{graph.read}", fresh(), "1 minute"], /ended after this sign-in code was allowed/);
    await fails(`update agent_sign_in_people set actor_id = 'x'`, [], /permission denied/);
    await fails(`delete from agent_sign_in_people`, [], /permission denied/);

    // A refresh token belongs to a live connection that signed in, does not outlive it, and is used once.
    const TOKEN = `insert into agent_refresh_tokens (org_id, project_id, connection_id, token_hash, expires_at, audience)
      values ($1, $2, $3, $4, now() + $5::interval, 'https://site.example') returning id::text as id`;
    await fails(TOKEN, [A, pA, minted, fresh(), "10 seconds"], /live connection that signed in/);
    await fails(TOKEN, [A, pA, mine, fresh(), "2 days"], /does not outlive it/);
    await fails(TOKEN, [A, pA2, mine, fresh(), "1 hour"], /live connection|agent_refresh_tokens_connection/);
    await fails(TOKEN, [B, pB, mine, fresh(), "1 hour"], /row-level security/);
    const t = (await one<{ id: string }>(TOKEN, [A, pA, mine, fresh(), "1 hour"])).id;
    await fails(`update agent_refresh_tokens set expires_at = now() where id = $1`, [t], /permission denied/);
    await fails(`delete from agent_refresh_tokens where id = $1`, [t], /permission denied/);
    await db.query(`update agent_refresh_tokens set used_at = now() where id = $1`, [t]);
    await fails(`update agent_refresh_tokens set used_at = now() where id = $1`, [t], /already used/);
    const late = (await one<{ id: string }>(TOKEN, [A, pA, mine, fresh(), "1 hour"])).id;
    await db.query(`update agent_connections set revoked_at = now() where id = $1`, [mine]);
    await fails(`update agent_refresh_tokens set used_at = now() where id = $1`, [late], /live connection/);
    await fails(TOKEN, [A, pA, mine, fresh(), "1 hour"], /live connection/);
  } finally {
    await db.exec(`reset role; select set_config('enid.org_id', '', false);`);
  }
  // Not even the tables' owner deletes one, or uses it again.
  await fails(`update agent_refresh_tokens set used_at = null where used_at is not null`, [], /already used/);
  await fails(`delete from agent_refresh_tokens`, [], /append-only|not allowed|immutable|cannot|forbid/i);
  await fails(`delete from agent_sign_in_codes`, [], /append-only|not allowed|immutable|cannot|forbid/i);
  await fails(`delete from agent_sign_in_people`, [], /append-only|not allowed|immutable|cannot|forbid/i);
  await fails(`update agent_sign_in_people set ends = 0`, [], /goes up by one/);
});

if (db.engine === "postgres") {
  const storage = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 6 });
  const storeA = postgresAdapter(storage, A);
  const storeB = postgresAdapter(storage, B);
  const code = (over: Partial<NewSignInCode> = {}): NewSignInCode => ({
    projectId: pA,
    person: { type: "user", id: "owner" },
    clientId: "https://agent.example/client.json",
    name: "An agent",
    redirectUri: "https://agent.example/callback",
    codeChallenge: "c".repeat(43),
    scopes: ["graph.read", "pages.write"],
    audience: "https://site.example",
    hash: fresh(),
    ttlSeconds: 60,
    ends: 1, // the owner's agents were ended once, above
    ...over,
  });
  const pair = (over: { access?: string; refresh?: string; refreshTtl?: number } = {}) => ({
    audience: "https://site.example",
    access: { hash: over.access ?? fresh(), ttlSeconds: 3600 },
    refresh: { hash: over.refresh ?? fresh(), ttlSeconds: over.refreshTtl ?? 86_400 },
  });
  const allowed = async (c = code()) => {
    assert.equal(await storeA.createSignInCode(c), true);
    const found = await storeA.findSignInCode(pA, c.hash);
    assert.ok(found);
    return found;
  };
  const signIn = async (tokens = pair(), life = 86_400 * 90): Promise<AgentConnection> => {
    const made = await storeA.redeemSignInCode(pA, (await allowed()).id, { ...tokens, connectionTtlSeconds: life });
    assert.ok(made);
    return made;
  };

  await test("a code becomes one connection, with exactly what the person allowed, and its first tokens", async () => {
    const c = code();
    const found = await allowed(c);
    assert.deepEqual([found.usedAt, found.connection, found.scopes], [null, null, c.scopes]);
    const tokens = pair();
    const made = await storeA.redeemSignInCode(pA, found.id, { ...tokens, connectionTtlSeconds: 86_400 });
    assert.ok(made);
    assert.deepEqual([made.clientId, made.name, made.person.id, made.scopes], [c.clientId, c.name, "owner", c.scopes]);
    const access = await storeA.findTokenByHash(tokens.access.hash);
    assert.deepEqual([access?.connection, access?.scopes, access?.audience], [made.id, c.scopes, "https://site.example"]);
    assert.equal((await storeA.findRefreshToken(pA, tokens.refresh.hash))?.connection, made.id);
    const used = await storeA.findSignInCode(pA, c.hash);
    assert.ok(used?.usedAt);
    assert.equal(used.connection, made.id);
    assert.equal(await storeA.redeemSignInCode(pA, found.id, { ...pair(), connectionTtlSeconds: 86_400 }), null, "once");
    assert.ok((await storeA.listConnections(pA, "owner")).some((x) => x.id === made.id && x.clientId === c.clientId));
    assert.deepEqual([await storeA.listConnections(pA, "nobody"), await storeA.listConnections(pA2, null)], [[], []]);
    assert.deepEqual(await storeA.listTokens(pA, "owner"), [], "an agent that signed in renews its tokens itself: they are not listed");
  });

  await test("of exchanges and of refreshes at the same moment, one wins", async () => {
    const { id } = await allowed();
    const before = (await storeA.listConnections(pA, null)).length;
    const exchanges = await Promise.all([1, 2, 3, 4].map(() => storeA.redeemSignInCode(pA, id, { ...pair(), connectionTtlSeconds: 3600 })));
    assert.equal(exchanges.filter(Boolean).length, 1);
    assert.equal((await storeA.listConnections(pA, null)).length, before + 1, "the others left no connection behind");
    const refresh = fresh();
    await signIn(pair({ refresh }));
    const token = await storeA.findRefreshToken(pA, refresh);
    assert.ok(token);
    const refreshes = await Promise.all([1, 2, 3, 4].map(() => storeA.rotateRefreshToken(pA, token.id, pair())));
    assert.equal(refreshes.filter(Boolean).length, 1);
    assert.ok((await storeA.findRefreshToken(pA, refresh))?.usedAt);
  });

  await test("a refresh token never outlives its connection, and an ended connection issues nothing", async () => {
    const refresh = fresh();
    const c = await signIn(pair({ refresh, refreshTtl: 86_400 * 30 }), 3600);
    const t = await storeA.findRefreshToken(pA, refresh);
    assert.ok(t);
    assert.ok(Date.parse(t.expiresAt) <= Date.parse(c.expiresAt));
    assert.equal(await storeA.revokeConnection(pA, c.id), true);
    assert.equal(await storeA.rotateRefreshToken(pA, t.id, pair()), null);
    assert.equal((await storeA.findRefreshToken(pA, refresh))?.usedAt, null);
  });

  await test("another organization, or another site of the same one, finds and uses none of it", async () => {
    const c = code();
    const found = await allowed(c);
    const refresh = fresh();
    await signIn(pair({ refresh }));
    const token = await storeA.findRefreshToken(pA, refresh);
    assert.ok(token);
    for (const [store, project] of [
      [storeB, pB],
      [storeB, pA],
      [storeA, pA2],
    ] as const) {
      assert.equal(await store.findSignInCode(project, c.hash), null);
      assert.equal(await store.redeemSignInCode(project, found.id, { ...pair(), connectionTtlSeconds: 60 }), null);
      assert.equal(await store.findRefreshToken(project, refresh), null);
      assert.equal(await store.rotateRefreshToken(project, token.id, pair()), null);
    }
    assert.ok(await storeA.redeemSignInCode(pA, found.id, { ...pair(), connectionTtlSeconds: 60 }), "its own still can");
  });

  /* ---------- a person's agents ended at once, beside an approval or an exchange ---------- */

  const by = (id: string, over: Partial<NewSignInCode> = {}) => code({ person: { type: "user", id }, ends: 0, ...over });
  const redeem = (id: string) => storeA.redeemSignInCode(pA, id, { ...pair(), connectionTtlSeconds: 3600 });
  const live = async (person: string) => (await storeA.listConnections(pA, person)).map((c) => c.id);
  /** Runs `held` with something in the database held, so that what it starts stops where the test needs it. */
  const holding = async (sql: string, params: unknown[], held: () => Promise<void>) => {
    const holder = new pg.Client(db.adminConfig);
    await holder.connect();
    try {
      await holder.query("begin");
      await holder.query(sql, params);
      await held();
      await holder.query("commit");
    } finally {
      await holder.end();
    }
  };
  /** Until this many of the site's transactions wait for a lock. */
  const waiting = async (n: number) => {
    for (let i = 0; i < 500; i++) {
      const { rows } = await db.query(
        `select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database() and state = 'active'`,
      );
      if (rows.length === n) return;
      await new Promise((done) => setTimeout(done, 10));
    }
    assert.fail(`expected ${n} transactions to wait for a lock`);
  };

  await test("ending a person's agents ends their connections and unused codes, and nobody else's", async () => {
    const unused = by("ann");
    const mine = await allowed(unused);
    const connected = await redeem((await allowed(by("ann"))).id);
    const theirs = await allowed(by("ben"));
    const other = await redeem((await allowed(by("ben"))).id);
    const elsewhere = by("ann", { projectId: pA2 });
    assert.equal(await storeA.createSignInCode(elsewhere), true);
    assert.deepEqual(await storeA.endAgentsOf(pA, "ann"), [connected?.id]);
    assert.deepEqual([await live("ann"), await live("ben")], [[], [other?.id]]);
    assert.equal(await redeem(mine.id), null);
    assert.equal((await storeA.findSignInCode(pA, unused.hash))?.usedAt, null);
    assert.ok(await redeem(theirs.id), "another person's code still works");
    const there = await storeA.findSignInCode(pA2, elsewhere.hash);
    assert.ok(
      await storeA.redeemSignInCode(pA2, there?.id as string, { ...pair(), connectionTtlSeconds: 60 }),
      "and theirs on another site",
    );
    assert.deepEqual(
      [await storeA.signInEnds(pA, "ann"), await storeA.signInEnds(pA, "ben"), await storeB.signInEnds(pA, "ann")],
      [1, 0, 0],
    );
    assert.ok(await redeem((await allowed(by("ann", { ends: 1 }))).id), "what they allow afterwards works");
    assert.deepEqual(await storeA.endAgentsOf(pA, "nobody"), []);
  });

  await test("an exchange under way finishes first, and the ending that waited for it ends what it made", async () => {
    const { id } = await allowed(by("cat"));
    const tokens = pair();
    let exchange: Promise<AgentConnection | null> | undefined;
    let ending: Promise<string[]> | undefined;
    // The exchange has made its connection and stops at its first token.
    await holding(`lock table agent_refresh_tokens in exclusive mode`, [], async () => {
      exchange = storeA.redeemSignInCode(pA, id, { ...tokens, connectionTtlSeconds: 3600 });
      await waiting(1);
      ending = storeA.endAgentsOf(pA, "cat");
      await waiting(2);
    });
    const made = await exchange;
    assert.ok(made);
    assert.deepEqual(await ending, [made.id]);
    assert.ok((await storeA.getConnection(pA, made.id))?.revokedAt);
    const refresh = await storeA.findRefreshToken(pA, tokens.refresh.hash);
    assert.equal(await storeA.rotateRefreshToken(pA, refresh?.id as string, pair()), null);
  });

  await test("an ending that began first refuses the exchange that waited for it", async () => {
    const connected = await redeem((await allowed(by("dan"))).id);
    const { id } = await allowed(by("dan"));
    let exchange: Promise<AgentConnection | null> | undefined;
    let ending: Promise<string[]> | undefined;
    // The ending has raised the count and stops at the connection it is about to end.
    await holding(`select 1 from agent_connections where id = $1 for update`, [connected?.id], async () => {
      ending = storeA.endAgentsOf(pA, "dan");
      await waiting(1);
      exchange = redeem(id);
      await waiting(2);
    });
    assert.deepEqual(await ending, [connected?.id]);
    assert.equal(await exchange, null);
    assert.deepEqual(await live("dan"), []);
  });

  await test("an approval whose person was signed out everywhere before it was stored is not stored", async () => {
    const connected = await redeem((await allowed(by("eve"))).id);
    const ends = await storeA.signInEnds(pA, "eve");
    const c = by("eve", { ends });
    let stored: Promise<boolean> | undefined;
    let ending: Promise<string[]> | undefined;
    await holding(`select 1 from agent_connections where id = $1 for update`, [connected?.id], async () => {
      ending = storeA.endAgentsOf(pA, "eve");
      await waiting(1);
      stored = storeA.createSignInCode(c);
      await waiting(2);
    });
    await ending;
    assert.equal(await stored, false);
    assert.equal(await storeA.findSignInCode(pA, c.hash), null);
    assert.equal(await storeA.createSignInCode(by("eve", { ends })), false, "nor later");
  });

  await test("an agent added with a token is refused, or ended, by an ending at the same moment", async () => {
    const add = (who: string, ends: number) =>
      storeA.createConnection({
        projectId: pA,
        person: { type: "user", id: who },
        name: "Added",
        scopes: ["graph.read"],
        ttlSeconds: 600,
        ends,
      });
    const first = await add("fay", 0);
    assert.ok(first);
    let adding: Promise<AgentConnection | null> | undefined;
    let ending: Promise<string[]> | undefined;
    // The ending has raised the count and stops at the connection it is about to end.
    await holding(`select 1 from agent_connections where id = $1 for update`, [first.id], async () => {
      ending = storeA.endAgentsOf(pA, "fay");
      await waiting(1);
      adding = add("fay", 0);
      await waiting(2);
    });
    assert.deepEqual(await ending, [first.id]);
    assert.equal(await adding, null);
    assert.deepEqual(await live("fay"), []);
    assert.ok(await add("fay", 1), "what they add afterwards works");
    for (let i = 0; i < 20; i++) {
      await Promise.all([add(`adds-${i}`, 0), storeA.endAgentsOf(pA, `adds-${i}`)]);
      assert.deepEqual(await live(`adds-${i}`), []);
    }
  });

  await test("in any order at the same moment, a person's first time included, no agent is left", async () => {
    const outcomes = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const who = `person-${i}`;
      const c = by(who);
      const [stored] = await Promise.all([storeA.createSignInCode(c), storeA.endAgentsOf(pA, who)]);
      const found = await storeA.findSignInCode(pA, c.hash);
      assert.equal(found !== null, stored);
      if (found) assert.equal(await redeem(found.id), null);
      const again = await allowed(by(who, { ends: 1 }));
      const [made] = await Promise.all([redeem(again.id), storeA.endAgentsOf(pA, who)]);
      outcomes.add(made ? "exchanged, then ended" : "ended first");
      assert.deepEqual(await live(who), []);
    }
    console.log(`    (seen: ${[...outcomes].join("; ")})`);
  });
  await storage.close();
}

await db.close();
console.log(`\n${passed} tests passed`);
