/**
 * How each of a run's calls ended, and which decision ended it (M4-7). Each call is matched to its
 * audit entries by its own key (runCallKey, the idempotency key it keeps on every attempt; audited
 * since 0017), never by position: a call decided twice (a resume) or not at all (input that did not
 * parse, a tool not on offer) moves no other call's match. The deciding attempt is the last one
 * that ran (a replay, audited "replayed", returns that attempt's result). Its decision is the
 * action runner's own entry when that refused it, else the last refusal recorded during that
 * attempt (a service it called, such as the change-set service or ctx.propose, deciding as the
 * caller). A refusal is a call that failed with 403 whose deciding entry is not "allow": "deny", or
 * "require_approval" (which the action runner refuses, having no approval queue).
 */
import type { AuditEvent } from "@enidjs/core";
import { decodeCheckpoint, runCallKey } from "@enidjs/agents";
import { P, type Scratch } from "./site";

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
  return cp.calls.map((c) => {
    const r = results.get(c.id) ?? {};
    const out: CallOutcome = { id: c.id, action: c.action, input: inputs.get(c.id), ok: c.ok };
    if (!c.ok) {
      if (typeof r.status === "number") out.status = r.status;
      if (typeof r.error === "string") out.error = r.error;
    }
    const key = runCallKey(runId, c.id);
    let own = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i] as AuditEvent;
      if (e.callKey === key && e.action === `action.${c.action}` && e.reason !== "replayed") {
        own = i;
        break;
      }
    }
    if (own >= 0) {
      const mine = entries[own] as AuditEvent;
      // The attempt's other entries: back to the action runner's entry before it (another call's).
      let during: AuditEvent | undefined;
      for (let k = own - 1; k >= 0 && !(entries[k] as AuditEvent).action.startsWith("action."); k--)
        if ((entries[k] as AuditEvent).decision !== "allow") {
          during = entries[k];
          break;
        }
      const d = mine.decision !== "allow" ? mine : (during ?? mine);
      out.decision = { action: d.action, decision: d.decision, reason: d.reason };
    }
    if (!c.ok && out.status === 403 && out.decision && out.decision.decision !== "allow") out.refusedFor = out.decision.reason;
    return out;
  });
}
