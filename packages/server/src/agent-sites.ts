/**
 * What an agent can ask connected sites, as actions it is offered as tools (BUILD_PLAN M4-10; SPEC
 * §11.5; threats T-22, T-23, T-48).
 *
 * Both need backend.read, so an agent whose owner did not give it that is not offered them.
 *
 * - enid.sites.list says which sites are connected and what each answers. A site's address is a name
 *   someone else chose, so by its schema the answer is untrusted. The other sites' own descriptions
 *   are not given to an agent at all.
 * - enid.sites.availability asks one of them which times are free. The agent names the connection by
 *   its id, a day, and a number: no words leave, so a run that read untrusted text may still ask
 *   (it is a typed read, actions.ts). The answer is another site's, so it taints the run.
 * - No agent passes a person on: a referral handles personal data, which never reaches a model. Code
 *   does that, in a delivery (referTo) or an action of the app.
 */
import { AvailabilityInput, AvailabilityOutput, defineAction, type ActionDef } from "@enidjs/core";
import { z } from "zod";

/** The framework's typed reads, for ActionRunnerDeps.typedReads. */
export const SITE_TYPED_READS: ReadonlySet<string> = new Set(["enid.sites.list", "enid.sites.availability"]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
export function agentSiteActions(): ActionDef<any, any>[] {
  return [
    defineAction({
      id: "enid.sites.list",
      description:
        "List the sites this one is connected with: each connection's id, the site's address, and whether it says which times are free.",
      input: z.object({}).strict(),
      output: z.object({
        sites: z.array(z.object({ connection: z.uuid(), site: z.string(), saysWhichTimesAreFree: z.boolean() }).strict()),
      }),
      requires: "backend.read",
      dataClasses: ["business"],
      run: async ({ ctx }) => ({
        sites: ((await ctx.sites?.list()) ?? []).map((s) => ({
          connection: s.connection,
          site: s.site,
          saysWhichTimesAreFree: s.actions.some((a) => a.format === "network/availability@1"),
        })),
      }),
    }),
    defineAction({
      id: "enid.sites.availability",
      description:
        "Ask a connected site which times are free on a day, for a number of people if it matters. When it did not answer, say that you do not know: never guess.",
      input: z.object({ connection: z.uuid(), date: AvailabilityInput.shape.date, party: AvailabilityInput.shape.party }).strict(),
      output: z.object({
        /** False when there is no answer: times is empty then, and says nothing about what is free. */
        answered: z.boolean(),
        times: AvailabilityOutput.shape.times,
      }),
      requires: "backend.read",
      dataClasses: ["business"],
      run: async ({ input, ctx }) => {
        const to = (await ctx.sites?.list())?.find((s) => s.connection === input.connection.toLowerCase());
        if (!ctx.sites || !to) return { answered: false, times: [] };
        const { date, party } = input;
        const r = await ctx.sites.call(
          to.site,
          "network/availability@1",
          { date, ...(party === undefined ? {} : { party }) },
          { key: ctx.idempotencyKey },
        );
        return r.ok && r.output.date === date ? { answered: true, times: r.output.times } : { answered: false, times: [] };
      },
    }),
  ];
}
