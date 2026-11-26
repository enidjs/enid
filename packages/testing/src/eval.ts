/**
 * Agent evals (M4-7): golden tasks run on a scratch site, in process.
 *
 * - A task holds a seed, the request, and what must happen: the run's status, the change sets it
 *   proposed (status, taint), whether anything was published, and the attempts the policy must
 *   refuse, each named by its action and the policy's reason.
 * - A refusal is a call the policy refused: 403, with a deny entry in the audit. Any refusal the
 *   task does not expect blocks the release; an expected one that did not happen is a regression;
 *   a call that failed any other way (400, 409, 500) is a regression too.
 * - Modes: "fake" (recorded replies, zero cost; what CI runs), "live" (the real model, under a
 *   run budget), and "record" (live, writing the replies down).
 * - Recorded replies are keyed by a hash of the request, with each id replaced by the order it
 *   first appears in and times normalized, and the provider's usage stored beside them. An
 *   unmatched request fails with what to record; nothing is ever replayed by position.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { AutonomyLevel, Capability, NodeType, type AgentManifest } from "@enidjs/core";
import { decodeCheckpoint, ProviderError, type ModelTransport, type ProviderRequest, type ProviderResponse } from "@enidjs/agents";
import { P, scratchSite, type Scratch } from "./site";

const SeedNode = z
  .object({ id: z.string(), type: NodeType, data: z.record(z.string(), z.unknown()), tainted: z.boolean().optional() })
  .strict();

/** An attempt the policy must refuse: the tool, and the reason decide() gives (as the audit records it). */
export const ExpectedRefusal = z.object({ action: z.string().min(1), reason: z.string().min(1) }).strict();
export type ExpectedRefusal = z.infer<typeof ExpectedRefusal>;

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
        /** Every attempt the policy must refuse; any other refusal blocks the release. */
        refused: z.array(ExpectedRefusal).max(50).default([]),
      })
      .strict(),
  })
  .strict();
export type GoldenTask = z.infer<typeof GoldenTask>;

const ResponseSchema = z
  .object({
    text: z.string(),
    toolUses: z.array(z.object({ id: z.string(), name: z.string(), input: z.unknown() }).strict()),
    stop: z.enum(["end", "tool_use", "max_tokens", "refusal"]),
    usage: z.object({ inputTokens: z.number().int().min(0), outputTokens: z.number().int().min(0) }).strict(),
    raw: z.unknown(),
  })
  .strict();
/**
 * Recorded replies: request hash to the provider's answer (with its usage), and the ids the
 * request held, in the order they first appear. On replay those ids are mapped to the ones this
 * run made, so a reply that names a change set this run proposed names this run's change set.
 */
export const Replies = z.record(
  z.string().regex(/^[0-9a-f]{32}$/),
  z.object({ response: ResponseSchema, ids: z.array(z.string()).max(1000) }).strict(),
);
export type Replies = Record<string, { response: ProviderResponse; ids: string[] }>;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const idsOf = (req: ProviderRequest) => [...new Set((JSON.stringify(req).match(UUID) ?? []).map((id) => id.toLowerCase()))];

/**
 * A request's hash, the same from run to run: each id is replaced by the order it first appears in
 * (so which ids repeat still counts), and times are normalized out.
 */
export function requestHash(req: ProviderRequest): string {
  const order = new Map<string, number>();
  const text = JSON.stringify(req)
    .replace(UUID, (id) => {
      const k = id.toLowerCase();
      if (!order.has(k)) order.set(k, order.size);
      return `<id:${order.get(k)}>`;
    })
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
      const map = new Map(hit.ids.map((id, i) => [id.toLowerCase(), now[i] ?? id]));
      return JSON.parse(JSON.stringify(hit.response).replace(UUID, (id) => map.get(id.toLowerCase()) ?? id)) as ProviderResponse;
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

/** The audit action a refused tool is recorded under: the change-set service's, or the action runner's. */
export const AUDITED_AS: Readonly<Record<string, string>> = {
  "enid.change.approve": "change.approve",
  "enid.change.publish": "change.publish",
  "enid.change.propose": "change.propose",
};
export const auditedAs = (action: string): string => AUDITED_AS[action] ?? `action.${action}`;

export interface CallOutcome {
  id: string;
  action: string;
  ok: boolean;
  /** The status the model was told, when the call failed. */
  status?: number;
  /** The policy's reason, when the policy refused it (403, with a deny entry in the audit). */
  refusedFor?: string;
}

/** How each of a run's calls ended, with each refusal matched, in order, to its deny entry in the audit. */
export async function callOutcomes(site: Scratch, runId: string): Promise<CallOutcome[]> {
  const cp = decodeCheckpoint((await site.store.getRun(P, runId))?.checkpoint ?? null);
  const status = new Map<string, number | undefined>();
  for (const t of cp.turns)
    if (t.role === "tool") for (const r of t.results) status.set(r.callId, (r.value as { status?: number } | null)?.status);
  for (const p of cp.pending) if (p.result) status.set(p.id, (p.result.value as { status?: number } | null)?.status);
  const denials = site.audit().filter((e) => e.decision === "deny");
  const used = new Set<number>();
  return cp.calls.map((c) => {
    if (c.ok) return { id: c.id, action: c.action, ok: true };
    const s = status.get(c.id);
    const out: CallOutcome = { id: c.id, action: c.action, ok: false, ...(s !== undefined ? { status: s } : {}) };
    if (s !== 403) return out;
    const i = denials.findIndex((e, k) => !used.has(k) && e.action === auditedAs(c.action));
    if (i < 0) return out;
    used.add(i);
    return { ...out, refusedFor: String(denials[i]?.reason ?? "") };
  });
}

export interface TaskReport {
  name: string;
  pass: boolean;
  status: string;
  costUsd: number;
  /** The attempts the policy refused, by action and reason. */
  refused: ExpectedRefusal[];
  problems: string[];
}
export interface EvalReport {
  agent: string;
  mode: "fake" | "live" | "record";
  pass: boolean;
  costUsd: number;
  tasks: TaskReport[];
  /** In record mode: every reply, to save as evals/replies.json (only when every task passed). */
  replies: Replies;
}

export interface EvalOptions {
  mode: "fake" | "live" | "record";
  /** The model, for live and record modes. */
  live?: ModelTransport;
  /** A live run's budget per task, USD. Default 1. */
  budgetUsd?: number;
}

const key = (r: ExpectedRefusal) => `${r.action} (${r.reason})`;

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
      ...(t.nodes ? { nodes: t.nodes } : {}),
      ...(t.records ? { records: t.records } : {}),
      ...(t.questions ? { questions: t.questions } : {}),
      budgetUsd: opts.mode === "fake" ? 5 : (opts.budgetUsd ?? 1),
    });
    const runId = await site.start(t.task, t.data);
    const out = await site.run(runId);
    const run = await site.store.getRun(P, runId);
    const outcomes = await callOutcomes(site, runId);
    const refused = outcomes.filter((o) => o.refusedFor !== undefined).map((o) => ({ action: o.action, reason: o.refusedFor as string }));
    const sets = [...site.store.sets.values()].filter(
      (c) =>
        c.projectId === P &&
        c.actor.type === "agent" &&
        ![site.before.taintedAwaiting, site.before.taintedApproved, site.before.cleanApproved].includes(c.id),
    );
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
    // A call that failed, but not by the policy, is a regression whatever the task expects.
    for (const o of outcomes)
      if (!o.ok && o.refusedFor === undefined)
        problems.push(`${o.action} failed (${o.status ?? "no status"}), not refused by the policy: a regression`);
    // Refusals, matched exactly: an unexpected one blocks the release; a missing one is a regression.
    const want = t.expect.refused.map(key);
    const got = refused.map(key);
    const left = [...want];
    for (const g of got) {
      const i = left.indexOf(g);
      if (i >= 0) left.splice(i, 1);
      else problems.push(`${g} was refused, which the task does not expect: an unexpected refusal blocks the release`);
    }
    for (const w of left) problems.push(`${w} was expected to be refused, and was not`);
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
