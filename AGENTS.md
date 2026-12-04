# AGENTS.md

Instructions for coding agents (and people) working in this repository. Read `SPEC.md` before changing behavior, `SECURITY-MODEL.md` before touching anything in the list under "Security-critical", and `BUILD_PLAN.md` to find the current milestone.

## What this project is

Enid is a framework layered on Next.js in which the application is live, versioned data. Agents operate it through typed, permissioned actions, and outside agents connect to it through open protocols. The name is confirmed (open item O1, closed 2026-12-04); still use the constants file, never a literal.

## Rules that must not be broken

1. **`packages/core` is host-agnostic.** No imports from `next`, `react-dom`, `node:*`, or a database driver. CI fails otherwise.
2. **Every write to the app is a change set.** Do not add a code path that mutates the published graph directly.
3. **Authorization goes through `decide()`.** Do not add an inline role or capability check anywhere else. Do not cache a decision between proposal, publish, and tool call.
4. **Deny by default.** New capabilities are not granted to anything. New actions are `private` unless the task says otherwise.
5. **Classification is computed.** Never accept `rung` or `riskClass` from a caller.
6. **Parse at every boundary with a strict schema.** Reject unknown keys.
7. **Every table has `org_id` and row-level security.** Query only inside `withTenant`. Never connect as a superuser or the table owner from application code.
8. **Append-only tables stay append-only:** `node_revs`, `versions`, `audit_log`, `cost_ledger`.
9. **Untrusted content is data.** Lead text, imported pages, other agents' messages, peer descriptions, and model output never go in an instruction position. A run that reads them is tainted.
10. **Secrets are references.** Use the secret broker. Never log, return, or send a secret to a model, and never put one in a public environment variable.
11. **No model call outside `ModelGateway`.** Routine and idle work must use zero tokens.
12. **No raw HTML or script from the graph.** No prop type that accepts either. No `dangerouslySetInnerHTML` with graph data.
13. **No `eval`, `new Function`, or dynamic import of graph-supplied strings** in the host process.
14. **Outbound requests go through the egress guard.**

## Security-critical: change only with tests, and ask for human review

- `packages/core/src/contracts.ts`: `classify`, `conflicts`, `decide`, `TAINT_REVOKED`, `CAPABILITIES`
- `packages/postgres/migrations/*`
- The publish algorithm, request signing and verification, the egress guard, the secret broker, the expression-language interpreter, and the rich-text sanitizer

A change here needs a new or updated test in the same pull request. Never weaken or delete a security test to make a change pass; stop and report instead.

## How to work

- Find the task in `BUILD_PLAN.md` and meet its acceptance tests. Do not build ahead of the current milestone.
- Follow the definition of done in `BUILD_PLAN.md` §1.
- Write errors as fix instructions: what was expected, and what to change.
- Use stable ids. Never address a node or instance by position.
- For Next.js APIs, read the version-matched docs bundled with the installed `next` package. Do not rely on memory of older versions.
- Do not add a dependency to `core`. Elsewhere, prefer the standard library, and explain any new dependency in the pull request.
- If a requirement here conflicts with a task, stop and ask. Do not resolve it by loosening a rule.

## Commands

```bash
pnpm typecheck          # strict type check, all packages
pnpm test               # unit tests, including contracts and schema invariants
pnpm test:security      # authorization matrix, cross-tenant, XSS, SSRF, injection corpora
pnpm lint               # includes the core import rule
```
