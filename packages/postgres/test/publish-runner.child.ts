/**
 * A publishing process for publish.test.ts: publishes one change set, and at `stopAt` prints
 * STOPPING and hangs, so the test can kill it with SIGKILL there.
 *   before_commit   every statement of the publish has run, and its transaction is still open
 *   after_commit    the transaction is committed, and the process has not heard so yet
 */
import { connectAsApp, postgresAdapter, type ConnectionConfig, type Storage } from "../src/index";
import { publisher } from "./publisher";

const { config, org, project, changeSet, stopAt } = JSON.parse(process.env.ENID_CHILD ?? "{}") as {
  config: Exclude<ConnectionConfig, string>;
  org: string;
  project: string;
  changeSet: string;
  stopAt: "before_commit" | "after_commit";
};
const real = await connectAsApp({ ...config, max: 2 });
const stop = async () => {
  process.stdout.write("STOPPING\n");
  await new Promise(() => undefined); // never returns: the test kills this process here
};
const storage: Storage = {
  close: () => real.close(),
  async withTenant(orgId, fn) {
    let publishing = false;
    const result = await real.withTenant(orgId, async (tx) => {
      const r = await fn({
        orgId: tx.orgId,
        query: (sql, params) => {
          if (sql.includes("enid.publish(")) publishing = true;
          return tx.query(sql, params);
        },
      });
      if (publishing && stopAt === "before_commit") await stop();
      return r;
    });
    if (publishing) await stop();
    return result;
  },
};
await publisher(postgresAdapter(storage, org)).publish(project, changeSet, "production");
process.stdout.write("FINISHED\n"); // not reached when the test works as intended
