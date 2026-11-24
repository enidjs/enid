/**
 * Node's half of the egress guard (BUILD_PLAN M3-9, threat T-11), against a real TLS server on
 * this machine: the transport connects to the pinned address without looking the name up, still
 * checks the certificate against the name, caps the body, and stops when aborted. Also: the
 * guard and createEnidApp refuse bad egress configuration with what to change.
 * Run: tsx test/egress.test.ts   (needs openssl on the PATH, as on macOS and CI)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_CALLER, egressGuard } from "@enidjs/server";
import { createEnidApp } from "../src/app";
import { EgressError, nodeResolve, nodeTransport } from "../src/egress";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const dir = mkdtempSync(join(tmpdir(), "enid-egress-"));
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    join(dir, "key.pem"),
    "-out",
    join(dir, "cert.pem"),
    "-days",
    "1",
    "-subj",
    "/CN=pinned.test",
    "-addext",
    "subjectAltName=DNS:pinned.test",
  ],
  { stdio: "ignore" },
);
const cert = readFileSync(join(dir, "cert.pem"), "utf8");
const seen: { host: string | undefined; path: string | undefined; method: string | undefined; body: string }[] = [];
const server: Server = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
  let body = "";
  req.on("data", (c: Buffer) => (body += c.toString()));
  req.on("end", () => {
    seen.push({ host: req.headers.host, path: req.url, method: req.method, body });
    if (req.url === "/big") return res.end("x".repeat(64 * 1024));
    if (req.url === "/hang") return; // never answers
    res.writeHead(201, { "x-reply": "yes" });
    res.end(`hello ${body}`);
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as AddressInfo).port;
const transport = nodeTransport({ ca: cert });
const base = { address: "127.0.0.1", family: 4 as const, port, headers: {}, body: null, maxBytes: 1024 * 1024 };

try {
  await test("the transport connects to the pinned address: the name pinned.test is never looked up", async () => {
    const res = await transport({
      ...base,
      host: "pinned.test", // does not resolve anywhere; only the pinned address makes this work
      method: "POST",
      path: "/in?x=1",
      headers: { "content-type": "text/plain", "x-trace": "t1" },
      body: new TextEncoder().encode("world"),
      signal: new AbortController().signal,
    });
    assert.equal(res.status, 201);
    assert.equal(new TextDecoder().decode(res.body), "hello world");
    assert.ok(res.headers.some(([k, v]) => k.toLowerCase() === "x-reply" && v === "yes"));
    assert.deepEqual(seen.at(-1), { host: `pinned.test:${port}`, path: "/in?x=1", method: "POST", body: "world" });
  });

  await test("the certificate is still checked against the host name, not the address", async () => {
    await assert.rejects(
      transport({ ...base, host: "other.test", method: "GET", path: "/", signal: new AbortController().signal }),
      (e: Error) =>
        /altnames|Hostname\/IP does not match|ERR_TLS_CERT_ALTNAME_INVALID/.test(`${e.message} ${(e as { code?: string }).code ?? ""}`),
    );
    await assert.rejects(
      nodeTransport()({ ...base, host: "pinned.test", method: "GET", path: "/", signal: new AbortController().signal }),
      /self[- ]signed|unable to verify/i,
      "an untrusted certificate is refused",
    );
  });

  await test("the body stops at maxBytes, and an abort stops the request", async () => {
    await assert.rejects(
      transport({ ...base, host: "pinned.test", method: "GET", path: "/big", maxBytes: 1000, signal: new AbortController().signal }),
      (e: unknown) => e instanceof EgressError && e.code === "too_large",
    );
    const controller = new AbortController();
    const pending = transport({ ...base, host: "pinned.test", method: "GET", path: "/hang", signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(pending, /abort/i);
  });

  await test("nodeResolve gives every address; the guard refuses a name that resolves to loopback", async () => {
    const addresses = await nodeResolve("localhost");
    assert.ok(addresses.length >= 1 && addresses.every((a) => (a.family === 4 || a.family === 6) && typeof a.address === "string"));
    const guard = egressGuard({ projectId: "site", allow: ["localhost.example"], resolve: async () => addresses, transport });
    await assert.rejects(
      guard.fetchFor(APP_CALLER)({ url: "https://localhost.example/" }),
      (e: unknown) => e instanceof EgressError && e.code === "address_blocked",
    );
    assert.equal(seen.filter((s) => s.path === "/").length, 0, "nothing reached the local server");
  });

  await test("createEnidApp refuses bad egress and secret configuration before anything starts", async () => {
    assert.throws(
      () => createEnidApp({ egress: { allow: ["169.254.169.254"] } }),
      /createEnidApp egress: egress\.allow: "169\.254\.169\.254" is an IP address/,
    );
    assert.throws(
      () =>
        createEnidApp({
          egress: { allow: ["api.crm.example"] },
          secrets: { crm: { env: "NEXT_PUBLIC_CRM_KEY", hosts: ["api.crm.example"] } },
        }),
      /would be sent to browsers/,
    );
    assert.throws(
      () => createEnidApp({ secrets: { crm: { env: "CRM_KEY", hosts: ["api.crm.example"] } } }),
      /"api\.crm\.example" is not on the egress allowlist/,
    );
  });
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} tests passed`);
