/**
 * Test doubles for the service tests: the dev store (as MemoryStore) and a policy provider
 * whose grants tests change between calls.
 */
import { actorKey, type ActorRef, type Id, type PolicyContext, type PolicyContextProvider } from "@enidjs/core";

/** The service tests' store is the dev store (src/dev-store.ts). */
export { DevStore as MemoryStore } from "../src/dev-store";

/** Who may do what, as of now. Tests change it between calls to check grants are never cached. */
export class Directory implements PolicyContextProvider {
  readonly people = new Map<string, PolicyContext>();
  frozen = false;

  add(ref: ActorRef, ctx: Omit<PolicyContext, "actor"> & { role?: "owner" | "admin" | "editor" | "viewer" }): ActorRef {
    const { role, ...rest } = ctx;
    this.people.set(actorKey(ref), { ...rest, actor: role ? { ...ref, role } : { ...ref } });
    return ref;
  }

  async policyContext(_project: Id, actor: ActorRef) {
    const ctx = this.people.get(actorKey(actor));
    return ctx ? { ...ctx, projectFrozen: this.frozen } : null;
  }
}
