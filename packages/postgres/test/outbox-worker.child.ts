/**
 * A worker process for outbox.test.ts: delivers due jobs, and in the middle of its third
 * delivery prints STOPPING and hangs, so the test can kill it with SIGKILL mid-delivery.
 * Every delivery is appended (synchronously) to the receiver file before anything else, so
 * what the "receiver" got survives the kill.
 * The first two deliveries take a moment, so the third job's lease, renewed when its delivery starts,
 * always ends clearly later than the leases of the jobs still waiting: the test covers that on every run.
 */
import { appendFileSync } from "node:fs";
import { outboxWorker } from "@enidjs/server";
import { connectAsApp, postgresAdapter, type ConnectionConfig } from "../src/index";

const { config, org, project, receiver } = JSON.parse(process.env.ENID_CHILD ?? "{}") as {
  config: Exclude<ConnectionConfig, string>;
  org: string;
  project: string;
  receiver: string;
};
const storage = await connectAsApp({ ...config, max: 2 });
const store = postgresAdapter(storage, org);
let n = 0;
const receive = async (d: { idempotencyKey: string }) => {
  appendFileSync(receiver, `${d.idempotencyKey}\n`);
  if (++n === 3) {
    process.stdout.write("STOPPING\n");
    await new Promise(() => undefined); // never returns: the test kills this process here
  }
  await new Promise((r) => setTimeout(r, 200));
};
// The lease covers a whole delivery with more than a second to spare, so a slow machine (a fresh process, a first
// connection) cannot make the worker skip the third job as stale before it stops there.
await outboxWorker({ outbox: store, records: store, handlers: { notify: receive, crm: receive }, leaseMs: 6000, timeoutMs: 4000 }).runDue(
  project,
  { limit: 10 },
);
process.stdout.write("FINISHED\n"); // not reached when the test works as intended
