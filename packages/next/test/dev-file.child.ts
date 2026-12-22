/**
 * One process of next dev, for test/dev-file.test.ts: opens the shared dev store and appends
 * events to it, as fast as it can. Arguments: <snapshot file> <process name> <count>. With "hold"
 * for the count, it takes the file's lock, says so, and keeps it until it is killed.
 */
import { devStore } from "@enidjs/server";
import { snapshotFile } from "../src/dev-file";

const [file, name, count] = process.argv.slice(2) as [string, string, string];
if (count === "hold")
  await snapshotFile(file).exclusive(async () => {
    console.log("held");
    await new Promise((r) => setTimeout(r, 60_000));
  });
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
