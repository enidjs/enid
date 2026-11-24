/**
 * A3.5 against PostgreSQL (BUILD_PLAN M3-3): killing the worker mid-delivery loses no lead and
 * duplicates none. A real worker process (outbox-worker.child.ts) is killed with SIGKILL in the
 * middle of a delivery; another worker takes its jobs over once the lease runs out.
 * Needs real PostgreSQL: ENID_TEST_DB=postgres tsx test/outbox.test.ts (pnpm test:pg).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outboxWorker, type DeliveryHandler } from "@enidjs/server";
import { connectAsApp, migrate, postgresAdapter } from "../src/index";
import { openTestDb } from "./harness.mjs";

const db = await openTestDb();
if (db.engine !== "postgres") throw new Error("outbox.test.ts needs real PostgreSQL: run it with ENID_TEST_DB=postgres (pnpm test:pg).");
console.log(`# engine: ${db.label}`);
await migrate({
  exec: (sql) => db.exec(sql),
  query: async <R>(sql: string, p: readonly unknown[] = []) => (await db.query(sql, [...p])).rows as R[],
});
const first = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as R;
const org = (await first<{ id: string }>(`insert into orgs (name) values ('Org A') returning id`)).id;
const project = (await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'site', 'Site') returning id`, [org]))
  .id;
const config = await db.createLogin("in role enid_app");
const storage = await connectAsApp({ ...config, max: 4 });
const store = postgresAdapter(storage, org);
const dir = mkdtempSync(join(tmpdir(), "enid-outbox-"));
const receiver = join(dir, "received.txt");
appendFileSync(receiver, "");

try {
  for (let i = 0; i < 5; i++) {
    await store.insertRecord({
      projectId: project,
      collection: "leads",
      data: { service: "plumbing" },
      pii: null,
      consent: null,
      source: "form:form:quote@v1",
      idempotencyKey: `lead-key-kill-00000${i}`,
      deleteAfter: null,
      jobs: [
        { kind: "notify", payload: { formId: "form:quote", collection: "leads" } },
        { kind: "crm", payload: { formId: "form:quote", collection: "leads" } },
      ],
    });
  }

  // The worker process: killed with SIGKILL in the middle of its third delivery.
  const child = spawn(process.execPath, ["--import", "tsx", new URL("./outbox-worker.child.ts", import.meta.url).pathname], {
    env: { ...process.env, ENID_CHILD: JSON.stringify({ config, org, project, receiver }) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, signal) => resolve(signal)));
  await new Promise<void>((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (b: Buffer) => {
      out += b.toString();
      if (out.includes("STOPPING")) resolve();
      if (out.includes("FINISHED")) reject(new Error("the worker finished instead of stopping mid-delivery"));
    });
    child.on("exit", () => reject(new Error(`the worker exited early: ${out}`)));
  });
  child.kill("SIGKILL");
  assert.equal(await exited, "SIGKILL");

  const statuses = async () =>
    (await db.query(`select status, count(*)::int as n from outbox where project_id = $1 group by status order by status`, [project])).rows;
  assert.deepEqual(await statuses(), [
    { status: "pending", n: 8 },
    { status: "sent", n: 2 },
  ]);
  const arrive = (d: { idempotencyKey: string }) => appendFileSync(receiver, `${d.idempotencyKey}\n`);
  const receive: DeliveryHandler = async (d) => arrive(d);
  // The taking-over worker has a long lease of its own, so a slow machine cannot cut its batch short.
  const next = outboxWorker({
    outbox: store,
    records: store,
    handlers: { notify: receive, crm: receive },
    leaseMs: 60_000,
    timeoutMs: 1500,
  });
  assert.equal((await next.runDue(project, { limit: 20 })).sent, 0, "the killed worker's claims hold until the lease runs out");
  // Wait for the killed worker's lease (6 s) to run out, by asking, not by a fixed sleep.
  let taken = 0;
  for (const until = Date.now() + 20_000; taken === 0 && Date.now() < until;) {
    await new Promise((r) => setTimeout(r, 250));
    taken = (await next.runDue(project, { limit: 20 })).sent;
  }
  assert.equal(taken, 8, "then another worker takes every unfinished job, all at once");

  assert.deepEqual(await statuses(), [{ status: "sent", n: 10 }], "every job delivered");
  assert.equal(
    (await first<{ n: number }>(`select count(*)::int as n from records where project_id = $1`, [project])).n,
    5,
    "no lead lost, none written twice",
  );
  const arrived = readFileSync(receiver, "utf8").split("\n").filter(Boolean);
  const ids = (await db.query(`select id::text as id from outbox where project_id = $1`, [project])).rows.map(
    (r) => (r as { id: string }).id,
  );
  assert.deepEqual(new Set(arrived), new Set(ids), "every job arrived");
  assert.equal(arrived.length, 11, "one job arrived twice: the one in flight when the worker was killed");
  assert.equal(new Set(arrived).size, 10, "and its idempotency key lets the receiver drop the repeat");
  console.log("ok  A3.5: a worker process killed mid-delivery loses no lead and duplicates none (PostgreSQL)");
  console.log("\n1 checks passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
  await storage.close();
  await db.close();
}
