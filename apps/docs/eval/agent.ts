/**
 * The coding agent for the docs eval (BUILD_PLAN M2-8; A2.2), on the Messages API with the SDK's
 * tool runner. It gets the five sandboxed tools from harness.ts and nothing else: no shell, no web.
 *
 * This is test tooling run by developers and CI, not part of an Enid app, so it calls the model
 * directly (the app-side rule that every model call goes through ModelGateway does not apply).
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import type { Tools } from "./harness";

export const SYSTEM =
  "You are a software developer working in a project you have not seen before. Act with the tools; nobody will answer questions, so decide for yourself. Read the documentation before you act, and check your work before you finish.";

/** $ per million tokens: input, output, cache read, cache write (5-minute). */
const PRICES: Record<string, [number, number, number, number]> = {
  "claude-opus-5-5": [4, 20, 0.2, 5],
  "claude-sonnet-5-5": [2, 10, 0.1, 2.5],
};

export interface AgentResult {
  final: string;
  turns: number;
  stopReason: string | null;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costUsd: number | null;
}

export async function runClaude(
  task: string,
  t: Tools,
  opts: { model: string; maxIterations: number; log: (line: string) => void },
): Promise<AgentResult> {
  const client = new Anthropic();
  const str = { type: "string" } as const;
  const agentTools = [
    betaTool({
      name: "list_files",
      description: "List a directory in the app (relative to the app root). The bundled Enid docs are in node_modules/@enidjs/next/docs/.",
      inputSchema: { type: "object", properties: { path: str }, required: ["path"], additionalProperties: false },
      strict: true,
      run: ({ path }) => t.listFiles(path),
    }),
    betaTool({
      name: "read_file",
      description: "Read a file in the app, or a doc in node_modules/@enidjs/next/docs/.",
      inputSchema: { type: "object", properties: { path: str }, required: ["path"], additionalProperties: false },
      strict: true,
      run: ({ path }) => t.readFile(path),
    }),
    betaTool({
      name: "write_file",
      description: "Create or replace a file in the app with the given content.",
      inputSchema: { type: "object", properties: { path: str, content: str }, required: ["path", "content"], additionalProperties: false },
      strict: true,
      run: ({ path, content }) => t.writeFile(path, content),
    }),
    betaTool({
      name: "run_enid",
      description:
        'Run the enid CLI in the app directory with these arguments, e.g. ["history"]. ENID_URL and ENID_TOKEN are already set. Returns its exit code and output.',
      inputSchema: { type: "object", properties: { args: { type: "array", items: str } }, required: ["args"], additionalProperties: false },
      strict: true,
      run: ({ args }) => t.runEnid(args),
    }),
    betaTool({
      name: "http_get",
      description: "Fetch a path from the running site, e.g. /about. Returns the status and the HTML.",
      inputSchema: { type: "object", properties: { path: str }, required: ["path"], additionalProperties: false },
      strict: true,
      run: ({ path }) => t.httpGet(path),
    }),
  ];

  const runner = client.beta.messages.toolRunner({
    model: opts.model,
    max_tokens: 16000,
    system: SYSTEM,
    messages: [{ role: "user", content: task }],
    tools: agentTools,
    max_iterations: opts.maxIterations,
    thread: false,
    output_config: { effort: "high" },
    cache_control: { type: "ephemeral" },
    // On a policy decline, the API retries the same request on a fallback model.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  });

  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let turns = 0;
  let last: Anthropic.Beta.BetaMessage | null = null;
  for await (const message of runner) {
    turns++;
    last = message;
    usage.input += message.usage.input_tokens;
    usage.output += message.usage.output_tokens;
    usage.cacheRead += message.usage.cache_read_input_tokens ?? 0;
    usage.cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
    for (const block of message.content) {
      if (block.type === "text" && block.text.trim()) opts.log(`  agent: ${block.text.trim().slice(0, 300)}`);
      if (block.type === "tool_use") opts.log(`  tool: ${block.name} ${JSON.stringify(block.input).slice(0, 160)}`);
    }
  }
  const price = PRICES[opts.model];
  const costUsd = price
    ? (usage.input * price[0] + usage.output * price[1] + usage.cacheRead * price[2] + usage.cacheWrite * price[3]) / 1_000_000
    : null;
  const final = (last?.content ?? [])
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  return { final, turns, stopReason: last?.stop_reason ?? null, usage, costUsd };
}
