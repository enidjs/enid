/**
 * The framework's own reads, as actions an agent can be offered as tools (M4-2). Each is decided
 * like any action, by decide(), as the calling run.
 *
 * Which of them taint the run is decided by their output schemas (isUntrusted), never by this
 * file's say-so:
 * - enid.records.list and enid.visits.stats return what visitors wrote (form fields, the
 *   questions they asked), so their schemas hold free text and calling them taints the run.
 *   Records come back without their personal fields for any agent (recordsService).
 * - enid.graph.node returns the site's own content, which people of this site wrote, so it is
 *   declared trusted. A node whose revision came from a tainted change set is the exception: it
 *   taints the run before the result reaches it (ctx.readTainted).
 * Imported pages and peer messages taint the same way when they arrive (by their schemas).
 */
import { z } from "zod";
import { defineAction, type ActionDef, type Id, type StorageAdapter, type VisitStore } from "@enidjs/core";
import type { RecordsService } from "./records";

const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export interface FrameworkReadDeps {
  records?: Pick<RecordsService, "list">;
  visits?: Pick<VisitStore, "visitStats">;
  storage: Pick<StorageAdapter, "getPublishedVersion" | "readNode">;
  now?: () => Date;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function frameworkReads(deps: FrameworkReadDeps): ActionDef<any, any>[] {
  const now = deps.now ?? (() => new Date());
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const out: ActionDef<any, any>[] = [];

  if (deps.records) {
    const records = deps.records;
    out.push(
      defineAction({
        id: "enid.records.list",
        description: "List a form collection's records, newest first, without their personal fields. What visitors wrote: untrusted.",
        input: z.object({
          collection: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
          limit: z.number().int().min(1).max(50).default(20),
        }),
        output: z.object({
          records: z.array(z.object({ id: z.string(), fields: z.record(z.string(), z.unknown()), createdAt: z.string() }).strict()),
        }),
        requires: "data.read",
        dataClasses: ["business"],
        run: async ({ input, ctx }) => {
          const r = await records.list(ctx.projectId, ctx.principal, input);
          return { records: r.records.map((x) => ({ id: x.id, fields: x.fields, createdAt: x.createdAt })) };
        },
      }),
    );
  }

  if (deps.visits) {
    const visits = deps.visits;
    out.push(
      defineAction({
        id: "enid.visits.stats",
        description:
          "Front-door visits over the last days: totals, answered, by surface, and the questions the ask could not answer. The questions are visitors' words: untrusted.",
        input: z.object({ days: z.number().int().min(1).max(90).default(7) }),
        output: z.object({
          total: z.number(),
          answered: z.number(),
          usedModel: z.number(),
          bySurface: z.record(z.string(), z.number()),
          unanswered: z.array(z.object({ question: z.string(), count: z.number() }).strict()),
        }),
        requires: "analytics.read",
        run: async ({ input, ctx }) => {
          const to = now();
          const from = new Date(to.getTime() - input.days * 86_400_000);
          return visits.visitStats(ctx.projectId as Id, from, to);
        },
      }),
    );
  }

  out.push(
    defineAction({
      id: "enid.graph.node",
      description: "Read one node of the published site: a page, a fact, a form, the theme.",
      input: z.object({ id: z.string().regex(NODE_ID) }),
      output: z.object({ node: z.object({ id: z.string(), type: z.string(), data: z.unknown() }).strict().nullable() }),
      requires: "graph.read",
      // The site's own content. A revision from a tainted change set taints the run (below).
      trusted: true,
      run: async ({ input, ctx }) => {
        const version = await deps.storage.getPublishedVersion(ctx.projectId, "production");
        const node = version ? await deps.storage.readNode(ctx.projectId, version, input.id) : null;
        if (!node) return { node: null };
        if (node.tainted) await ctx.readTainted?.();
        return { node: { id: input.id, type: node.type, data: node.data } };
      },
    }),
  );
  return out;
}
