/** The fakes keep the real drivers' rules: the shared contract, plus the database fake's own checks. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fakeComputeDriver, fakeDatabaseDriver } from "../src/fakes";
import { computeContract } from "./contract";
import { done, memoryBroker, ok, refuses } from "./helpers";

const broker = memoryBroker({
  "site/owner": "owner-secret-0123456789abcdef0123",
  "site/db": "a-good-password-0123456789abcd",
  "site/short": "short",
});
const compute = fakeComputeDriver({ secrets: broker, platformDomain: "sites.test" });
await computeContract(
  {
    driver: compute,
    platformDomain: "sites.test",
    image: "enid/site@sha256:" + "a".repeat(64),
    secrets: { ENID_OWNER_SECRET: "site/owner" },
    approved: async () => compute.approved(),
    label: "fake",
  },
  ["site-a", "site-b"],
);
await refuses(compute.createSite({ id: "site-c", image: "enid/site:1" }), "invalid_input", /pinned by digest/);
await compute.createSite({ id: "site-c", image: "enid/site@sha256:" + "a".repeat(64), secrets: { ENID_OWNER_SECRET: "site/owner" } });
compute.print("site-c", "owner is owner-secret-0123456789abcdef0123");
assert.deepEqual(await compute.logs("site-c"), ["owner is [secret]"]);
ok("fake: images need a digest, and logs are redacted like the real driver's");

const db = fakeDatabaseDriver({ secrets: broker });
const spec = { id: "site-a", orgId: randomUUID(), projectId: randomUUID(), passwordRef: "site/db" };
const made = await db.createDatabase(spec);
assert.deepEqual(made, { id: "site-a", database: "enid_s_site_a", login: "enid_s_site_a", migrated: ["0001_core"] });
assert.deepEqual((await db.createDatabase(spec)).migrated, []);
await refuses(db.createDatabase({ ...spec, passwordRef: "site/short" }), "server", /password/);
await refuses(db.createDatabase({ ...spec, projectId: randomUUID() }), "server", /another project/);
await refuses(db.restore("site-a", new Date()), "not_found", /no backup/);
db.addBackup("site-a", { id: "dump-1", takenAt: new Date(Date.now() - 1000) });
assert.equal((await db.restore("site-a", new Date())).backup.id, "dump-1");
await db.deleteDatabase("site-a");
await refuses(db.restore("site-a", new Date()), "not_found");
ok("fake database: names back, never a credential; the password's rules; restore needs a backup at or before the time");

done("fakes.test.ts");
