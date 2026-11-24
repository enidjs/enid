/**
 * The change-set service (packages/server) over the PostgreSQL adapter: SPEC §5.4 end to end,
 * with real concurrency. Needs real PostgreSQL:
 *   ENID_TEST_DB=postgres tsx test/service.test.ts   (see harness.mjs)
 */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  actorKey,
  createRegistry,
  defineComponent,
  type ActorRef,
  type Capability,
  type Instance,
  type Operation,
  type PolicyContext,
} from "@enidjs/core";
import { changeSetService } from "@enidjs/server";
import { connectAsApp, migrate, postgresAdapter, verifyAudit } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
if (db.engine !== "postgres") throw new Error("service.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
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

const A = (await first<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const P = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site', 'Site') returning id`, [A])).id;
const storage = await connectAsApp({ ...(await db.createLogin("in role enid_app")), max: 6 });
const store = postgresAdapter(storage, A);

const ALL: Capability[] = ["pages.write", "data.write", "publish", "rollback"];
const people = new Map<string, PolicyContext>();
const owner: ActorRef = { type: "user", id: "owner" };
const editor: ActorRef = { type: "user", id: "editor" };
people.set(actorKey(owner), { actor: { ...owner, role: "owner" }, granted: ALL, stepUp: true });
people.set(actorKey(editor), { actor: { ...editor, role: "editor" }, granted: ["pages.write", "data.write", "publish"] });
const svc = changeSetService({
  storage: store,
  changeSets: store,
  control: store,
  policy: { policyContext: async (_p, actor) => people.get(actorKey(actor)) ?? null },
  registry: createRegistry([
    defineComponent({
      id: "core.box",
      version: 1,
      props: z.object({
        tone: z.string().optional(),
        label: z.string().optional(),
        size: z.string().optional(),
        year: z.number().optional(),
      }),
      render: () => null,
    }),
  ]),
});

const box = (id: string, props: Record<string, unknown> = {}): Instance => ({ id, component: "core.box@1", props });
const setProp = (instanceId: string, prop: string, value: unknown): Operation => ({
  op: "setProp",
  nodeId: "home",
  instanceId,
  prop,
  value,
});
const propose = (ops: Operation[], by = owner) => svc.propose({ projectId: P, intent: "test", ops }, by);
const liveProps = async () => {
  const v = await store.getPublishedVersion(P, "production");
  assert.ok(v);
  const home = (await store.readNode(P, v, "home"))?.data as { slots: { main: Instance[] } };
  return home.slots.main.map((i) => i.props);
};
const statusOf = async (id: string) => (await first<{ status: string }>(`select status from change_sets where id = $1`, [id])).status;
const versionCount = async () => (await first<{ n: number }>(`select count(*)::int as n from versions where project_id = $1`, [P])).n;

try {
  await store.bootstrap(P);
  const seed = await propose([
    { op: "createNode", nodeId: "home", type: "page", data: { title: "Home", slots: { main: [box("hero"), box("cta"), box("footer")] } } },
  ]);
  assert.equal((await svc.publish(P, seed.id, "production")).status, "published");
  assert.deepEqual(await liveProps(), [{}, {}, {}]);
  ok("propose and publish a page through the service and the PostgreSQL adapter");

  const a = await propose([setProp("hero", "tone", "bold")]);
  const b = await propose([setProp("cta", "label", "Go")]);
  const c = await propose([setProp("hero", "tone", "cold")]);
  assert.equal((await svc.publish(P, a.id, "production")).status, "published");
  assert.equal((await svc.publish(P, b.id, "production")).status, "published");
  assert.deepEqual(await svc.publish(P, c.id, "production"), { status: "conflict", with: [a.id] });
  assert.deepEqual(await liveProps(), [{ tone: "bold" }, { label: "Go" }, {}]);
  assert.deepEqual([await statusOf(a.id), await statusOf(b.id), await statusOf(c.id)], ["published", "published", "conflict"]);
  ok("A1.3: a different instance rebases and publishes; the same instance conflicts; statuses are stored");

  const data = await propose(
    [{ op: "createNode", nodeId: "leads", type: "collection", data: { name: "leads", fields: { name: { type: "text", label: "Name" } } } }],
    editor,
  );
  assert.equal(data.status, "awaiting_approval");
  await svc.approve(P, data.id, owner);
  const decided = await first<{ decided_by: string; decided: boolean }>(
    `select decided_by, decided_at is not null as decided from change_sets where id = $1`,
    [data.id],
  );
  assert.deepEqual(decided, { decided_by: "user:owner", decided: true });
  assert.equal((await svc.publish(P, data.id, "production")).status, "published");
  ok("an editor's data change waits for the owner's approval, which is recorded, then publishes");

  const once = await propose([setProp("footer", "year", 2026)]);
  const before = await versionCount();
  const twice = await Promise.allSettled([svc.publish(P, once.id, "production"), svc.publish(P, once.id, "production")]);
  assert.deepEqual(twice.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(await versionCount(), before + 1, "committed once");
  ok("two runners publishing the same change set at once commit it exactly once");

  const x = await propose([setProp("hero", "size", "lg")]);
  const y = await propose([setProp("cta", "size", "sm")]);
  const raced = await Promise.all([svc.publish(P, x.id, "production"), svc.publish(P, y.id, "production")]);
  assert.deepEqual(
    raced.map((r) => r.status),
    ["published", "published"],
  );
  const props = await liveProps();
  assert.equal(props[0]?.size, "lg");
  assert.equal(props[1]?.size, "sm");
  ok("two change sets to different instances published at the same moment both land, one rebased on the other");

  const audit = await storage.withTenant(A, (tx) => verifyAudit(tx));
  assert.equal(audit.ok, true, JSON.stringify(audit.problems));
  assert.ok((audit.chains[A]?.entries ?? 0) >= 14);
  ok("every decision was audited, and the audit chain verifies");
} finally {
  await storage.close();
}

console.log(`\n${passed} checks passed`);
await db.close();
