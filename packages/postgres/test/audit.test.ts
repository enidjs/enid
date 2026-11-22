/**
 * Audit writer and `audit verify` (BUILD_PLAN M0-9, T-19, A0.5), and migration 0002.
 * Run: tsx test/audit.test.ts                        embedded engine (PGlite)
 *      ENID_TEST_DB=postgres tsx test/audit.test.ts  real PostgreSQL: adds withTenant, concurrency, forks, and the command
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  appendAudit,
  AUDIT_COLUMNS,
  auditHash,
  auditHashV1,
  AuditEventError,
  connectAsApp,
  loadMigrations,
  migrate,
  verifyAudit,
  type AuditAnchor,
  type AuditReport,
  type AuditRow,
  type AuditTx,
  type Row,
} from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
console.log(`# engine: ${db.label}`);

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const rowsOf = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as R[];
const first = async <R>(sql: string, params: unknown[] = []) => {
  const [row] = await rowsOf<R>(sql, params);
  assert.ok(row, `no row from: ${sql}`);
  return row;
};
const session = {
  exec: (sql: string) => db.exec(sql),
  query: async <R>(sql: string, p: readonly unknown[] = []) => rowsOf<R>(sql, [...p]),
};

/** The admin session sees every organization (superusers bypass row-level security). */
const admin: AuditTx = {
  query: async <R extends Row = Row>(sql: string, params: readonly unknown[] = []) => ({ rows: await rowsOf<R>(sql, [...params]) }),
};
/** As enid_app for one tenant, on the same session, the way withTenant scopes a transaction. */
async function asTenant<T>(orgId: string, fn: (tx: AuditTx & { orgId: string }) => Promise<T>): Promise<T> {
  await db.exec(`set role enid_app; select set_config('enid.org_id', '${orgId}', false);`);
  try {
    return await fn({ orgId, query: admin.query });
  } finally {
    await db.exec(`reset role; select set_config('enid.org_id', '', false);`);
  }
}
const flagged = (r: AuditReport, position: string, pattern: RegExp) =>
  assert.ok(
    r.problems.some((p) => p.position === position && pattern.test(p.problem)),
    `expected position ${position} to be flagged with ${pattern}: ${JSON.stringify(r.problems)}`,
  );

/* ---------- upgrade: a database written by 0001 moves to 0002 ---------- */
const [core, chainFix] = loadMigrations();
assert.ok(core && chainFix && chainFix.file === "0002_audit_chain.sql");
await migrate(session, [core]);

const A = (await first<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const B = (await first<{ id: string }>(`insert into orgs (name) values ('Org B') returning id`)).id;
const project: Record<string, string> = {
  [A]: (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-a', 'A') returning id`, [A])).id,
  [B]: (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site-b', 'B') returning id`, [B])).id,
};
// Entries written by the 0001 trigger, before chain positions existed.
for (const [org, action] of [
  [A, "legacy.one"],
  [B, "legacy.one"],
  [A, "legacy.two"],
]) {
  await asTenant(org as string, (tx) =>
    tx.query(
      `insert into audit_log (org_id, project_id, actor_type, actor_id, action, decision) values ($1, $2, 'system', 'legacy', $3, 'allow')`,
      [org, project[org as string], action],
    ),
  );
}
assert.deepEqual((await migrate(session, [core, chainFix])).applied, ["0002_audit_chain.sql"]);
assert.deepEqual(await rowsOf(`select org_id::text as org, chain_pos::int as pos, hash_version::int as v from audit_log order by seq`), [
  { org: A, pos: 1, v: 1 },
  { org: B, pos: 1, v: 1 },
  { org: A, pos: 2, v: 1 },
]);
assert.equal((await verifyAudit(admin)).ok, true);
ok("0002 numbers existing entries per organization, keeps them at hash version 1, and they still verify");

/* ---------- writing ---------- */
const event = (org: string, action: string, extra: Record<string, unknown> = {}) => ({
  at: "1999-01-01T00:00:00Z", // ignored: the database clock is authoritative
  projectId: project[org],
  actor: { type: "agent", id: "core.seo" },
  action,
  decision: "allow",
  ...extra,
});
const writes: [string, string, Record<string, unknown>][] = [
  [A, "change.propose", { target: "page:home|" }],
  [B, "change.publish", { decision: "require_approval", inputHash: "a".repeat(64) }],
  [A, "change.validate", { reason: "Zoë ✓ 東京 🚀", costUsd: 0.1 }],
  [A, "change.publish", { decision: "deny", reason: "outside working hours" }],
];
const written: { org: string; seq: string; position: string; hash: string }[] = [];
for (const [org, action, extra] of writes) {
  written.push({ org, ...(await asTenant(org, (tx) => appendAudit(tx, event(org, action, extra)))) });
}
const [a3, , a4, a5] = written;
assert.ok(a3 && a4 && a5);
assert.deepEqual(
  written.map((w) => w.position),
  ["3", "2", "4", "5"],
);
const clean = await verifyAudit(admin);
assert.deepEqual(clean.problems, []);
assert.deepEqual(clean.chains[A], { entries: 5, headPosition: "5", headSeq: a5.seq, headHash: a5.hash });
assert.equal(clean.chains[B]?.entries, 2);
assert.equal((await first<{ y: number }>(`select extract(year from at)::int as y from audit_log where seq = ${a3.seq}`)).y > 2000, true);
ok("new entries continue each chain at hash version 2, with the database's time; verify recomputes both versions");

/* ---------- the writer refuses bad events and writes nothing ---------- */
const refuses = async (input: unknown, pattern: RegExp) =>
  assert.rejects(
    asTenant(A, (tx) => appendAudit(tx, input)),
    (e: Error) => e instanceof AuditEventError && pattern.test(e.message),
  );
await refuses(event(A, "x", { orgId: B }), /unrecognized key/i);
await refuses(event(A, "x", { decision: "maybe" }), /decision/);
await refuses(event(A, "x", { projectId: "site-a" }), /projectId must be a UUID/);
await refuses(event(A, "x", { inputHash: "the customer's raw message" }), /raw input never goes in the audit log/);
assert.equal((await verifyAudit(admin)).entries, 7);
ok("an unknown key (such as orgId), a bad decision, a non-UUID id, or raw input is refused, and nothing is written");

/* ---------- A0.5: tampering is detected ---------- */
/** Runs `sql` as the table owner with the append-only guard off, verifies, then rolls everything back. */
async function tampered(sql: string, anchors: readonly AuditAnchor[] = []): Promise<AuditReport> {
  await db.exec(`begin; alter table audit_log disable trigger audit_log_immutable;`);
  try {
    await db.exec(sql);
    return await verifyAudit(admin, anchors);
  } finally {
    await db.exec("rollback");
  }
}

for (const change of [
  "reason = 'nothing to see'",
  "action = 'change.rollback'",
  "actor_id = 'someone.else'",
  "actor_type = 'user'",
  "decision = 'deny'",
  "target = 'page:other'",
  "cost_usd = 0.2",
  "project_id = null",
  `input_hash = '${"b".repeat(64)}'`,
  "at = at - interval '1 hour'",
]) {
  flagged(await tampered(`update audit_log set ${change} where seq = ${a4.seq}`), a4.position, /hash does not match its fields/);
}
flagged(await tampered(`update audit_log set reason = 'edited' where org_id = '${A}' and chain_pos = 1`), "1", /hash does not match/);
ok("A0.5 changing any hashed field is detected, including the time, in version 1 and version 2 entries");

// Version 1 joined fields with "|", so text could move between neighbouring fields unnoticed.
const before = await first<AuditRow>(`select ${AUDIT_COLUMNS} from audit_log where seq = ${a3.seq}`);
// "change.propose" + "|" + "page:home|" reads the same as "change.propose|page:home" + "|" + "".
const shifted = { ...before, action: "change.propose|page:home", target: "" };
assert.equal(auditHashV1(before.prev_hash, shifted), auditHashV1(before.prev_hash, before), "version 1 cannot see this shift");
flagged(
  await tampered(`update audit_log set action = 'change.propose|page:home', target = '' where seq = ${a3.seq}`),
  a3.position,
  /hash does not match/,
);
ok("moving text between fields changes the version 2 hash (version 1 could not see it)");

const replaced = await tampered(`update audit_log set hash = '${"0".repeat(64)}' where seq = ${a4.seq}`);
flagged(replaced, a4.position, /hash does not match/);
flagged(replaced, a5.position, /prev_hash does not match the hash of position 4/);
flagged(await tampered(`delete from audit_log where seq = ${a4.seq}`), a5.position, /follows position 3: 1 entry before it were removed/);
flagged(await tampered(`delete from audit_log where org_id = '${A}' and chain_pos = 1`), "2", /follows position 0/);
flagged(await tampered(`update audit_log set chain_pos = 9 where seq = ${a5.seq}`), "9", /follows position 4|hash does not match/);
const forged = await tampered(`alter table audit_log disable trigger audit_chain;
  insert into audit_log (org_id, chain_pos, hash_version, actor_type, actor_id, action, decision, prev_hash, hash)
  values ('${A}', 6, 2, 'user', 'mallory', 'change.publish', 'allow', '${a5.hash}', '${"f".repeat(64)}');`);
flagged(forged, "6", /hash does not match/);
ok("a replaced hash, a deleted or renumbered entry, and a forged entry are detected");

const headA: AuditAnchor = { orgId: A, position: a5.position, hash: a5.hash };
assert.equal((await tampered(`delete from audit_log where seq = ${a5.seq}`)).ok, true, "removing the newest entry leaves a valid chain");
flagged(await tampered(`delete from audit_log where seq = ${a5.seq}`, [headA]), a5.position, /anchored entry is missing/);

// A consistent rewrite: change one entry and recompute every hash after it.
const chainA = await rowsOf<AuditRow>(`select ${AUDIT_COLUMNS} from audit_log where org_id = $1 order by chain_pos`, [A]);
let prev: string | null = null;
const rewrite: string[] = [];
for (const row of chainA) {
  const r = row.seq === a4.seq ? { ...row, reason: "rewritten" } : row;
  const hash = auditHash(prev, r);
  const reason = r.reason === null ? "null" : `'${r.reason.replace(/'/g, "''")}'`;
  rewrite.push(
    `update audit_log set reason = ${reason}, prev_hash = ${prev ? `'${prev}'` : "null"}, hash = '${hash}' where seq = ${r.seq};`,
  );
  prev = hash;
}
assert.equal((await tampered(rewrite.join("\n"))).ok, true, "a full consistent rewrite passes without anchors");
flagged(await tampered(rewrite.join("\n"), [headA]), a5.position, /differs from its anchor/);
ok("truncating or consistently rewriting the newest entries is caught only against an anchor, and is caught");

assert.equal((await verifyAudit(admin)).ok, true);
ok("after the rolled-back tampering the log verifies again");

/* ---------- real PostgreSQL: withTenant, concurrency, forks, and the command ---------- */
if (db.engine === "postgres") {
  const login = await db.createLogin("in role enid_app");
  const storage = await connectAsApp({ ...login, max: 5 });
  try {
    const seen = await storage.withTenant(B, (tx) => verifyAudit(tx));
    assert.deepEqual(Object.keys(seen.chains), [B]);
    ok("inside withTenant, verify sees only that tenant's chain");

    await Promise.all(Array.from({ length: 25 }, (_, i) => storage.withTenant(A, (tx) => appendAudit(tx, event(A, `load.${i}`)))));
    const afterLoad = await storage.withTenant(A, (tx) => verifyAudit(tx));
    assert.equal(afterLoad.ok, true, JSON.stringify(afterLoad.problems));
    assert.equal(afterLoad.chains[A]?.headPosition, "30");
    ok("25 concurrent appends on five connections extend one chain to position 30, with no fork");

    // A transaction that cannot see the newest entry computes a taken position and is refused.
    const stale = new pg.Client(login);
    await stale.connect();
    try {
      await stale.query(`begin isolation level repeatable read`);
      await stale.query(`select set_config('enid.org_id', $1, true)`, [A]);
      await stale.query(`select count(*) from audit_log`); // takes the snapshot
      await storage.withTenant(A, (tx) => appendAudit(tx, event(A, "meanwhile")));
      await assert.rejects(
        stale.query(`insert into audit_log (org_id, actor_type, actor_id, action, decision) values ($1, 'user', 'late', 'x', 'allow')`, [
          A,
        ]),
        /audit_log_chain_unique|could not serialize/,
      );
    } finally {
      await stale.query("rollback").catch(() => undefined);
      await stale.end();
    }
    assert.equal((await storage.withTenant(A, (tx) => verifyAudit(tx))).ok, true);
    ok("an append that cannot see the newest entry is refused instead of forking the chain");
  } finally {
    await storage.close();
  }

  const url =
    login.connectionString ??
    `postgresql://${login.user}@localhost:${login.port}/${login.database}?host=${encodeURIComponent(String(login.host))}`;
  const cli = () =>
    spawnSync("npx", ["tsx", "src/audit-cli.ts", "verify", A, B], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, DATABASE_URL: url },
      encoding: "utf8",
    });
  const good = cli();
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, new RegExp(`ok    ${A}: 31 entries, head position 31`));
  ok("`audit verify` exits 0 on intact chains");

  await db.exec(`alter table audit_log disable trigger audit_log_immutable;
    update audit_log set reason = 'quietly edited' where seq = ${a4.seq};
    alter table audit_log enable trigger audit_log_immutable;`);
  const bad = cli();
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, new RegExp(`FAIL  ${A}`));
  assert.match(bad.stdout, new RegExp(`position 4 \\(seq ${a4.seq}\\): hash does not match its fields`));
  assert.match(bad.stdout, new RegExp(`ok    ${B}`));
  assert.match(bad.stdout, /Treat this as an incident/);
  ok("A0.5 `audit verify` exits 1 and names the altered entry after a manual edit in the database");
}

console.log(`\n${passed} checks passed`);
await db.close();
