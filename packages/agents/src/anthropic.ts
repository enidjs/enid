/**
 * The Anthropic adapter (M4-1): turns a ProviderRequest into one Messages API call and the answer
 * back into a ProviderResponse. The only file in the repository, outside the docs eval, that may
 * import the SDK (eslint.config.js).
 *
 * The SDK never touches the network or the key itself. Its fetch is a shim over the gateway's
 * own egress guard (providerEgress), which pins the checked address, refuses redirects, and puts
 * the key in the x-api-key header from the secret broker; the SDK only ever holds a placeholder.
 * Everything the SDK would read from the environment is given explicitly instead (base URL,
 * key, token, log level, tracing), and only the headers the API needs are forwarded, so a stray
 * ANTHROPIC_* variable changes nothing. No retries (the gateway reserved one call's cost), no
 * fallback model, no prompt caching.
 */
import Anthropic from "@anthropic-ai/sdk";
import { ProviderError, type ModelTransport, type ProviderBlock, type ProviderResponse } from "./gateway";

export const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
const MESSAGES_URL = `${ANTHROPIC_ORIGIN}/v1/messages`;
/** The id of the provider key in the gateway's secret broker. */
export const ANTHROPIC_SECRET = "anthropic";
/** The longest a call may take: a tier-4 answer can take minutes. */
export const ANTHROPIC_TIMEOUT_MS = 600_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
/** Effort per tier: tier 3 is cheap and quick, tier 4 is the model's default. */
const EFFORT = { 3: "low", 4: "medium" } as const;
/** The request headers the API needs; anything else the SDK adds is dropped. */
const FORWARDED = new Set(["content-type", "accept", "anthropic-version"]);

/** A header whose value the guard fills from the secret broker (the egress guard's secretHeader). */
export interface ProviderSecretHeader {
  readonly secret: string;
  readonly format: string;
}
/** What the adapter needs from the provider guard: its fetch, bound to the gateway's caller. */
export type ProviderFetch = (request: {
  url: string;
  method: "POST";
  headers: Record<string, string | ProviderSecretHeader>;
  body: string;
  timeoutMs: number;
  maxBytes: number;
  redirects: 0;
  signal?: AbortSignal;
}) => Promise<{ status: number; headers: Readonly<Record<string, string>>; body: Uint8Array }>;

export interface AnthropicTransportOptions {
  /** providerEgress(...).fetchFor(gatewayCaller), never the app's guard. */
  fetch: ProviderFetch;
  /** secretHeader("anthropic") from @enidjs/server. */
  keyHeader: ProviderSecretHeader;
}

export function anthropicTransport(options: AnthropicTransportOptions): ModelTransport {
  const client = new Anthropic({
    apiKey: "placeholder-the-guard-sets-the-key",
    authToken: null,
    baseURL: ANTHROPIC_ORIGIN,
    maxRetries: 0,
    timeout: ANTHROPIC_TIMEOUT_MS,
    logLevel: "off",
    openTelemetry: false,
    defaultHeaders: {},
    fetch: shim(options),
  });
  return {
    async send(request) {
      let message: Anthropic.Message;
      try {
        message = await client.messages.create({
          model: request.model,
          max_tokens: request.maxTokens,
          system: request.system,
          messages: request.messages.map((m) => ({ role: m.role, content: m.content.flatMap(block) })),
          ...(request.tools.length
            ? {
                tools: request.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
                })),
                tool_choice: { type: "auto" as const },
              }
            : {}),
          output_config: { effort: EFFORT[request.tier] },
        });
      } catch (e) {
        throw providerError(e);
      }
      return response(message);
    },
  };
}

function block(b: ProviderBlock): Anthropic.ContentBlockParam[] {
  if (b.type === "text") return [{ type: "text", text: b.text }];
  if (b.type === "tool_result") return [{ type: "tool_result", tool_use_id: b.callId, content: b.text }];
  // An assistant turn goes back exactly as the model wrote it (thinking blocks included), so the
  // transcript stays append-only.
  if (!Array.isArray(b.blocks))
    throw new ProviderError("An assistant turn's raw blocks are not a list; pass back the raw value of a ModelResult.", undefined, "no");
  return b.blocks as Anthropic.ContentBlockParam[];
}

function response(m: Anthropic.Message): ProviderResponse {
  const usage = {
    inputTokens: m.usage.input_tokens + (m.usage.cache_creation_input_tokens ?? 0) + (m.usage.cache_read_input_tokens ?? 0),
    outputTokens: m.usage.output_tokens,
  };
  const stop = STOPS[m.stop_reason ?? ""];
  if (!stop) throw new ProviderError(`The model stopped for a reason the gateway does not handle (${String(m.stop_reason)}).`, usage);
  const text = m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
  const toolUses = m.content.flatMap((c) => (c.type === "tool_use" ? [{ id: c.id, name: c.name, input: c.input }] : []));
  return { text, toolUses, stop, usage, raw: m.content };
}

const STOPS: Record<string, ProviderResponse["stop"]> = {
  end_turn: "end",
  stop_sequence: "end",
  tool_use: "tool_use",
  max_tokens: "max_tokens",
  model_context_window_exceeded: "max_tokens",
  refusal: "refusal",
};

/**
 * Egress refusals that happen before a byte is sent (or on a redirect answer), so the provider
 * cannot have billed the call. "network" is not one: a connection can break after the request went.
 */
const NOT_SENT = new Set([
  "denied",
  "invalid_request",
  "destination_not_allowed",
  "address_blocked",
  "dns_failed",
  "circuit_open",
  "too_many_redirects",
  "secret",
  "budget_stopped",
]);

function providerError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  if (e instanceof Anthropic.APIConnectionTimeoutError)
    return new ProviderError(`The model provider did not answer in time: ${e.message.slice(0, 300)}`, undefined, "maybe");
  if (e instanceof Anthropic.APIConnectionError) {
    const cause = e.cause;
    if (cause instanceof ProviderError) return cause; // the shim's own refusal: nothing was sent
    const code = cause && typeof cause === "object" && "code" in cause ? String((cause as { code: unknown }).code) : "";
    const message = cause instanceof Error ? cause.message : e.message;
    return new ProviderError(
      `The model provider could not be reached: ${message.slice(0, 300)}`,
      undefined,
      NOT_SENT.has(code) ? "no" : "maybe",
    );
  }
  // An error status: the API refused the request (429, 5xx, 529, 4xx), and does not bill it.
  if (e instanceof Anthropic.APIError && typeof e.status === "number")
    return new ProviderError(`The model provider answered ${String(e.status)}: ${e.message.slice(0, 300)}`, undefined, "no");
  // Anything else (an answer that could not be read, say) came after the request was sent.
  return new ProviderError(`The model call failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`, undefined, "maybe");
}

/** The SDK's fetch: one fixed endpoint, through the provider guard, with the key from the broker. */
function shim(options: AnthropicTransportOptions): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== MESSAGES_URL || init?.method !== "POST")
      throw new ProviderError(
        `The gateway sends only POST ${MESSAGES_URL}; the SDK asked for ${String(init?.method)} ${url.slice(0, 200)}.`,
        undefined,
        "no",
      );
    if (typeof init.body !== "string") throw new ProviderError("The SDK's request body is not JSON text.", undefined, "no");
    const headers: Record<string, string | ProviderSecretHeader> = {};
    new Headers(init.headers).forEach((value, name) => {
      if (FORWARDED.has(name)) headers[name] = value;
    });
    headers["x-api-key"] = options.keyHeader;
    const res = await options.fetch({
      url: MESSAGES_URL,
      method: "POST",
      headers,
      body: init.body,
      timeoutMs: ANTHROPIC_TIMEOUT_MS,
      maxBytes: MAX_RESPONSE_BYTES,
      redirects: 0,
      ...(init.signal ? { signal: init.signal } : {}),
    });
    const body = res.status === 204 || res.status === 304 ? null : res.body;
    return new Response(body as ConstructorParameters<typeof Response>[0], { status: res.status, headers: res.headers });
  };
}
