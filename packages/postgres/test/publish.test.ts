/**
 * Publishing against PostgreSQL (SPEC §5.4; threat T-04): one transaction, so a process killed at
 * any point leaves a change live and published, or approved and retryable; previews are never
 * publishes; and 0028's record of what was live, on a new database and on one that is upgraded.
 * Needs real PostgreSQL: ENID_TEST_DB=postgres tsx test/publish.test.ts (pnpm test:pg).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { Operation } from "@enidjs/core";
import { connectAsApp, loadMigrations, migrate, postgresAdapter, type Storage } from "../src/index";
import { openTestDb } from "./harness.mjs";
import { owner, publisher, versions } from "./publisher";

const db = await openTestDb();
if (db.engine !== "postgres") throw new Error("publish.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
console.log(`# engine: ${db.label}`);

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const rows = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as R[];
const first = async <R>(sql: string, params: unknown[] = []) => {
  const [row] = await rows<R>(sql, params);
  assert.ok(row, `no row from: ${sql}`);
  return row;
};
const session = {
  exec: (sql: string) => db.exec(sql),
  query: async <R>(sql: string, p: readonly unknown[] = []) => (await db.query(sql, [...p])).rows as R[],
};
const id = async (sql: string, params: unknown[] = []) => (await first<{ id: string }>(sql, params)).id;

/* ---------- 0028 on a database that has already published ---------- */
const shipped = loadMigrations();
await migrate(session, shipped.slice(0, 27));
{
  const org = await id(`insert into orgs (name) values ('Old') returning id`);
  const project = await id(`insert into projects (org_id, slug, name) values ($1, 'old', 'Old') returning id`, [org]);
  const version = (parent: string | null, cs: string | null) =>
    id(`insert into versions (org_id, project_id, parent_id, change_set_id, manifest) values ($1, $2, $3, $4, '{}') returning id`, [
      org,
      project,
      parent,
      cs,
    ]);
  const v0 = await version(null, null);
  const changeSet = (status: string) =>
    id(
      `insert into change_sets (org_id, project_id, base_version_id, actor_type, actor_id, intent, ops, status, rung, risk_class, destructive, touched)
       values ($1, $2, $3, 'user', 'u', 'x', '[]', $4, 0, 'content', false, '{}') returning id`,
      [org, project, v0, status],
    );
  const env = await id(
    `insert into environments (org_id, project_id, name, published_version_id) values ($1, $2, 'production', $3) returning id`,
    [org, project, v0],
  );
  const commit = async (from: string, status: string) => {
    const cs = await changeSet(status);
    const v = await version(from, cs);
    await db.query(`update change_sets set result_version_id = $1 where id = $2`, [v, cs]);
    return { cs, v };
  };
  const point = (v: string) => db.query(`update environments set published_version_id = $1 where id = $2`, [v, env]);
  const v1 = (await commit(v0, "published")).v;
  await point(v1);
  const v2 = (await commit(v1, "published")).v;
  await point(v2);
  const preview = (await commit(v2, "awaiting_approval")).v;
  // Marked published and committed; its process stopped before the pointer moved.
  const stuck = await commit(v2, "published");
  // Published, then rolled back: only the audit log still names it.
  const undone = (await commit(v2, "rolled_back")).v;
  await point(undone);
  await point(v2);
  const login = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 2 });
  const store = postgresAdapter(login, org);
  await store.appendAudit({
    at: new Date().toISOString(),
    projectId: project,
    actor: { type: "user", id: "u" },
    action: "change.publish",
    decision: "allow",
    reason: "granted",
    versionId: undone,
  });

  // Tried as a migration role that row-level security holds, and as a superuser; each undone after.
  const file = shipped[27];
  assert.ok(file);
  const attempt = async (asOwner: boolean) => {
    await db.exec("begin");
    try {
      if (asOwner) {
        await db.exec(`create role enid_test_migrator nologin; grant all on schema public, enid to enid_test_migrator`);
        for (const { t } of await rows<{ t: string }>(`select quote_ident(tablename) as t from pg_tables where schemaname = 'public'`))
          await db.exec(`alter table public.${t} owner to enid_test_migrator`);
        await db.exec(`set local role enid_test_migrator`);
      }
      await db.exec(file.sql);
      await db.exec(`reset role`);
      const unforced = await rows<{ t: string }>(
        `select relname as t from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relforcerowsecurity`,
      );
      const recorded = await rows<{ v: string }>(`select version_id::text as v from published_versions where project_id = $1`, [project]);
      return { unforced, recorded: recorded.map((r) => r.v).sort() };
    } finally {
      await db.exec("rollback");
    }
  };
  for (const asOwner of [true, false])
    assert.deepEqual(await attempt(asOwner), { unforced: [], recorded: [v0, v1, v2, undone].sort() }, `asOwner: ${asOwner}`);

  const before = await rows(`select id, status, result_version_id from change_sets order by id`);
  assert.deepEqual((await migrate(session, shipped)).applied, [file.file]);
  assert.deepEqual(await rows(`select id, status, result_version_id from change_sets order by id`), before);
  for (const v of [v0, v1, v2, undone]) assert.equal(await store.wasPublished(project, v), true);
  for (const v of [preview, stuck.v]) assert.equal(await store.wasPublished(project, v), false);
  await assert.rejects(publisher(store).publish(project, stuck.cs, "production"), /was never live.*Propose the same operations again/);
  await login.close();
  ok("0028 records what an existing database can show was live, for either kind of migration role, and changes no change set");
}

/* ---------- a site on the current schema ---------- */
const A = await id(`insert into orgs (name) values ('A') returning id`);
const B = await id(`insert into orgs (name) values ('B') returning id`);
const P = await id(`insert into projects (org_id, slug, name) values ($1, 'site', 'Site') returning id`, [A]);
const config = await db.createLogin("in role enid_app");
const storage = await connectAsApp({ ...config, max: 6 });
const store = postgresAdapter(storage, A);
const svc = publisher(store);
const v0 = await store.bootstrap(P);
const propose = async (ops: Operation[]) => {
  const r = await svc.propose({ projectId: P, intent: "test", ops }, owner);
  assert.equal(r.status, "approved", JSON.stringify(r));
  return r.id;
};
const setTitle = (value: string): Operation => ({ op: "setField", nodeId: "home", path: ["title"], value });
const ship = async (ops: Operation[]) => {
  const r = await svc.publish(P, await propose(ops), "production");
  assert.ok(r.status === "published", JSON.stringify(r));
  return r.version;
};
const live = async () => {
  const v = await store.getPublishedVersion(P, "production");
  assert.ok(v);
  return { version: v, title: ((await store.readNode(P, v, "home"))?.data as { title?: string } | undefined)?.title };
};
const box = (name: string) => ({ id: name, component: "box@1", props: { label: name } });
const v1 = await ship([
  { op: "createNode", nodeId: "home", type: "page", data: { title: "Home", slots: { main: [box("hero"), box("section"), box("cta")] } } },
]);
const versionCount = async () => (await first<{ n: number }>(`select count(*)::int as n from versions where project_id = $1`, [P])).n;
const allowed = async (cs: string) =>
  rows<{ v: string }>(
    `select version_id::text as v from audit_log where change_set_id = $1 and action = 'change.publish' and decision = 'allow'`,
    [cs],
  );
/** Live and published, or neither and approved: every trace of the change agrees. */
async function settled(cs: string, title: string, where: string): Promise<boolean> {
  const now = await live();
  const r = await store.getChangeSet(P, cs);
  const audited = await allowed(cs);
  if (now.title === title) {
    assert.deepEqual([r?.status, r?.resultVersion, audited], ["published", now.version, [{ v: now.version }]], where);
    assert.equal(await store.wasPublished(P, now.version), true, where);
    return true;
  }
  assert.deepEqual([r?.status, r?.resultVersion ?? null, audited], ["approved", null, []], `${where}: not live, so it must be retryable`);
  return false;
}

try {
  /* ---------- the process stopped at every step ---------- */
  {
    /**
     * Storage as one process sees it. Before its nth step PostgreSQL ends the session it is using,
     * as it does when a process dies, and nothing it does after that gets through. A step is a
     * statement, a commit, or hearing that the commit was made.
     */
    const stoppingAt = (n: number): { storage: Storage; stopped: () => boolean } => {
      let steps = 0;
      let stopped = false;
      const gone = () => new Error("the process stopped");
      return {
        stopped: () => stopped,
        storage: {
          close: async () => undefined,
          async withTenant(orgId, fn) {
            if (stopped) throw gone();
            const result = await storage.withTenant(orgId, async (tx) => {
              const step = async () => {
                if (stopped) throw gone();
                if (++steps !== n) return;
                stopped = true;
                const pid = (await tx.query<{ pid: number }>(`select pg_backend_pid() as pid`)).rows[0]?.pid;
                await db.query(`select pg_terminate_backend($1)`, [pid]);
                throw gone();
              };
              const r = await fn({
                orgId: tx.orgId,
                query: async (sql, params) => {
                  await step();
                  return tx.query(sql, params);
                },
              });
              await step(); // the commit
              return r;
            });
            if (++steps === n) {
              stopped = true;
              throw gone();
            }
            return result;
          },
        },
      };
    };
    let steps = 0;
    let retried = 0;
    let kept = 0;
    for (let n = 1, finished = false; !finished; n++) {
      const title = `Step ${n}`;
      const cs = await propose([setTitle(title)]);
      const before = await versionCount();
      const dying = stoppingAt(n);
      await publisher(postgresAdapter(dying.storage, A))
        .publish(P, cs, "production")
        .catch((e: unknown) => e);
      finished = !dying.stopped();
      if (await settled(cs, title, `stopped before step ${n}`)) {
        assert.equal(await versionCount(), before + 1);
        kept++;
      } else {
        assert.equal(finished, false);
        assert.equal(await versionCount(), before, "no version is left behind");
        assert.equal((await svc.publish(P, cs, "production")).status, "published", `retried after step ${n}`);
        assert.equal(await settled(cs, title, `retried after step ${n}`), true);
        retried++;
      }
      steps = n;
    }
    assert.ok(retried > 15 && kept >= 2, `${steps} steps: ${retried} retried, ${kept} live`);
    ok(`a publish stopped before any of its ${steps - 1} steps is live and published, or approved and publishes when retried`);
  }

  /* ---------- a real process, killed ---------- */
  for (const stopAt of ["before_commit", "after_commit"] as const) {
    const title = `Killed ${stopAt}`;
    const cs = await propose([setTitle(title)]);
    const child = spawn(process.execPath, ["--import", "tsx", new URL("./publish-runner.child.ts", import.meta.url).pathname], {
      env: { ...process.env, ENID_CHILD: JSON.stringify({ config, org: A, project: P, changeSet: cs, stopAt }) },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, signal) => resolve(signal)));
    await new Promise<void>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (b: Buffer) => {
        out += b.toString();
        if (out.includes("STOPPING")) resolve();
        if (out.includes("FINISHED")) reject(new Error("the publish finished instead of stopping"));
      });
      child.on("exit", () => reject(new Error(`the process exited early: ${out}`)));
    });
    child.kill("SIGKILL");
    assert.equal(await exited, "SIGKILL");
    if (stopAt === "before_commit") {
      assert.equal(await settled(cs, title, stopAt), false);
      // It waits for the row the dead process held, which PostgreSQL lets go of when it notices.
      assert.equal((await svc.publish(P, cs, "production")).status, "published");
    }
    assert.equal(await settled(cs, title, stopAt), true);
    if (stopAt === "after_commit") await assert.rejects(svc.publish(P, cs, "production"), /is published; only an approved change set/);
  }
  ok("a process killed with SIGKILL just before its commit leaves the change retryable; just after, live and published");

  /* ---------- previews ---------- */
  {
    const draft = await propose([setTitle("Draft")]);
    const { version: preview } = await svc.preview(P, draft, owner);
    const mine = await propose([setTitle("Mine")]);
    await ship([{ op: "setProp", nodeId: "home", instanceId: "cta", prop: "label", value: "Go" }]);
    assert.equal((await svc.publish(P, mine, "production")).status, "published", "a preview conflicts with nothing");
    const published = (await live()).version;
    // A preview of the change set that commits only after it was published.
    const late = await store.commit(P, published, mine, [setTitle("Mine")]);
    const cs = await first<{ v: string; inverse_ops: Operation[] }>(
      `select result_version_id::text as v, inverse_ops from change_sets where id = $1`,
      [mine],
    );
    assert.equal(cs.v, published);
    assert.deepEqual(cs.inverse_ops, [setTitle("Killed after_commit")], "and so does what undoes it");
    await ship([setTitle("Later")]);
    assert.equal((await versions(store).rollback(P, "production", published, owner)).to, published);
    for (const v of [preview, late]) await assert.rejects(versions(store).rollback(P, "production", v, owner), /was never published/);
    ok("a preview changes nothing on its change set, conflicts with nothing, and is no rollback target; what was published stays one");
  }

  /* ---------- overlapping changes ---------- */
  {
    const add = (name: string, index: number): Operation => ({
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index,
      instance: box(name),
    });
    const between = await propose([add("between", 2)]);
    const removal = await propose([{ op: "removeInstance", nodeId: "home", instanceId: "section" }]);
    const inside = await propose([
      { op: "addInstance", nodeId: "home", parentId: "section", slot: "content", index: 0, instance: box("newer") },
    ]);
    await ship([{ op: "removeInstance", nodeId: "home", instanceId: "hero" }]);
    assert.equal((await svc.publish(P, between, "production")).status, "published");
    assert.equal((await svc.publish(P, inside, "production")).status, "published");
    const refused = await svc.publish(P, removal, "production");
    assert.ok(refused.status === "conflict" && refused.with.includes(inside), JSON.stringify(refused));
    const home = (await store.readNode(P, (await live()).version, "home"))?.data as unknown as { slots: { main: { id: string }[] } };
    assert.deepEqual(
      home.slots.main.map((i) => i.id),
      ["section", "between", "cta"],
    );
    assert.deepEqual((await store.getChangeSet(P, between))?.ops, [add("between", 1)], "stored as it was published");
    ok("an addition lands beside its neighbour, and a removal never takes newer work with it");
  }

  /* ---------- the record itself ---------- */
  {
    const recorded = async (v: string) =>
      (await rows<{ env: string }>(`select env from published_versions where version_id = $1 order by env`, [v])).map((r) => r.env);
    assert.deepEqual(await recorded(v0), ["production", "staging"], "bootstrap is recorded");
    assert.deepEqual(await recorded(v1), ["production"]);
    await versions(store).rollback(P, "production", v1, owner);
    assert.deepEqual(await recorded(v1), ["production", "production"], "and so is a rollback");
    for (const sql of [
      `insert into published_versions (org_id, project_id, env, version_id) values ('${A}', '${P}', 'production', '${v1}')`,
      `update published_versions set env = 'staging'`,
      `delete from published_versions`,
    ])
      await assert.rejects(
        storage.withTenant(A, (tx) => tx.query(sql)),
        /permission denied/,
        sql,
      );
    await assert.rejects(db.query(`update published_versions set env = 'staging'`), /append-only/i);
    const seen = async (org: string) =>
      (await storage.withTenant(org, (tx) => tx.query<{ n: number }>(`select count(*)::int as n from published_versions`))).rows[0]?.n;
    assert.ok(((await seen(A)) ?? 0) > 10);
    assert.equal(await seen(B), 0);
    assert.equal(await postgresAdapter(storage, B).wasPublished(P, v1), false);
    ok("only the database writes the record of what was live, it is append-only, and it stays in its organization");
  }

  /* ---------- what publishChange refuses ---------- */
  {
    const cs = await propose([setTitle("Frozen")]);
    const before = await versionCount();
    const record = await store.getChangeSet(P, cs);
    assert.ok(record);
    const change = {
      projectId: P,
      changeSetId: cs,
      env: "production",
      base: (await live()).version,
      ops: record.ops,
      classification: record.classification,
      checks: { findings: {} },
      audit: {
        at: new Date().toISOString(),
        projectId: P,
        actor: owner,
        action: "change.publish",
        decision: "allow" as const,
        reason: "granted",
        changeSetId: cs,
      },
    };
    await store.setFrozen(P, true);
    assert.deepEqual(await store.publishChange(change), { status: "moved" });
    await store.setFrozen(P, false);
    assert.deepEqual(await store.publishChange({ ...change, base: v0 }), { status: "moved" });
    assert.deepEqual(await postgresAdapter(storage, B).publishChange(change), { status: "not_approved" });
    assert.equal(await versionCount(), before, "a refusal leaves no version");
    assert.equal((await store.getChangeSet(P, cs))?.status, "approved");
    ok("a frozen project, a moved pointer, and another organization write nothing");
  }
} finally {
  await storage.close();
  await db.close();
}
console.log(`\n${passed} checks passed`);
