/**
 * The policy provider every service uses: the host's provider, with the project's freeze state
 * read from storage on every call (BUILD_PLAN M2-5; threat T-18). A freeze therefore reaches every
 * surface on its next decision, even if the host's provider never reports it.
 */
import type { PolicyContextProvider, ProjectControl } from "@enid/core";

export function frozenAware(policy: PolicyContextProvider, control: ProjectControl): PolicyContextProvider {
  return {
    async policyContext(projectId, actor, classification) {
      const [ctx, frozen] = await Promise.all([policy.policyContext(projectId, actor, classification), control.isFrozen(projectId)]);
      return ctx ? { ...ctx, projectFrozen: Boolean(ctx.projectFrozen) || frozen } : null;
    },
  };
}
