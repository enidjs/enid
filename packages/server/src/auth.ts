/**
 * Development authentication with fixed users and roles (BUILD_PLAN M1-8).
 *
 * devAuth({ users }) is an AuthAdapter and a PolicyContextProvider for local development and
 * tests: a user is chosen by the enid_dev_user cookie, and each role gets default capabilities.
 * It refuses to start when NODE_ENV is "production", and createEnidApp uses it by default only in
 * development mode (ENID_DEV=1, which enid dev sets). Real deployments map their own session to
 * an Actor with an AuthAdapter of their own (SPEC §12, D9).
 */
import {
  CAPABILITIES,
  Id,
  type ActorRef,
  type AuthAdapter,
  type Capability,
  type PolicyContext,
  type PolicyContextProvider,
  type RequestHeaders,
  type Role,
  type Session,
} from "@enidjs/core";

export const DEV_USER_COOKIE = "enid_dev_user";

/** The variable that turns development mode on: `enid dev` sets it. */
export const DEV_MODE_ENV = "ENID_DEV";

/**
 * Development mode is explicit: ENID_DEV=1, never in production. A site that only lacks
 * NODE_ENV=production (a staging server, a custom server, `next dev` on a public machine) is not in
 * development, so nothing switches devAuth or the dev store on for it by default.
 */
export function devModeOn(env: Record<string, string | undefined> = processEnv()): boolean {
  return env[DEV_MODE_ENV] === "1" && env.NODE_ENV !== "production";
}
const processEnv = () => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

/**
 * What only a visitor acts with, so no staff role holds it: their own records (records.own.*),
 * granted per operation by a collection's access rule. decide() refuses it to staff anyway.
 */
const VISITOR_ONLY: ReadonlySet<Capability> = new Set<Capability>(["records.own.read", "records.own.write"]);
/** What only an agent's run acts with: memory.write (M4-15). People edit memory as agents.manage. */
const AGENT_ONLY: ReadonlySet<Capability> = new Set<Capability>(["memory.write"]);
/** A connector's operations (Track B1): no role holds them; an owner grants them per operation. */
const GRANTED_PER_OPERATION: ReadonlySet<Capability> = new Set<Capability>(["backend.read", "backend.write"]);
const STAFF_CAPABILITIES: readonly Capability[] = Object.freeze(
  CAPABILITIES.filter((c) => !VISITOR_ONLY.has(c) && !AGENT_ONLY.has(c) && !GRANTED_PER_OPERATION.has(c)),
);

/** Default capabilities per role. decide() still applies role rules, approvals, and step-up. */
export const ROLE_CAPABILITIES: Readonly<Record<Role, readonly Capability[]>> = {
  owner: STAFF_CAPABILITIES,
  admin: STAFF_CAPABILITIES,
  editor: ["graph.read", "pages.write", "data.write", "components.write", "publish", "analytics.read", "leads.read"],
  viewer: ["graph.read", "analytics.read"],
};

export interface DevUser {
  id: string;
  role: Role;
  /** Treat this user as recently re-authenticated (step-up). Default false. */
  stepUp?: boolean;
  /** Override the role's default capabilities. */
  capabilities?: readonly Capability[];
}

/** The value of one cookie from a Cookie header, or null. */
export function readCookie(request: RequestHeaders, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

export function devAuth(options: {
  users: readonly DevUser[];
  nodeEnv?: string;
}): AuthAdapter & PolicyContextProvider & { userIds(): string[] } {
  const mode = options.nodeEnv ?? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV;
  if (mode === "production") {
    throw new Error(
      "devAuth is for development only and refuses to run in production. Provide an AuthAdapter backed by your real sign-in.",
    );
  }
  const users = new Map<string, DevUser>();
  for (const u of options.users) {
    if (!Id.safeParse(u.id).success) throw new Error(`Dev user id "${u.id}" is not a valid id. Use letters, digits, and . _ : - /.`);
    if (users.has(u.id)) throw new Error(`Dev user "${u.id}" is listed twice.`);
    users.set(u.id, u);
  }

  return {
    async authenticate(request: RequestHeaders): Promise<Session | null> {
      const id = readCookie(request, DEV_USER_COOKIE);
      const user = id ? users.get(id) : undefined;
      if (!user) return null;
      return {
        actor: { type: "user", id: user.id, role: user.role },
        ...(user.stepUp ? { authenticatedAt: new Date().toISOString() } : {}),
      };
    },

    async policyContext(_projectId: string, actor: ActorRef): Promise<PolicyContext | null> {
      const user = actor.type === "user" ? users.get(actor.id) : undefined;
      if (!user) return null;
      return {
        actor: { type: "user", id: user.id, role: user.role },
        granted: [...(user.capabilities ?? ROLE_CAPABILITIES[user.role])],
        stepUp: user.stepUp ?? false,
      };
    },

    userIds: () => [...users.keys()].sort(),
  };
}
