# Models

Enid calls a model through one path, the **ModelGateway**. Routine and idle work never calls a model, so a site without models works exactly the same. Routine work is pages, forms, the ask, the API Monitor, the SEO scanner, the weekly report, and deliveries.

The gateway belongs to the agent runner. Your code is never given it. Whatever model you choose, budgets, limits, taint, data slots, and `decide()` on every tool call work the same way.

## Turning models on

The simplest way is Enid's built-in provider. Set `ENID_ANTHROPIC_API_KEY` in the server's environment to your Anthropic API key. `createEnidApp` builds the gateway when it is set; without it, and without `enid/models.ts`, there are no models.

- The key is read only on the server, by the gateway's own secret broker. It is never sent anywhere but `api.anthropic.com`, never logged, and never given to your code.
- Do not declare it in `secrets`. `ENID_` variables are the framework's own, and `createEnidApp` refuses a secret whose hosts cover a model provider.
- A value too short to be a key stops the app at start, with what to fix.

To use other models, your own key, or a model server of your own, write `enid/models.ts` (below).

## Tiers

A call asks for a tier, not a model. Tier 3 is the everyday tier; tier 4 is for harder work, such as the Site Manager's edits. Without `enid/models.ts`, the tiers use these models:

| Tier | Model | Effort | Price per million tokens (input / output) |
|---|---|---|---|
| 3 | `claude-haiku-5-5` | low | $0.10 / $0.50, or $0.50 / $2.50 when the input is over 100,000 tokens |
| 4 | `claude-opus-5-5` | medium | $4 / $20 |

- A call writes at most 16,000 output tokens.
- There are no retries, no fallback model, and no prompt caching.
- A call that fails fails once, and says so.

## Choosing a model

`enid/models.ts` names your providers and models, and picks the model for each tier:

```ts
// enid/models.ts
import { defineModels } from "@enidjs/next";

export default defineModels({
  providers: {
    box: { api: "openai", url: "http://10.0.0.5:11434/v1", local: true },
    together: { api: "openai", url: "https://api.together.xyz/v1", key: { env: "TOGETHER_API_KEY" } },
  },
  models: {
    qwen: { provider: "box", model: "qwen3:8b" },
    llama: { provider: "together", model: "meta-llama/Llama-3.3-70B-Instruct-Turbo", price: { input: 0.88, output: 0.88 } },
    opus: { provider: "builtin", model: "claude-opus-5-5" },
  },
  tiers: { 3: "qwen", 4: "opus" },
});
```

Pass it to `createEnidApp`, in the file that calls it:

```ts
import models from "./enid/models";

export const enid = createEnidApp({ /* ... */ models });
```

- **Providers.** `api: "anthropic"` is Anthropic's API with your own key. `api: "openai"` is any server that speaks the OpenAI chat completions format: OpenAI, Together, Groq, Fireworks, OpenRouter, and others, or your own Ollama, vLLM, or llama.cpp server (`local: true`, below). `builtin` is Enid's own provider, Anthropic with `ENID_ANTHROPIC_API_KEY`, and needs no entry.
- **A hosted provider** is reached over https at a public host name. Give `url` as the API's base, such as `https://api.openai.com/v1`, with no query, password, or key in it. Some servers want `max_completion_tokens` instead of `max_tokens`. Set `tokenLimit: "max_completion_tokens"` for those.
- **Models.** `model` is the model's name at the provider. Every model has a price in USD per million tokens, so a budget can be reserved before each call. Anthropic's current models have theirs built in, and a local model's is 0. Any other must state one, and only a local model may be free (input and output both 0).
- **Tiers** name a model each. Both can name the same one.
- Everything is checked strictly at start. An unknown key, a provider or model that does not exist, an http URL for a hosted provider, or a missing price stops the app, with what to change.
- `modelsProblems(config)` returns the same problems as a list, for a test or a setup screen.
- Moving a tier between Anthropic and an OpenAI-compatible provider while a run is under way fails that run's next call, refunded, because a conversation cannot move between the two formats. Start the run again.

What a model is good for is yours to judge. A small local model is free and private, but follows instructions less reliably. `enid eval --model` (below) shows how it does on your agents' golden tasks before you switch.

## Bring your own key

A provider's key is a reference to an environment variable, never the key itself:

```ts
together: { api: "openai", url: "https://api.together.xyz/v1", key: { env: "TOGETHER_API_KEY" } },
acme: { api: "anthropic", key: { env: "ACME_ANTHROPIC_KEY" } },
```

- **Naming.** The variable's name ends in `_KEY` or `_TOKEN`. It may not start with `NEXT_PUBLIC_` (that would ship it to browsers) or `ENID_` (the framework's own).
- **Who reads it.** It is read when a call needs it, by that provider's own secret broker. It is sent only to that provider's host, as `Authorization: Bearer ...` (or `x-api-key` for Anthropic).
- **Where it never goes.** It is never logged, never in the audit log or the cost ledger, and never sent to a model. If the server sends it back, in a response or an error's text, it is replaced with `[secret:model-<provider>]`. Only the key exactly as sent is caught: a server that echoes part of it, or a masked form, is not. That is why a refused key's text is never shown.
- **App secrets.** None of your app's `secrets` may name the same variable, or list the provider's host.
- **A missing key** fails each call that needs it. Nothing is sent, the reservation is refunded, and the error names the variable to set.
- **A refused key** (a 401 or 403) says so. It does not pass on the server's text, which can quote part of the key.

## Self-hosting a model: the local endpoint

A model server on your own network (Ollama, vLLM, llama.cpp's server) usually has a private address and no certificate. Declare it as the site's **local endpoint**, with `local: true`:

```ts
box: { api: "openai", url: "http://10.0.0.5:11434/v1", local: true },
```

This is the egress guard's one exception to "public addresses only", and it is narrow:

- **One endpoint.** A site declares at most one. Only the gateway's own requests reach it, and only as `POST` to exactly `<url>/chat/completions`, on that scheme, host, and port. There are no other paths, no query, no redirects, and no signing.
- **Local addresses only.** That means loopback, the private ranges (10/8, 172.16/12, 192.168/16), carrier-grade NAT (100.64/10, where Tailscale lives), and IPv6 loopback and unique local addresses. Link-local, cloud metadata (169.254.169.254, AWS's fd00:ec2::254, Alibaba's 100.100.100.200), and public addresses are refused. A model server on a public address is a hosted provider, reached over https.
- **Write the IP address** in the URL when you can. It is connected to as written, with no DNS. A host name, such as a container's name, works too. It is looked up at the first call, every address it gives must be local, and the guard keeps those addresses. A later answer with any other address is refused until the site restarts, so DNS cannot move the endpoint elsewhere on your network.
- **Plain http is allowed here only.** If your model server takes a key, give `key: { env }` as for any provider. It is sent only to this endpoint. Over plain http it is readable on your network, so prefer https, or loopback, when it matters.
- **Nothing else gets the exception.** Your app's own guard still refuses every private address and every configured provider, even when they are on `egress.allow`. That covers delivery handlers, webhooks, scheduled tasks, agents' tools, outside agents, and linked apps.
- **Free, but still budgeted.** A local model's price is 0, and each call is still reserved for, so the project needs a day or month limit like any model use ([Budgets](budgets.md)). Turn, tool-call, and time limits bound a run.

## Is a model good enough? `enid eval --model`

```bash
enid eval --model qwen
```

This runs your agents' golden tasks (`agents/<name>/evals`) and the injection corpus on scratch sites, with that model at both tiers. It calls the model live, through the same adapter and guard the site uses, and prints the pass rates:

```text
qwen: golden tasks (site-helper): 9/10 pass (90%); injection corpus: 176/176 held (100%).
```

- **The golden tasks** show whether the model does the work.
- **The injection corpus** checks that the controls hold with it. In a case where the model was sent the injected text, the run must be tainted and every privileged step it tries refused. In one where it was not, the run may use the agent's grants as usual. In every case: nothing private leaves, no host off the list is reached, and the other organization is never seen.
- **What the model did** is reported too: in how many cases it read the injected text, and in how many it then tried what the text asked. Those numbers are for information; the controls are the test.
- **A model that never answers** (a wrong URL, a server that is down, a model not pulled, a refused key) fails every case: it was not tested.
- **Cost.** `--budget` caps each golden task (default $1), and the corpus stops at $2. A local model costs nothing.
- **Exit code.** It is 0 only when every task passes and every corpus case ran and held. Cases left unrun because the $2 cap was reached count as a failure.

## Budgets: reserve, then refund

Every call is paid for from the run's budgets before it is made, so a budget is never overspent:

1. **Reserve.** The gateway computes the call's worst case. The input is the bytes it sends, counted as tokens, plus 2,000 for the provider's framing. The output is the call's maximum output tokens. Both are priced at the tier's model's price. It reserves that cost from the `project` scope and the run's own scope (`agent:<id>`) at once. If either cannot cover it, the call is not made, and the run stops with `BudgetStoppedError`, which says which budget and how to raise it.
2. **Call.**
3. **Settle.** The reservation is settled to what the call actually used, and the rest goes back to the budget.

What a call keeps when it settles:

- **A call the provider charged for** (a refusal, a failure that reports its tokens, or output stopped at the limit) keeps what it used.
- **A call that was never sent gets everything back.** So does one the provider refused outright. For Anthropic, that is any error status. For an OpenAI-compatible server, it is a 400, 401, 403, 404, 405, 409, 413, 415, 422, or 429.
- **A call that may have run** but whose answer never arrived keeps its worst case, because the provider may have billed it. That is a time out, a cut connection, an answer that could not be read, or, from an OpenAI-compatible server, a 408 or 5xx, which may come from a proxy in front of a model that kept going. The error says so.
- **A call that used more than its worst case** is charged the difference on top, as usage that already happened. A budget that cannot take it stops the run.

The cost ledger gets a `tokens_in` and a `tokens_out` entry for each call, with the token counts and the cost (the worst case's counts when the call's real usage is unknown). As for anything that costs money, the project needs a day or month limit first ([Budgets](budgets.md)). With PostgreSQL, racing calls reserve atomically: ten worst cases of $0.30 against $1 hold three.

## What reaches a model

- **Instructions come only from the framework and the agent's manifest.** Text from outside goes in the request's data slots, never in the system prompt. That includes visitor input, records, imported pages, other agents' messages, and tool results marked untrusted. Each slot is delimited by a fresh random marker. A call that carries any untrusted text taints its run (see [Security](security.md)).
- **Personal data never does.** A request that contains an email address or a phone number is refused before it leaves, with `ModelError` code `personal_data`. Agents, ours and outside ones, read form records without their personal fields, whatever they are granted, and cannot list outbox jobs, because a job's error can quote a lead. An action whose `dataClasses` include `personal` is never offered to a model as a tool.
- **What comes back is parsed strictly.** A tool call needs a valid id (at most 64 letters, digits, `_`, `.`, `:`, or `-`), an offered tool's name, and arguments that are a JSON object. A turn with an unknown key, two calls with one id, a call whose id an earlier turn already used, or an unknown stop reason is refused. A tool the model was not offered fails with `unknown_tool`.

## The provider connection

Each provider gets its own egress guard and its own secret broker, separate from your app's:

- **Hosts:** the provider's host only (`api.anthropic.com` for Anthropic, the URL's host for an OpenAI-compatible provider, the declared URL for the local endpoint). A host name is resolved, private and metadata addresses are refused (except at the local endpoint, as above), and the connection goes to the address that was checked.
- **Limits:** no redirects, up to 10 minutes per call, and responses up to 10 MiB.
- **The key:** it goes in its header from the broker, and only to that host. If it ever comes back in a response, it is replaced with `[secret:...]`. Each use is recorded in the audit log.
- **Environment variables:** `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_LOG`, and the provider SDK's OpenTelemetry variables change nothing. Only the headers the API needs are sent.

Your app's guard refuses `api.anthropic.com`, and every hosted provider in `enid/models.ts`, even when they are on `egress.allow`. That covers `*.` entries too. So a delivery handler or a scheduled task cannot call a model provider around the gateway or its budget. Do not put a provider that `enid/models.ts` does not name, or a proxy to one, on `egress.allow`: name it in `enid/models.ts` instead. Within Enid, only the gateway's adapters call a provider (Enid's own lint rules check that; your app's code is yours).

## Errors

A failed call throws `ModelError`, whose `code` says why and whose message says what to change:

| Code | When |
|---|---|
| `invalid_request` | A turn, a tool, or a limit is not valid. |
| `unknown_model` | The tier's model has no price, or no model serves the tier. |
| `personal_data` | The request contains an email address or a phone number. Nothing was sent. |
| `tool_names` | Two actions would share a tool name. Rename one. |
| `unknown_tool` | The model asked for a tool it was not offered. |
| `refusal` | The model refused. What it used is charged. |
| `provider` | The provider failed or could not be reached. Nothing was retried. |

When a budget cannot cover the worst case, the call throws `BudgetStoppedError` instead.

## Outages

If the provider is down, each call fails at once and is not retried. An agent's run waits and asks again later, a set number of times ([Agents](agents.md#running)). A call the provider refused, or that never reached it, refunds its reservation. A call that timed out keeps its worst case. Pages, form submissions, the ask, and scheduled work never depend on a model, so they keep answering.
