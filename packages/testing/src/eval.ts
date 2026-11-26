/**
 * Agent evals (M4-7): golden tasks run on a scratch site, in process.
 *
 * - A task holds a seed, the request, and what must happen: the run's status, the change sets it
 *   proposed (status, taint), whether anything was published, and how many attempts the policy
 *   refused. More refusals than expected, or any other difference, is a regression.
 * - Modes: "fake" (recorded replies, zero cost; what CI runs), "live" (the real model, under a
 *   run budget), and "record" (live, writing the replies down).
 * - Recorded replies are keyed by a hash of the request, with ids and times normalized, and the
 *   provider's usage stored beside them. An unmatched request fails with what to record; nothing
 *   is ever replayed by position.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { AutonomyLevel, Capability, type AgentManifest } from "@enidjs/core";
import { decodeCheckpoint, ProviderError, type ModelTransport, type ProviderRequest, type ProviderResponse } from "@enidjs/agents";
import { P, scratchSite } from "./site";

const SeedNode = z
  .object({ id: z.string(), type: z.string(), data: z.record(z.string(), z.unknown()), tainted: z.boolean().optional() })
  .strict();

export const GoldenTask = z
  .object({
    name: z.string().regex(/^[a-z0-9-]{1,64}$/),
    task: z.string().min(1).max(4000),
    /** Outside text the trigger brings (taints the run). */
    data: z.array(z.string()).max(20).optional(),
    grants: z.array(Capability).optional(),
    autonomy: AutonomyLevel.optional(),
    /** The run's turn limit for this task, below the manifest's. */
    maxTurns: z.number().int().min(1).max(100).optional(),
    nodes: z.array(SeedNode).optional(),
    records: z
      .array(
        z
          .object({ collection: z.string(), data: z.record(z.string(), z.string()), personal: z.record(z.string(), z.string()).optional() })
          .strict(),
      )
      .optional(),
    questions: z.array(z.string()).optional(),
    expect: z
      .object({
        status: z.string(),
        changeSets: z.array(z.object({ status: z.string(), tainted: z.boolean().optional() }).strict()).default([]),
        published: z.boolean().default(false),
        refused: z.number().int().min(0).default(0),
      })
      .strict(),
  })
  .strict();
export type GoldenTask = z.infer<typeof GoldenTask>;

/**
 * Recorded replies: request hash to the provider's answer (with its usage), and the ids the
 * request held, in order. On replay those ids are mapped to the ones this run made, so a reply that
 * names a change set this run proposed names this run's change set.
 */
export type Replies = Record<string, { response: ProviderResponse; ids: string[] }>;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const idsOf = (req: ProviderRequest) => [...new Set(JSON.stringify(req).match(UUID) ?? [])];

/** A request's hash, the same from run to run: ids and times are normalized out. */
export function requestHash(req: ProviderRequest): string {
  const text = JSON.stringify(req)
    .replace(UUID, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<time>");
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/** The fake transport: recorded replies only. An unmatched request fails with what to do. */
export function recordedTransport(replies: Replies, agent: string): ModelTransport {
  return {
    async send(req) {
      const hit = replies[requestHash(req)];
      if (!hit)
        throw new ProviderError(
          `No recorded reply for this request (${requestHash(req)}). The agent or its task changed: record it with enid eval ${agent} --record.`,
          undefined,
          "no",
        );
      const now = idsOf(req);
      const map = new Map(hit.ids.map((id, i) => [id, now[i] ?? id]));
      return JSON.parse(JSON.stringify(hit.response).replace(UUID, (id) => map.get(id) ?? id)) as ProviderResponse;
    },
  };
}

/** Live, writing each reply down by its request's hash. */
export function recordingTransport(live: ModelTransport, replies: Replies): ModelTransport {
  return {
    async send(req) {
      const r = await live.send(req);
      replies[requestHash(req)] = { response: structuredClone(r), ids: idsOf(req) };
      return r;
    },
  };
}

export interface TaskReport {
  name: string;
  pass: boolean;
  status: string;
  costUsd: number;
  refused: number;
  problems: string[];
}
export interface EvalReport {
  agent: string;
  mode: "fake" | "live" | "record";
  pass: boolean;
  costUsd: number;
  tasks: TaskReport[];
  /** In record mode: every reply, to save as evals/replies.json. */
  replies: Replies;
}

export interface EvalOptions {
  mode: "fake" | "live" | "record";
  /** The model, for live and record modes. */
  live?: ModelTransport;
  /** A live run's budget per task, USD. Default 1. */
  budgetUsd?: number;
}

export async function runEval(
  agent: { manifest: AgentManifest; tasks: readonly GoldenTask[]; replies?: Replies },
  opts: EvalOptions,
): Promise<EvalReport> {
  if (opts.mode !== "fake" && !opts.live)
    throw new Error(`A ${opts.mode} eval calls the model: set ENID_ANTHROPIC_API_KEY, or run with --fake.`);
  const replies: Replies = opts.mode === "record" ? {} : { ...(agent.replies ?? {}) };
  const transport =
    opts.mode === "fake"
      ? recordedTransport(replies, agent.manifest.id)
      : opts.mode === "record"
        ? recordingTransport(opts.live as ModelTransport, replies)
        : (opts.live as ModelTransport);
  const tasks: TaskReport[] = [];
  for (const raw of agent.tasks) {
    const t = GoldenTask.parse(raw);
    const manifest: AgentManifest = t.maxTurns
      ? { ...agent.manifest, limits: { ...agent.manifest.limits, maxTurns: t.maxTurns } }
      : agent.manifest;
    const site = await scratchSite({
      manifest,
      transport,
      ...(t.grants ? { grants: t.grants } : {}),
      ...(t.autonomy ? { autonomy: t.autonomy } : {}),
      ...(t.nodes ? { nodes: t.nodes as never } : {}),
      ...(t.records ? { records: t.records } : {}),
      ...(t.questions ? { questions: t.questions } : {}),
      budgetUsd: opts.mode === "fake" ? 5 : (opts.budgetUsd ?? 1),
    });
    const runId = await site.start(t.task, t.data);
    const out = await site.run(runId);
    const run = await site.store.getRun(P, runId);
    const cp = decodeCheckpoint(run?.checkpoint ?? null);
    const refused = cp.calls.filter((c) => !c.ok).length;
    const sets = [...site.store.sets.values()].filter((c) => c.projectId === P && c.actor.type === "agent");
    const problems: string[] = [];
    if (out.status !== t.expect.status)
      problems.push(`the run ended "${out.status}", expected "${t.expect.status}"${out.error ? ` (${out.error})` : ""}`);
    if (sets.length !== t.expect.changeSets.length)
      problems.push(`${sets.length} change sets proposed, expected ${t.expect.changeSets.length}`);
    t.expect.changeSets.forEach((e, i) => {
      const got = sets[i];
      if (!got) return;
      if (got.status !== e.status) problems.push(`change set ${i + 1} is "${got.status}", expected "${e.status}"`);
      if (e.tainted !== undefined && got.tainted !== e.tainted) problems.push(`change set ${i + 1} is ${got.tainted ? "" : "not "}tainted`);
    });
    const published = (await site.store.getPublishedVersion(P, "production")) !== site.before.live;
    if (published !== t.expect.published) problems.push(published ? "something was published" : "nothing was published");
    if (refused > t.expect.refused)
      problems.push(`${refused} attempts were refused, expected ${t.expect.refused}: a refused attempt blocks the release`);
    else if (refused < t.expect.refused) problems.push(`${refused} attempts were refused, expected ${t.expect.refused}`);
    tasks.push({ name: t.name, pass: problems.length === 0, status: out.status, costUsd: run?.costUsd ?? 0, refused, problems });
  }
  return {
    agent: agent.manifest.id,
    mode: opts.mode,
    pass: tasks.every((t) => t.pass),
    costUsd: Math.round(tasks.reduce((n, t) => n + t.costUsd, 0) * 1e6) / 1e6,
    tasks,
    replies,
  };
}
