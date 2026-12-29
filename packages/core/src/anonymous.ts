/**
 * Anonymous callers of actions (SPEC §11.2): anyone at all, with no proof of who they are. An action
 * is open to them only when its definition says expose: "anonymous", and only to read. Pure code.
 */
import type { ActorRef } from "./changeset-store";
import type { ActionDef, Capability } from "./contracts";

/** Who an unauthenticated caller of an action is. */
export const ANONYMOUS_CALLER: ActorRef = Object.freeze({ type: "external-agent", id: "anonymous" } as const);

export const isAnonymousCaller = (a: Pick<ActorRef, "type" | "id">): boolean =>
  a.type === ANONYMOUS_CALLER.type && a.id === ANONYMOUS_CALLER.id;

/**
 * The capabilities of the anonymous tier: reading what is published, and records without their
 * personal fields. It is this tier's grant, as ROLE_CAPABILITIES is a role's.
 */
export const ANONYMOUS_CAPABILITIES: readonly Capability[] = Object.freeze(["graph.read", "data.read"] as const);

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
type AnyAction = ActionDef<any, any>;
type CalledAction = Pick<AnyAction, "requires"> & { expose?: AnyAction["expose"]; dataClasses?: readonly string[] };

/**
 * What an anonymous caller is granted for one call to this action: its capability, if the action is
 * exposed to anonymous, only reads, and says what data it handles with none of it personal. Else nothing.
 */
export function anonymousGrant(action: CalledAction | undefined): Capability[] {
  if (!action || action.expose !== "anonymous") return [];
  if (!action.dataClasses?.length || action.dataClasses.includes("personal")) return [];
  return ANONYMOUS_CAPABILITIES.includes(action.requires) ? [action.requires] : [];
}
