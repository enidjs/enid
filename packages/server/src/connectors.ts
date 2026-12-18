/**
 * Calling a connector's operation (BUILD_PLAN B1-4; proposal §4.3, §4.5; threats T-47, T-48).
 * Security-critical: it decides, builds the request, and adds the credential. Change only with tests.
 *
 *   const r = await callConnector(billing, "getInvoice", { id: "inv_42" }, { caller, guard, projectId });
 *   if (r.ok) use(r.value); // parsed against the operation's output schema
 *
 * Each call, in order:
 * 1. decide() for the operation's capability (backend.read or backend.write), with the caller's
 *    grants and taint. A tainted run keeps only the reads whose input cannot carry free text. A
 *    write that needs a person is refused here as "approval_required" (B1-5 queues it). Decisions
 *    are not cached.
 * 2. The input is parsed against the operation's strict schema, and only the parsed value builds
 *    the request (connectorRequest in core): each path parameter percent-encoded into its own
 *    segment, the rest in the query or a JSON body.
 * 3. The request goes through the egress guard, as the connector runtime (a system principal with
 *    the caller's run id), since step 1 has already decided the caller may make it. The guard still
 *    checks the host against the allowlist, the addresses, and that each secret goes only to its
 *    hosts. No redirects are followed.
 * 4. The credential is a SecretHeader: its value exists only inside the secret broker and the guard.
 * 5. The response is parsed against the operation's output schema; an empty body reads as {}.
 *    `taints` says whether the value can carry free text, so the run that reads it is tainted.
 *
 * Errors never quote the input or the response body: they name the operation, the field or the
 * status, and what to change.
 */
import {
  actorKey,
  BackendAllowance,
  backendClassification,
  ConnectorInputError,
  connectorRequest,
  decide,
  fillSays,
  isConnector,
  parseConnectorOutput,
  utcDayStart,
  type ActorRef,
  type AuditEvent,
  type BackendOperation,
  type BackendOperationStore,
  type BackendStatus,
  type Classification,
  type Connector,
  type ConnectorOperation,
  type Id,
  type NewBackendOperation,
  type PolicyContext,
  type PolicyContextProvider,
  type PolicyDecision,
  type SealedValue,
} from "@enidjs/core";
import { EgressError, secretHeader, type EgressCaller, type EgressFetch, type SecretHeader } from "./egress";
import { KeyError, open, seal, type KeyProvider } from "./keys";

/** The part of the egress guard callConnector needs: a fetch for one caller. */
export interface ConnectorEgress {
  fetchFor(caller: EgressCaller): EgressFetch;
}

export interface CallConnectorContext {
  /** Who is calling: decide() judges the operation for them. */
  caller: EgressCaller;
  /** The app's egress guard. Its allowlist must cover the connector's hosts. */
  guard: ConnectorEgress;
  projectId: Id;
  audit?: (event: AuditEvent) => Promise<void>;
  /** For an operation with idempotent: "header": the key to send. One is made when left out. */
  idempotencyKey?: string;
  /** The person re-authenticated recently, as their session says: a delete needs it. Never from a request body. */
  stepUp?: boolean;
  /** For the whole call. Default 10 000; 100 to 60 000. */
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => Date;
}

export type ConnectorCallCode =
  | "not_found"
  | "denied"
  | "approval_required"
  | "invalid_input"
  | "sign_in_unsupported"
  | "egress"
  | "uncertain"
  | "http_error"
  | "bad_response"
  // connectorOperations (B1-5):
  | "pending"
  | "already_decided"
  | "not_configured";

export type ConnectorCallResult<O = unknown> =
  | {
      ok: true;
      value: O;
      status: number;
      /** Keys the backend sent that the schema does not list, removed (extraKeys: "drop"), for the API Monitor. */
      dropped: string[];
      /** The value can carry free text: the run that reads it is tainted (proposal §4.3). */
      taints: boolean;
      /** The Idempotency-Key sent, to repeat the call safely. */
      idempotencyKey?: string;
      /** The backend operation this write was recorded as (connectorOperations). */
      operationId?: Id;
    }
  | {
      ok: false;
      code: ConnectorCallCode;
      message: string;
      /** The backend's status, for http_error. */
      status?: number;
      /** For egress errors: the guard's code. */
      egress?: string;
      /** decide()'s reason, for denied and approval_required. */
      reason?: string;
      /** The backend operation this write was recorded as (connectorOperations). */
      operationId?: Id;
      /** For pending: the sentence a person approves. */
      says?: string;
    };

/** The connector runtime, as the egress guard sees it: it calls only what decide() allowed in step 1. */
const runtime = (caller: EgressCaller): EgressCaller => ({
  actor: {
    type: "system",
    id: "system:connector",
    ...(caller.actor.runId ? { runId: caller.actor.runId } : {}),
  } as EgressCaller["actor"],
  granted: [],
});

/** The credential as headers, each a SecretHeader; null when the sign-in cannot be sent yet. */
function credential(connector: Connector): Record<string, SecretHeader> | null {
  const s = connector.signIn;
  if (!s) return {};
  if ("bearer" in s) return { authorization: secretHeader(s.bearer, "Bearer {secret}") };
  if ("header" in s) return { [s.header.name.toLowerCase()]: secretHeader(s.header.secret) };
  return null;
}

type Failure = Extract<ConnectorCallResult, { ok: false }>;

/** Why a caller may not make this call, and what to change. */
function refusal(op: ConnectorOperation, reason: string): string {
  if (reason === "tainted_free_text_read")
    return `This run has read untrusted content, so it may not call ${op.id}, whose input can carry free text. Call it in a step that has not read that content, or give the input's text fields an enum or a pattern.`;
  if (reason === "step_up_required") return `${op.id} is a delete: sign in again (step-up) within the last few minutes, then repeat it.`;
  if (reason === "tainted_run")
    return `This run has read untrusted content, so it may not call ${op.id}. Do the call in a step that has not read it.`;
  if (reason === "project_frozen") return `The site is frozen, so ${op.id} is not called. Unfreeze it first.`;
  return `${op.capability} for ${op.id} is not allowed for this caller (${reason}). Grant it if this caller should make the call.`;
}
const fail = (code: ConnectorCallCode, message: string, extra: Partial<Failure> = {}): Failure => ({
  ok: false,
  code,
  message,
  ...extra,
});

/**
 * Calls one operation of a connector for a caller. Never throws for a refusal or a failed call: the
 * result says what happened and what to change. Throws only if the audit sink fails.
 */
export async function callConnector<O = unknown>(
  connector: Connector,
  operation: string,
  input: unknown,
  ctx: CallConnectorContext,
): Promise<ConnectorCallResult<O>> {
  if (!isConnector(connector)) return fail("not_found", "callConnector takes a connector made by defineConnector.");
  const op = (Object.hasOwn(connector.operations, operation) ? connector.operations[operation] : undefined) as
    ConnectorOperation<unknown, O> | undefined;
  if (!op)
    return fail(
      "not_found",
      `Connector "${connector.name}" has no operation "${String(operation).slice(0, 64)}". Its operations: ${Object.keys(connector.operations).join(", ")}.`,
    );

  const now = ctx.now ?? (() => new Date());
  const audit = async (decision: AuditEvent["decision"], reason: string) => {
    if (!ctx.audit) return;
    await ctx.audit({
      at: now().toISOString(),
      projectId: ctx.projectId,
      actor: ctx.caller.actor,
      action: op.capability,
      target: op.id,
      decision,
      reason,
      ...(ctx.caller.actor.runId ? { runId: ctx.caller.actor.runId } : {}),
    });
  };

  // 1. Decide, every call.
  const d = decide({
    actor: ctx.caller.actor,
    granted: ctx.caller.granted,
    capability: op.capability,
    tainted: ctx.caller.tainted === true,
    connectorFreeText: op.freeTextInput,
    ...(ctx.stepUp === true ? { stepUp: true } : {}),
    // A write's classification, from its kind alone: a delete needs step-up (B1-5).
    ...(op.kind === "read" ? {} : { classification: backendClassification(op.kind) }),
  });
  await audit(d.decision, d.reason);
  if (d.decision === "require_approval")
    return fail("approval_required", `${op.id} changes data in ${connector.name}: a person approves it first (${d.reason}).`, {
      reason: d.reason,
    });
  if (d.decision !== "allow") return fail("denied", refusal(op, d.reason), { reason: d.reason });

  return send<O>(connector, op, input, ctx);
}

/** What sending needs once a call has been decided: never exported, so nothing sends without deciding first. */
interface SendOptions {
  caller: EgressCaller;
  guard: ConnectorEgress;
  idempotencyKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Steps 2 to 5: build the request from validated input, send it through the guard, and parse the answer. */
async function send<O>(
  connector: Connector,
  op: ConnectorOperation<unknown, O>,
  input: unknown,
  ctx: SendOptions,
): Promise<ConnectorCallResult<O>> {
  // 2. Build the request from validated input only.
  let req;
  try {
    req = connectorRequest(connector, op, input, ctx.idempotencyKey === undefined ? {} : { idempotencyKey: ctx.idempotencyKey });
  } catch (e) {
    if (e instanceof ConnectorInputError) return fail("invalid_input", e.message);
    throw e;
  }

  // 3 and 4. Through the egress guard, with the credential as SecretHeaders.
  const cred = credential(connector);
  if (cred === null)
    return fail(
      "sign_in_unsupported",
      `${connector.name} signs in with ${Object.keys(connector.signIn ?? {})[0] ?? "nothing"}, which callConnector does not send yet. Use a bearer token or a key in a header, as signIn: { bearer: "${connector.name}.token" }.`,
    );
  const headers: Record<string, string | SecretHeader> = { accept: "application/json", ...cred };
  if (req.body !== null) headers["content-type"] = "application/json";
  if (req.idempotencyKey) headers["idempotency-key"] = req.idempotencyKey;

  let res;
  try {
    res = await ctx.guard.fetchFor(runtime(ctx.caller))({
      url: req.url,
      method: req.method,
      headers,
      ...(req.body !== null ? { body: req.body } : {}),
      redirects: 0,
      ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
  } catch (e) {
    if (!(e instanceof EgressError)) throw e;
    if (op.kind !== "read" && (e.code === "timeout" || e.code === "network"))
      return fail(
        "uncertain",
        `${op.id} may or may not have reached ${connector.name} (${e.code}). ${
          req.idempotencyKey ? "Repeating it with the same idempotency key is safe." : "Check in the backend before repeating it."
        }`,
        { egress: e.code },
      );
    if (e.code === "too_many_redirects")
      return fail(
        "egress",
        `${connector.name} answered ${op.id} with a redirect, which connectors do not follow. Set the connector's url to the address the backend redirects to.`,
        { egress: e.code },
      );
    return fail("egress", `${op.id}: ${e.message}`, { egress: e.code });
  }

  // 5. Parse the answer.
  if (!res.ok) {
    const hint =
      res.status === 401 || res.status === 403
        ? " Check the connector's key (npx enid secret set) and what the backend lets it do."
        : res.status === 404
          ? " Check the input names an item that exists."
          : res.status === 429
            ? " The backend is limiting calls; try again later."
            : "";
    return fail("http_error", `${connector.name} answered ${res.status} to ${op.id}.${hint}`, { status: res.status });
  }
  let raw: unknown = {};
  if (res.body.length > 0) {
    const type = (res.headers["content-type"] ?? "").toLowerCase();
    if (!/^application\/([a-z0-9.+-]*\+)?json\b/.test(type))
      return fail("bad_response", `${connector.name} answered ${op.id} with something other than JSON. Check the operation's path.`, {
        status: res.status,
      });
    try {
      raw = res.json();
    } catch {
      return fail("bad_response", `${connector.name}'s answer to ${op.id} is not valid JSON.`, { status: res.status });
    }
  }
  const parsed = parseConnectorOutput(op, raw);
  if (!parsed.ok) return fail("bad_response", parsed.problem, { status: res.status });
  return {
    ok: true,
    value: parsed.value,
    status: res.status,
    dropped: parsed.dropped,
    taints: op.freeTextOutput && op.trusted !== true,
    ...(req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Backend operations: writes recorded, approved, and sent at most once (BUILD_PLAN B1-5)      */
/* ------------------------------------------------------------------------------------------ */

export interface ConnectorOperationsDeps {
  /** The app's connectors, each made by defineConnector, each with its own name. */
  connectors: readonly Connector[];
  store: BackendOperationStore;
  guard: ConnectorEgress;
  /** The caller's current grants, taint, step-up and freeze: looked up fresh for every decision. */
  policy: PolicyContextProvider;
  audit: (event: AuditEvent) => Promise<void>;
  /**
   * The owner's allowances (B1-6 keeps them in the published graph), read for every call. Each is
   * checked against BackendAllowance; one that does not pass is ignored.
   */
  allowances?: (projectId: Id) => Promise<readonly unknown[]>;
  /** Seals what is recorded of an operation that sends personal data. Without it, such writes are refused. */
  keys?: KeyProvider;
  /** For each call. Default 10 000; 100 to 60 000. */
  timeoutMs?: number;
  now?: () => Date;
  newId?: () => Id;
}

/** A backend operation as people and callers see it: its input and sentence opened, nothing sealed. */
export interface BackendOperationView {
  id: Id;
  /** "billing.sendReminder". */
  operation: string;
  kind: "write" | "delete";
  /** The sentence a person approves; null when its sealed record cannot be opened (its key is gone). */
  says: string | null;
  input: Record<string, unknown> | null;
  actor: { type: string; id: Id };
  runId: Id | null;
  tainted: boolean;
  viaAllowance: boolean;
  createdAt: string;
  status: BackendStatus;
  steps: BackendOperation["steps"];
}

export type BackendDecisionResult = { ok: true; status: BackendStatus } | Failure;

const READ_CLASSIFICATION: Classification = { rung: 0, riskClass: "data", destructive: false, routing: false, touched: [] };
const RUNTIME_KEY = "system:connector";
const sealContext = (projectId: Id, id: Id) => `enid.backend-op\n${projectId}\n${id}`;
const principalKey = (a: ActorRef): string => `${actorKey(a)}${a.token ? `#${a.token}` : ""}`;
/** Control, bidirectional and zero-width characters, which could hide or reorder a reason's text. */
const hidden = (code: number) =>
  code < 0x20 ||
  (code >= 0x7f && code <= 0x9f) ||
  (code >= 0x200b && code <= 0x200f) ||
  (code >= 0x2028 && code <= 0x202e) ||
  (code >= 0x2066 && code <= 0x2069) ||
  code === 0xfeff;
const oneLine = (text: string) =>
  Array.from(text, (ch) => (hidden(ch.codePointAt(0) ?? 0) ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const MAX_RECORDED_INPUT = 16_000;

/** Why a person may not approve or reject an operation, and what to change. */
function approverRefusal(kind: "write" | "delete", reason: string): string {
  if (reason === "step_up_required") return "Approving a delete needs step-up: sign in again, then approve it within a few minutes.";
  if (reason === "capability_not_granted" || reason === "role_viewer" || reason === "role_editor")
    return "Only the site's owner or an admin decides a backend write (policy.manage).";
  if (reason === "project_frozen") return "The site is frozen: unfreeze it before deciding backend writes.";
  if (reason === "unknown_actor") return "Sign in as the site's owner or an admin to decide backend writes.";
  return `You may not decide this backend ${kind === "delete" ? "delete" : "write"} (${reason}). Ask the site's owner.`;
}

/**
 * The connector service (B1-5): calls through decide() every time, and a write becomes a recorded
 * backend operation that a person approves, unless the caller may write itself or the owner's
 * allowance covers it. Every decision is audited. A write is sent at most once (the store's start
 * step), and one that may or may not have arrived ends "uncertain" and is never retried.
 *
 *   const ops = connectorOperations({ connectors: [billing], store, guard, policy, audit });
 *   await ops.call(projectId, agentRef, "billing", "sendReminder", { id: "inv_42", template: "gentle" });
 *   // -> { ok: false, code: "pending", says: "Send a gentle reminder for invoice inv_42", operationId }
 *   await ops.approve(projectId, ownerRef, operationId); // -> the call's result
 */
export function connectorOperations(deps: ConnectorOperationsDeps) {
  const byName = new Map<string, Connector>();
  for (const c of deps.connectors) {
    if (!isConnector(c)) throw new TypeError("connectorOperations takes connectors made by defineConnector.");
    if (byName.has(c.name)) throw new TypeError(`Two connectors are named "${c.name}". Give each its own name.`);
    byName.set(c.name, c);
  }
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());

  function find(connectorName: string, operationName: string): { connector: Connector; op: ConnectorOperation } | Failure {
    const connector = byName.get(connectorName);
    if (!connector)
      return fail(
        "not_found",
        `There is no connector "${String(connectorName).slice(0, 64)}". The app's connectors: ${[...byName.keys()].join(", ") || "none"}.`,
      );
    const op = Object.hasOwn(connector.operations, operationName) ? connector.operations[operationName] : undefined;
    if (!op)
      return fail(
        "not_found",
        `Connector "${connector.name}" has no operation "${String(operationName).slice(0, 64)}". Its operations: ${Object.keys(connector.operations).join(", ")}.`,
      );
    return { connector, op };
  }

  async function audit(projectId: Id, ctx: PolicyContext | null, by: ActorRef, action: string, target: string, d: PolicyDecision) {
    const actor = ctx?.actor ?? ({ type: by.type, id: by.id } as AuditEvent["actor"]);
    const runId = actor.runId ?? by.runId;
    await deps.audit({
      at: now().toISOString(),
      projectId,
      actor,
      action,
      target,
      decision: d.decision,
      reason: d.reason,
      ...(runId ? { runId } : {}),
    });
  }

  async function allowanceFor(projectId: Id, ctx: PolicyContext, op: ConnectorOperation): Promise<BackendAllowance | null> {
    if (!deps.allowances || ctx.actor.type !== "agent" || op.kind !== "write" || ctx.tainted === true) return null;
    for (const raw of await deps.allowances(projectId)) {
      const a = BackendAllowance.safeParse(raw);
      // An allowance dated in the future is not live yet.
      if (a.success && a.data.agent === ctx.actor.id && a.data.operation === op.id && Date.parse(a.data.since) <= now().getTime())
        return a.data;
    }
    return null;
  }

  async function opened(projectId: Id, rec: BackendOperation): Promise<{ input: Record<string, unknown>; says: string } | null> {
    if (!rec.sealed) return rec.input && rec.says ? { input: rec.input, says: rec.says } : null;
    if (!deps.keys) return null;
    try {
      const v = JSON.parse(await open(deps.keys, rec.sealed, sealContext(projectId, rec.id))) as { input?: unknown; says?: unknown };
      return isPlainObject(v.input) && typeof v.says === "string" ? { input: v.input, says: v.says } : null;
    } catch (e) {
      if (e instanceof KeyError || e instanceof SyntaxError) return null;
      throw e;
    }
  }

  async function view(projectId: Id, rec: BackendOperation): Promise<BackendOperationView> {
    const o = await opened(projectId, rec);
    return {
      id: rec.id,
      operation: `${rec.connector}.${rec.operation}`,
      kind: rec.kind,
      says: o?.says ?? null,
      input: o?.input ?? null,
      actor: rec.actor,
      runId: rec.runId,
      tainted: rec.tainted,
      viaAllowance: rec.viaAllowance,
      createdAt: rec.createdAt,
      status: rec.status,
      steps: rec.steps,
    };
  }

  /** Sends an approved operation once: whoever records "started" first sends it, and nobody else does. */
  async function run(
    projectId: Id,
    rec: NewBackendOperation,
    connector: Connector,
    op: ConnectorOperation,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ConnectorCallResult> {
    const step = (s: "started" | "succeeded" | "failed" | "uncertain", reason: string | null = null, status: number | null = null) =>
      deps.store.appendBackendStep(projectId, { operationId: rec.id, step: s, by: RUNTIME_KEY, reason, status, at: now().toISOString() });
    if (!(await step("started")))
      return fail("already_decided", `${op.id} (operation ${rec.id}) was already started. A backend write is never sent twice.`, {
        operationId: rec.id,
      });
    const caller: EgressCaller = {
      actor: { type: rec.actor.type, id: rec.actor.id, ...(rec.runId ? { runId: rec.runId } : {}) } as EgressCaller["actor"],
      granted: [],
    };
    let r = await send(connector, op, input, {
      caller,
      guard: deps.guard,
      ...(rec.idempotencyKey ? { idempotencyKey: rec.idempotencyKey } : {}),
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    });
    // A redirect is an answer: the backend may have acted on the write before sending it.
    if (!r.ok && r.code === "egress" && r.egress === "too_many_redirects")
      r = fail(
        "uncertain",
        `${connector.name} answered ${op.id} with a redirect, so it may or may not have acted on it. Check in the backend; Enid does not repeat it.`,
        {
          egress: r.egress,
        },
      );
    const end = r.ok ? "succeeded" : r.code === "uncertain" ? "uncertain" : "failed";
    await step(end, r.ok ? null : r.egress ? `${r.code}:${r.egress}` : r.code, r.status ?? null);
    await deps.audit({
      at: now().toISOString(),
      projectId,
      actor: { type: "system", id: RUNTIME_KEY, ...(rec.runId ? { runId: rec.runId } : {}) } as AuditEvent["actor"],
      action: "backend.run",
      target: op.id,
      decision: "allow",
      reason: end,
      ...(rec.runId ? { runId: rec.runId } : {}),
    });
    if (end === "uncertain" && !r.ok)
      return { ...r, message: `${r.message} It is marked uncertain on the approvals page and is not retried.`, operationId: rec.id };
    return { ...r, operationId: rec.id };
  }

  return {
    /**
     * Calls one operation for an actor. A read runs at once if decide() allows it. A write is
     * recorded first: it runs at once if the caller may write itself (an owner holding the grant)
     * or the owner's allowance covers it, and otherwise waits for a person ("pending").
     */
    async call(
      projectId: Id,
      by: ActorRef,
      connectorName: string,
      operationName: string,
      input: unknown,
      opts: { signal?: AbortSignal } = {},
    ): Promise<ConnectorCallResult> {
      const found = find(connectorName, operationName);
      if ("ok" in found) return found;
      const { connector, op } = found;
      const c = op.kind === "read" ? READ_CLASSIFICATION : backendClassification(op.kind);
      const ctx = await deps.policy.policyContext(projectId, by, c);
      if (!ctx) {
        await audit(projectId, null, by, op.capability, op.id, { decision: "deny", reason: "unknown_actor" });
        return fail("denied", `${op.id} is not called for an unknown caller. Sign in, or use a token that is still valid.`, {
          reason: "unknown_actor",
        });
      }

      if (op.kind === "read") {
        const d = decide({ ...ctx, capability: op.capability, classification: c, connectorFreeText: op.freeTextInput });
        await audit(projectId, ctx, by, op.capability, op.id, d);
        if (d.decision !== "allow") return fail("denied", refusal(op, d.reason), { reason: d.reason });
        return send(connector, op, input, {
          caller: { actor: ctx.actor, granted: ctx.granted },
          guard: deps.guard,
          ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
      }

      // A write or a delete. An allowance counts only while it has not ended and has a use left.
      const allowance = await allowanceFor(projectId, ctx, op);
      const dayStart = utcDayStart(now());
      let live = false;
      if (allowance) {
        const use = await deps.store.allowanceUse(projectId, ctx.actor.id, connector.name, op.operation, allowance.since, dayStart);
        live = !use.ended && use.usedToday < allowance.perDay;
      }
      const d = decide({ ...ctx, capability: op.capability, classification: c, connectorAllowance: live });
      await audit(projectId, ctx, by, op.capability, op.id, d);
      if (d.decision === "deny") return fail("denied", refusal(op, d.reason), { reason: d.reason });

      // Only the validated input is recorded, and the sentence is filled from it by the template.
      const id = newId();
      const idempotencyKey = op.idempotent === "header" ? `enid-${id}` : null;
      let clean: Record<string, unknown>;
      let says: string;
      try {
        const parsed = op.input.safeParse(input);
        if (!parsed.success || !isPlainObject(parsed.data)) {
          connectorRequest(connector, op, input); // throws the error that names the field
          throw new ConnectorInputError(`The input for ${op.id} is not an object of its fields.`);
        }
        clean = parsed.data;
        connectorRequest(connector, op, clean, idempotencyKey ? { idempotencyKey } : {}); // the path and query build
        says = fillSays(op, clean);
      } catch (e) {
        if (e instanceof ConnectorInputError) return fail("invalid_input", e.message);
        throw e;
      }
      if (JSON.stringify(clean).length > MAX_RECORDED_INPUT)
        return fail("invalid_input", `The input for ${op.id} is over ${MAX_RECORDED_INPUT} characters; send less in one call.`);
      const personal = op.dataClasses.includes("personal");
      if (personal && !deps.keys)
        return fail(
          "not_configured",
          `${op.id} sends personal data, so what Enid records of it is sealed: give the connector service its keys (ENID_RECORDS_KEY).`,
        );
      let sealed: SealedValue | null = null;
      if (personal)
        try {
          sealed = await seal(deps.keys as KeyProvider, JSON.stringify({ input: clean, says }), sealContext(projectId, id));
        } catch (e) {
          // The app's key provider has no key (ENID_RECORDS_KEY unset): refused, recording nothing.
          if (!(e instanceof KeyError)) throw e;
          return fail(
            "not_configured",
            `${op.id} sends personal data, so what Enid records of it is sealed, and the site has no records key. Set ENID_RECORDS_KEY.`,
          );
        }

      let viaAllowance = d.decision === "allow" && d.reason === "backend_allowance";
      const rec: NewBackendOperation = {
        id,
        projectId,
        connector: connector.name,
        operation: op.operation,
        kind: op.kind === "delete" ? "delete" : "write",
        input: sealed ? null : clean,
        says: sealed ? null : says,
        sealed,
        actor: { type: ctx.actor.type, id: ctx.actor.id },
        runId: ctx.actor.runId ?? by.runId ?? null,
        tainted: ctx.tainted === true,
        idempotencyKey,
        viaAllowance,
        createdAt: now().toISOString(),
      };
      if (viaAllowance && allowance) {
        const took = await deps.store.insertBackendOperation(rec, { perDay: allowance.perDay, since: allowance.since, dayStart });
        if (!took) {
          // Another call took the last use a moment ago: this one waits for a person instead.
          viaAllowance = false;
          rec.viaAllowance = false;
          await deps.store.insertBackendOperation(rec);
          await audit(projectId, ctx, by, op.capability, op.id, { decision: "require_approval", reason: "allowance_used_up" });
        }
      } else await deps.store.insertBackendOperation(rec);

      if (d.decision === "require_approval" || (!rec.viaAllowance && d.reason === "backend_allowance"))
        return fail("pending", `Waiting for a person to approve: "${says}". It is operation ${id} on the approvals page.`, {
          reason: d.decision === "require_approval" ? d.reason : "allowance_used_up",
          operationId: id,
          says,
        });
      await deps.store.appendBackendStep(projectId, {
        operationId: id,
        step: "approved",
        by: viaAllowance ? "allowance" : principalKey(by),
        reason: d.reason,
        status: null,
        at: now().toISOString(),
      });
      return run(projectId, rec, connector, op, clean, opts.signal);
    },

    /**
     * A person approves a pending operation, and it is sent, once. Decided as policy.manage (the
     * owner's and admins' say over what callers may do) with the write's classification, so an
     * editor cannot, and a delete needs step-up.
     */
    async approve(projectId: Id, by: ActorRef, id: Id, opts: { signal?: AbortSignal } = {}): Promise<ConnectorCallResult> {
      const rec = await deps.store.getBackendOperation(projectId, id);
      if (!rec) return fail("not_found", `There is no backend operation ${String(id).slice(0, 64)} in this site.`);
      const c = backendClassification(rec.kind);
      const ctx = await deps.policy.policyContext(projectId, by, c);
      const d: PolicyDecision = ctx
        ? decide({ ...ctx, capability: "policy.manage", classification: c })
        : { decision: "deny", reason: "unknown_actor" };
      await audit(projectId, ctx, by, "backend.approve", `${rec.connector}.${rec.operation}`, d);
      if (d.decision !== "allow") return fail("denied", approverRefusal(rec.kind, d.reason), { reason: d.reason, operationId: id });
      if (rec.status !== "pending")
        return fail("already_decided", `Operation ${id} is ${rec.status}; only a pending one can be approved.`, { operationId: id });
      const found = find(rec.connector, rec.operation);
      if ("ok" in found)
        return fail("not_found", `${found.message} The app no longer has what operation ${id} calls: reject it instead.`, {
          operationId: id,
        });
      const o = await opened(projectId, rec);
      if (!o)
        return fail(
          "not_configured",
          `Operation ${id}'s sealed input does not open: the key that sealed it is gone. Reject it, and ask again.`,
          {
            operationId: id,
          },
        );
      const decided = await deps.store.appendBackendStep(projectId, {
        operationId: id,
        step: "approved",
        by: principalKey(by),
        reason: null,
        status: null,
        at: now().toISOString(),
      });
      if (!decided)
        return fail("already_decided", `Operation ${id} was decided by someone else a moment ago. Reload the page.`, { operationId: id });
      return run(projectId, rec, found.connector, found.op, o.input, opts.signal);
    },

    /** A person rejects a pending operation: it is never sent, and it ends the caller's allowance for it. */
    async reject(projectId: Id, by: ActorRef, id: Id, reason?: string): Promise<BackendDecisionResult> {
      const rec = await deps.store.getBackendOperation(projectId, id);
      if (!rec) return fail("not_found", `There is no backend operation ${String(id).slice(0, 64)} in this site.`);
      const c = backendClassification(rec.kind);
      const ctx = await deps.policy.policyContext(projectId, by, c);
      // Rejecting sends nothing, so it needs no step-up; it is still the owner's or an admin's call.
      const d: PolicyDecision = ctx
        ? decide({ ...ctx, capability: "policy.manage", classification: backendClassification("write") })
        : { decision: "deny", reason: "unknown_actor" };
      await audit(projectId, ctx, by, "backend.reject", `${rec.connector}.${rec.operation}`, d);
      if (d.decision !== "allow") return fail("denied", approverRefusal(rec.kind, d.reason), { reason: d.reason, operationId: id });
      if (rec.status !== "pending")
        return fail("already_decided", `Operation ${id} is ${rec.status}; only a pending one can be rejected.`, { operationId: id });
      const why = reason === undefined ? "" : oneLine(reason);
      const decided = await deps.store.appendBackendStep(projectId, {
        operationId: id,
        step: "rejected",
        by: principalKey(by),
        reason: why || null,
        status: null,
        at: now().toISOString(),
      });
      if (!decided)
        return fail("already_decided", `Operation ${id} was decided by someone else a moment ago. Reload the page.`, { operationId: id });
      return { ok: true, status: "rejected" };
    },

    /**
     * What a person may do with each operation, for the approvals page's buttons only: "approve"
     * (approve or reject now), "step_up" (reject now; approving a delete needs step-up first), or
     * "reject". An operation they may not decide is left out. Display only: approve() and reject()
     * decide again, and nothing here is kept.
     */
    async mayDecide(
      projectId: Id,
      by: ActorRef,
      items: readonly Pick<BackendOperationView, "id" | "kind" | "status">[],
    ): Promise<Map<Id, "approve" | "step_up" | "reject">> {
      const out = new Map<Id, "approve" | "step_up" | "reject">();
      for (const item of items) {
        if (item.status !== "pending") continue;
        const write = backendClassification("write");
        const wctx = await deps.policy.policyContext(projectId, by, write);
        if (!wctx || decide({ ...wctx, capability: "policy.manage", classification: write }).decision !== "allow") continue;
        if (item.kind === "write") {
          out.set(item.id, "approve");
          continue;
        }
        const del = backendClassification("delete");
        const dctx = await deps.policy.policyContext(projectId, by, del);
        const d: PolicyDecision = dctx
          ? decide({ ...dctx, capability: "policy.manage", classification: del })
          : { decision: "deny", reason: "unknown_actor" };
        out.set(item.id, d.decision === "allow" ? "approve" : d.reason === "step_up_required" ? "step_up" : "reject");
      }
      return out;
    },

    /** The site's backend operations, newest first, a page at a time, for anyone who may read the graph. */
    async list(
      projectId: Id,
      by: ActorRef,
      query: { status?: BackendStatus; limit?: number; cursor?: string | null } = {},
    ): Promise<{ ok: true; items: BackendOperationView[]; next: string | null } | Failure> {
      const ctx = await deps.policy.policyContext(projectId, by, READ_CLASSIFICATION);
      const d: PolicyDecision = ctx ? decide({ ...ctx, capability: "graph.read" }) : { decision: "deny", reason: "unknown_actor" };
      if (d.decision !== "allow") {
        await audit(projectId, ctx, by, "backend.list", "backend_operations", d);
        return fail("denied", "Sign in as someone who may read this site to see its backend operations.", { reason: d.reason });
      }
      const page = await deps.store.listBackendOperations(projectId, query);
      return { ok: true, items: await Promise.all(page.items.map((o) => view(projectId, o))), next: page.next };
    },

    /** One operation, for anyone who may read the graph. */
    async get(projectId: Id, by: ActorRef, id: Id): Promise<{ ok: true; operation: BackendOperationView } | Failure> {
      const ctx = await deps.policy.policyContext(projectId, by, READ_CLASSIFICATION);
      const d: PolicyDecision = ctx ? decide({ ...ctx, capability: "graph.read" }) : { decision: "deny", reason: "unknown_actor" };
      if (d.decision !== "allow") {
        await audit(projectId, ctx, by, "backend.get", String(id).slice(0, 64), d);
        return fail("denied", "Sign in as someone who may read this site to see its backend operations.", { reason: d.reason });
      }
      const rec = await deps.store.getBackendOperation(projectId, id);
      if (!rec) return fail("not_found", `There is no backend operation ${String(id).slice(0, 64)} in this site.`);
      return { ok: true, operation: await view(projectId, rec) };
    },
  };
}

export type ConnectorOperations = ReturnType<typeof connectorOperations>;
