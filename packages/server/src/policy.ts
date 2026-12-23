/**
 * The policy provider every service uses (BUILD_PLAN M2-4, M2-5).
 *
 * - frozenAware: the host's provider, with the project's freeze state read from storage on every
 *   call, so a freeze reaches every surface on its next decision (threat T-18).
 * - Fail closed for operator tokens (threat T-07): a caller acting through a token is refused
 *   unless the provider is token-scoped (tokenScoped in tokens.ts), so a host that forgets to scope
 *   tokens never lets one act with its user's full grants. A connected agent ("delegate") is refused
 *   by the same guard: only the token-scoped provider knows its connection and its person.
 */
import type { PolicyContextProvider, ProjectControl } from "@enidjs/core";

/** Marks a provider that applies operator-token scopes itself. */
export const TOKEN_AWARE: unique symbol = Symbol.for("enid.policy.tokenAware");
export type TokenAwareProvider = PolicyContextProvider & { [TOKEN_AWARE]: true };

const isTokenAware = (p: PolicyContextProvider): boolean => (p as Partial<TokenAwareProvider>)[TOKEN_AWARE] === true;

/** Refuses token callers unless the provider scopes tokens. */
export function tokenGuard(policy: PolicyContextProvider): PolicyContextProvider {
  if (isTokenAware(policy)) return policy;
  return {
    policyContext: (projectId, actor, classification) =>
      actor.token || actor.type === "delegate" ? Promise.resolve(null) : policy.policyContext(projectId, actor, classification),
  };
}

export function frozenAware(policy: PolicyContextProvider, control: ProjectControl): PolicyContextProvider {
  const guarded = tokenGuard(policy);
  return {
    async policyContext(projectId, actor, classification) {
      const [ctx, frozen] = await Promise.all([guarded.policyContext(projectId, actor, classification), control.isFrozen(projectId)]);
      return ctx ? { ...ctx, projectFrozen: Boolean(ctx.projectFrozen) || frozen } : null;
    },
  };
}
