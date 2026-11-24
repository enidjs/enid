/**
 * Egress rules (BUILD_PLAN M3-9, threat T-11): the address blocklist and the host allowlist.
 * Run: tsx src/egress.test.ts
 */
import assert from "node:assert/strict";
import { allowlistEntryProblem, blockedAddress, destinationAllowed, entryCovered, hostListed, parseIpv4, parseIpv6 } from "./egress";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

test("public addresses pass", () => {
  for (const a of [
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "172.32.0.1",
    "100.128.0.1",
    "192.0.3.1",
    "2606:4700:4700::1111",
    "2a00:1450:4001:82a::200e",
    "::ffff:8.8.8.8",
    "64:ff9b::808:808",
  ])
    assert.equal(blockedAddress(a), null, a);
});

test("every private, loopback, link-local, metadata, and reserved IPv4 range is blocked", () => {
  const blocked: [string, RegExp][] = [
    ["0.0.0.0", /this network/],
    ["0.1.2.3", /this network/],
    ["10.0.0.1", /private/],
    ["10.255.255.255", /private/],
    ["100.64.0.1", /carrier-grade NAT/],
    ["100.127.255.255", /carrier-grade NAT/],
    ["127.0.0.1", /loopback/],
    ["127.1.2.3", /loopback/],
    ["169.254.169.254", /link-local, where cloud metadata/],
    ["169.254.170.2", /link-local/], // ECS task metadata
    ["172.16.0.1", /private/],
    ["172.31.255.255", /private/],
    ["192.0.0.192", /IETF/], // Oracle Cloud metadata
    ["192.0.2.1", /documentation/],
    ["192.88.99.1", /6to4 relay/],
    ["192.168.1.1", /private/],
    ["198.18.0.1", /benchmarking/],
    ["198.19.255.255", /benchmarking/],
    ["198.51.100.7", /documentation/],
    ["203.0.113.9", /documentation/],
    ["224.0.0.1", /multicast/],
    ["239.255.255.250", /multicast/],
    ["240.0.0.1", /reserved/],
    ["255.255.255.255", /reserved, including broadcast/],
  ];
  for (const [a, why] of blocked) assert.match(blockedAddress(a) ?? "passed", why, a);
});

test("IPv6: loopback, unspecified, unique local (fd00:ec2::254), link-local, multicast, and non-global space", () => {
  const blocked: [string, RegExp][] = [
    ["::1", /loopback/],
    ["0:0:0:0:0:0:0:1", /loopback/],
    ["::", /unspecified/],
    ["fd00:ec2::254", /unique local/],
    ["fc00::1", /unique local/],
    ["fdff:ffff::1", /unique local/],
    ["fe80::1", /link-local/],
    ["fe80::1%en0", /link-local/],
    ["febf::1", /link-local/],
    ["fec0::1", /site-local/],
    ["ff02::1", /multicast/],
    ["ff05::1:3", /multicast/],
    ["2001:db8::1", /documentation/],
    ["100::1", /discard/],
    ["4000::1", /outside global unicast/],
    ["[::1]", /loopback/],
  ];
  for (const [a, why] of blocked) assert.match(blockedAddress(a) ?? "passed", why, a);
});

test("IPv4 inside IPv6 is checked as IPv4, and tunnels to IPv4 are blocked", () => {
  const blocked: [string, RegExp][] = [
    ["::ffff:127.0.0.1", /127\.0\.0\.1 is loopback/],
    ["::ffff:7f00:1", /127\.0\.0\.1 is loopback/],
    ["::ffff:169.254.169.254", /169\.254\.169\.254 is link-local/],
    ["::ffff:a9fe:a9fe", /169\.254\.169\.254 is link-local/],
    ["0:0:0:0:0:ffff:10.0.0.1", /10\.0\.0\.1 is a private range/],
    ["::127.0.0.1", /IPv4-compatible/],
    ["::8.8.8.8", /IPv4-compatible/],
    ["64:ff9b::7f00:1", /127\.0\.0\.1 is loopback/], // NAT64
    ["64:ff9b::169.254.169.254", /169\.254\.169\.254 is link-local/],
    ["2002:7f00:1::", /6to4/],
    ["2002:a9fe:a9fe::1", /6to4/],
    ["2001:0:4136:e378:8000:63bf:3fff:fdd2", /Teredo/],
    ["2001::1", /Teredo/],
  ];
  for (const [a, why] of blocked) assert.match(blockedAddress(a) ?? "passed", why, a);
});

test("odd spellings are not addresses, so they are never treated as public", () => {
  for (const a of [
    "0177.0.0.1",
    "0x7f.0.0.1",
    "2130706433",
    "127.1",
    "127.0.0.1.",
    "1.2.3.256",
    "01.2.3.4",
    "",
    " ",
    "localhost",
    "1::2::3",
    "12345::",
    "::ffff:1.2.3",
    "1:2:3:4:5:6:7:8:9",
  ])
    assert.equal(blockedAddress(a), "it is not an IP address", JSON.stringify(a));
  assert.deepEqual(parseIpv4("1.2.3.4"), [1, 2, 3, 4]);
  assert.deepEqual(parseIpv6("1:2::7.8.9.10"), [1, 2, 0, 0, 0, 0, 0x0708, 0x090a]);
  assert.deepEqual(parseIpv6("1:2:3:4:5:6:7:8"), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("allowlist entries: host names, wildcards, and ports; never IP literals", () => {
  for (const ok of ["api.example.com", "*.example.com", "hooks.slack.com", "api.example.com:8443", "API.Example.COM", "x-1.example.co.uk"])
    assert.equal(allowlistEntryProblem(ok), null, ok);
  const bad: [string, RegExp][] = [
    ["10.0.0.1", /IP address/],
    ["169.254.169.254:80", /IP address/],
    ["[::1]", /IP address/],
    ["::1", /IP address/],
    ["localhost", /not a host name/],
    ["*", /not a host name/],
    ["*.com.", /not a host name/],
    ["api.*.example.com", /not a host name/],
    ["https://api.example.com", /not a host name/],
    ["api.example.com/path", /not a host name/],
    ["user@api.example.com", /not a host name/],
    ["api.example.com:0", /port outside/],
    ["api.example.com:70000", /port outside/],
    ["exa mple.com", /not a host name/],
  ];
  for (const [e, why] of bad) assert.match(allowlistEntryProblem(e) ?? "accepted", why, e);
});

test("destinations: exact host, subdomains of a wildcard (not the bare domain), and the entry's port", () => {
  const allow = ["api.example.com", "*.hooks.example.net", "pay.example.org:8443", "10.0.0.1", "localhost"];
  const cases: [string, number, boolean][] = [
    ["api.example.com", 443, true],
    ["API.EXAMPLE.COM.", 443, true],
    ["api.example.com", 8443, false],
    ["x.api.example.com", 443, false],
    ["evilapi.example.com", 443, false],
    ["a.hooks.example.net", 443, true],
    ["a.b.hooks.example.net", 443, true],
    ["hooks.example.net", 443, false],
    ["evilhooks.example.net", 443, false],
    ["pay.example.org", 8443, true],
    ["pay.example.org", 443, false],
    ["10.0.0.1", 443, false],
    ["localhost", 443, false],
    ["[::1]", 443, false],
    ["api.example.com.evil.com", 443, false],
  ];
  for (const [host, port, want] of cases) assert.equal(destinationAllowed(host, port, allow), want, `${host}:${port}`);
});

test("secret hosts, and whether each is inside the allowlist", () => {
  assert.equal(hostListed("api.stripe.com", ["api.stripe.com"]), true);
  assert.equal(hostListed("files.stripe.com", ["api.stripe.com"]), false);
  assert.equal(hostListed("x.slack.com", ["*.slack.com"]), true);
  assert.equal(hostListed("127.0.0.1", ["127.0.0.1"]), false);
  const allow = ["api.stripe.com", "*.slack.com", "pay.example.org:8443"];
  assert.equal(entryCovered("api.stripe.com", allow), true);
  assert.equal(entryCovered("hooks.slack.com", allow), true);
  assert.equal(entryCovered("*.hooks.slack.com", allow), true);
  assert.equal(entryCovered("*.slack.com", allow), true);
  assert.equal(entryCovered("slack.com", allow), false, "a wildcard does not cover the bare domain");
  assert.equal(entryCovered("*.stripe.com", allow), false);
  assert.equal(entryCovered("pay.example.org:8443", allow), true);
  assert.equal(entryCovered("pay.example.org", allow), false);
});

console.log(`\n${passed} tests passed`);
