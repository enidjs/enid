/** The Caddyfile and its ask endpoint (security-critical), from the sites' state. */
import assert from "node:assert/strict";
import { approvedHostnames, caddyfile } from "../src/index";
import { done, ok, refuses } from "./helpers";

const sites = [
  { id: "site-b", port: 20001, hostnames: ["site-b.sites.test"], suspended: true },
  { id: "site-a", port: 20000, hostnames: ["site-a.sites.test", "www.riverside.example"], suspended: false },
];
const file = caddyfile(sites, { email: "ops@example.com" });

assert.match(file, /on_demand_tls \{\n\t\task http:\/\/127\.0\.0\.1:5555\/ask\n\t\}/);
assert.match(file, /^http:\/\/127\.0\.0\.1:5555 \{\n\tbind 127\.0\.0\.1$/m, "the ask endpoint listens on loopback only");
const map = /map \{query\.domain\} \{enid_approved\} \{\n([\s\S]*?)\t\}/.exec(file)?.[1];
assert.equal(map, "\t\tsite-a.sites.test yes\n\t\tsite-b.sites.test yes\n\t\twww.riverside.example yes\n\t\tdefault no\n");
assert.match(file, /respond @approved 200\n\trespond 404/);
ok("the ask endpoint approves exactly the sites' hostnames, on loopback, and answers 404 for anything else");

assert.match(
  file,
  /site-a\.sites\.test, www\.riverside\.example \{\n\ttls \{\n\t\ton_demand\n\t\}\n\tencode zstd gzip\n\treverse_proxy 127\.0\.0\.1:20000\n\}/,
);
assert.match(file, /site-b\.sites\.test \{\n\ttls \{\n\t\ton_demand\n\t\}\n\trespond "This site is paused\." 503\n\}/);
assert.match(file, /email ops@example\.com/);
assert.doesNotMatch(file, /local_certs/);
assert.match(caddyfile(sites, { internalCa: true }), /\tlocal_certs\n/);
ok("each live site proxies to its loopback port with on-demand TLS; a suspended one answers paused");

const empty = caddyfile([]);
assert.match(empty, /map \{query\.domain\} \{enid_approved\} \{\n\t\tdefault no\n\t\}/);
ok("with no sites, nothing is approved");

for (const h of ["evil.example {\n}\n:80 {", "a.example.com\n\trespond 200", "A.example.com", "*.example.com", "a.example.com 1"])
  await refuses(() => caddyfile([{ id: "site-a", port: 20000, hostnames: [h], suspended: false }]), "invalid_input", /not valid/);
await refuses(() => caddyfile([{ id: "Bad }", port: 20000, hostnames: [], suspended: false }]), "invalid_input");
await refuses(() => caddyfile([], { email: "ops@example.com\n}" }), "invalid_input");
await refuses(() => caddyfile([{ id: "site-a", port: 99999, hostnames: ["a.example.com"], suspended: false }]), "invalid_input");
ok("nothing that could change the file's structure reaches it: hostnames, ids, the email, and ports are checked");

await refuses(
  () =>
    approvedHostnames([
      { id: "site-a", port: 1, hostnames: ["shop.example.com"], suspended: false },
      { id: "site-b", port: 2, hostnames: ["shop.example.com"], suspended: false },
    ]),
  "conflict",
  /held by both/,
);
ok("two sites holding one hostname is refused, never written");

done("caddy.test.ts");
