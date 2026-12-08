/**
 * Who may preview with a session (production audit, December 2026): decide() decides (rule 3), as
 * pages.write at rung 0, from the AuthAdapter's policy context; no role list in the handler.
 * Security-critical. Run: tsx test/preview-access.test.ts
 */
import assert from "node:assert/strict";
import { devAuth, devStore, freezeService } from "@enidjs/server";
import type { ActorRef, AuthAdapter, PolicyContextProvider } from "@enidjs/core";
import { createEnidApp } from "../src/app";
import { previewCookies } from "../src/preview-cookie";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const ORIGIN = "http://localhost:3000";
const params = { params: Promise.resolve({ path: ["preview"] }) };
const CSRF = "c".repeat(43);

async function site(auth: AuthAdapter & PolicyContextProvider, clock?: () => Date) {
  const store = await devStore();
  const app = createEnidApp({ projectId: "pv", storage: store, auth, inline: false, ...(clock ? { clock } : {}) });
  await app.ready;
  const version = (await store.getPublishedVersion("pv", "production")) as string;
  // Allowed, the handler turns on draft mode, which needs Next's request scope: outside Next it
  // throws there, after the decision. So "allowed" is reaching it; a refusal is a 403 before it.
  // (The e2e test sees the 307 and the cookie in a real server.)
  const preview = async (cookie?: string, extra: Record<string, string> = {}): Promise<"allowed" | number> => {
    try {
      return (
        await app.GET(
          new Request(`${ORIGIN}/_enid/preview?version=${version}&path=/`, { headers: { ...(cookie ? { cookie } : {}), ...extra } }),
          params,
        )
      ).status;
    } catch (e) {
      // Exactly Next's refusal to turn on draft mode outside a request: anything else is a failure.
      if (/^`draftMode` was called outside a request scope/.test((e as Error).message)) return "allowed";
      throw e;
    }
  };
  /** An operator token minted by a signed-in user, with these scopes. */
  const mint = async (user: string, scopes: string[]): Promise<{ token: string; id: string }> => {
    const r = await app.POST(
      new Request(`${ORIGIN}/_enid/api/tokens`, {
        method: "POST",
        headers: {
          cookie: `enid_dev_user=${user}; __Host-enid-csrf=${CSRF}`,
          "x-enid-csrf": CSRF,
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ scopes, ttlSeconds: 600 }),
      }),
      { params: Promise.resolve({ path: ["api", "tokens"] }) },
    );
    assert.equal(r.status, 201, await r.clone().text());
    const body = (await r.json()) as { token: string; id?: string; info?: { id: string } };
    return { token: body.token, id: body.id ?? (body.info?.id as string) };
  };
  return { app, store, version, preview, mint };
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

await test("a token is the token path's, never the session's; grants elsewhere count for nothing here", async () => {
  const owner = devAuth({ users: [{ id: "owner", role: "owner" }] });
  const { preview } = await site(owner);
  assert.equal(await preview("enid_dev_user=owner"), "allowed");
  // With an Authorization header the request is the operator-token path (pages.write, as for a
  // session, then graph.read through the version service), and the session beside it is not consulted: a token that does not verify,
  // or a header that is not a bearer token, is refused even with the owner's cookie.
  for (const authorization of ["Bearer abc.def", "Bearer ", "Basic b3duZXI6eA=="])
    assert.equal(await preview("enid_dev_user=owner", { authorization }), 401, authorization);

  // A person whose grants are in another project (the policy context is per project), or who has
  // none here: refused.
  const seen: string[] = [];
  const elsewhere = {
    authenticate: owner.authenticate,
    policyContext: async (projectId: string, actor: ActorRef) => {
      seen.push(projectId);
      return projectId === "another"
        ? { actor: { ...actor, role: "owner" as const }, granted: ["pages.write" as const], stepUp: true }
        : null;
    },
  };
  assert.equal(await (await site(elsewhere)).preview("enid_dev_user=owner"), 403, "another project's owner");
  assert.deepEqual(seen, ["pv"], "asked about this project only");
  const ungranted = {
    authenticate: owner.authenticate,
    policyContext: async (_p: string, actor: ActorRef) => ({ actor: { ...actor, role: "editor" as const }, granted: [], stepUp: false }),
  };
  assert.equal(await (await site(ungranted)).preview("enid_dev_user=owner"), 403, "no grants here");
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

await test("audit 4: a token's preview needs pages.write, as a session's does; graph.read alone opens nothing", async () => {
  const auth = devAuth({
    users: [
      { id: "editor", role: "editor" },
      { id: "viewer", role: "viewer" },
    ],
  });
  const { preview, mint } = await site(auth);
  const reader = await mint("editor", ["graph.read"]);
  assert.equal(await preview(undefined, { authorization: `Bearer ${reader.token}` }), 403, "graph.read only");
  const writer = await mint("editor", ["graph.read", "pages.write"]);
  assert.equal(await preview(undefined, { authorization: `Bearer ${writer.token}` }), "allowed", "graph.read and pages.write");
  const viewers = await mint("viewer", ["graph.read"]);
  assert.equal(await preview(undefined, { authorization: `Bearer ${viewers.token}` }), 403, "a viewer's token");
});

await test("audit 4: a preview cookie opened by a token holds only while the token is allowed pages.write", async () => {
  process.env.ENID_PREVIEW_SECRET = "preview-secret-for-tests-only-0123456789abcdef";
  try {
    const auth = devAuth({ users: [{ id: "editor", role: "editor" }] });
    const { app, version, mint } = await site(auth);
    const seal = previewCookies({ projectId: "pv", secret: process.env.ENID_PREVIEW_SECRET });
    const cookieFor = async (t: { token: string; id: string }) =>
      seal.seal(version, { kind: "token", actor: { type: "user", id: "editor", token: t.id } });
    const req = new Request(`${ORIGIN}/`);
    const writer = await mint("editor", ["graph.read", "pages.write"]);
    assert.equal((await app.previewFor(req, await cookieFor(writer), true)).version, version, "pages.write: shown");
    const reader = await mint("editor", ["graph.read"]);
    assert.deepEqual(await app.previewFor(req, await cookieFor(reader), true), { version: null, stale: true }, "graph.read only");
  } finally {
    delete process.env.ENID_PREVIEW_SECRET;
  }
});

await test("audit 4: preview decisions are audited, allowed and refused, for sessions and tokens; a flood writes ten rows and a count", async () => {
  let t = Date.parse("2026-12-07T12:00:00Z");
  const auth = devAuth({
    users: [
      { id: "editor", role: "editor" },
      { id: "viewer", role: "viewer" },
    ],
  });
  const { store, version, preview, mint } = await site(auth, () => new Date(t));
  const rows = () => store.audit.filter((e) => e.action === "preview.open").map((e) => [e.decision, e.reason, e.actor.id, e.versionId]);

  assert.equal(await preview("enid_dev_user=editor"), "allowed");
  assert.equal(await preview("enid_dev_user=viewer"), 403);
  const writer = await mint("editor", ["graph.read", "pages.write"]);
  assert.equal(await preview(undefined, { authorization: `Bearer ${writer.token}` }), "allowed");
  const reader = await mint("editor", ["graph.read"]);
  assert.equal(await preview(undefined, { authorization: `Bearer ${reader.token}` }), 403);
  assert.equal(await preview(undefined, { authorization: "Bearer not-a-token" }), 401);
  assert.deepEqual(rows(), [
    ["allow", "session", "editor", version],
    ["deny", "session:not_allowed", "viewer", version],
    ["allow", "token", "editor", version],
    ["deny", "token:pages.write", "editor", version],
    ["deny", "token:invalid", "anonymous", version],
  ]);
  const secrets = JSON.stringify(store.audit.filter((e) => e.action === "preview.open"));
  assert.ok(!secrets.includes(writer.token) && !secrets.includes(reader.token), "no token is ever audited");

  // A flood of refusals: anyone may send them, so the rows are bounded. Next minute: a fresh ten.
  t += 60_000;
  const before = rows().length;
  for (let i = 0; i < 500; i++) assert.equal(await preview(), 403);
  assert.equal(rows().length - before, 10, "ten refusal rows in the minute");
  t += 60_000;
  assert.equal(await preview("enid_dev_user=editor"), "allowed");
  const after = rows().slice(before + 10);
  assert.deepEqual(after, [
    ["deny", `refusals_not_audited 490 since ${new Date(t - 60_000).toISOString()}`, "anonymous", undefined],
    ["allow", "session", "editor", version],
  ]);
});

console.log(`\n${passed} tests passed`);
