# Models

Enid calls a model through one path, the **ModelGateway**. Routine and idle work (pages, forms, the ask, the API Monitor, the SEO scanner, the weekly report, deliveries) never calls a model, so a site without a model key works exactly the same.

The gateway is the agent runner's. Your code is never given it.

## Turning models on

Set `ENID_ANTHROPIC_API_KEY` in the server's environment to your Anthropic API key. `createEnidApp` builds the gateway when it is set; without it, there are no models.

- The key is read only on the server, by the gateway's own secret broker. It is never sent anywhere but `api.anthropic.com`, never logged, and never given to your code.
- Do not declare it in `secrets`. `ENID_` variables are the framework's own, and `createEnidApp` refuses a secret whose hosts cover a model provider.
- A value too short to be a key stops the app at start, with what to fix.

## Tiers

A call asks for a tier, not a model:

| Tier | Model | Effort | Price per million tokens (input / output) |
|---|---|---|---|
| 3 | `claude-haiku-5-5` | low | $0.10 / $0.50, or $0.50 / $2.50 when the input is over 100,000 tokens |
| 4 | `claude-opus-5-5` | medium | $4 / $20 |

- A call writes at most 16,000 output tokens.
- There are no retries, no fallback model, and no prompt caching.
- A call that fails fails once, and says so.

## Budgets: reserve, then refund

Every call is paid for from the run's budgets before it is made, so a budget is never overspent:

1. **Reserve.** The gateway computes the call's worst case. The input is the bytes it sends, counted as tokens, plus 2,000 for the provider's framing. The output is the call's maximum output tokens. It reserves that cost from the `project` scope and the run's own scope (`agent:<id>`) at once. If either cannot cover it, the call is not made, and the run stops with `BudgetStoppedError`, which says which budget and how to raise it.
2. **Call.**
3. **Settle.** The reservation is settled to what the call actually used, and the rest goes back to the budget.

What a call keeps when it settles:

- **A call the provider charged for** (a refusal, a failure that reports its tokens, or output stopped at the limit) keeps what it used.
- **A call that was never sent,** or that the provider answered with an error status (a 429, a 5xx, an overload), gets everything back: the provider does not bill those.
- **A call that may have run** but whose answer never arrived (a time out, a cut connection, an answer that could not be read) keeps its worst case, because the provider may have billed it. The error says so.
- **A call that used more than its worst case** is charged the difference on top, as usage that already happened. A budget that cannot take it stops the run.

The cost ledger gets a `tokens_in` and a `tokens_out` entry for each call, with the token counts and the cost (the worst case's counts when the call's real usage is unknown). As for anything that costs money, the project needs a day or month limit first ([Budgets](budgets.md)). With PostgreSQL, racing calls reserve atomically: ten worst cases of $0.30 against $1 hold three.

## What reaches a model

- **Instructions come only from the framework and the agent's manifest.** Text from outside goes in the request's data slots, never in the system prompt. That includes visitor input, records, imported pages, other agents' messages, and tool results marked untrusted. Each slot is delimited by a fresh random marker. A call that carries any untrusted text taints its run (see [Security](security.md)).
- **Personal data never does.** A request that contains an email address or a phone number is refused before it leaves, with `ModelError` code `personal_data`. Agents, ours and outside ones, read form records without their personal fields, whatever they are granted, and cannot list outbox jobs, because a job's error can quote a lead. An action whose `dataClasses` include `personal` is never offered to a model as a tool.

## The provider connection

The gateway has its own egress guard, separate from your app's:

- **Hosts:** only `api.anthropic.com`. The host is resolved, private and metadata addresses are refused, and the connection goes to the address that was checked.
- **Limits:** no redirects, up to 10 minutes per call, and responses up to 10 MiB.
- **The key:** it goes in the `x-api-key` header from the broker. If it ever comes back in a response, it is replaced with `[secret:anthropic]`. Each use is recorded in the audit log.
- **Environment variables:** `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_LOG`, and the provider SDK's OpenTelemetry variables change nothing. Only the headers the API needs are sent.

Your app's guard refuses `api.anthropic.com`, even when it is in `egress.allow`, directly or through `*.anthropic.com`, so a delivery handler or a scheduled task cannot call Anthropic's API around the gateway or its budget. The guard knows only that provider: do not put another model provider, or a proxy to one, on `egress.allow`. Within Enid, only the gateway's adapter imports a provider SDK (Enid's own lint rules check that; your app's code is yours).

## Errors

A failed call throws `ModelError`, whose `code` says why and whose message says what to change:

| Code | When |
|---|---|
| `invalid_request` | A turn, a tool, or a limit is not valid. |
| `unknown_model` | The tier's model has no price. |
| `personal_data` | The request contains an email address or a phone number. Nothing was sent. |
| `tool_names` | Two actions would share a tool name. Rename one. |
| `unknown_tool` | The model asked for a tool it was not offered. |
| `refusal` | The model refused. What it used is charged. |
| `provider` | The provider failed or could not be reached. Nothing was retried. |

When a budget cannot cover the worst case, the call throws `BudgetStoppedError` instead.

## Outages

If the provider is down, each call fails at once and is not retried. A call the provider refused, or that never reached it, refunds its reservation, so an outage costs nothing; a call that timed out keeps its worst case. Pages, form submissions, the ask, and scheduled work never depend on a model, so they keep answering.
