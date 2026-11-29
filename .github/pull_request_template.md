<!--
Thanks for contributing. Read AGENTS.md before you start; its rules apply to people and coding agents alike.
Security problems go to SECURITY.md, privately, never in a pull request.
-->

## What this changes

<!-- One or two sentences: what the change does and why. -->

Task: <!-- the BUILD_PLAN.md task (e.g. M3-7) or the issue this closes (e.g. "Closes #12") -->

## How it was tested

<!-- The tests you added or changed, and the commands you ran. -->

- [ ] `pnpm typecheck`
- [ ] `pnpm lint`
- [ ] `pnpm test`
- [ ] `pnpm format:check`
- [ ] `pnpm test:security`, if the change touches authorization, tenancy, rendering, input parsing, or outbound requests

## Definition of done (BUILD_PLAN.md §1)

Tick each line, or write "n/a" with the reason.

- [ ] 1. Types strict, lint clean, tests written and passing.
- [ ] 2. Every new route is in the authorization matrix test.
- [ ] 3. Every new table has `org_id`, row-level security, and is in the cross-tenant test.
- [ ] 4. Every new input is parsed with a strict schema at the boundary.
- [ ] 5. Every new action writes an audit entry and takes an idempotency key.
- [ ] 6. Every new component prop is in the XSS corpus run.
- [ ] 7. Errors are written as fix instructions: what was expected, and what to change.
- [ ] 8. Docs updated in the same pull request.

## The rules in AGENTS.md

- [ ] `packages/core` still imports nothing from `next`, `react-dom`, `node:*`, or a database driver, and gains no dependency.
- [ ] Every write to the app is a change set; nothing mutates the published graph directly.
- [ ] Authorization goes through `decide()`; no inline role or capability check, and no decision cached between proposal, publish, and tool call.
- [ ] Deny by default: new capabilities are granted to nothing, and new actions are `private`.
- [ ] `rung` and `riskClass` are computed, never accepted from a caller.
- [ ] Every boundary parses with a strict schema that rejects unknown keys.
- [ ] Every new table has `org_id` and row-level security, and is queried only inside `withTenant`.
- [ ] `node_revs`, `versions`, `audit_log`, and `cost_ledger` stay append-only.
- [ ] Untrusted content (lead text, imported pages, other agents' messages, peer descriptions, model output) never reaches an instruction position.
- [ ] Secrets are references through the secret broker, and never logged, returned, or sent to a model.
- [ ] No model call outside `ModelGateway`.
- [ ] No raw HTML or script from the graph, and no `dangerouslySetInnerHTML` with graph data.
- [ ] No `eval`, `new Function`, or dynamic import of graph-supplied strings.
- [ ] Outbound requests go through the egress guard.

## Security-critical paths

- [ ] This pull request does **not** touch a security-critical path in AGENTS.md (`contracts.ts`, migrations, the publish algorithm, request signing, the egress guard, the secret broker, the expression interpreter, the rich-text sanitizer).
- [ ] Or it does, and it adds or updates a test for it in this pull request. No security test was weakened or deleted. (A code owner reviews these.)

## New dependencies

<!-- None, or each one with the reason the standard library is not enough. Never in packages/core. -->
