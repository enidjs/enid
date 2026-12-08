/**
 * The visitor's address for the rate limits (production audit, December 2026): never the first
 * X-Forwarded-For entry, which a client writes; in production, clientAddress or a number of trusted
 * proxy hops, read from the right, or the site refuses to start. Security-critical.
 * Run: tsx test/client-address.test.ts
 */
import assert from "node:assert/strict";
import { devStore } from "@enidjs/server";
import { createEnidApp } from "../src/app";
import { clientAddressReader, fromForwarded, rateKey, trustedProxiesFromEnv } from "../src/client-address";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const req = (xff?: string) => new Request("https://site.example/", { headers: xff === undefined ? {} : { "x-forwarded-for": xff } });
const withEnv = async <T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> => {
  const saved = { ...process.env };
  for (const [k, v] of Object.entries(vars))
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  try {
    return await fn();
  } finally {
    process.env = saved;
  }
};

await test("read from the right: a client's made-up entries never become its address", () => {
  const one = clientAddressReader({ trustedProxies: 1 }, true);
  assert.equal(one(req("203.0.113.9")), "203.0.113.9");
  assert.equal(one(req("10.0.0.1, 10.0.0.2, 203.0.113.9")), "203.0.113.9", "only the entry the proxy wrote counts");
  const two = clientAddressReader({ trustedProxies: 2 }, true);
  assert.equal(two(req("10.6.6.6, 203.0.113.9, 192.0.2.1")), "203.0.113.9");
  assert.equal(two(req("203.0.113.9")), "unknown", "fewer entries than proxies: nothing to trust, one shared key");
  assert.equal(one(req()), "unknown");
  assert.equal(one(req(" , ")), "unknown");
  assert.equal(fromForwarded("a, , b", 1), "b", "empty entries are skipped");
  assert.equal(one(req("a".repeat(500))).length, 64, "a long entry is cut, so a key cannot be made huge");
});

await test("clientAddress is the host's own reading, used as given (trimmed and cut)", () => {
  const read = clientAddressReader({ clientAddress: (r) => r.headers.get("fly-client-ip") ?? "" }, true);
  assert.equal(
    read(new Request("https://s.example/", { headers: { "fly-client-ip": " 198.51.100.4 ", "x-forwarded-for": "1.1.1.1" } })),
    "198.51.100.4",
  );
  assert.equal(read(req("1.1.1.1")), "unknown");
  assert.throws(() => clientAddressReader({ clientAddress: () => "x", trustedProxies: 1 }, true), /not both/);
});

await test("in production a site with neither refuses to start, and says how to fix it; next build is not refused", async () => {
  assert.throws(() => clientAddressReader({}, true), /ENID_TRUSTED_PROXIES to the number of proxies in front of the site \(1 for one\)/);
  assert.throws(() => clientAddressReader({}, true), /clientAddress\(request\)/);
  for (const bad of [0, -1, 1.5, 17, Number.NaN])
    assert.throws(() => clientAddressReader({ trustedProxies: bad }, true), /trustedProxies is/);
  for (const bad of ["0", "abc", "1.5", "-1", "17", "1e1"]) assert.throws(() => trustedProxiesFromEnv(bad), /ENID_TRUSTED_PROXIES is/);
  assert.equal(trustedProxiesFromEnv(" 2 "), 2);
  assert.equal(trustedProxiesFromEnv(""), undefined);
  await withEnv({ NEXT_PHASE: "phase-production-build" }, () => assert.equal(clientAddressReader({}, true)(req("1.1.1.1")), "1.1.1.1"));
  // Development: the last entry (Next.js sets it from the socket when a local request has none).
  assert.equal(clientAddressReader({}, false)(req("10.0.0.1, 127.0.0.1")), "127.0.0.1");
});

await test("createEnidApp: production refuses to start without the setting; ENID_TRUSTED_PROXIES or the options satisfy it", async () => {
  const base = { NODE_ENV: "production", ENID_RESOURCE: "https://site.example", ENID_TRUSTED_PROXIES: undefined, NEXT_PHASE: undefined };
  const opts = {
    projectId: "p",
    storage: () => devStore({ nodeEnv: "test" }),
    auth: { authenticate: async () => null, policyContext: async () => null },
  };
  await withEnv(base, () => assert.throws(() => createEnidApp(opts), /client address is not set up\. .*ENID_TRUSTED_PROXIES/));
  await withEnv({ ...base, ENID_TRUSTED_PROXIES: "nope" }, () =>
    assert.throws(() => createEnidApp(opts), /ENID_TRUSTED_PROXIES is "nope"/),
  );
  await withEnv({ ...base, ENID_TRUSTED_PROXIES: "1" }, () => assert.ok(createEnidApp({ ...opts, inline: false })));
  await withEnv(base, () => assert.ok(createEnidApp({ ...opts, inline: false, trustedProxies: 1 })));
  await withEnv(base, () => assert.ok(createEnidApp({ ...opts, inline: false, clientAddress: () => "1.2.3.4" })));
  await withEnv({ ...base, NEXT_PHASE: "phase-production-build" }, () => assert.ok(createEnidApp({ ...opts, inline: false })));
});

await test("the address reaches the rate limits: made-up first entries share the one address the proxy wrote", async () => {
  const app = createEnidApp({ projectId: "addr", storage: await devStore(), inline: false, trustedProxies: 1 });
  await app.ready;
  const params = { params: Promise.resolve({ path: ["ask"] }) };
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++)
    statuses.push(
      (
        await app.GET(
          new Request("http://localhost:3000/_enid/ask?q=hours", { headers: { "x-forwarded-for": `10.0.${i}.1, 203.0.113.50` } }),
          params,
        )
      ).status,
    );
  assert.equal(
    statuses.filter((s) => s === 429).length,
    1,
    "thirty-one asks from one real address, whatever the first entry says: the last is refused",
  );
  const other = await app.GET(
    new Request("http://localhost:3000/_enid/ask?q=hours", { headers: { "x-forwarded-for": "203.0.113.50, 203.0.113.51" } }),
    params,
  );
  assert.notEqual(other.status, 429, "another real address is not limited");
});

await test("audit 4: the limiters' key is IPv4 per address, IPv4-mapped IPv6 as IPv4, and other IPv6 per /64", () => {
  for (const [address, key] of [
    ["203.0.113.9", "203.0.113.9"],
    ["203.0.113.9:443", "203.0.113.9"],
    ["::ffff:203.0.113.9", "203.0.113.9"],
    ["::FFFF:203.0.113.9", "203.0.113.9"],
    ["::ffff:cb00:7109", "203.0.113.9"],
    ["0:0:0:0:0:ffff:203.0.113.9", "203.0.113.9"],
    ["[::ffff:203.0.113.9]:443", "203.0.113.9"],
    ["2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002::1", "2001:db8:1:2::/64"],
    ["[2001:db8:1:2::9]:8443", "2001:db8:1:2::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["2001:db8::", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["2001:db8:1:2:3:4:192.0.2.1", "2001:db8:1:2::/64"],
    ["unknown", "unknown"],
    ["not:an:address", "not:an:address"],
    ["1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7:8:9"],
    ["::ffff:999.0.0.1", "::ffff:999.0.0.1"],
  ])
    assert.equal(rateKey(address), key, address);
  const one = clientAddressReader({ trustedProxies: 1 }, true);
  assert.equal(one(req("10.0.0.1, 2001:db8:1:2::abcd")), "2001:db8:1:2::/64");
  assert.equal(one(req("::ffff:198.51.100.7")), "198.51.100.7");
  const host = clientAddressReader({ clientAddress: (r) => r.headers.get("cf-connecting-ip") ?? "" }, true);
  assert.equal(host(new Request("https://s.example/", { headers: { "cf-connecting-ip": "2001:db8:5:6:7::1" } })), "2001:db8:5:6::/64");
});

await test("audit 4: one /64 shares one limit, whichever addresses in it a flood uses; another /64 has its own", async () => {
  const app = createEnidApp({ projectId: "addr6", storage: await devStore(), inline: false, trustedProxies: 1 });
  await app.ready;
  const params = { params: Promise.resolve({ path: ["ask"] }) };
  const ask = async (xff: string) =>
    (await app.GET(new Request("http://localhost:3000/_enid/ask?q=hours", { headers: { "x-forwarded-for": xff } }), params)).status;
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) statuses.push(await ask(`2001:db8:aa:bb:${i.toString(16)}::${(i * 7).toString(16)}`));
  assert.equal(statuses.filter((s) => s === 429).length, 1, "31 addresses in one /64: the last is refused");
  assert.notEqual(await ask("2001:db8:aa:bc::1"), 429, "the next /64 is not limited");
  // An IPv4 visitor seen through an IPv6 socket is the same visitor as over IPv4.
  for (let i = 0; i < 30; i++) await ask("198.51.100.20");
  assert.equal(await ask("::ffff:198.51.100.20"), 429);
});

console.log(`\n${passed} tests passed`);
