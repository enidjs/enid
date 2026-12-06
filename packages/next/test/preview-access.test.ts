/**
 * Who may preview with a session (production audit, December 2026): decide() decides (rule 3), as
 * pages.write at rung 0, from the AuthAdapter's policy context; no role list in the handler.
 * Security-critical. Run: tsx test/preview-access.test.ts
 */
import assert from "node:assert/strict";
import { devAuth, devStore, freezeService } from "@enidjs/server";
import type { ActorRef, AuthAdapter, PolicyContextProvider } from "@enidjs/core";
import { createEnidApp } from "../src/app";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const ORIGIN = "http://localhost:3000";
const params = { params: Promise.resolve({ path: ["preview"] }) };

async function site(auth: AuthAdapter & PolicyContextProvider) {
  const store = await devStore();
  const app = createEnidApp({ projectId: "pv", storage: store, auth, inline: false });
  await app.ready;
  const version = (await store.getPublishedVersion("pv", "production")) as string;
  // Allowed, the handler turns on draft mode, which needs Next's request scope: outside Next it
  // throws there, after the decision. So "allowed" is reaching it; a refusal is a 403 before it.
  // (The e2e test sees the 307 and the cookie in a real server.)
  const preview = async (cookie?: string): Promise<"allowed" | number> => {
    try {
      return (
        await app.GET(new Request(`${ORIGIN}/_enid/preview?version=${version}&path=/`, { headers: cookie ? { cookie } : {} }), params)
      ).status;
    } catch (e) {
      if (/draftMode/.test(String((e as Error).stack))) return "allowed";
      throw e;
    }
  };
  return { store, preview };
}

await test("a session's preview is decide()'s: owner, admin, and editor may; a viewer, someone unknown, or no one may not", async () => {
  const auth = devAuth({
    users: [
      { id: "owner", role: "owner" },
      { id: "admin", role: "admin" },
      { id: "editor", role: "editor" },
      { id: "viewer", role: "viewer" },
      // An editor whose grants were narrowed: decide() refuses for want of the capability, whatever the role says.
      { id: "narrow", role: "editor", capabilities: ["graph.read"] },
    ],
  });
  const { preview } = await site(auth);
  for (const who of ["owner", "admin", "editor"]) assert.equal(await preview(`enid_dev_user=${who}`), "allowed", who);
  for (const who of ["viewer", "narrow", "nobody"]) assert.equal(await preview(`enid_dev_user=${who}`), 403, who);
  assert.equal(await preview(), 403, "signed out");
});

await test("the decision is the policy context's, read per request: an adapter that knows no one lets no one preview", async () => {
  const base = devAuth({ users: [{ id: "owner", role: "owner" }] });
  const seen: ActorRef[] = [];
  const auth = {
    authenticate: base.authenticate,
    policyContext: async (_p: string, actor: ActorRef) => {
      seen.push(actor);
      return null;
    },
  };
  const { preview } = await site(auth);
  assert.equal(await preview("enid_dev_user=owner"), 403, "a session with an owner's role, but no policy context: refused");
  assert.deepEqual(
    seen.map((a) => `${a.type}:${a.id}`),
    ["user:owner"],
  );
});

await test("a freeze stops publishing, not previewing: an editor still previews a frozen site", async () => {
  const auth = devAuth({
    users: [
      { id: "owner", role: "owner", stepUp: true },
      { id: "editor", role: "editor" },
    ],
  });
  const { store, preview } = await site(auth);
  await freezeService({ control: store, policy: auth, audit: async () => undefined }).set("pv", true, { type: "user", id: "owner" });
  assert.equal(await store.isFrozen("pv"), true);
  assert.equal(await preview("enid_dev_user=editor"), "allowed");
});

console.log(`\n${passed} tests passed`);
