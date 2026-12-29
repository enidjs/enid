/** The Caddyfile and its ask endpoint (security-critical), from the sites' state. */
import assert from "node:assert/strict";
import { APP_NOT_ANSWERING, APP_NOT_READY, approvedHostnames, caddyfile, checkAppsDomain, type AppRoute } from "../src/index";
import { done, must, ok, refuses } from "./helpers";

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
  /site-a\.sites\.test, www\.riverside\.example \{\n\ttls \{\n\t\ton_demand\n\t\}\n\t@custom host site-a\.sites\.test www\.riverside\.example\n\theader @custom \{\n\t\tStrict-Transport-Security "max-age=31536000"\n\t\tdefer\n\t\}\n\tencode zstd gzip\n\treverse_proxy 127\.0\.0\.1:20000\n\}/,
);
assert.match(
  file,
  /site-b\.sites\.test \{\n\ttls \{\n\t\ton_demand\n\t\}\n\t@custom host site-b\.sites\.test\n\theader @custom \{\n\t\tStrict-Transport-Security "max-age=31536000"\n\t\tdefer\n\t\}\n\trespond "This site is paused\." 503\n\}/,
);
assert.match(file, /email ops@example\.com/);
assert.doesNotMatch(file, /local_certs/);
assert.match(caddyfile(sites, { internalCa: true }), /\tlocal_certs\n/);
ok("each live site proxies to its loopback port with on-demand TLS; a suspended one answers paused");

// HSTS: includeSubDomains on a site's own names (under the platform domain) only, matched exactly;
// a custom domain gets HSTS for that name alone, never includeSubDomains.
const withPlatform = caddyfile(sites, { platformDomain: "sites.test" });
assert.match(
  withPlatform,
  /site-a\.sites\.test, www\.riverside\.example \{\n\ttls \{\n\t\ton_demand\n\t\}\n\t@own host site-a\.sites\.test\n\theader @own \{\n\t\tStrict-Transport-Security "max-age=31536000; includeSubDomains"\n\t\tdefer\n\t\}\n\t@custom host www\.riverside\.example\n\theader @custom \{\n\t\tStrict-Transport-Security "max-age=31536000"\n\t\tdefer\n\t\}\n\tencode zstd gzip\n/,
);
assert.match(
  withPlatform,
  /site-b\.sites\.test \{\n\ttls \{\n\t\ton_demand\n\t\}\n\t@own host site-b\.sites\.test\n\theader @own \{[\s\S]*?\}\n\trespond "This site is paused\." 503/,
  "paused too",
);
assert.doesNotMatch(withPlatform, /@own host[^\n]*riverside/, "a custom domain gets no includeSubDomains");
assert.doesNotMatch(withPlatform, /@custom host[^\n]*sites\.test/, "a site's own name is not treated as custom");
// Without a platform domain no name is known to be the host's own: none gets includeSubDomains,
// and every name, served over HTTPS here, gets HSTS for itself.
assert.doesNotMatch(file, /includeSubDomains|@own/, "without a platform domain, includeSubDomains is never assumed");
assert.match(
  file,
  /\t@custom host site-a\.sites\.test www\.riverside\.example\n\theader @custom \{\n\t\tStrict-Transport-Security "max-age=31536000"\n/,
);
assert.doesNotMatch(file, /metrics/, "no metrics unless asked for");
const metered = caddyfile(sites, { email: "ops@example.com", perHostMetrics: true });
assert.match(metered, /^\{\n\tadmin localhost:2019\n\tmetrics \{\n\t\tper_host\n\t\}\n/m);
assert.doesNotMatch(metered, /observe_catchall_hosts/, "unknown Host headers stay counted as _other");
assert.equal(metered.replace("\tmetrics {\n\t\tper_host\n\t}\n", ""), file, "and nothing else changes");
ok("per-host metrics, when asked for, are one global option on the loopback admin endpoint, with no catch-all hosts");

const custom = caddyfile([{ id: "site-c", port: 20002, hostnames: ["shop.example.com"], suspended: false }], {
  platformDomain: "sites.test",
});
assert.doesNotMatch(custom, /includeSubDomains/);
assert.match(
  custom,
  /\t@custom host shop\.example\.com\n\theader @custom \{\n\t\tStrict-Transport-Security "max-age=31536000"\n\t\tdefer\n\t\}\n/,
);
const lookalike = caddyfile([{ id: "site-d", port: 20003, hostnames: ["site-d.notsites.test"], suspended: false }], {
  platformDomain: "sites.test",
});
assert.doesNotMatch(lookalike, /includeSubDomains/, "a suffix, not a label, is no match");
assert.match(lookalike, /@custom host site-d\.notsites\.test\n/);
await refuses(() => caddyfile(sites, { platformDomain: "sites.test {\n}" }), "invalid_input", /not a hostname/);
ok("HSTS on every name, set last: includeSubDomains on a site's own names only; custom domains and lookalikes get it for themselves");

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

/* ---------- apps, on a provider's private network ---------- */

const upstream = { address: "fdaa:1:2:a7b:1::3", port: 8001 };
const routes: AppRoute[] = [
  { id: "app-b", hostnames: ["app-b.apps.example"], upstream: null, suspended: false },
  { id: "app-a", hostnames: ["app-a.apps.example", "www.garden.example"], upstream, suspended: false },
  { id: "app-c", hostnames: ["app-c.apps.example"], upstream, suspended: true },
];
const withApps = caddyfile(sites, { platformDomain: "sites.test", apps: { domain: "apps.example", routes } });
const block = (id: string) => new RegExp(`# App ${id}[^\\n]*\\n([\\s\\S]*?\\n\\}\\n)`).exec(withApps)?.[1] ?? "";
assert.match(block("app-a"), /^app-a\.apps\.example, www\.garden\.example \{\n\ttls \{\n\t\ton_demand\n\t\}\n/);
assert.match(block("app-a"), /\treverse_proxy http:\/\/\[fdaa:1:2:a7b:1::3\]:8001 \{\n/);
assert.match(block("app-a"), /@own host app-a\.apps\.example\n[\s\S]*includeSubDomains[\s\S]*@custom host www\.garden\.example\n/);
for (const h of ["Fly-*", "Via", "Server"]) assert.ok(block("app-a").includes(`\t\theader_down -${h}\n`), `${h} is taken off the answer`);
assert.ok(block("app-a").includes("\t\theader_up -Fly-*\n"), "a visitor cannot send the provider's own headers");
assert.ok(block("app-a").includes(`\thandle_errors {\n\t\trespond "${APP_NOT_ANSWERING}" 502\n\t}\n`));
assert.ok(block("app-b").includes(`respond "${APP_NOT_READY}" 503`));
assert.match(block("app-c"), /respond "This site is paused\." 503/);
for (const id of ["app-b", "app-c"]) assert.doesNotMatch(block(id), /reverse_proxy/, `${id} is not reached`);
assert.match(withApps, /\t\tapp-a\.apps\.example yes\n[\s\S]*\t\twww\.garden\.example yes\n/);
assert.doesNotMatch(APP_NOT_ANSWERING + APP_NOT_READY, /fly/i);
ok(
  "an app is served by this server alone: its provider's headers are taken off, and it is paused, not live, or not answering in our words",
);

assert.equal(caddyfile(sites, { platformDomain: "sites.test", apps: { domain: "apps.example", routes: [] } }), withPlatform);
ok("turning apps on changes nothing for the sites");

const route = (over: object) => () => caddyfile([], { apps: { domain: "apps.example", routes: [{ ...routes[1], ...over } as AppRoute] } });
for (const address of ["127.0.0.1", "::1", "10.0.0.1", "fd00::1", "2606:4700::1111", "fdaa::1]:80 {\n}", "example.com"])
  await refuses(route({ upstream: { address, port: 8001 } }), "invalid_input", /not valid/);
for (const over of [{ hostnames: ["a.example {\n}"] }, { id: "Bad }" }, { upstream: { ...upstream, port: 0 } }, { extra: 1 }])
  await refuses(route(over), "invalid_input");
await refuses(
  () => caddyfile(sites, { apps: { domain: "apps.example", routes: [{ ...must(routes[1]), hostnames: ["www.riverside.example"] }] } }),
  "conflict",
  /held by both/,
);
ok("an app's route reaches the private network and nowhere else, and never takes a site's hostname");

for (const domain of ["nidus.example", "apps.nidus.example", "a.b.nidus.example"])
  await refuses(() => checkAppsDomain(domain, "nidus.example"), "invalid_input", /registered domain of their own/);
await refuses(() => checkAppsDomain("nidus.example", "sites.nidus.example"), "invalid_input");
await refuses(() => checkAppsDomain("bad {", "nidus.example"), "invalid_input", /not a hostname/);
assert.equal(checkAppsDomain("nidus-apps.example", "nidus.example"), "nidus-apps.example");
ok("the apps' domain is a registered domain of its own, so an app never shares cookies with the dashboard");

done("caddy.test.ts");
