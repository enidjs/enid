/** The server checks: the backup units read from systemd, and the restore drill, with checked arguments. */
import assert from "node:assert/strict";
import { parseUnits, serverChecks, type Command, type Remote } from "../src/index";
import { done, ok, refuses } from "./helpers";

const SHOW = `Id=enid-backup-nightly.service
LoadState=loaded
ActiveState=failed
Result=exit-code
ExecMainExitTimestamp=@1764383464

Id=enid-backup-check.service
LoadState=loaded
ActiveState=inactive
Result=success
ExecMainExitTimestamp=@1764470000

Id=enid-missing.service
LoadState=not-found
ActiveState=inactive
Result=success
ExecMainExitTimestamp=
`;

const sent: Command[] = [];
const remote = (reply: { code: number; stdout: string; stderr?: string }): Remote => ({
  async run(c) {
    sent.push(c);
    return { code: reply.code, stdout: reply.stdout, stderr: reply.stderr ?? "" };
  },
});
const last = () => sent.at(-1)?.argv ?? [];

const units = await serverChecks(remote({ code: 0, stdout: SHOW })).units([
  "enid-backup-nightly.service",
  "enid-backup-check.service",
  "enid-missing.service",
]);
assert.deepEqual(units, [
  { unit: "enid-backup-nightly.service", active: "failed", result: "exit-code", lastExit: new Date(1764383464 * 1000) },
  { unit: "enid-backup-check.service", active: "inactive", result: "success", lastExit: new Date(1764470000 * 1000) },
  { unit: "enid-missing.service", active: "not-found", result: "unknown", lastExit: null },
]);
assert.deepEqual(last().slice(0, 3), ["systemctl", "show", "--timestamp=unix"]);
assert.equal(last()[last().indexOf("--") + 1], "enid-backup-nightly.service", "the units come after --");
assert.equal(
  parseUnits("Id=x.service\nActiveState=active\nResult=success\nExecMainExitTimestamp=\n", ["x.service"])[0]?.lastExit,
  null,
  "never ran",
);
assert.ok(last().includes("--property=LoadState"), "a unit that is not installed is told apart from an idle one");
ok("units: each unit's state, last result, and when it last ended, from systemctl show; a missing unit is not-found");

for (const bad of ["--now", "a;b.service", "enid backup.service", "x.socket", ""])
  await refuses(serverChecks(remote({ code: 0, stdout: "" })).units([bad]), "invalid_input");
await refuses(
  serverChecks(remote({ code: 1, stdout: "", stderr: "Failed to connect to bus" })).units(["a.service"]),
  "server",
  /Failed to connect to bus/,
);
ok("unit names are checked before anything runs; a systemctl failure is reported");

let t = 0;
const drill = await serverChecks(remote({ code: 0, stdout: "restored\nrecovery time 41.2 s\n" })).restoreDrill({
  script: "/opt/enid/ops/backup/restore-drill",
  database: "enid_s_riverside",
  now: () => (t += 61_500),
});
assert.deepEqual(drill, { ok: true, seconds: 61.5, output: "restored\nrecovery time 41.2 s" });
assert.deepEqual(last(), ["timeout", "14400", "/opt/enid/ops/backup/restore-drill", "--db", "enid_s_riverside", "--latest"]);
assert.equal(
  (
    await serverChecks(remote({ code: 1, stdout: "", stderr: "checksum mismatch" })).restoreDrill({
      script: "/opt/x",
      database: "enid_s_a",
    })
  ).ok,
  false,
);
await refuses(
  serverChecks(remote({ code: 0, stdout: "" })).restoreDrill({ script: "relative/drill", database: "enid_s_a" }),
  "invalid_input",
);
await refuses(serverChecks(remote({ code: 0, stdout: "" })).restoreDrill({ script: "/opt/x", database: "a; drop" }), "invalid_input");
ok("the drill: timed, bounded by timeout, its report's last lines; a failure is not ok; arguments are checked");

const site = `ghcr.io/enidjs/site@sha256:${"a".repeat(64)}`;
await serverChecks(remote({ code: 0, stdout: "ok" })).restoreDrill({ script: "/opt/x", database: "enid_s_a", verifyImage: site });
assert.deepEqual(last(), ["env", `ENID_AUDIT_VERIFY=image:${site}`, "timeout", "14400", "/opt/x", "--db", "enid_s_a", "--latest"]);
for (const bad of ["ghcr.io/enidjs/site:latest", "-v /:/x", `x@sha256:${"a".repeat(64)} --rm`, "a=b; rm -rf /"])
  await refuses(serverChecks(remote({ code: 0, stdout: "" })).restoreDrill({ script: "/opt/x", database: "enid_s_a", verifyImage: bad }), "invalid_input");
ok("the drill checks the audit chain with the sites' image when given one, pinned by digest only");

done("server-checks.test.ts");
