/**
 * marketing.testimonial.cite (the marketing starter): proposes showing a testimonial on a page, in
 * one change set: a testimonial node citing the record, and a testimonial@1 instance placing it.
 * The words stay in the record. The change set is proposed as the caller, who needs data.write to
 * call this and the write capability for what it changes; publishing it is a separate step
 * (enid publish <id>), checked again at publish (the record must still exist, with consent).
 */
import { defineAction } from "@enidjs/core";
import { citeTestimonial } from "@enidjs/starter-marketing";
import { z } from "zod";

const InstanceId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
  .max(128);

export const citeTestimonialAction = defineAction({
  id: "marketing.testimonial.cite",
  description:
    "Propose showing a testimonial from the testimonials collection on a page, cited from its record. Publish the change set to show it.",
  input: z.object({
    /** The record's id, from GET /_enid/api/records?collection=testimonials. */
    record: z.uuid(),
    /** Where it goes: the page, the instance whose slot holds it, and the slot. */
    page: InstanceId.default("home"),
    parent: InstanceId.default("reviews"),
    slot: z.string().min(1).max(64).default("items"),
    index: z.number().int().min(0).max(1000).default(0),
    /** The new instance's id. Default: t- and the record id. */
    instance: InstanceId.optional(),
  }),
  output: z.object({ changeSet: z.string(), status: z.string(), findings: z.array(z.string()) }),
  requires: "data.write",
  run: async ({ input, ctx }) => {
    if (!ctx.propose) throw new Error("This host gives actions no change-set service. Use createEnidApp, or cite with enid propose.");
    const node = `testimonial:${input.record}`;
    const r = await ctx.propose({
      intent: `Show testimonial ${input.record} on ${input.page}`,
      ops: [
        // Approved in the node: the change set's own approval is the person's review of the words.
        ...citeTestimonial(input.record).map((op) => (op.op === "createNode" ? { ...op, data: { ...op.data, status: "approved" } } : op)),
        {
          op: "addInstance",
          nodeId: input.page,
          parentId: input.parent,
          slot: input.slot,
          index: input.index,
          instance: { id: input.instance ?? `t-${input.record}`, component: "testimonial@1", props: { testimonial: node } },
        },
      ],
    });
    // An invalid change says why, with what to fix (a page or slot that does not exist, say).
    return { changeSet: r.id, status: r.status, findings: r.findings.map((f) => f.message) };
  },
});
