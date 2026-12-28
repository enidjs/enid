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
  assert.deepEqual(
    (
      await db.query(`select attempts, count(*)::int as n from outbox where project_id = $1 and status = 'pending' group by 1 order by 1`, [
        project,
      ])
    ).rows,
    [
      { attempts: 0, n: 7 },
      { attempts: 1, n: 1 },
    ],
    "an attempt is counted for the delivery it was killed in, not for the jobs waiting behind it",
  );
  // The killed worker claimed its batch at once, then gave the job it was delivering a new lease when
  // that delivery started. So seven leases end together, and that job's a little later.
  const held = new Map((await store.listJobs(project, { status: "pending", limit: 20 })).map((j) => [j.id, j]));
  const inFlight = [...held.values()].filter((j) => j.attempts === 1);
  const waiting = [...held.values()].filter((j) => j.attempts === 0);
  assert.equal(new Set(waiting.map((j) => j.nextAttemptAt)).size, 1, "the waiting jobs' leases end together");
  assert.ok(
    Date.parse(inFlight[0]?.nextAttemptAt ?? "") > Date.parse(waiting[0]?.nextAttemptAt ?? ""),
    "the lease of the job in flight was renewed when its delivery started",
  );
  // The taking-over worker has a long lease of its own, so a slow machine cannot cut its batch short.
  const TAKEOVER_LEASE = 60_000;
  const early: string[] = [];
  const receive: DeliveryHandler = async (d) => {
    appendFileSync(receiver, `${d.idempotencyKey}\n`);
    // Its new lease runs from the start of this delivery, so this is that start, by the database's clock.
    const startedAt = Date.parse(d.job.nextAttemptAt) - TAKEOVER_LEASE;
    if (!(startedAt >= Date.parse(held.get(d.job.id)?.nextAttemptAt ?? ""))) early.push(d.job.id);
  };
  const next = outboxWorker({
    outbox: store,
    records: store,
    handlers: { notify: receive, crm: receive },
    leaseMs: TAKEOVER_LEASE,
    timeoutMs: 1500,
  });
  assert.equal((await next.runDue(project, { limit: 20 })).sent, 0, "the killed worker's claims hold until the lease runs out");
  // Wait for the killed worker's leases (6 s) to run out, by asking, not by a fixed sleep. A pass may
  // land between the two lease ends, so the jobs are counted over passes; each pass must take all that are due.
  let taken = 0;
  for (const until = Date.now() + 20_000; taken < 8 && Date.now() < until;) {
    await new Promise((r) => setTimeout(r, 250));
    const due: string[] = (
      await db.query(`select id::text as id from outbox where project_id = $1 and status = 'pending' and next_attempt_at <= now()`, [
        project,
      ])
    ).rows.map((r) => (r as { id: string }).id);
    taken += (await next.runDue(project, { limit: 20 })).sent;
    const left = new Set((await store.listJobs(project, { status: "pending", limit: 20 })).map((j) => j.id));
    assert.deepEqual(
      due.filter((id) => left.has(id)),
      [],
      "a pass takes every job whose lease is over, all at once",
    );
  }
  assert.equal(taken, 8, "then another worker takes every unfinished job");
  assert.deepEqual(early, [], "and none before its own lease ran out");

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

  // T-14: a receiver that hangs does not use up the attempts of jobs that never had their turn.
  // Three deliveries to a receiver that hangs, older than twenty to one that works.
  const hangingProject = (
    await first<{ id: string }>(`insert into projects (org_id, slug, name) values ($1, 'hanging', 'Hanging') returning id`, [org])
  ).id;
  const lead = (key: string, kind: string) =>
    store.insertRecord({
      projectId: hangingProject,
      collection: "leads",
      data: { service: "plumbing" },
      pii: null,
      consent: null,
      source: "form:form:quote@v1",
      idempotencyKey: key,
      deleteAfter: null,
      jobs: [{ kind, payload: { formId: "form:quote", collection: "leads" } }],
    });
  for (let i = 0; i < 3; i++) await lead(`lead-key-hanging-000${i}`, "crm");
  for (let i = 0; i < 20; i++) await lead(`lead-key-healthy-00${String(i).padStart(2, "0")}`, "notify");
  const started: string[] = [];
  const got: string[] = [];
  const LEASE = 1000; // the shortest the store takes
  const worker = outboxWorker({
    outbox: store,
    records: store,
    handlers: {
      crm: (d) => (started.push(d.idempotencyKey), new Promise(() => undefined)), // never answers
      notify: async (d) => void got.push(d.idempotencyKey),
    },
    // Two hanging deliveries fill a lease, and they are due again at once: the worst case.
    leaseMs: LEASE,
    timeoutMs: 600,
    maxAttempts: 3,
    backoff: () => 0,
  });
  type Row = { id: string; kind: string; status: string; attempts: number; last_error: string | null };
  const rows = async () =>
    (await db.query(`select id::text as id, kind, status, attempts, last_error from outbox where project_id = $1`, [hangingProject]))
      .rows as Row[];
  for (let runs = 0; runs < 30 && (await rows()).some((j) => j.status === "pending" || j.status === "failed"); runs++) {
    await worker.runDue(hangingProject, { limit: 50 });
    for (const j of await rows())
      assert.equal(j.attempts, [...started, ...got].filter((id) => id === j.id).length, "an attempt is a delivery that was started");
    await new Promise((r) => setTimeout(r, LEASE)); // every lease of this run is over
  }
  const jobs = await rows();
  const healthy = jobs.filter((j) => j.kind === "notify");
  assert.deepEqual([healthy.length, healthy.filter((j) => j.status === "sent").length], [20, 20], "every healthy job is sent");
  assert.deepEqual([got.length, new Set(got).size], [20, 20], "each arrives once");
  const hung = jobs.filter((j) => j.kind === "crm");
  assert.deepEqual(
    hung.map((j) => [j.status, j.attempts]),
    hung.map(() => ["dead", 3]),
    "the hanging ones are dead after three real attempts each",
  );
  assert.equal(started.length, 9);
  console.log("ok  T-14: a hanging receiver fails only its own deliveries; every other job is delivered (PostgreSQL)");

  // A claim that is not counted, then started: by one claim only, with a new lease.
  await lead("lead-key-start-00001", "notify");
  const claim = async (leaseMs: number) => (await store.claimJobs(hangingProject, { limit: 5, leaseMs, count: false }))[0];
  const one = await claim(1000);
  assert.ok(one);
  assert.equal(one.attempts, 0, "claimed, not counted");
  assert.equal(await claim(1000), undefined, "held while the lease lasts");
  await new Promise((r) => setTimeout(r, 1200));
  const two = await claim(60_000);
  assert.ok(two);
  assert.equal(await store.startJob(hangingProject, one, 60_000), null, "the first claim ran out and another holds the job");
  assert.equal(await store.startJob(project, two, 60_000), null, "another project's job");
  const otherOrg = (await first<{ id: string }>(`insert into orgs (name) values ('Org B') returning id`)).id;
  assert.equal(await postgresAdapter(storage, otherOrg).startJob(hangingProject, two, 60_000), null, "another organization's job");
  const race = await Promise.all([1, 2, 3].map(() => store.startJob(hangingProject, two, 120_000)));
  const won = race.filter((j) => j !== null);
  assert.deepEqual([won.length, won[0]?.attempts], [1, 1], "of three racing starts one wins, and one attempt is counted");
  assert.ok(Date.parse(won[0]?.nextAttemptAt ?? "") - Date.parse(two.nextAttemptAt) > 50_000, "a whole lease from the start");
  await assert.rejects(store.startJob(hangingProject, two, 10), /leaseMs/);
  assert.equal(await store.completeJob(hangingProject, two.id, 1), true);
  console.log("ok  a job is started by one claim only, across racing workers, projects and organizations (PostgreSQL)");

  // Jobs never tried are claimed before retries, each oldest first.
  const orderIds: string[] = [];
  for (const key of ["lead-key-order-00001", "lead-key-order-00002", "lead-key-order-00003", "lead-key-order-00004"]) {
    await new Promise((r) => setTimeout(r, 5)); // so no two have the same creation time
    const record = await lead(key, "notify");
    orderIds.push(
      (
        await first<{ id: string }>(`select id::text as id from outbox where project_id = $1 and record_id = $2`, [
          hangingProject,
          record.id,
        ])
      ).id,
    );
  }
  const [oldest, second, third, newest] = orderIds;
  for (const j of await store.claimJobs(hangingProject, { limit: 2, leaseMs: 60_000, count: false })) {
    const s = await store.startJob(hangingProject, j, 60_000);
    assert.ok(s);
    await store.failJob(hangingProject, s.id, s.attempts, { dead: false, nextAttemptAt: new Date(Date.now() - 60_000), error: "503" });
  }
  const next1 = await store.claimJobs(hangingProject, { limit: 1, leaseMs: 60_000, count: false });
  assert.deepEqual(
    next1.map((j) => j.id),
    [third],
    "a full batch takes the untried job first",
  );
  const rest = await store.claimJobs(hangingProject, { limit: 5, leaseMs: 60_000, count: false });
  assert.deepEqual(
    rest.map((j) => j.id),
    [newest, oldest, second],
    "then the retries, and the batch comes back in that order",
  );
  console.log("ok  jobs never tried are claimed before retries, each oldest first (PostgreSQL)");
  console.log("\n4 checks passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
  await storage.close();
  await db.close();
}
