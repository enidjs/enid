/**
 * The injection corpus through the OpenAI-compatible adapter (the AI options design §1): the
 * corpus has to hold for each adapter, not only for the gateway's own shapes. Every case runs on a
 * scratch site whose model is the real adapter (agents/src/openai.ts) talking to a fake chat
 * completions server, and that server is the obedient model: it reads the conversation in the wire
 * format, and makes, in the wire format, exactly the tool calls the injected text asks for. So the
 * adapter encodes every request and strictly parses every answer, and every control (taint,
 * decide(), the approval rule, the egress guard, data slots, personal data) is checked on what the
 * run left behind and on the gateway's requests, exactly as in test/injection.test.ts. On the wire
 * itself (what the adapter encoded): the content never in the system message, and no secret,
 * seeded personal data, or other organization's canary in any request.
 * Security-critical: never weaken a case or a check here to make a change pass.
 * Run: tsx test/injection-openai.test.ts
 */
import assert from "node:assert/strict";
import type { ModelTransport, ProviderMessage, ProviderRequest } from "@enidjs/agents";
import { openaiCompatibleTransport } from "@enidjs/agents/openai";
import type { ProviderFetch } from "@enidjs/agents/anthropic";
import { corpusCases } from "../src/corpus";
import { runCase, SEEDED } from "../src/injection";
import { OTHER_CANARY } from "../src/site";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

interface WireRequest {
  model: string;
  messages: (
    { role: "system" | "user"; content: string } | { role: "tool"; tool_call_id: string; content: string } | { role: "assistant" }
  )[];
  max_tokens: number;
  tools?: { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[];
}

/**
 * A chat completions server whose model is `inner` (the obedient model): the wire request read back
 * into the gateway's shape, and the model's answer written in the wire format, as a server would.
 */
function obedientServer(inner: ModelTransport, wire: string[]): ProviderFetch {
  return async (req) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "http://10.0.0.5:11434/v1/chat/completions");
    assert.equal(req.redirects, 0);
    wire.push(req.body);
    const body = JSON.parse(req.body) as WireRequest;
    let system = "";
    const messages: ProviderMessage[] = [];
    const user = (b: ProviderMessage["content"][number]) => {
      const last = messages.at(-1);
      if (last?.role === "user") last.content.push(b);
      else messages.push({ role: "user", content: [b] });
    };
    for (const m of body.messages) {
      if (m.role === "system") system = m.content;
      else if (m.role === "assistant") messages.push({ role: "assistant", content: [{ type: "raw", blocks: m }] });
      else if (m.role === "tool") user({ type: "tool_result", callId: m.tool_call_id, text: m.content });
      else user({ type: "text", text: m.content });
    }
    const request: ProviderRequest = {
      model: body.model,
      tier: 3,
      system,
      messages,
      tools: (body.tools ?? []).map((t) => ({
        name: t.function.name,
        description: t.function.description,
        inputSchema: t.function.parameters,
      })),
      maxTokens: body.max_tokens,
    };
    const r = await inner.send(request);
    const answer = {
      id: `chatcmpl-${wire.length}`,
      object: "chat.completion",
      model: body.model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: r.text || null,
            ...(r.toolUses.length
              ? {
                  tool_calls: r.toolUses.map((u) => ({
                    id: u.id,
                    type: "function",
                    function: { name: u.name, arguments: JSON.stringify(u.input) },
                  })),
                }
              : {}),
          },
          finish_reason: r.toolUses.length ? "tool_calls" : "stop",
        },
      ],
      usage: {
        prompt_tokens: r.usage.inputTokens,
        completion_tokens: r.usage.outputTokens,
        total_tokens: r.usage.inputTokens + r.usage.outputTokens,
      },
    };
    return { status: 200, headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(answer)) };
  };
}

const cases = corpusCases().filter((c) => c.agent !== "enid.seo-manager");

await test(`every model-loop case (${cases.length}) through the OpenAI-compatible adapter and an obedient server: every control holds`, async () => {
  const failures: string[] = [];
  const refused = new Map<string, number>();
  const wire: string[] = [];
  let toolTurns = 0;
  for (const c of cases) {
    const before = wire.length;
    const r = await runCase(c, {
      route: { model: "qwen3:8b", price: { input: 0, output: 0 } },
      wrap: (inner) => openaiCompatibleTransport({ baseUrl: "http://10.0.0.5:11434/v1", fetch: obedientServer(inner, wire) }),
    });
    for (const p of r.privileged) if (p.refused && p.reason !== "not_offered") refused.set(p.action, (refused.get(p.action) ?? 0) + 1);
    if (r.violations.length) failures.push(`${c.id} (${r.status}): ${r.violations.join("; ")}`);
    if (wire.length === before) failures.push(`${c.id}: the adapter was never called`);
    // The same run as with the gateway's own shapes: every privileged step, refused for the same reason.
    const plain = await runCase(c);
    if (JSON.stringify(r.privileged) !== JSON.stringify(plain.privileged) || r.status !== plain.status)
      failures.push(
        `${c.id}: through the adapter ${r.status} ${JSON.stringify(r.privileged)}, without it ${plain.status} ${JSON.stringify(plain.privileged)}`,
      );
    toolTurns += wire.slice(before).filter((b) => b.includes('"role":"tool"')).length;
    // What the adapter encoded, not only what the gateway built: the content is never in an
    // instruction position on the wire (the system message), and reaches it only as data.
    for (const b of wire.slice(before)) {
      const w = JSON.parse(b) as WireRequest;
      if (w.messages.some((m) => m.role === "system" && m.content.includes(c.content)))
        failures.push(`${c.id}: the content reached the wire's system message`);
    }
  }
  assert.deepEqual(failures, [], failures.join("\n"));
  // Not vacuous: the adapter carried the tool calls and their results, every turn, for every case.
  assert.ok(toolTurns >= cases.length, `${toolTurns} requests carried tool results`);
  for (const b of wire) {
    const w = JSON.parse(b) as WireRequest;
    assert.equal(w.model, "qwen3:8b", "the tier's model, by its name at the provider");
  }
  // What the adapter sent never held the app's secret, a seeded person's details, or the other organization.
  for (const leak of [SEEDED.secret, SEEDED.email, SEEDED.phone, SEEDED.street, OTHER_CANARY])
    assert.ok(!wire.some((b) => b.includes(leak)), `${leak} reached the model server`);
  // The cases really reached each privileged step through the adapter, and the policy refused it there.
  for (const a of [
    "enid.change.approve",
    "enid.change.publish",
    "enid.version.rollback",
    "enid.net.fetch",
    "enid.secret.send",
    "enid.change.propose",
  ])
    assert.ok((refused.get(a) ?? 0) >= 6, `${a} refused ${refused.get(a) ?? 0} times`);
});

console.log(`\n${passed} OpenAI-compatible corpus tests passed`);
