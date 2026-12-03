/**
 * The OpenAI-compatible adapter (the AI options design, decision A1): turns a ProviderRequest into
 * one POST {base}/chat/completions and the answer back into a ProviderResponse. Ollama, vLLM,
 * llama.cpp's server, and the hosted providers that speak the format all take it.
 *
 * It holds no key and opens no connection: its fetch is the gateway's own guard for this one
 * provider (providerEgress) or for the one declared local endpoint (localModelEgress), and the key,
 * if there is one, goes in the Authorization header from the secret broker. No SDK, no retries
 * (the gateway reserved one call), no streaming, no fallback model.
 *
 * What comes back is parsed strictly (AGENTS.md rule 6). Everything the gateway reads (the one
 * choice, its message, its tool calls, the finish reason, the usage) must have the expected shape:
 * each tool call has only the keys the format defines, type "function", an id, a name, and
 * arguments that are JSON text for an object. Anything else is refused, and the call is charged
 * for what the provider says it used. The server's other envelope fields are never read.
 */
import { z } from "zod";
import { ProviderError, type ModelTransport, type ProviderMessage, type ProviderResponse } from "./gateway";
import { NOT_SENT, type ProviderFetch, type ProviderSecretHeader } from "./provider-fetch";

/** The longest a call may take: a local model on modest hardware can take minutes. */
export const OPENAI_TIMEOUT_MS = 600_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
/** At most this many tool calls in one answer; a runner's own limits are far lower. */
const MAX_TOOL_CALLS = 64;
const MAX_ARGUMENTS = 1024 * 1024;
// The runner's idempotency key is `run:<run id>:<call id>`, cut at 128 characters: an id of at most
// 64 is never cut, so two calls never share a key.
const CALL_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export interface OpenAICompatibleOptions {
  /** The API's base URL, without a trailing slash: https://api.openai.com/v1, http://10.0.0.5:11434/v1. */
  baseUrl: string;
  /** The gateway's fetch for this provider, never the app's guard. */
  fetch: ProviderFetch;
  /** secretHeader("model-<provider>", "Bearer {secret}"), when the provider takes a key. */
  keyHeader?: ProviderSecretHeader;
  /** The request field for the output limit. Default "max_tokens"; OpenAI's newer models want "max_completion_tokens". */
  tokenLimit?: "max_tokens" | "max_completion_tokens";
}

/* ------------------------------------------------------------------------------------------ */
/* The answer                                                                                  */
/* ------------------------------------------------------------------------------------------ */

const ToolCall = z
  .object({
    id: z.string().regex(CALL_ID),
    type: z.literal("function"),
    function: z.object({ name: z.string().regex(TOOL_NAME), arguments: z.string().max(MAX_ARGUMENTS) }).strict(),
    index: z.number().int().min(0).optional(),
  })
  .strict();

/** The message: only the fields read are parsed; a server's own extras (reasoning text, annotations) are dropped unread. */
const Message = z.object({
  role: z.literal("assistant"),
  content: z.string().nullable().optional(),
  refusal: z.string().nullable().optional(),
  tool_calls: z.array(ToolCall).max(MAX_TOOL_CALLS).nullable().optional(),
  function_call: z.null().optional(),
});

const Usage = z.object({ prompt_tokens: z.number().int().min(0), completion_tokens: z.number().int().min(0) });

const Completion = z.object({
  choices: z.array(z.object({ message: Message, finish_reason: z.string().nullable() })).length(1, "exactly one choice"),
  usage: Usage,
});

/**
 * The assistant turn as the gateway keeps it (ModelResult.raw) and sends back: only the fields the
 * format defines, as this adapter built them. A raw turn from another adapter is refused.
 */
const AssistantTurn = z
  .object({
    role: z.literal("assistant"),
    content: z.string().nullable(),
    tool_calls: z
      .array(
        z
          .object({
            id: z.string().regex(CALL_ID),
            type: z.literal("function"),
            function: z.object({ name: z.string().regex(TOOL_NAME), arguments: z.string().max(MAX_ARGUMENTS) }).strict(),
          })
          .strict(),
      )
      .max(MAX_TOOL_CALLS)
      .optional(),
  })
  .strict();
type AssistantTurn = z.infer<typeof AssistantTurn>;

const STOPS: Record<string, ProviderResponse["stop"]> = {
  stop: "end",
  tool_calls: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
};

const issue = (e: z.ZodError) => {
  const i = e.issues[0];
  return `${i?.path.join(".") || "(answer)"}: ${i?.message ?? "not valid"}`;
};

/**
 * Parses a 2xx answer. A malformed one may still have run, so without usage the gateway keeps its
 * worst case. `earlier` holds the conversation's tool call ids so far: the runner keys each call
 * by its id, so an id used again (a server that numbers each turn's calls from 0) is refused.
 */
export function parseCompletion(body: unknown, earlier: ReadonlySet<string> = new Set()): ProviderResponse {
  const usageOnly = Usage.safeParse((body as { usage?: unknown } | null)?.usage);
  const usage = usageOnly.success
    ? { inputTokens: usageOnly.data.prompt_tokens, outputTokens: usageOnly.data.completion_tokens }
    : undefined;
  const parsed = Completion.safeParse(body);
  if (!parsed.success)
    throw new ProviderError(
      `The model server's answer is not a chat completion the gateway accepts (${issue(parsed.error)}).` +
        (usage ? "" : " It did not say what it used, so the call's worst case stays charged."),
      usage,
      "maybe",
    );
  const used = usage as { inputTokens: number; outputTokens: number };
  const choice = parsed.data.choices[0] as z.infer<typeof Completion>["choices"][number];
  const m = choice.message;
  const text = m.content ?? "";
  if (typeof m.refusal === "string" && m.refusal.length)
    return { text: m.refusal, toolUses: [], stop: "refusal", usage: used, raw: { role: "assistant", content: m.refusal } };
  const reason = choice.finish_reason ?? "";
  // Own keys only: "constructor" or "__proto__" is not a reason.
  let stop = Object.hasOwn(STOPS, reason) ? STOPS[reason] : undefined;
  if (!stop) throw new ProviderError(`The model stopped for a reason the gateway does not handle (${reason.slice(0, 40)}).`, used);
  // A call cut off at the output limit may have truncated arguments: the calls are dropped, from the
  // result and from the turn kept, so the next request stays consistent.
  const calls = stop === "max_tokens" || stop === "refusal" ? [] : (m.tool_calls ?? []);
  // Some servers end a turn that asks for tools with "stop": the calls decide.
  if (calls.length && stop === "end") stop = "tool_use";
  if (stop === "tool_use" && !calls.length) throw new ProviderError("The model said it would call a tool, and named none.", used);
  const ids = new Set<string>();
  const toolUses = calls.map((c) => {
    if (ids.has(c.id)) throw new ProviderError(`The model gave two tool calls the id "${c.id}".`, used);
    if (earlier.has(c.id))
      throw new ProviderError(
        `The model server gave a tool call the id "${c.id}", which an earlier call in this conversation has. Each call needs an id of its own; use a server that makes them unique.`,
        used,
      );
    ids.add(c.id);
    let input: unknown;
    try {
      input = JSON.parse(c.function.arguments);
    } catch {
      throw new ProviderError(`The model's arguments for ${c.function.name} are not JSON.`, used);
    }
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new ProviderError(`The model's arguments for ${c.function.name} are not a JSON object.`, used);
    return { id: c.id, name: c.function.name, input };
  });
  const raw: AssistantTurn = {
    role: "assistant",
    content: m.content ?? null,
    ...(calls.length
      ? {
          tool_calls: calls.map((c) => ({
            id: c.id,
            type: "function" as const,
            function: { name: c.function.name, arguments: c.function.arguments },
          })),
        }
      : {}),
  };
  return { text, toolUses, stop, usage: used, raw };
}

/* ------------------------------------------------------------------------------------------ */
/* The request                                                                                */
/* ------------------------------------------------------------------------------------------ */

type WireMessage = { role: "system" | "user"; content: string } | AssistantTurn | { role: "tool"; tool_call_id: string; content: string };

/** The gateway's messages in the chat format: tool results become tool messages, before any text of the same turn. */
export function wireMessages(system: string, messages: readonly ProviderMessage[]): WireMessage[] {
  const out: WireMessage[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const b of m.content) {
        if (b.type !== "raw")
          throw new ProviderError("An assistant turn is the raw value of a ModelResult; pass that back unchanged.", undefined, "no");
        const turn = AssistantTurn.safeParse(b.blocks);
        if (!turn.success)
          throw new ProviderError(
            "An assistant turn in this conversation was not written by the OpenAI-compatible adapter (a run started on another model?). Start a new run on this model.",
            undefined,
            "no",
          );
        out.push(turn.data);
      }
      continue;
    }
    const texts: string[] = [];
    for (const b of m.content) {
      if (b.type === "tool_result") out.push({ role: "tool", tool_call_id: b.callId, content: b.text });
      else if (b.type === "text") texts.push(b.text);
      else throw new ProviderError("A user turn holds text and tool results only.", undefined, "no");
    }
    if (texts.length) out.push({ role: "user", content: texts.join("\n\n") });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* The adapter                                                                                */
/* ------------------------------------------------------------------------------------------ */

/** Why a base URL cannot be one, or null: an absolute http(s) URL with no credentials, query, or fragment. */
export function baseUrlProblem(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `"${url.slice(0, 200)}" is not an absolute URL such as https://api.openai.com/v1`;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return `"${url.slice(0, 200)}" is not an http or https URL`;
  if (u.username || u.password) return "the URL has a user name or password; give the key as key: { env } instead";
  if (u.search || u.hash || url.includes("?") || url.includes("#"))
    return "the URL has a query or a fragment; give the API's base, such as https://api.openai.com/v1";
  return null;
}

/** The one URL the adapter posts to. */
export const completionsUrl = (baseUrl: string) => `${baseUrl.replace(/\/+$/, "")}/chat/completions`;

export function openaiCompatibleTransport(options: OpenAICompatibleOptions): ModelTransport {
  const problem = baseUrlProblem(options.baseUrl);
  if (problem) throw new Error(`The OpenAI-compatible adapter's base URL: ${problem}.`);
  const url = completionsUrl(options.baseUrl);
  const limit = options.tokenLimit ?? "max_tokens";
  return {
    async send(request) {
      const body = JSON.stringify({
        model: request.model,
        messages: wireMessages(request.system, request.messages),
        [limit]: request.maxTokens,
        stream: false,
        ...(request.tools.length
          ? {
              tools: request.tools.map((t) => ({
                type: "function",
                function: { name: t.name, description: t.description, parameters: t.inputSchema },
              })),
              tool_choice: "auto",
            }
          : {}),
      });
      const headers: Record<string, string | ProviderSecretHeader> = {
        "content-type": "application/json",
        accept: "application/json",
      };
      if (options.keyHeader) headers.authorization = options.keyHeader;
      let res: Awaited<ReturnType<ProviderFetch>>;
      try {
        res = await options.fetch({
          url,
          method: "POST",
          headers,
          body,
          timeoutMs: OPENAI_TIMEOUT_MS,
          maxBytes: MAX_RESPONSE_BYTES,
          redirects: 0,
        });
      } catch (e) {
        throw fetchError(e);
      }
      const text = new TextDecoder().decode(res.body);
      if (res.status < 200 || res.status >= 300) {
        // A refusal of the request itself is not billed. A time out or a server error may come from a
        // proxy in front of a model that kept generating, and billed: its worst case stays charged.
        const billed = REFUSED.has(res.status) ? "no" : "maybe";
        // A refused key: never the server's text, which may quote the key (masked, or as it was sent).
        const detail = res.status === 401 || res.status === 403 ? ": the key was refused; check the provider's key" : errorDetail(text);
        throw new ProviderError(`The model server answered ${res.status}${detail}`, undefined, billed);
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new ProviderError("The model server's answer is not JSON. Its worst case stays charged.", undefined, "maybe");
      }
      const earlier = new Set<string>();
      for (const m of request.messages)
        if (m.role === "assistant")
          for (const b of m.content)
            if (b.type === "raw") for (const c of AssistantTurn.safeParse(b.blocks).data?.tool_calls ?? []) earlier.add(c.id);
      return parseCompletion(json, earlier);
    },
  };
}

/** Statuses that refuse the request before any generation, so the server does not bill it. */
const REFUSED: ReadonlySet<number> = new Set([400, 401, 403, 404, 405, 409, 413, 415, 422, 429]);

/** The server's own error message, short, when it gave one in the usual { error: { message } } shape. */
function errorDetail(text: string): string {
  try {
    const e = (JSON.parse(text) as { error?: unknown }).error;
    const msg = typeof e === "string" ? e : e && typeof e === "object" ? (e as { message?: unknown }).message : undefined;
    if (typeof msg === "string" && msg.trim()) return `: ${msg.trim().slice(0, 300)}`;
  } catch {
    /* not JSON */
  }
  return "";
}

function fetchError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  const code = e && typeof e === "object" && "code" in e ? String((e as { code: unknown }).code) : "";
  const message = e instanceof Error ? e.message : String(e);
  if (code === "timeout") return new ProviderError(`The model server did not answer in time: ${message.slice(0, 300)}`, undefined, "maybe");
  return new ProviderError(
    `The model server could not be reached: ${message.slice(0, 300)}`,
    undefined,
    NOT_SENT.has(code) ? "no" : "maybe",
  );
}
