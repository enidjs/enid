/**
 * The site editor's browser test app (docs/proposals/2026-12-03-site-editor-plan.md, part 5): the
 * marketing starter's demo content through createEnidApp, under next start. The store is the
 * in-memory dev store, one per server process (on globalThis: Next.js may load this module once
 * per route bundle). next start is production, where devAuth refuses to run, so the test users
 * come from a test-only cookie, enid_test_user.
 */
import { devStore, readCookie, staticKeys, type DevStore, type KeyProvider } from "@enidjs/server";
import type { AuthAdapter, PolicyContextProvider, Role } from "@enidjs/core";
import { ROLE_CAPABILITIES } from "@enidjs/server";
import { starterGraph, STARTER_EMBEDS } from "@enidjs/starter-marketing";
import { createEnidApp } from "../../src/index";

const PEOPLE: Record<string, Role> = { owner: "owner", editor: "editor" };

const auth: AuthAdapter & PolicyContextProvider = {
  authenticate: async (request) => {
    const id = readCookie(request, "enid_test_user") ?? "";
    const role = PEOPLE[id];
    return role ? { actor: { type: "user", id, role } } : null;
  },
  async policyContext(_project, actor) {
    if (actor.id === "anonymous") return { actor: { ...actor }, granted: ["graph.read"] };
    const role = actor.type === "user" ? PEOPLE[actor.id] : undefined;
    if (!role) return null;
    return { actor: { ...actor, role }, granted: [...ROLE_CAPABILITIES[role]], stepUp: role === "owner" };
  },
};

const g = globalThis as { __enidEditorStore?: Promise<DevStore> };
// The test store in a production build: this app only ever runs in the test.
const store = (g.__enidEditorStore ??= devStore({ nodeEnv: "test" }));
// Test-only records key, not a real one.
const testKeys = staticKeys([Buffer.alloc(32, 9).toString("base64")]);
const keys: KeyProvider = { current: async () => (await testKeys).current(), byId: async (id) => (await testKeys).byId(id) };

export const enid = createEnidApp({
  projectId: "editor-browser",
  trustedProxies: 1,
  storage: () => store,
  auth,
  keys,
  inline: false,
  initialGraph: () => starterGraph({ demo: true }),
  embeds: STARTER_EMBEDS,
});
