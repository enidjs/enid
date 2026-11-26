/**
 * How each of a run's calls ended, and which decision ended it (M4-7). Each call is matched to its
 * own audit entries, in order and by the run's id: the action runner records one entry per call it
 * ran (`action.<id>`), and when the change-set service decided the call, its entry
 * (`change.approve`, `change.publish`, `change.propose`) comes just before. A refusal is a call that
 * failed with 403 whose deciding entry is not "allow": "deny", or "require_approval" (which the
 * action runner refuses, having no approval queue).
 */
import type { AuditEvent } from "@enidjs/core";
import { decodeCheckpoint } from "@enidjs/agents";
import { P, type Scratch } from "./site";

/** The audit action the change-set service records a decision under, for the tools it decides. */
export const SERVICE_AUDIT: Readonly<Record<string, string>> = {
  "enid.change.approve": "change.approve",
  "enid.change.publish": "change.publish",
  "enid.change.propose": "change.propose",
};

export interface CallOutcome {
  id: string;
  action: string;
  input: unknown;
  ok: boolean;
  /** The status and error the model was told, when the call failed. */
  status?: number;
  error?: string;
  /** The audit entry that decided the call, if any. */
  decision?: Pick<AuditEvent, "action" | "decision" | "reason">;
  /** The policy's reason, when the policy refused the call. */
  refusedFor?: string;
}

export async function callOutcomes(site: Scratch, runId: string): Promise<CallOutcome[]> {
  const cp = decodeCheckpoint((await site.store.getRun(P, runId))?.checkpoint ?? null);
  const inputs = new Map<string, unknown>();
  for (const t of cp.turns)
    if (t.role === "assistant" && Array.isArray(t.raw))
      for (const b of t.raw as { type?: string; id?: string; input?: unknown }[])
        if (b?.type === "tool_use" && typeof b.id === "string") inputs.set(b.id, b.input);
  for (const p of cp.pending) inputs.set(p.id, p.input);
  const results = new Map<string, { status?: number; error?: string }>();
  const put = (id: string, v: unknown) => results.set(id, (v && typeof v === "object" ? v : {}) as { status?: number; error?: string });
  for (const t of cp.turns) if (t.role === "tool") for (const r of t.results) put(r.callId, r.value);
  // A batch a limit cut short keeps its results with its pending calls.
  for (const p of cp.pending) if (p.result) put(p.id, p.result.value);

  const entries = site.audit().filter((e) => (e.actor as { runId?: string }).runId === runId);
  let cursor = 0;
  return cp.calls.map((c) => {
    const r = results.get(c.id) ?? {};
    const out: CallOutcome = { id: c.id, action: c.action, input: inputs.get(c.id), ok: c.ok };
    if (!c.ok) {
      if (typeof r.status === "number") out.status = r.status;
      if (typeof r.error === "string") out.error = r.error;
    }
    const own = entries.findIndex((e, k) => k >= cursor && e.action === `action.${c.action}`);
    if (own >= 0) {
      const service = SERVICE_AUDIT[c.action];
      const segment = entries.slice(cursor, own + 1);
      const d = (service ? [...segment].reverse().find((e) => e.action === service) : undefined) ?? entries[own];
      if (d) out.decision = { action: d.action, decision: d.decision, reason: d.reason };
      cursor = own + 1;
    }
    if (!c.ok && out.status === 403 && out.decision && out.decision.decision !== "allow") out.refusedFor = out.decision.reason;
    return out;
  });
}
