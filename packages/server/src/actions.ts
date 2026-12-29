/**
 * Actions: one runner for every surface, and the HTTP router on top (BUILD_PLAN M1-7; SPEC §8).
 *
 * actionRunner(...).call(actionId, input, actor, idempotencyKey) is what forms, agents, the CLI,
 * MCP, and HTTP all use, so validation, the policy check, idempotency, and the audit entry are the
 * same everywhere:
 *   1. the action exists, and its input parses with the action's strict schema;
 *   2. decide() allows the action's required capability for the caller's current grants;
 *   3. the idempotency key (scoped to project, actor, and action) is claimed: the same key with
 *      the same input replays the stored result, with different input it is refused, and while
 *      the first call runs a second one is told to retry. An agent run also records in the
 *      database that the call started, here, before the action runs (CallOptions.once, R2-5): after
 *      a restart its outcome is "uncertain", and it is not run again;
 *   4. the action runs, and its output is checked against its output schema;
 *   5. every decision is audited, with the input stored only as a SHA-256 hash;
 *   6. each call that ran is added to its action's telemetry (M3-11): time, and whether it failed
 *      (threw, or broke its output schema). Refusals before the run are not counted as failures.
 *
 * An action that changes the app does it by proposing a change set; it gets no graph access here.
 */
import { z } from "zod";
import {
  ANONYMOUS_CALLER,
  actionContractProblems,
  anonymousGrant,
  decide,
  isAnonymousCaller,
  type ActionDef,
  type ActionMetricsStore,
  type ActorRef,
  type ConnectedSites,
  type LinkCover,
  type PolicyDecision,
  type ChangeSetStatus,
  type Finding,
  type AuditEvent,
  type Capability,
  type Classification,
  type PolicyContextProvider,
  type ProjectControl,
  type RecordAccessRule,
  type SharedConsent,
} from "@enidjs/core";
import { ChangeSetError, PolicyDeniedError, type ProposeResult } from "./changesets";
import { frozenAware } from "./policy";
import type { SiteCaller } from "./site-calls";

export class ActionError extends Error {
  override name = "ActionError";
  constructor(
    /** HTTP-style status: 4xx for the caller's problem. */
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type ActionResult = { ok: true; output: unknown; replayed: boolean } | { ok: false; status: number; error: string; reason?: string };

/* Untrusted by schema (M4-2) ----------------------------------------------------------------- */

/** String formats with a fixed shape that cannot carry words: an id, a time, an address. Not email, URI, base64, or cuid. */
const SAFE_FORMATS: ReadonlySet<string> = new Set(["uuid", "date-time", "date", "time", "duration", "ipv4", "ipv6", "ulid"]);

/** The most characters a trusted pattern may match: a slug, a code, a short id. */
const MAX_PATTERN_LENGTH = 64;

/**
 * A pattern that cannot match free text, by an allowlist of shapes (M4-2): anchored at both ends,
 * made only of character classes of letters, digits, "-", "_", and "." (and those characters as
 * literals), each with a fixed or bounded count, matching at most 64 characters in all. No
 * wildcard, no negated class, no shorthand but \d, no alternation or group, no unbounded count.
 */
function safePattern(p: unknown): boolean {
  if (typeof p !== "string" || !p.startsWith("^") || !p.endsWith("$") || p.length > 400) return false;
  const body = p.slice(1, -1);
  const CLASS_ITEM = /^(?:[a-z]-[a-z]|[A-Z]-[A-Z]|[0-9]-[0-9]|\\d|\\-|\\\.|\\_|[-_.a-zA-Z0-9])/;
  let i = 0;
  let total = 0;
  while (i < body.length) {
    // One atom: a class, \d, or a literal.
    if (body[i] === "[") {
      if (body[i + 1] === "^") return false;
      let j = i + 1;
      let items = 0;
      while (j < body.length && body[j] !== "]") {
        const m = CLASS_ITEM.exec(body.slice(j));
        if (!m) return false;
        j += m[0].length;
        items++;
      }
      if (body[j] !== "]" || items === 0) return false;
      i = j + 1;
    } else if (body.startsWith("\\d", i) || body.startsWith("\\.", i) || body.startsWith("\\-", i)) i += 2;
    else if (/[A-Za-z0-9_:/-]/.test(body[i] as string)) i += 1;
    else return false;
    // Its count: none (one), {n}, or {m,n}. Never +, *, ?, or {m,}.
    let max = 1;
    const q = /^\{(\d{1,3})(?:,(\d{1,3}))?\}/.exec(body.slice(i));
    if (q) {
      max = Number(q[2] ?? q[1]);
      i += q[0].length;
    } else if (/^[+*?{]/.test(body.slice(i))) return false;
    total += max;
    if (total > MAX_PATTERN_LENGTH) return false;
  }
  return total > 0;
}

/** Whether a JSON Schema admits free text anywhere: a string without a safe format or pattern, or anything unconstrained. */
function admitsFreeText(s: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (s === false) return false;
  if (s === true || s === undefined || s === null || typeof s !== "object") return true;
  const o = s as Record<string, unknown>;
  if ("const" in o) return false;
  if (Array.isArray(o.enum)) return false;
  for (const k of ["anyOf", "oneOf", "allOf"])
    if (Array.isArray(o[k])) return (o[k] as unknown[]).some((x) => admitsFreeText(x, depth + 1));
  if ("$ref" in o || "not" in o || "if" in o) return true;
  const types = Array.isArray(o.type) ? (o.type as unknown[]) : o.type === undefined ? [] : [o.type];
  if (types.length === 0) return true; // unconstrained: z.any(), z.unknown(), a date
  for (const t of types) {
    if (t === "string") {
      const format = typeof o.format === "string" ? o.format : null;
      if (format ? !SAFE_FORMATS.has(format) : !safePattern(o.pattern)) return true;
    } else if (t === "object") {
      const props = (o.properties ?? {}) as Record<string, unknown>;
      if (Object.values(props).some((p) => admitsFreeText(p, depth + 1))) return true;
      if (o.additionalProperties !== false && admitsFreeText(o.additionalProperties ?? true, depth + 1)) return true;
      if (o.additionalProperties !== false && o.propertyNames !== undefined && admitsFreeText(o.propertyNames, depth + 1)) return true;
      if (o.patternProperties !== undefined) return true;
    } else if (t === "array") {
      if (Array.isArray(o.prefixItems) && (o.prefixItems as unknown[]).some((p) => admitsFreeText(p, depth + 1))) return true;
      if (admitsFreeText(o.items ?? (Array.isArray(o.prefixItems) ? false : true), depth + 1)) return true;
    } else if (t !== "number" && t !== "integer" && t !== "boolean" && t !== "null") return true;
  }
  return false;
}

/**
 * Whether calling this action taints the run (M4-2). Untrusted unless its output schema holds no
 * free text (only enums, booleans, numbers, and strings with a safe format or pattern), or it is
 * declared trusted: true. No output schema means untrusted. Decided by the schema, never by the
 * author's word (rules 4 and 5).
 */
export function isUntrusted(action: { readonly output?: z.ZodType; readonly trusted?: true }): boolean {
  if (action.trusted === true) return false;
  if (!action.output) return true;
  try {
    return admitsFreeText(z.toJSONSchema(action.output, { unrepresentable: "any", io: "output" }));
  } catch {
    return true;
  }
}

/** For one call from an agent run (M4-2): how the action reports that what it read was tainted. */
export interface CallOptions {
  onTaint?: () => Promise<void>;
  /** A dry run (M4-3, T-09): ctx.propose checks and stores nothing. */
  dryRun?: boolean;
  /** A call that must never run twice, whatever stops the process (R2-5): how its start is recorded. */
  once?: OnceOptions;
  /**
   * The caller is another site, and its signature was just verified (M4-9). Only the connection
   * service sets it. An "app" caller without it is refused: a name is not a proof.
   */
  verifiedSite?: true;
  /** The record of consent that came with that site's call (M4-10). Only the connection service sets it. */
  consent?: SharedConsent;
}

/**
 * The caller's own durable claim on one call (R2-5). The idempotency store may forget a call when
 * the process restarts; the caller's record does not.
 */
export interface OnceOptions {
  /** An earlier attempt at this call was recorded as started, and no result of it was saved. */
  started: boolean;
  /** Records that the call starts. Awaited after decide() allows it and before the action runs: if it throws, the action does not run. */
  start: () => Promise<void>;
}

/** What a caller is told of a call that started, and whose outcome is lost: what to do about it. */
export const uncertainCall = (actionId: string) =>
  `It is not known whether "${actionId}" finished: it started, and then the site stopped before its result was saved. It was not run again. If it changes something, check first whether that change was made, and call it again only if it was not.`;

/** A stored outcome, replayed for a repeated idempotency key. */
export interface StoredResult {
  requestHash: string;
  result: ActionResult;
  /** The call read tainted content: a replay reports it again, so the replayed result stays untrusted. */
  tainted?: boolean;
}

export type Claim = { state: "claimed" } | { state: "done"; stored: StoredResult } | { state: "in_progress" };

/** Idempotency storage. The in-memory one is for tests and single-process development. */
export interface IdempotencyStore {
  /** Atomically claims scope+key, or reports the stored result or that a call is in progress. */
  claim(scope: string, key: string, requestHash: string): Promise<Claim>;
  complete(scope: string, key: string, stored: StoredResult): Promise<void>;
  /** Drops a claim whose call failed unexpectedly, so a retry can run. */
  release(scope: string, key: string): Promise<void>;
}

export function memoryIdempotencyStore(): IdempotencyStore {
  const entries = new Map<string, { stored?: StoredResult }>();
  const k = (scope: string, key: string) => `${scope}#${key}`;
  return {
    async claim(scope, key) {
      const e = entries.get(k(scope, key));
      if (!e) {
        entries.set(k(scope, key), {});
        return { state: "claimed" };
      }
      return e.stored ? { state: "done", stored: e.stored } : { state: "in_progress" };
    },
    async complete(scope, key, stored) {
      entries.set(k(scope, key), { stored });
    },
    async release(scope, key) {
      entries.delete(k(scope, key));
    },
  };
}

export interface ActionRunnerDeps {
  projectId: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
  actions: readonly ActionDef<any, any>[];
  policy: PolicyContextProvider;
  /** The freeze switch, read on every call. */
  control: ProjectControl;
  idempotency: IdempotencyStore;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => Date;
  /** Per-action telemetry (M3-11). A failure to record never fails the call. */
  metrics?: ActionMetricsStore;
  /** The change-set service, for ctx.propose. Without it, actions cannot propose changes. */
  /**
   * The collection rule for an action that requires records.own.read or records.own.write (Track A2):
   * "own" or "none" for this action and its parsed input, read from the published graph (the records
   * actions use appRecordsService.rule). The rule grants the capability for this decision only, and
   * decide() allows it only for a visitor and only where the rule is "own". Without this hook, or
   * when it answers null, such an action is decided with "none" and refused.
   */
  recordAccess?: (actionId: string, input: unknown) => Promise<RecordAccessRule | null>;
  /**
   * For a call by another site (M4-9): whether its connection covers this action now, read from
   * storage on each call (the connection service's cover). Without it, every such call is refused.
   */
  linkCover?: (peer: string, actionId: string, consentRef?: string) => Promise<LinkCover>;
  /** Asks connected sites, for ctx.sites (M4-10): the connection service's sites. */
  sites?: (caller: SiteCaller) => ConnectedSites;
  /**
   * Actions of the framework's own that read from outside (backend.read) and whose input cannot carry
   * free text (M4-10): a run that read untrusted content may still call them, as it may a connector's
   * operation of that kind (T-48). Their input schema is checked here, never taken on trust.
   */
  typedReads?: ReadonlySet<string>;
  changeSets?: {
    propose(input: unknown, by: ActorRef): Promise<ProposeResult>;
    /** A dry run's check (M4-3): without it, a dry run's propose is refused rather than stored. */
    check?(input: unknown, by: ActorRef): Promise<{ status: ChangeSetStatus; findings: Finding[] }>;
  };
}

const ACTION_ID = /^[a-z0-9][a-z0-9.-]*$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{16,128}$/;
const NO_CLASSIFICATION: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

/**
 * decide() for one action called by another site whose signature was verified (M4-9). The site holds
 * the action's capability only as far as its connection covers this call, and counts as a run that
 * read untrusted content: what it sent is another site's words. A refusal for want of a connection
 * says which part is missing.
 */
export function decideSiteCall(call: { peer: string; requires: Capability; cover: LinkCover; frozen: boolean }): PolicyDecision {
  const d = decide({
    actor: { type: "app", id: call.peer, tier: "linked" },
    granted: [call.requires],
    capability: call.requires,
    linkAccess: call.cover.access,
    tainted: true,
    projectFrozen: call.frozen,
  });
  return d.reason === "no_live_link" && call.cover.access === "none" ? { ...d, reason: `${d.reason}:${call.cover.reason}` } : d;
}

/** A refusal as a fix instruction: what to change depends on why decide() refused. */
function refusalMessage(reason: string, requires: Capability): string {
  if (reason.startsWith("no_live_link"))
    return `Not allowed (${reason}). A connection that both owners approved must cover this action and the data it handles. Ask for one at /_enid/links/request.`;
  if (reason === "unclassified_publish")
    return `Not allowed (unclassified_publish). An action that requires "publish" is decided with no change to classify, so it is always refused. Have the action propose a change set (ctx.propose) and publish it through the change-set service, which classifies it.`;
  if (reason === "tainted_run")
    return `Not allowed (tainted_run). This run read untrusted content, so it may not use "${requires}". A person, or a run that has not read it, can.`;
  return `Not allowed (${reason}). Ask an owner or admin for the "${requires}" capability.`;
}

/** JSON with object keys sorted, so equal inputs hash equally. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(o[key])}`)
    .join(",")}}`;
}

async function sha256(text: string): Promise<string> {
  const subtle = (globalThis as { crypto?: { subtle?: { digest(a: string, d: Uint8Array): Promise<ArrayBuffer> } } }).crypto?.subtle;
  if (!subtle) throw new Error("Actions need the Web Crypto API (globalThis.crypto.subtle). Run on Node 20+ or an edge runtime.");
  const digest = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const issueText = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`).join("; ");

export function actionRunner(deps: ActionRunnerDeps) {
  const byId = new Map<string, (typeof deps.actions)[number]>();
  for (const a of deps.actions) {
    if (!ACTION_ID.test(a.id))
      throw new Error(`Action id "${a.id}" is invalid. Use lowercase letters, digits, dots, and dashes, e.g. "leads.refer".`);
    if (byId.has(a.id)) throw new Error(`Action "${a.id}" is defined twice. Give each action its own id.`);
    if (!(a.input instanceof z.ZodObject))
      throw new Error(`Action "${a.id}" must declare its input with z.object({...}), so unknown fields are rejected.`);
    const contract = actionContractProblems(a);
    if (contract.length) throw new Error(contract.join(" "));
    if (deps.typedReads?.has(a.id) && (a.requires !== "backend.read" || admitsFreeText(z.toJSONSchema(a.input, { io: "input" }))))
      throw new Error(`Action "${a.id}" is not a typed read: it must require backend.read, and its input must hold no free text.`);
    byId.set(a.id, a);
  }
  const now = deps.now ?? (() => new Date());
  const policy = frozenAware(deps.policy, deps.control);

  async function call(
    actionId: string,
    input: unknown,
    actor: ActorRef,
    idempotencyKey: string,
    options: CallOptions = {},
  ): Promise<ActionResult> {
    const action = byId.get(actionId);
    if (!action) return { ok: false, status: 404, error: `There is no action "${actionId}". Check the id.` };
    if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
      return {
        ok: false,
        status: 400,
        error: "Send an Idempotency-Key of 16 to 128 letters, digits, and _.:- (a new UUID per logical call; reuse it only to retry).",
      };
    }
    const parsed = (action.input as z.ZodObject).strict().safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: `The input does not match action "${actionId}": ${issueText(parsed.error)}. Unknown fields are rejected.`,
      };
    }

    // Another site (M4-9) is decided on its connection, read now, never on what a host grants an "app".
    const cover =
      actor.type === "app" && options.verifiedSite && deps.linkCover
        ? await deps.linkCover(actor.id, actionId, options.consent?.ref)
        : undefined;
    // Anyone at all is decided on the action's exposure alone, whatever a host's policy says of outside
    // agents, and what they sent is untrusted.
    const anonymous = isAnonymousCaller(actor);
    const ctx = cover
      ? { actor: { type: "app" as const, id: actor.id, tier: "linked" as const }, granted: [action.requires], tainted: true }
      : anonymous
        ? {
            actor: { ...ANONYMOUS_CALLER, tier: "anonymous" as const },
            granted: anonymousGrant(action),
            tainted: true,
            projectFrozen: await deps.control.isFrozen(deps.projectId),
          }
        : await policy.policyContext(deps.projectId, actor, NO_CLASSIFICATION);
    // A visitor's own records (Track A2): the collection's rule, computed here, never the caller's.
    const ownRecords = action.requires === "records.own.read" || action.requires === "records.own.write";
    const rule: RecordAccessRule | undefined = ownRecords ? ((await deps.recordAccess?.(actionId, parsed.data)) ?? "none") : undefined;
    const d = cover
      ? decideSiteCall({ peer: actor.id, requires: action.requires, cover, frozen: await deps.control.isFrozen(deps.projectId) })
      : ctx
        ? decide({
            ...ctx,
            capability: action.requires,
            ...(deps.typedReads?.has(actionId) ? { connectorFreeText: false } : {}),
            ...(rule ? { granted: rule === "own" ? [...ctx.granted, action.requires] : ctx.granted, recordAccess: rule } : {}),
            // Only a verified call has a connection, whatever a host's own policy context says.
            linkAccess: "none",
          })
        : { decision: "deny" as const, reason: "unknown_actor" };
    const inputHash = await sha256(canonical(parsed.data));
    // A person's details from another site leave no trace in the audit log, not even a hash that a
    // guess could be checked against: the log is kept when the record is long deleted (T-15).
    const auditHash = actor.type === "app" && action.dataClasses?.includes("personal") ? await sha256(idempotencyKey) : inputHash;
    const audit = (decision: AuditEvent["decision"], reason: string) =>
      deps.audit({
        at: now().toISOString(),
        projectId: deps.projectId,
        actor: ctx?.actor ?? { type: actor.type, id: actor.id },
        action: `action.${actionId}`,
        target: actionId,
        decision,
        reason,
        inputHash: auditHash,
        // The call's own key: its decision is found for it exactly, even when it is decided twice.
        callKey: idempotencyKey,
      });
    if (d.decision !== "allow") {
      await audit(d.decision, d.reason);
      // Actions have no approval queue yet: anything short of allow is refused, with the reason.
      const refused = anonymous
        ? `Not allowed (${d.reason}). "${actionId}" is not open to callers who have not signed in.`
        : refusalMessage(d.reason, action.requires);
      const error = options.once?.started ? `${refused} An earlier attempt: ${uncertainCall(actionId)}` : refused;
      return { ok: false, status: 403, error, reason: d.reason };
    }

    const scope = `${deps.projectId}|${actor.type}:${actor.id}|${actionId}`;
    const claim = await deps.idempotency.claim(scope, idempotencyKey, inputHash);
    // Started before, and no result is known here: it may have done its work, so it is not run again (R2-5).
    if (options.once?.started && claim.state !== "done") {
      if (claim.state === "claimed") await deps.idempotency.release(scope, idempotencyKey);
      await audit("allow", "uncertain");
      return { ok: false, status: 409, error: uncertainCall(actionId) };
    }
    if (claim.state === "in_progress") {
      return { ok: false, status: 409, error: "A call with this Idempotency-Key is still running. Retry shortly with the same key." };
    }
    if (claim.state === "done") {
      if (claim.stored.requestHash !== inputHash) {
        return { ok: false, status: 422, error: "This Idempotency-Key was used with different input. Use a new key for a new call." };
      }
      // A replay of a call that read tainted content taints the caller again: a run resumed after a
      // crash must not get the same text back as trusted.
      if (claim.stored.tainted) await options.onTaint?.();
      await audit("allow", "replayed");
      return claim.stored.result.ok ? { ...claim.stored.result, replayed: true } : claim.stored.result;
    }
    if (options.once) {
      try {
        await options.once.start();
      } catch (e) {
        // Not recorded, so not run: free the key for the attempt that can record it.
        await deps.idempotency.release(scope, idempotencyKey);
        throw e;
      }
    }
    let readTainted = false;
    const onTaint = options.onTaint;

    let result: ActionResult;
    const started = Date.now();
    const record = (ok: boolean) =>
      deps.metrics?.recordActionCall(deps.projectId, actionId, now(), { ms: Date.now() - started, ok }).catch(() => undefined);
    // The run id goes through with the principal, so every service decides with the run's taint.
    const principal: ActorRef = {
      type: actor.type,
      id: actor.id,
      ...(actor.token ? { token: actor.token } : {}),
      // The caller's session (Enid Auth, plan P6): what the action calls decides with it too, so a
      // session revoked mid-call stops them, and step-up is read from it each time.
      ...(actor.session ? { session: actor.session } : {}),
      ...(actor.runId ? { runId: actor.runId } : {}),
    };
    const changeSets = deps.changeSets;
    // Change sets this run proposed: a run that fails after one keeps its key, so a retry cannot propose twice.
    const proposed: string[] = [];
    let open = true;
    try {
      const output = await action.run({
        input: parsed.data,
        ctx: {
          actor: ctx?.actor ?? { type: actor.type, id: actor.id },
          principal,
          projectId: deps.projectId,
          idempotencyKey,
          tainted: ctx?.tainted ?? false,
          ...(options.dryRun ? { dryRun: true } : {}),
          // Consent opens a referral and nothing else, so no other action is told of one.
          ...(cover?.access === "referral" && options.consent ? { consent: options.consent } : {}),
          // As this site. Another site's call gets none of it: a connection is not passed on. Nor does an anonymous one.
          ...(deps.sites && actor.type !== "app" && !anonymous
            ? {
                sites: deps.sites({
                  actor: ctx?.actor ?? { type: actor.type, id: actor.id },
                  tainted: () => (ctx?.tainted ?? false) || readTainted,
                  ...(onTaint
                    ? {
                        readTainted: async () => {
                          readTainted = true;
                          await onTaint();
                        },
                      }
                    : {}),
                  ...(options.dryRun ? { dryRun: true } : {}),
                }),
              }
            : {}),
          ...(onTaint
            ? {
                readTainted: async () => {
                  readTainted = true;
                  await onTaint();
                },
              }
            : {}),
          // As the caller, through the same service as the API: decide() rules on that caller's grants and taint.
          ...(changeSets
            ? {
                propose: async (change: { intent: string; ops: unknown[]; evidence?: unknown[] }) => {
                  if (!open) throw new Error(`Action "${actionId}" proposed after its run ended. Propose only inside run.`);
                  const input = {
                    projectId: deps.projectId,
                    intent: change.intent,
                    ops: change.ops,
                    ...(change.evidence !== undefined ? { evidence: change.evidence } : {}),
                  };
                  try {
                    if (options.dryRun) {
                      // A dry run proposes nothing: the same checks and decision, and no change set.
                      if (!changeSets.check)
                        throw new ActionError(409, "This site cannot check a change without proposing it, so a dry run proposes nothing.");
                      const c = await changeSets.check(input, principal);
                      return { id: "dry-run", status: c.status, findings: c.findings, dryRun: true as const };
                    }
                    const r = await changeSets.propose(input, principal);
                    proposed.push(r.id);
                    return { id: r.id, status: r.status, findings: r.findings };
                  } catch (e) {
                    // The caller's problem, said as the API says it: refused (403) or not a valid change (400).
                    if (e instanceof PolicyDeniedError) throw new ActionError(403, e.message);
                    if (e instanceof ChangeSetError) throw new ActionError(400, e.message);
                    throw e;
                  }
                },
              }
            : {}),
        },
      });
      const checked = action.output ? action.output.safeParse(output) : { success: true as const, data: output };
      if (!checked.success) throw new Error(`Action "${actionId}" returned output that does not match its output schema.`);
      result = { ok: true, output: checked.data, replayed: false };
    } catch (e) {
      if (!(e instanceof ActionError) && proposed.length === 0) {
        await record(false);
        // Unexpected: free the key so a retry can run, and never leak internals to the caller.
        await deps.idempotency.release(scope, idempotencyKey);
        await audit("allow", "error:internal");
        throw e;
      }
      result =
        e instanceof ActionError
          ? { ok: false, status: e.status, error: e.message }
          : {
              ok: false,
              status: 500,
              error: `The action failed after proposing change set ${proposed.join(", ")}. A retry with this Idempotency-Key does not propose again: review that change set, or call again with a new key.`,
            };
    } finally {
      open = false;
    }
    // An ActionError is the action refusing its caller (4xx); a 5xx it chose is its own failure.
    await record(result.ok || result.status < 500);
    // A referral that was not stored is tried again with the same key, once this site is set up or the
    // time is free again: that answer is not kept. One that was stored is found again by its key.
    if (cover?.access === "referral" && !(result.ok && (result.output as { received?: unknown }).received === true))
      await deps.idempotency.release(scope, idempotencyKey);
    else
      await deps.idempotency.complete(scope, idempotencyKey, { requestHash: inputHash, result, ...(readTainted ? { tainted: true } : {}) });
    await audit("allow", result.ok ? "ok" : `error:${result.status}`);
    return result;
  }

  /** What each action is, for tool lists (MCP): id, description, exposure, and its input schema. */
  const describe = () =>
    [...byId.values()]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((a) => ({
        id: a.id,
        description: a.description,
        expose: a.expose ?? "private",
        input: a.input,
        requires: a.requires,
        untrusted: isUntrusted(a),
        ...(a.dataSlot ? { dataSlot: true as const } : {}),
        ...(a.dataClasses ? { dataClasses: a.dataClasses } : {}),
      }));

  return { call, ids: () => [...byId.keys()].sort(), describe };
}

export type ActionRunner = ReturnType<typeof actionRunner>;

/** Most bytes of JSON an action request may carry (T-30). */
export const MAX_ACTION_BODY = 64 * 1024;

export interface ActionRouterDeps {
  /** The actor making the request, or null when nobody is signed in. */
  authenticate: (request: Request) => Promise<ActorRef | null>;
  /** The action's exposure; only "anonymous" actions may be called without an actor. */
  exposure: (actionId: string) => string | undefined;
  /** Counts one anonymous call against its caller's limit: the seconds to wait when over it, or null. */
  limitAnonymous?: (request: Request) => number | null;
  /** Step-up hook: where the caller re-authenticates. Sent with "step_up_required" refusals. */
  stepUpUrl?: (request: Request) => string | null;
}

/** The HTTP surface: POST /_enid/actions/<id> with {"input": ...} and an Idempotency-Key header. */
export function actionRouter(runner: ActionRunner, deps: ActionRouterDeps) {
  const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
    Response.json(body, { status, headers: { "Cache-Control": "no-store", ...extra } });

  return async function handle(request: Request, actionId: string): Promise<Response> {
    if (request.method !== "POST") return json(405, { error: "Call actions with POST." }, { Allow: "POST" });
    if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? ""))
      return json(415, { error: "Send Content-Type: application/json." });
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_ACTION_BODY)
      return json(413, { error: `The request body is over ${MAX_ACTION_BODY} bytes. Send less data.` });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json(400, { error: 'The body is not valid JSON. Send {"input": {...}}.' });
    }
    if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => key !== "input")) {
      return json(400, { error: 'Send exactly {"input": {...}}.' });
    }
    let actor = await deps.authenticate(request);
    const open = deps.exposure(actionId) === "anonymous";
    if (!actor && !open) return json(401, { error: "Sign in to call this action." });
    // The app's own customer reaches what anyone does, and as anyone: signing in takes nothing away.
    if (!actor || (open && actor.type === "visitor")) {
      const wait = deps.limitAnonymous?.(request) ?? null;
      if (wait !== null)
        return json(429, { error: `Too many requests from this address. Try again in ${wait} seconds.` }, { "Retry-After": String(wait) });
      actor = ANONYMOUS_CALLER;
    }
    const result = await runner.call(
      actionId,
      (body as { input?: unknown }).input ?? {},
      actor,
      request.headers.get("idempotency-key") ?? "",
    );
    if (result.ok) return json(200, { output: result.output }, result.replayed ? { "Idempotent-Replayed": "true" } : {});
    const stepUp = result.reason === "step_up_required" ? (deps.stepUpUrl?.(request) ?? null) : null;
    return json(result.status, { error: result.error, ...(result.reason ? { reason: result.reason } : {}), ...(stepUp ? { stepUp } : {}) });
  };
}
