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
  ConnectorInputError,
  connectorRequest,
  decide,
  isConnector,
  parseConnectorOutput,
  type AuditEvent,
  type Connector,
  type ConnectorOperation,
  type Id,
} from "@enidjs/core";
import { EgressError, secretHeader, type EgressCaller, type EgressFetch, type SecretHeader } from "./egress";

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
  | "bad_response";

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
  });
  await audit(d.decision, d.reason);
  if (d.decision === "require_approval")
    return fail("approval_required", `${op.id} changes data in ${connector.name}: a person approves it first (${d.reason}).`, {
      reason: d.reason,
    });
  if (d.decision !== "allow") {
    const why =
      d.reason === "tainted_free_text_read"
        ? `This run has read untrusted content, so it may not call ${op.id}, whose input can carry free text. Call it in a step that has not read that content, or give the input's text fields an enum or a pattern.`
        : d.reason === "tainted_run"
          ? `This run has read untrusted content, so it may not call ${op.id}. Do the call in a step that has not read it.`
          : `${op.capability} for ${op.id} is not allowed for this caller (${d.reason}). Grant it if this caller should make the call.`;
    return fail("denied", why, { reason: d.reason });
  }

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
