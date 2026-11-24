/**
 * One process of next dev, for test/dev-file.test.ts: opens the shared dev store and appends
 * events to it, as fast as it can. Arguments: <snapshot file> <process name> <count>.
 */
import { devStore } from "@enidjs/server";
import { snapshotFile } from "../src/dev-file";

const [file, name, count] = process.argv.slice(2) as [string, string, string];
const store = await devStore({ persistence: snapshotFile(file), nodeEnv: "development" });
await Promise.all(
  Array.from({ length: Number(count) }, (_, i) =>
    store.appendAudit({
      at: new Date().toISOString(),
      projectId: "site",
      actor: { type: "user", id: name },
      action: `write.${i}`,
      decision: "allow",
    }),
  ),
);
