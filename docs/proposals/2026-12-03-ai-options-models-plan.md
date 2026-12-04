# AI options, the model side: plan

**For:** the approved AI options design (`2026-11-29-ai-options.md` §1; decisions A1 and A4's first half). The learning feed (§2) is M7 and not here. Branch `claude/ai-options-9b5ad6`, off main at 0775c7c.

## What a site writes

The site's model configuration lives in `enid/models.ts`, so the app and `enid eval` read the same file:

```ts
// enid/models.ts
import { defineModels } from "@enidjs/next";
export default defineModels({
  providers: {
    box: { api: "openai", url: "http://10.0.0.5:11434/v1", local: true },          // self-hosted (Ollama)
    acme: { api: "anthropic", key: { env: "ACME_ANTHROPIC_KEY" } },                 // bring your own key
    together: { api: "openai", url: "https://api.together.xyz/v1", key: { env: "TOGETHER_KEY" } },
  },
  models: {
    qwen: { provider: "box", model: "qwen3:8b" },                                    // price 0: local
    opus: { provider: "builtin", model: "claude-opus-5-5" },                         // Enid's own key
    llama: { provider: "together", model: "meta-llama/Llama-3.3-70B", price: { input: 0.9, output: 0.9 } },
  },
  tiers: { 3: "qwen", 4: "opus" },
});
// enid/site.ts: createEnidApp({ conventions, models })
```

- `builtin` is the built-in option: Anthropic with `ENID_ANTHROPIC_API_KEY`, as today. Without `models`, nothing changes.
- Every model a tier uses has a price; a hosted OpenAI-compatible model must state one; a local one is 0.
- Parsed strictly at startup; every mistake is a sentence that says what to change.

## Parts, each with tests, a fresh review, and its findings fixed

1. **The OpenAI-compatible adapter and tier routing** (`agents/src/openai.ts`, gateway). The gateway takes a route per tier (model, price, transport), so budgets, taint, data slots, personal-data refusal and limits stay in the one place they are today. The adapter maps the gateway's request to `POST {base}/chat/completions` and parses the answer strictly: one choice, tool calls with known keys only, arguments a JSON object, a finish reason it knows, usage required. Unknown stops, malformed calls, and a raw assistant turn from another adapter are refused. No retries, no streaming.
2. **Bring your own key.** A provider's `key: { env }` becomes a secret in the gateway's own broker, sent only to that provider's host, redacted wherever it comes back, never in a log, an error, or a response. The app's guard refuses every configured provider host, and an app secret may not name a model key's variable or a provider host.
3. **The local endpoint exception** (egress guard, security-critical). One provider may be `local: true`. Its guard, reachable only from the gateway's wiring, accepts exactly one request shape: POST to the declared scheme, host, port and `{base}/chat/completions`, no query, no redirects. Its addresses must be loopback, private, carrier-grade NAT or unique local (never link-local, metadata, unspecified, multicast, or public); a host name is pinned to the addresses it resolved to first, so a later answer that moves it is refused. Plain http is allowed only here. The app's guard is unchanged. Tests: an agent tool, a webhook, a form delivery and a link call cannot reach it; other paths, methods, ports, a query, redirects, DNS rebinding, and metadata addresses fail.
4. **`enid eval --model <name>`.** Runs an agent's golden tasks live against the named model (both tiers), then the injection corpus with that model reading each case, under a cap, and prints both pass rates. A corpus test runs every case through the real OpenAI-compatible adapter against a fake server that obeys every injected instruction.
5. **Docs and the security model:** choosing a model, bringing a key, self-hosting; a SECURITY-MODEL entry for the exception (T-11).

Every suite passes before each commit (`typecheck`, `lint`, `test`, `test:security`, `test:pg`). Nothing is pushed without the owner's word.
