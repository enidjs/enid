/** A site's environment (security-critical: secrets): the file's format, resolution, and log redaction. */
import assert from "node:assert/strict";
import { envFile, redact, resolveSecrets } from "../src/index";
import { done, memoryBroker, ok, refuses } from "./helpers";

assert.equal(envFile({ B: "2", A: "x=y z" }), "A=x=y z\nB=2\n");
ok("the environment file is one NAME=value line per variable, sorted");

const secret = "s3cr3t-value-nobody-should-see";
for (const evil of [`${secret}\nENID_ADMIN=1`, `${secret}\r`, `${secret}\0`]) {
  const e = await refuses(() => envFile({ ENID_OWNER_SECRET: evil }), "invalid_input", /ENID_OWNER_SECRET/);
  assert.ok(!e.message.includes(secret), "the message never holds the value");
}
await refuses(() => envFile({ "bad name": "x" }), "invalid_input");
ok("a value with a newline, carriage return, or NUL is refused, naming the variable and never the value");

const broker = memoryBroker({ "r/a": "alpha-secret", "r/b": "beta-secret", "r/empty": "" });
const seen = await resolveSecrets(broker, { B: "r/b", A: "r/a" }, async (values) => ({ ...values }));
assert.deepEqual(seen, { A: "alpha-secret", B: "beta-secret" });
await refuses(
  resolveSecrets(broker, { A: "r/empty" }, async () => undefined),
  "invalid_input",
  /secret for A \(r\/empty\) is empty/,
);
await assert.rejects(resolveSecrets(broker, { A: "r/missing" }, async () => undefined));
ok("secrets are resolved through the broker, each only inside the function; an empty or missing one stops it");

const lines = redact(
  [
    `url=${"postgres://u:" + encodeURIComponent("p@ss/word!") + "@db/x"}`,
    `token ${secret} and ${JSON.stringify(`a"${secret}`)}`,
    "short abc",
    "plain",
  ],
  ["p@ss/word!", secret, `a"${secret}`, "abc"],
);
assert.deepEqual(lines, ["url=postgres://u:[secret]@db/x", 'token [secret] and "[secret]"', "short abc", "plain"]);
ok("logs: every secret is replaced as written, URL-encoded, and JSON-escaped; very short values are not searched for");

done("env.test.ts");
