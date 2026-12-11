/**
 * Testimonials (BUILD_PLAN M3-14; SPEC §15 "testimonials, records only").
 *
 * A testimonial is words a person gave to be published, through a form whose consent says so,
 * into a collection marked `testimonials: true` (forms.ts). The graph holds a `testimonial` node
 * with only the record's id and a status; the words stay in the record. So erasing the record
 * removes the testimonial from every version, a rollback cannot bring it back, and agents reading
 * the graph never read lead text (AGENTS.md rule 9).
 *
 * - Proposing or publishing a testimonial checks its record (recordProblem), in the change-set
 *   service; a page may place only an approved one (testimonialReferenceFindings).
 * - Rendering reads the record again and shows nothing when recordProblem finds one (next site).
 * - The node is classified like a fact (contracts.ts): risk class data, so a person approves it.
 */
import { z } from "zod";
import type { Finding, Id, NodeType } from "./contracts";
import { isTestimonialCollection, type CollectionData, type StoredRecord } from "./forms";

export const TESTIMONIAL_COMPONENT = "testimonial@1";

export const TestimonialData = z
  .object({
    /** The id of the record that holds the words. */
    record: z.string().uuid("record is the id of a record in a testimonials collection."),
    status: z.enum(["draft", "approved", "retired"]),
  })
  .strict();
export type TestimonialData = z.infer<typeof TestimonialData>;

export interface TestimonialSet {
  testimonials: Map<Id, TestimonialData>;
  findings: Finding[];
}

const finding = (nodeId: Id, code: string, message: string, instanceId?: string): Finding => ({
  level: "error",
  step: "policy",
  code,
  message,
  nodeId,
  ...(instanceId ? { instanceId } : {}),
});

/** A version's testimonial nodes, parsed. A node whose data does not parse is a finding. */
export function buildTestimonials(nodes: readonly { id: Id; type: NodeType; data: unknown }[]): TestimonialSet {
  const testimonials = new Map<Id, TestimonialData>();
  const findings: Finding[] = [];
  for (const n of nodes) {
    if (n.type !== "testimonial") continue;
    const p = TestimonialData.safeParse(n.data);
    if (p.success) testimonials.set(n.id, p.data);
    else if (findings.length < 50)
      for (const i of p.error.issues.slice(0, 3))
        findings.push(
          finding(
            n.id,
            "testimonial.invalid",
            `Testimonial "${n.id}" ${i.path.length ? i.path.join(".") : "(data)"}: ${i.message} A testimonial holds only "record" and "status"; its words stay in the record.`,
          ),
        );
  }
  return { testimonials, findings };
}

type RawInstance = { id: string; component: string; props: Record<string, unknown>; slots?: Record<string, unknown[]> };
type Slots = Readonly<Record<string, readonly unknown[]>> | undefined;

/** Every testimonial a tree places, with the instance that places it. */
export function testimonialRefs(slots: Slots): { instanceId: string; testimonial: string }[] {
  const out: { instanceId: string; testimonial: string }[] = [];
  const go = (list: readonly unknown[]) => {
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const inst = raw as RawInstance;
      if (inst.component === TESTIMONIAL_COMPONENT && typeof inst.props?.testimonial === "string")
        out.push({ instanceId: inst.id, testimonial: inst.props.testimonial });
      for (const children of Object.values(inst.slots ?? {})) if (Array.isArray(children)) go(children);
    }
  };
  for (const list of Object.values(slots ?? {})) if (Array.isArray(list)) go(list);
  return out;
}

/** testimonial@1 must name a testimonial node that is approved. */
export function testimonialReferenceFindings(treeId: Id, slots: Slots, set: TestimonialSet): Finding[] {
  const out: Finding[] = [];
  for (const r of testimonialRefs(slots)) {
    const t = set.testimonials.get(r.testimonial);
    if (!t)
      out.push(
        finding(
          treeId,
          "testimonial.reference",
          `"${treeId}" places testimonial@1 "${r.instanceId}", but this version has no testimonial "${r.testimonial}". Cite a record first (marketing.testimonial.cite), or remove the instance.`,
          r.instanceId,
        ),
      );
    else if (t.status !== "approved")
      out.push(
        finding(
          treeId,
          "testimonial.reference",
          `"${treeId}" places testimonial@1 "${r.instanceId}", but "${r.testimonial}" is ${t.status}. Approve it in the same change, or remove the instance.`,
          r.instanceId,
        ),
      );
  }
  return out;
}

/**
 * Why a record cannot back a testimonial, as a fix instruction; null when it can. The record must
 * exist, be in a testimonials collection, carry consent to publish, and hold a quote and a name.
 */
export function recordProblem(record: StoredRecord | null, collection: CollectionData | null): string | null {
  if (!record) return "The cited record does not exist in this project. Cite a record from a testimonials collection.";
  if (!collection || collection.name !== record.collection || !isTestimonialCollection(collection))
    return `Record ${record.id} is not in a testimonials collection (it is in "${record.collection}"). Testimonials come only from a collection marked "testimonials": true.`;
  // Words are published as they were given: a record changed, archived or owned by a visitor since is not.
  if (record.archivedAt !== null && record.archivedAt !== undefined)
    return `Record ${record.id} is archived. Retire the testimonial, or cite a record that is not archived.`;
  if (record.updatedAt !== null && record.updatedAt !== undefined)
    return `Record ${record.id} was changed after it was given, so its words are not the ones consented to. Cite a record as it was given.`;
  if (record.ownerAccountId !== null && record.ownerAccountId !== undefined)
    return `Record ${record.id} belongs to a visitor account, who may change it. Testimonials come only from a testimonials form's records.`;
  if (record.consent?.publish !== true)
    return `Record ${record.id}'s consent does not let the site publish it. Only words given through a form whose consent has "publish": true can be shown.`;
  const text = (k: string) => (typeof record.data[k] === "string" ? (record.data[k] as string).trim() : "");
  if (!text("quote")) return `Record ${record.id} has no quote. A testimonial shows the record's "quote".`;
  if (!text("displayName")) return `Record ${record.id} has no displayName. A testimonial shows the record's "displayName".`;
  return null;
}
