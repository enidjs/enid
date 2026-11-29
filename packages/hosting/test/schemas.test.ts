/** The drivers' schemas: strict, and held to alphabets that cannot change a command, a file, or the Caddyfile. */
import assert from "node:assert/strict";
import { DatabaseSpec, EnvName, Hostname, Image, parse, SecretRef, SettingValue, SiteChange, SiteId, SiteSpec } from "../src/index";
import { done, ok, refuses } from "./helpers";

const good = (schema: { safeParse(v: unknown): { success: boolean } }, values: unknown[]) =>
  values.forEach((v) => assert.ok(schema.safeParse(v).success, `accepts ${JSON.stringify(v)}`));
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, values: unknown[]) =>
  values.forEach((v) => assert.ok(!schema.safeParse(v).success, `refuses ${JSON.stringify(v)}`));

good(SiteId, ["abc", "riverside-plumbing", "a1b2c3", "x".repeat(24)]);
bad(SiteId, ["ab", "x".repeat(25), "1abc", "-abc", "abc-", "a--b", "Abc", "a_b", "a.b", "a b", "a/b", "a;b", "", "../x", "a\nb"]);
ok("site ids: 3 to 24 lowercase letters, digits, and single hyphens, starting with a letter");

good(Hostname, [
  "example.com",
  "www.example.com",
  "a.sites.enid-cloud.test",
  "xn--bcher-kva.example",
  "a-b.example.xn--p1ai",
  `${"a".repeat(63)}.com`,
]);
bad(Hostname, [
  "localhost",
  "example",
  "Example.com",
  "example.com.",
  ".example.com",
  "*.example.com",
  "example.com:443",
  "203.0.113.10",
  "10.0.0.1",
  "[::1]",
  "-a.example.com",
  "a-.example.com",
  "a..example.com",
  `${"a".repeat(64)}.com`,
  `${"a.".repeat(127)}com`,
  "a.example.com {",
  "a.example.com\nrespond 200",
  "a.example.com,b.example.com",
  "a example.com",
  "exa_mple.com",
  "example.123",
]);
ok("hostnames: lowercase letters, digits, and hyphens in two or more labels; no IP, port, wildcard, trailing dot, or Caddyfile syntax");

good(EnvName, ["ENID_ORG_ID", "A", "NEXT_PUBLIC_X"]);
bad(EnvName, [
  "enid",
  "1A",
  "A-B",
  "A B",
  "PATH",
  "HOME",
  "PORT",
  "NODE_OPTIONS",
  "ENID_TICK_URL",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "A".repeat(65),
]);
good(SettingValue, ["", "https://www.example.com", "x=y; z"]);
bad(SettingValue, ["a\nB=evil", "a\rb", "a\0b", "x".repeat(4097)]);
good(SecretRef, ["site/a/owner", "vault:enid/a.db"]);
bad(SecretRef, ["", " leading", "has space", "a\nb", "-x"]);
ok("environment names exclude what the driver sets or what loads code; settings are one line; secrets are references");

good(Image, ["registry.example.com/enid/site@sha256:" + "a".repeat(64), "enid/site:0.4.0", "localhost:5000/site:1", "busybox"]);
bad(Image, ["-v/:/host", "--privileged", "Site", "site:", "site@sha256:abc", "a b", "a;b", "site\n"]);
ok("images: a plain reference that can never be read as an option");

const spec = { id: "site-a", image: "enid/site:1", settings: { ENID_ORG_ID: "x" }, secrets: { ENID_OWNER_SECRET: "site/a/owner" } };
assert.ok(SiteSpec.safeParse(spec).success);
bad(SiteSpec, [
  { ...spec, extra: true },
  { ...spec, resources: { memoryMb: 512, swap: 1 } },
  { ...spec, settings: { ENID_OWNER_SECRET: "plain" } },
]);
bad(SiteChange, [{}, { image: "enid/site:2", extra: 1 }]);
bad(DatabaseSpec, [
  { id: "site-a", orgId: "x", projectId: "y", passwordRef: "r" },
  { id: "site-a", orgId: crypto.randomUUID(), projectId: crypto.randomUUID(), passwordRef: "r", password: "plain" },
]);
ok("specs refuse unknown keys, a name that is both a setting and a secret, an empty change, and a password in place of a reference");

const e = await refuses(() => parse(SiteSpec, { ...spec, id: "Bad" }, "site"), "invalid_input", /id: use 3 to 24/);
assert.match(e.message, /^The site was refused/);
ok("refusals name the field and say what to use");

done("schemas.test.ts");
