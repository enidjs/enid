/**
 * enid-postgres setup (BUILD_PLAN M3-14): what it reads from the environment, and what it says
 * when something is missing. No database needed; provision.test.ts covers the setup itself.
 * Run: tsx test/setup-env.test.ts
 */
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { scramVerifier } from "../src/provision";
import { setupFromEnv } from "../src/setup-cli";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const ORG = "6f1c2d3e-4f50-4a61-8b72-9c8d7e6f5a4b";
const PROJECT = "7a2b3c4d-5e6f-4a71-8b82-9d0e1f2a3b4c";
const APP_PASSWORD = "app-password-for-the-env-test-0123";
const env = {
  ENID_DATABASE_ADMIN_URL: "postgres://admin:admin-pw@db:5432/enid",
  ENID_DATABASE_URL: `postgres://enid_web:${encodeURIComponent(APP_PASSWORD)}@db:5432/enid`,
  ENID_ORG_ID: ORG,
  ENID_PROJECT_ID: PROJECT,
};

test("the app's login and password come from its own URL, the one the app connects with", () => {
  const { admin, options } = setupFromEnv(env);
  assert.equal(admin, env.ENID_DATABASE_ADMIN_URL);
  assert.deepEqual(options, { appUser: "enid_web", appPassword: APP_PASSWORD, orgId: ORG, projectId: PROJECT });
});

test("anything missing is named, with how to set it; nothing secret is echoed", () => {
  for (const name of Object.keys(env)) {
    const rest = Object.fromEntries(Object.entries(env).filter(([k]) => k !== name));
    assert.throws(() => setupFromEnv(rest), new RegExp(`${name} is not set`), name);
  }
  assert.throws(() => setupFromEnv({ ...env, ENID_DATABASE_URL: "postgres://db:5432/enid" }), /needs the app's login and password/);
  assert.throws(() => setupFromEnv({ ...env, ENID_DATABASE_URL: "mysql://u:p@db/enid" }), /a postgres:\/\/ URL/);
  assert.throws(
    () => setupFromEnv({ ...env, ENID_DATABASE_URL: "postgres://enid_web:%E0%A4%A@db/enid" }),
    (e: Error) => /ENID_DATABASE_URL has a malformed %-escape/.test(e.message) && !e.message.includes("%E0"),
  );
});

test("the SCRAM-SHA-256 verifier matches RFC 7677's example exchange, so the server never sees the password", () => {
  const salt = Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64");
  const v = scramVerifier("pencil", salt);
  const m = /^SCRAM-SHA-256\$4096:([^$]+)\$([^:]+):(.+)$/.exec(v);
  assert.ok(m, v);
  assert.equal(m[1], "W22ZaJ0SNY7soEsUEjb6gQ==");
  const storedKey = Buffer.from(m[2] as string, "base64");
  const serverKey = Buffer.from(m[3] as string, "base64");
  const authMessage =
    "n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";
  assert.equal(
    createHmac("sha256", serverKey).update(authMessage).digest("base64"),
    "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=",
    "the server signature",
  );
  const proof = Buffer.from("dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=", "base64");
  const signature = createHmac("sha256", storedKey).update(authMessage).digest();
  const clientKey = Buffer.from(proof.map((b, i) => b ^ (signature[i] as number)));
  assert.deepEqual(createHash("sha256").update(clientKey).digest(), storedKey, "the client proof verifies against the stored key");
  assert.ok(!v.includes("pencil"));
  assert.notEqual(scramVerifier("pencil"), scramVerifier("pencil"), "a fresh salt each time");
});

console.log(`\n${passed} tests passed`);
