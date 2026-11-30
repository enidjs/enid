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
import {
  defineAction,
  EvidenceList,
  Operation,
  type ActionDef,
  type GraphScanner,
  type Id,
  type StorageAdapter,
  type VisitStore,
} from "@enidjs/core";
import type { RecordsService } from "./records";

const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export interface FrameworkReadDeps {
  records?: Pick<RecordsService, "list">;
  visits?: Pick<VisitStore, "visitStats">;
  storage: Pick<StorageAdapter, "getPublishedVersion" | "readNode"> & Partial<GraphScanner>;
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
  // The site's pages and routes, for agents that edit them (the Site Manager, M4-3). The site's own content.
  if (deps.storage.listNodes) {
    const listNodes = deps.storage.listNodes.bind(deps.storage);
    out.push(
      defineAction({
        id: "enid.graph.pages",
        description:
          "List the published site's pages: each page's id, title, and the paths that show it. Read a page with enid.graph.node.",
        input: z.object({}).strict(),
        output: z.object({
          pages: z.array(z.object({ id: z.string(), title: z.string().nullable(), paths: z.array(z.string()) }).strict()),
        }),
        requires: "graph.read",
        trusted: true,
        run: async ({ ctx }) => {
          const version = await deps.storage.getPublishedVersion(ctx.projectId, "production");
          if (!version) return { pages: [] };
          const nodes = await listNodes(ctx.projectId, version, ["page", "route"]);
          const paths = new Map<string, string[]>();
          for (const r of nodes.filter((n) => n.type === "route")) {
            const page = (r.data as { page?: unknown }).page;
            if (typeof page === "string") paths.set(page, [...(paths.get(page) ?? []), r.id.slice("route:".length) || "/"]);
          }
          return {
            pages: nodes
              .filter((n) => n.type === "page")
              .slice(0, 500)
              .map((n) => {
                const title = (n.data as { title?: unknown }).title;
                return { id: n.id, title: typeof title === "string" ? title.slice(0, 200) : null, paths: (paths.get(n.id) ?? []).sort() };
              }),
          };
        },
      }),
    );
  }

  // Propose a change set, as the calling run (M4-3). In a dry run it checks and stores nothing.
  out.push(
    defineAction({
      id: "enid.change.propose",
      description:
        "Propose one change to the site as a change set: an intent (one sentence, what and why) and its operations. It is validated and decided like any proposal, and never published here. In a dry run nothing is stored; the answer says what the change would get.",
      input: z
        .object({ intent: z.string().min(1).max(500), ops: z.array(Operation).min(1).max(100), evidence: EvidenceList.optional() })
        .strict(),
      output: z.object({
        id: z.string(),
        status: z.enum(["invalid", "awaiting_approval", "approved"]),
        findings: z.array(z.object({ level: z.enum(["error", "warning"]), code: z.string(), message: z.string() }).strict()),
        dryRun: z.boolean(),
        /** In a dry run, what it would have proposed, so the result can show it. */
        intent: z.string().optional(),
        ops: z.array(Operation).optional(),
      }),
      requires: "pages.write",
      // What it returns is the platform's own words about the change (codes and messages), not outside text.
      trusted: true,
      run: async ({ input, ctx }) => {
        if (!ctx.propose) throw new Error("This site's actions cannot propose changes.");
        const r = await ctx.propose({ intent: input.intent, ops: input.ops, ...(input.evidence ? { evidence: input.evidence } : {}) });
        return {
          id: r.id,
          status: r.status as "invalid" | "awaiting_approval" | "approved",
          findings: r.findings.slice(0, 50).map((f) => ({ level: f.level, code: f.code, message: f.message.slice(0, 500) })),
          dryRun: r.dryRun === true,
          ...(r.dryRun === true ? { intent: input.intent, ops: input.ops } : {}),
        };
      },
    }),
  );
  return out;
}
