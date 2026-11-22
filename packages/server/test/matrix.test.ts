/**
 * Authorization matrix (BUILD_PLAN M1-11, acceptance A1.4; threat T-02): every operation, as
 * every kind of actor, returns what decide() says, and only that.
 * Run: tsx test/matrix.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  CAPABILITIES,
  createRegistry,
  decide,
  defineAction,
  type ActorRef,
  type Capability,
  type Classification,
  type PolicyContext,
} from "@enid/core";
import {
  actionRunner,
  freezeService,
  memoryIdempotencyStore,
  PolicyDeniedError,
  TokenError,
  tokenScoped,
  tokenService,
  versionService,
} from "../src/index";
import { Directory, MemoryStore } from "./memory";

const P = "site";
const dir = new Directory();
const actors: { ref: ActorRef; ctx: Omit<PolicyContext, "actor"> & { role?: "owner" | "admin" | "editor" | "viewer" } }[] = [
  { ref: { type: "user", id: "owner" }, ctx: { role: "owner", granted: [...CAPABILITIES], stepUp: true } },
  { ref: { type: "user", id: "admin" }, ctx: { role: "admin", granted: [...CAPABILITIES] } },
  { ref: { type: "user", id: "editor" }, ctx: { role: "editor", granted: ["graph.read", "pages.write", "data.write", "publish"] } },
  { ref: { type: "user", id: "viewer" }, ctx: { role: "viewer", granted: ["graph.read"] } },
  ...(["L0", "L1", "L2", "L3"] as const).map((autonomy) => ({
    ref: { type: "agent" as const, id: `agent.${autonomy.toLowerCase()}` },
    ctx: { granted: ["graph.read", "pages.write", "publish"] as Capability[], autonomy },
  })),
  { ref: { type: "external-agent", id: "visitor" }, ctx: { granted: ["graph.read", "data.write"] } },
  { ref: { type: "app", id: "partner.example" }, ctx: { granted: ["graph.read", "data.write", "publish"] } },
  { ref: { type: "system", id: "watch" }, ctx: { granted: [] } },
];
for (const a of actors) dir.add(a.ref, a.ctx);
const unknown: ActorRef = { type: "user", id: "stranger" };

const caps: Capability[] = ["graph.read", "pages.write", "data.write", "publish", "rollback", "policy.manage", "secrets.use"];
const actions = caps.map((c) =>
  defineAction({ id: `probe.${c.replace(".", "-")}`, description: c, input: z.object({}), requires: c, run: () => ({ ok: true }) }),
);
const store = new MemoryStore();
const runner = actionRunner({
  projectId: P,
  actions,
  policy: dir,
  control: store,
  idempotency: memoryIdempotencyStore(),
  audit: async () => undefined,
});

const v0 = store.bootstrap(P);
const versions = versionService({ storage: store, history: store, policy: dir, registry: createRegistry([]) });
// Minting a token delegates a capability: allowed for users whose grants decide() allows now.
const tokens = tokenService({
  tokens: store,
  policy: tokenScoped(dir, store),
  control: store,
  audience: "https://site.example",
  audit: async () => undefined,
});

// The switch flips state, so it gets a store of its own; the other cells must not see its flips.
const switchStore = new MemoryStore();
const freeze = freezeService({ control: switchStore, policy: dir, audit: async () => undefined });
const SECURITY: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };
/** The switch is decided as if unfrozen; unfreezing is a security change (freeze.ts). */
const expectedSwitch = async (ref: ActorRef, unfreeze: boolean) => {
  const ctx = await dir.policyContext(P, ref);
  if (!ctx) return false;
  const classification: Classification = unfreeze ? SECURITY : { ...SECURITY, riskClass: "content" };
  return decide({ ...ctx, projectFrozen: false, capability: "policy.manage", classification }).decision === "allow";
};
const expected = async (ref: ActorRef, capability: Capability, frozen = false) => {
  const ctx = await dir.policyContext(P, ref);
  return ctx ? decide({ ...ctx, capability, projectFrozen: frozen }).decision === "allow" : false;
};

let cells = 0;
let keyN = 0;
for (const frozen of [false, true]) {
  dir.frozen = frozen;
  for (const ref of [...actors.map((a) => a.ref), unknown]) {
    for (const [i, cap] of caps.entries()) {
      const r = await runner.call(actions[i]?.id ?? "", {}, ref, `matrix-key-${String(keyN++).padStart(6, "0")}`);
      assert.equal(r.ok, await expected(ref, cap, frozen), `${ref.type}:${ref.id} calling an action that needs ${cap} (frozen: ${frozen})`);
      cells++;
    }
    const history = await versions.history(P, ref).then(
      () => true,
      (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
    );
    assert.equal(history, await expected(ref, "graph.read", frozen), `${ref.type}:${ref.id} reading history (frozen: ${frozen})`);
    const rollback = await versions.rollback(P, "production", v0, ref).then(
      () => true,
      (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
    );
    assert.equal(rollback, await expected(ref, "rollback", frozen), `${ref.type}:${ref.id} rolling back (frozen: ${frozen})`);
    const check = await versions.check(P, { env: "production" }, ref).then(
      () => true,
      (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
    );
    assert.equal(check, await expected(ref, "graph.read", frozen), `${ref.type}:${ref.id} checking a version (frozen: ${frozen})`);
    for (const unfreeze of [false, true]) {
      await switchStore.setFrozen(P, unfreeze);
      const flipped = await freeze.set(P, !unfreeze, ref).then(
        () => true,
        (e) => (e instanceof PolicyDeniedError ? false : Promise.reject(e)),
      );
      assert.equal(
        flipped,
        await expectedSwitch(ref, unfreeze),
        `${ref.type}:${ref.id} ${unfreeze ? "unfreezing" : "freezing"} (frozen: ${frozen})`,
      );
    }
    for (const scope of ["graph.read", "pages.write"] as const) {
      const minted = await tokens.mint(P, ref, { scopes: [scope] }).then(
        () => true,
        (e) => (e instanceof PolicyDeniedError || e instanceof TokenError ? false : Promise.reject(e)),
      );
      const may = ref.type === "user" && (await expected(ref, scope, frozen));
      assert.equal(minted, may, `${ref.type}:${ref.id} minting a ${scope} token (frozen: ${frozen})`);
    }
    cells += 7;
  }
}
console.log(`ok  A1.4 ${cells} cells: every operation, for every actor, frozen and not, matches decide()`);
console.log(`\n1 tests passed`);
