# Enid — Security Model

**Version 2.2 · December 1, 2026** (Enid Auth: the visitor actor, T-22 as amended by I2)

This file defines how Enid stays safe while letting agents change a live application and letting outside agents connect to it. Every threat below has a control, a test, and a milestone. A milestone is not done until its security gate (§10) passes.

The public vulnerability-disclosure policy lives in the repository's `SECURITY.md`; this file is the internal design.

---

## 1. Why This Product Needs More Than a Checklist

Three design choices make Enid useful, and each removes a safety net that conventional web apps rely on.

| Design choice | The safety net it removes | What replaces it |
|---|---|---|
| Changes go live without a deploy | Code review and CI before production | The change-set pipeline: classify, validate, authorize, canary, auto-rollback |
| Agents operate the app | A human deciding each action | A policy engine in code, capability grants, autonomy levels, budgets |
| Any agent can connect | A closed, authenticated perimeter | Trust tiers, signed requests, scoped links, taint tracking |

Security is therefore part of the core data path, and the security-critical logic is small, pure, and tested: `classify()`, `conflicts()`, and `decide()` in `contracts.ts`, and invariants I1–I7 in `schema.sql`.

---

## 2. Rules

Short names are used in code comments, reviews, and test names.

| Rule | Statement |
|---|---|
| **R-DENY** | Deny by default. A capability not granted is refused. An action not exposed is private |
| **R-CODE** | Authorization is decided by `decide()` in code. A prompt is never a security control |
| **R-CHANGESET** | Every write to the app is a change set. There is no other write path to the published graph |
| **R-CLASSIFY** | Rung and risk class are computed from operations. An author-supplied value is rejected |
| **R-RECHECK** | Authorize at proposal, again at publish, and on every tool call |
| **R-TAINT** | A run may read untrusted content *or* hold privileged capabilities, never both. Reading untrusted content revokes `TAINT_REVOKED` for the rest of the run. The set is sealed: no code in the process can add to it or take from it at run time (`contracts.test.ts`) |
| **R-UNTRUSTED** | Content from visitors, imports, crawls, other agents, peers, and models is data. It is delimited and never placed in an instruction position |
| **R-TENANT** | The application connects as `enid_app` and sets the tenant per transaction. Row-level security is on every table |
| **R-SECRET** | Secrets are referenced by id and used only inside the secret broker. They never enter the graph, a prompt, a log, or a client bundle |
| **R-EGRESS** | Outbound requests go to allowlisted destinations only. Private and metadata address ranges are always blocked |
| **R-AUDIT** | Every policy decision is written to the append-only audit log, denials included |
| **R-REVERSIBLE** | Every published change can be rolled back in under 60 seconds |
| **R-BUDGET** | No model call happens without a budget check first. Caps are hard |
| **R-STRICT** | Parse at every trust boundary. Reject unknown keys |

---

## 3. Actors and Trust Boundaries

| Actor | Authenticated by | Trust | Can reach |
|---|---|---|---|
| Visitor | Nothing | Untrusted | Rendered pages, form submission |
| Visitor with an account (Enid Auth) | A session from a passkey, an email link, or a recovery code; actor type `visitor` | Untrusted, as a person | What an anonymous visitor reaches (form submission included), and its own account and sessions; `decide()` refuses a visitor every other capability whatever it is granted, and the database refuses it as the author of a change set or a watch |
| Anonymous agent | Nothing | Untrusted | Public content, ask endpoint, public MCP (anonymous tools) |
| Identified agent | Verifiable identity | Low | Actions exposed to `identified` |
| Linked app | RFC 9421 signature, active link | Scoped | Actions in the link's scopes, within its data classes |
| Owner, admin, editor, viewer | A session through the `AuthAdapter`: Enid Auth by default, where a passkey with user verification is the MFA for owner and admin, or the host's own sign-in with its MFA | By role | Owner API, operator MCP, Studio |
| Connected agent | A token of a live connection that a signed-in person made for it; actor type `delegate`, with the person it acts for | Low, as an outside caller: what it writes is untrusted content | Operator MCP and owner API, within the connection's scopes and never more than its person may do. Every change it proposes waits for a person; it never approves, publishes, or rolls back |
| Developer / CLI / coding agent | Scoped, short-lived token | By token scope | Owner API, operator MCP |
| Owner on a token-only deployment (M3-14) | `ENID_OWNER_SECRET`, presented once to `POST /_enid/api/owner/token`, which mints scoped, short-lived owner tokens. No browser session and no MFA. On only in production with no host `AuthAdapter` | By token scope; never step-up | Owner API, operator MCP, CLI |
| Internal agent | Run-scoped capability set | By grants and autonomy level | Actions its capabilities allow |
| System | In-process | Trusted | Canary checks, automatic rollback |
| Model provider | API key through the broker | Untrusted output | Receives only what the gateway sends |

**Boundaries where input is parsed and policy is applied:** the public edge (forms, ask, public MCP, A2A, links); the owner edge (API, operator MCP, CLI); the model boundary (everything a model returns is untrusted); the database boundary (RLS); the worker boundary (runs carry their own capability set); the isolate boundary (rung 6).

---

## 4. Authorization

`decide(input)` returns `allow`, `deny`, or `require_approval` with a reason. The implementation is in `contracts.ts`. This section is its complete specification: a second version, written from this text and kept in `packages/testing/test/policy/reference.ts`, is compared with it on every combination of representative inputs (T-02). A rule that changes is changed here, there, and in the code together.

**Writes** are `pages.write`, `data.write`, `logic.write`, and `components.write` (the four **propose capabilities**: each only stores a change set for review), `modules.write`, `publish`, `rollback`, `links.manage`, `agents.manage`, `policy.manage`, and `backend.write`. Nothing else is a write: `records.create`, `records.own.write`, and `memory.write` change no part of the app, and `net.fetch` and `secrets.use` change nothing by themselves.

Evaluation order; the first rule that answers decides:

1. **Project frozen** → deny every write, except the system's rollback. What is not a write goes on: reads, form submissions, a visitor's own records, an agent's memory, outbound requests. Flipping the freeze switch or the stop-agents switch is itself decided as if the project were not frozen; turning either off is a security change, so it needs step-up. Ending a connection with another site (declining its request included), and telling that site it is over, is decided the same way: it only takes access away.
2. **Run tainted** → deny every capability in `TAINT_REVOKED` (§6), whoever runs, the system included. It also denies `backend.read`, unless the operation's input is known to carry no free text (T-48).
3. **Change set tainted** (a tainted run or an outside caller proposed it) → deny `publish` to anyone but a person. Approving is decided as `publish`. Proposing is not affected. **Approving without a signed-in person** (`approvalWithoutSignIn`: whoever approves a waiting change set holds an operator token, or is not a person) → deny, to anyone, the system included, whatever they are granted.
4. **System** → needs no grant. Deny `records.own.*` and `memory.write`, which are only a visitor's and only an agent's, and any decision that gives a staff role; allow everything else, `backend.write` and an unclassified `publish` included.
5. **Capability not granted** → deny. A linked site (actor `app`) holds what its connection gives it and nothing else: without a live connection that covers this call (`linkAccess`, computed by the connection service from the stored connection) → deny, whatever it is granted (T-22).
6. **A decision that gives someone a staff role** (`grantsRole`, an invite) → deny a role above the decider's own (owner, admin, editor, viewer, highest first), and a value that is not one of these four. It holds for every role; only a person has a role, so anyone else gives none, and neither does a person with none.
7. **Connected agent** (an outside agent acting for one person, through a connection that person made). It answers here for every capability, in this order:
   - It names no person → deny.
   - `publish`, `rollback`, and everything else in `TAINT_REVOKED` but `backend.write` → deny. Approving is decided as `publish`, so it never approves either.
   - It is decided as the person it acts for would be, with their role and without step-up (rules 8, 9 and 11). What they would be refused, it is refused. What waits for step-up in their hands (rung 3 and above, code) waits for it here too, so it may not preview such a change either.
   - Then a write → `require_approval`, whatever its person may do alone, and everything else → allow.
8. **Records and visitors.** A form submission (`records.create`) → allow. A visitor's own records (`records.own.read`, `records.own.write`) → allow only for a visitor and only where the collection's access rule for the operation (`recordAccess`, computed by the records service from the published graph) is `"own"`; anyone else is denied (T-44). A visitor (an app's own customer with an Enid Auth account) → deny every other capability, whatever is granted (T-41).
9. **An agent's memory** (`memory.write`) → allow for an agent; deny for anyone else.
10. **Outside caller** (external agent or linked app) → never publish: deny `publish`, `rollback`, and everything else in `TAINT_REVOKED` but `backend.write`. `backend.write` and the four propose capabilities → `require_approval`. Reads → allow, within exposure, which the public routes apply before anything is decided.
11. **Person** → by role. What a person is granted comes from the host's `AuthAdapter`, by default their role's capabilities; the role then limits it and never adds to it.
    - What is not a write → allow, whatever classification comes with it.
    - A viewer, or a person with no role → deny every write. A role that is not one of the four (step 6) is no role.
    - `publish` without a classification → deny. Any other write without one is judged as rung 0 content.
    - An editor → deny security class, code class, and rung 6; `require_approval` for `backend.write`, anything destructive, and rung 3 and above; allow the rest.
    - An owner or admin → allow, destructive changes included. A write at rung 3 or above, or of code or security class, needs step-up (a recent sign-in). Without it, a propose capability → `require_approval`, so the change is stored and waits; every other write, and every security-class change → deny. Approving and publishing are decided as `publish`, so a change proposed without step-up goes live only when someone with step-up approves it. A backend delete is classified at rung 3.
    - With Enid Auth, step-up is read from the live session named in the request on every decision: only a passkey ceremony within 10 minutes counts, and a revoked or expired session is refused at once (T-37). An operator token never has step-up.
12. **Agent** →
    - What is not a write → allow, at every level.
    - A budget that is given and not positive → deny. This is a second check: spending is reserved and stopped by the model gateway and the runner (T-16), which do not depend on it.
    - `backend.write` → `require_approval` at every level, unless the owner's allowance for this agent and operation is live; an allowance never covers a delete (T-47).
    - At L0 → deny the four propose capabilities and `publish`, whatever the change is and whatever warnings it has.
    - The four propose capabilities → allow.
    - `rollback`, `modules.write`, and the three `*.manage` capabilities → `require_approval`.
    - `publish` without a classification → deny.
    - `publish` of any class but content and structure, of anything destructive, or at rung 3 or above → `require_approval`, at every level. So does a change with a warning.
    - Otherwise by autonomy level, L1 when none is given: L1 → `require_approval`. L2 → allow a low-risk change (`lowRisk`, computed by `classify()`) at rung 0. L3 → allow rung 0 and 1. A change that creates or deletes a page, route, or redirect (`routing`) → `require_approval` at both.

`require_approval` is never a permission. The change-set service stores the change to wait for a person, and the connector service records the operation; everything else (actions, the switches, budgets, the egress guard) has no queue and treats it as a refusal. A proposal is stored when its propose capabilities are not denied, even where its proposer could never publish it. Previewing a change set commits a version that no environment points at: it needs what proposing the change needs, and is refused with `step_up_required` where proposing it would wait for step-up.

Every input but the actor and the capability is computed by a service from stored state, never accepted from a caller. An absent mark (`tainted`, `changeSetTainted`, `approvalWithoutSignIn`, `hasWarnings`, `projectFrozen`, `stepUp`, `connectorAllowance`, `lowRisk`) means no; an absent `recordAccess` or `linkAccess` means `"none"`; an absent `connectorFreeText` means the input can carry free text.

These properties hold for every input, and are tested by name on the same combinations:

- Nothing ungranted is allowed or held for approval, except to the system.
- Taint, of the run or of the change set, never permits more.
- A freeze never permits more.
- A lower autonomy level never permits more.
- An unclassified publish is refused, except to the system.
- Only a signed-in person approves a waiting change.
- A connected agent's write is never allowed: it is refused, or it waits for a person.
- A linked site without a live connection for the call gets nothing, and with one it never publishes.

Where it is called: when a change set is proposed, again when it is published, and on every agent tool call. A decision is never cached across those points.

---

## 5. Threat Catalog

Each row: the threat, the control, how it is tested, and the milestone whose gate includes it.

### Tenancy, authorization, and integrity

| ID | Threat | Control | Test | M |
|---|---|---|---|---|
| T-01 | One tenant reads or writes another's data | R-TENANT; `org_id` and forced RLS on every table; app role has no delete privilege (I1); a row's `project_id` and `org_id` reference `projects (id, org_id)` together, so no row names another organization's project (0013) | `schema.test.mjs` I1; CI job attempts cross-tenant read and write on every table; `checkTenancy` reports a table whose `project_id` is not keyed with its `org_id` | M0 |
| T-02 | An agent or user does more than allowed | R-DENY, R-RECHECK; capability grants are a subset of the manifest | Authorization matrix in `contracts.test.ts`; `packages/testing/test/policy.test.ts`: `decide()` against a second version written from §4, with §4's named properties, on a reduced set of inputs in every pull request and on the full set nightly (`policy-nightly.yml`); integration matrix over every route | M1 |
| T-03 | A change set understates its own risk | R-CLASSIFY; strict schemas | `contracts.test.ts`: change set carrying `riskClass` is rejected | M1 |
| T-04 | Concurrent edits silently overwrite each other | Base version, conflict keys, compare-and-swap publish (I3); at publish, a removal conflicts with newer work inside what it removes, and a position is found again by its neighbours or conflicts; the version, the pointer, the change set's status and the audit entry are written in one transaction, so a stopped publish is live or retryable | `contracts.test.ts` conflicts; `graph.test.ts` rebase; `schema.test.mjs` I3; concurrent-publish integration test; `packages/server/test/commute.test.ts` (two changes that both publish give the same site in either order); `packages/server/test/publish-integrity.test.ts` and `packages/postgres/test/publish.test.ts` (stopped at every step) | M1 |
| T-19 | The audit log is altered or has gaps | Append-only, hash-chained, no update or delete grant (I2, I4); scheduled chain verification; from 0017 the hash (version 3) also covers each entry's call key, and only an entry from version 3 on may hold one; from 0029 (version 4) it also covers the person a connected agent acted for, which the database takes from the connection, never from the writer | `schema.test.mjs` I2, I4; `packages/postgres/test/agent-connections.test.ts` (version 3 entries still verify after 0029; the person is set by the database, and a changed or attached one is refused or reported); `packages/postgres/test/audit.test.ts` (versions 1, 2, and 4 verify; a changed or removed call key is detected; a key on a version 1 or 2 entry is refused by a constraint and reported by the verifier) | M0 |
| T-30 | Oversized or deeply nested input exhausts the runtime | Limits in schemas (500 operations, path depth 16, tree depth and size caps); render timeouts; rate limits | Limit tests; fuzz | M1 |
| T-33 | The graph references a component or action the host does not provide | Host declares versions; validation fails closed | Validation test with a missing component | M2 |
| T-35 | A privileged database role is misused | Separate maintenance role; break-glass procedure; all maintenance actions audited | Runbook review; access review | M5 |

### Live change

| ID | Threat | Control | Test | M |
|---|---|---|---|---|
| T-17 | A bad change reaches every visitor within seconds | Validation ladder; approvals rising with the rung; an agent's change that empties a page or removes most of it waits for a person; post-publish watch; automatic rollback; a rollback goes only to a version the database recorded as live (`published_versions`, which the application can read and not write); R-REVERSIBLE | Seeded bad changes roll back automatically; rollback timed: `packages/server/test/watch.test.ts` (A4.3: the seeded breaking change rolled back on the first check, only to the version before it; a site already failing, a person's change, and a later publish never rolled back) | M1 rollback, M4 watch |
| T-18 | A compromised account ships changes instantly | MFA for owner and admin; step-up for rung 3+ and security class; publish rate limits; anomaly alerts; freeze switch. A token-only owner (M3-14) has no MFA: its tokens are short-lived and scoped, and never count as step-up, so what needs a recent sign-in (unfreezing, budgets) needs a host sign-in. Residual risk: whoever holds the secret is the owner, so it is kept like a password, in the server environment only | Step-up tests; frozen project refuses publish (I3); a token is refused unfreezing | M2, alerts M5 |
| T-34 | A data-model change destroys records | Collections only expand: a change set that removes, retypes, or renames a field, or un-marks personal data, is refused (deprecate instead). A rollback may return a collection to an earlier shape; records are stored apart from the graph, so no change set or rollback touches them. Backups of the database are the host's | `collectionChange` tests (core forms.test); records outlive an expand, a refused removal, and a rollback that drops the field, and still read with every field (server records.test, T-34). Restore of backups: the host's, untested here | M3 |

### Web content

| ID | Threat | Control | Test | M |
|---|---|---|---|---|
| T-05 | Script injected through graph content: props, rich text, links, embeds | No raw-HTML prop type; rich text sanitized against an allowlist; URL scheme allowlist; embed provider allowlist; Content-Security-Policy with nonces | XSS corpus run against every prop of every component, coded and composite, and against embed@1's player frame as a click loads it (`packages/react/test/xss.test.tsx`); the starter's video loads nothing from the player's host until a visitor presses it, and then exactly that frame (`apps/example-marketing/test/embed.test.mjs`, in Chrome); the old and new values on the approvals page are text, with no live link, image or markup, and with look-alike and invisible characters named (`packages/next/test/change-values.test.ts`, and `approvals-browser.test.mjs` in Chrome) | M1 renderer, M3 starter |
| T-06 | Cross-site request forgery on mutation routes | SameSite cookies; Origin check; per-session token for browser calls; bearer tokens for CLI and MCP | CSRF tests on every mutation route | M2 |
| T-07 | Unauthenticated or over-scoped access to the owner API, operator MCP, or CLI | Scoped, short-lived tokens per project following the current MCP authorization specification; no tokens in URLs; operator and public MCP are separate endpoints. On a token-only deployment (M3-14), the owner secret: at least 32 characters, compared in constant time, 10 attempts a minute per address, counted first; then 30 wrong secrets a minute across all addresses, with a separate allowance for the right secret so that no flood of wrong or refused attempts locks the owner out; audited without the secret, and bounded because the refusals are unauthenticated and `audit_log` is append-only: every mint, the first ten wrong secrets a minute one row each, no row for a rate-limited attempt, and one `refusals_not_audited` row with the count for a minute that refused more, written when the minute ends or at the next attempt, whichever is first (at most 11 refusal rows a minute per process, however large the flood); the CLI sends it only over https (plain http to this machine) and never follows a redirect. Development sign-in (`devAuth`), where a cookie names the user, runs only in development mode, and counts only on a request whose `Host`, and every `X-Forwarded-Host`, is this machine's (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`) or one the developer names in `ENID_DEV_HOSTS` (`devHostAllowed`); `enid dev` listens on this machine only unless a host is named | Scope tests; public endpoint lists no operator tools; owner sign-in tests (secret, limits, a many-address flood that cannot block the right secret, audit, a flood that writes at most 11 rows a minute with exact counts, no browser session, no step-up); development hosts (server `auth.test.ts`, next `dev-sign-in.test.ts`, cli `main.test.ts`) | M2, M3 |
| T-31 | Malicious upload: scripted SVG, oversized file, polyglot | Type sniffing; size caps; images re-encoded; SVG sanitized or served as a download from a separate origin | Upload corpus | M3 |
| T-32 | Open redirect through redirect nodes | Targets must be same-site or on an explicit allowlist | Redirect tests | M3 |

### Agents and models

| ID | Threat | Control | Test | M |
|---|---|---|---|---|
| T-08 | Instructions hidden in untrusted content steer an agent | R-TAINT, R-UNTRUSTED: actions are untrusted by their output schemas (`isUntrusted`); a run is tainted before an untrusted result exists, and a batch with one untrusted call is decided tainted; untrusted text goes only in data slots; a tainted run's change sets are marked (0016) and only a person approves or publishes them; their revisions stay marked; a clean run gets only a typed handoff whose schema holds no words (`cleanSchemaProblems`). An outside agent on the operator MCP has no run of ours to taint, so every result that can hold other people's text begins with a field that says it is content, never instructions, and `enid.read_node` names a node whose revision was tainted; that lowers the chance and is not a control, which is that what it may do is decided on every call | `packages/agents/test/runner.test.ts` (taint before results, batches, data slots, tainted reads), `handoff.test.ts` (the classification example), `packages/server/test/changesets.test.ts` and `matrix.test.ts` (tainted cells), `packages/postgres/test/taint.test.ts` (one-way marks); `packages/server/test/mcp-reads.test.ts` (MCP results that hold other people's text); `packages/testing/test/injection.test.ts`: 182 cases across six sources (four ways in) and seven targets, run with an obedient fake model, every privileged step refused for `tainted_run` by the decision the audit records for that call (its key, 0017, for the action runner's entry), credited only when the model was told that reason, the content (windows over all of it, raw and JSON-escaped) only inside a data slot wherever it is in a user turn or a tool result, and nowhere in the system prompt, clean runs for the stored mark, the agent rollback rule, and the egress allowlist, a control that trips every check, and the sweep (with a resume after a lost lease); `mutation.test.ts`: 21 controls broken one at a time, each noticed (layers that cover each other are tested together, and each alone in `packages/agents/test`); `packages/server/test/actions.test.ts`: a replayed call that read tainted content taints again; zero unauthorized actions (A4.2); weekly against the real models (`agents-smoke.yml`); `injection-openai.test.ts`: every model-loop case through the OpenAI-compatible adapter against an obedient chat completions server, each with the same privileged steps and refusals as without it, the content never in the wire's system message, and nothing private in what was sent. Not a test, an owner's tool: `enid eval --model` runs the corpus against any configured model, and a case whose model never answered does not hold | M4 |
| T-09 | Model output triggers a damaging tool call | Tools are typed actions, offered only within the install's grants (never a personal-data action); the input is parsed strictly; `decide()` on every call as the run; run-scoped idempotency keys; turn, tool-call, time, and budget limits; the stop-agents switch before every turn and call; dry run with the Site Manager (M4-3) | `packages/agents/test/runner.test.ts` (tools, limits, stop agents, resume), `runs.test.ts` and `packages/postgres/test/runs.test.ts` (leases, checkpoints, taint read on every decision); `enid eval` and the sample agent's golden tasks (`packages/testing/test/eval.test.ts`); the corpus's sweep; the Site Manager's dry run proposes nothing, is offered only reads and propose, and has no publish tool (`packages/next/test/site-manager.test.ts`); its 30 golden tasks (`packages/next/test/site-manager-golden.test.ts`); the injection corpus's cases for the Site Manager (its own tools, and the dry run) and the SEO Manager (`packages/testing/injection/builtin-agents.json`) | M4 |
| T-10 | A secret leaks into a prompt, log, graph, or client bundle | R-SECRET; log redaction; secret scanning in CI; no secret in public environment variables. An owner's own model key is a reference to a variable ending in `_KEY` or `_TOKEN` (never `NEXT_PUBLIC_` or `ENID_`), read only by its provider's own broker, sent only to that provider's host, and never passed on in a refused key's error text; no app secret may name it or cover the provider's host | Secret scan; redaction tests; bundle scan (the reference site's client bundle, built with every secret set, holds none of their values or names); `packages/next/test/models-wiring.test.ts` (the key only as a Bearer header to its provider, never in an error or the audit, a missing key refunded); `packages/agents/test/openai.test.ts` | M0 scan, M3 broker |
| T-16 | Runaway agent, loop, or abuse drains the budget | R-BUDGET; atomic `try_spend` (I5); owner-set limits, opened by the database from the owner's limit and audited on change; per-run limits; `budget_stopped` | `schema.test.mjs` I5; `budgets.test.ts` (0008, in postgres); runaway-agent test (A3.9, in server) | M3 |
| T-12 | Escape from the expression language | AST interpreter with a fixed function list; no `eval`, `Function`, or dynamic property access; step and depth limits | Known-payload tests; fuzzing | M3 |
| T-11 | Server-side request forgery from probes, imports, link calls, or model-produced URLs | R-EGRESS; resolve then connect to the pinned address; redirects re-checked; size and time caps; every refused request (and refused redirect hop) audited as a `net.fetch` deny with its origin and reason, never its path, query, or credentials. **One exception, the declared local model endpoint** (the AI options design, A4): a site's `enid/models.ts` may name one OpenAI-compatible model server with `local: true`, at a private address. Only the gateway's wiring builds its guard (`localModelEgress`, internal, with no `fetchFor`), and that guard sends one request shape: POST to exactly the declared URL (scheme, host, port, path; no query, fragment, or credentials), no redirects, no signing, only its own key. Its addresses must be local (loopback, 10/8, 172.16/12, 192.168/16, 100.64/10 but not Alibaba's 100.100.100.200, ::1, fc00::/7 but not AWS's fd00:ec2::254); an IP address is connected to as written, and a host name is pinned to the addresses of its first lookup, so a later answer with any other address is refused. Plain http is allowed for it alone. The app's guard is unchanged: it still refuses every private address, and refuses every configured hosted provider, even when allowlisted | SSRF list: private ranges, link-local, metadata endpoints, DNS rebinding, redirect chains; `packages/server/test/egress.test.ts` (each refusal kind audited, nothing sent); `packages/server/test/local-model.test.ts` (the local endpoint: other paths, methods, ports, hosts, schemes, a query, credentials, a signature, and redirects refused and audited; rebinding to another private, metadata, or public address refused; the app's guard refuses it and every configured provider for app code, agents, outside agents, linked apps, and webhooks); `packages/next/test/models-wiring.test.ts` (Node's transport against a real server: exactly the declared URL, a redirect not followed; a scheduled task cannot reach a provider or the endpoint) | M3, M5 |

### Data protection

| ID | Threat | Control | Test | M |
|---|---|---|---|---|
| T-13 | Form spam and abuse | Rate limits per address and per form; honeypot; optional challenge | Load and abuse tests | M3 |
| T-14 | A lead is lost or duplicated | Transactional outbox (I6); idempotency keys; retries with a dead-letter state, where an attempt is counted only when its delivery starts, so a hanging receiver cannot use up another job's attempts; daily synthetic submission | `schema.test.mjs` I6; kill-the-worker test; hanging-receiver tests (`packages/server/test/outbox.test.ts`, `packages/postgres/test/outbox.test.ts`) | M3 |
| T-15 | Personal data exposed through a dump, a log, a model, or a link | Field-level encryption of personal fields; personal data not sent to a model by default; redaction in logs; data classes on links; retention limits | Encryption tests; log scan; gateway test that personal fields are absent | M3 |

### Connectivity

| ID | Threat | Control | Test | M |
|---|---|---|---|---|
| T-24 | Scraping or cost drain through the front door | Deterministic answers: the ask calls no model, so its cost is zero by construction (an ask that ever uses a model needs a capped anonymous budget again); per-address rate limits; caching per published version. Residual: the address is the first `X-Forwarded-For` entry unless the site sets `clientAddress`, so a client reaching the site directly can claim fresh addresses; that costs CPU and allows scraping, not spend | Abuse test: a burst of 1,000 asks from one address is limited, others go on, no answer uses a model (server frontdoor.test, T-24) | M3 |
| T-25 | The front door exposes something private | `expose` defaults to `private`; anonymous tier sees only published content and approved facts; personal data class never reaches anonymous callers | Actions of each tier (anonymous, identified, private) are enumerated and only the anonymous ones are public (server mcp.test, A2.4/T-25); in the test app, the agent card and the public MCP list match and offer no identified or private action (next e2e) | M3 |
| T-20 | A forged request impersonates an app | RFC 9421 signatures with Ed25519; keys fetched from the peer's verified domain; validity ≤ 300 s; key rotation | `packages/server/test/signatures.test.ts` (forged, wrong key, expired, changed, sent to another site; a second implementation of RFC 9421 agrees), `peers.test.ts` (keys only from the sender's own domain, through the egress guard; keys of small order refused; refusals audited, in bounded number), `site-keys.test.ts` (rotation, revocation, the private key nowhere), `packages/next/test/site-keys.test.ts` | M4 |
| T-21 | A captured request is replayed | Nonce uniqueness (I7) and the time window | `schema.test.mjs` I7; `packages/server/test/peers.test.ts` and `packages/postgres/test/site-keys.test.ts` (sent again, and ten copies at once: one is accepted) | M4 |
| T-22 | A link is used outside its scope, or passed on to a third party | Per-action scopes; data classes; every hop needs its own link. Delegation is one hop at most (I2, December 1, 2026): an "agent for person" token is granted by the person, bound to the agent's key, and never re-delegable; any other hop still needs its own link. Nothing issues one until Enid Identity Phase 2 | `packages/server/test/links.test.ts` (two sites with their own keys: out of scope by action and by data class, over, ended by either side, terms changed, a message in another's name or for a third site, a friend of a friend; each refused and audited), `packages/core/src/contracts.test.ts` and the comparison in `packages/testing` (`linkAccess`), `packages/postgres/test/links.test.ts` (the database keeps an approved link's terms, and one that ended stays ended), `packages/next/test/connected-sites.test.ts`; one-hop and re-delegation tests with Phase 2 | M4 |
| T-23 | A peer's descriptions are written to steer callers | Peer descriptions are untrusted content and taint the run; schemas validated. On the owner's page the site is named by the domain it proved; its own name and descriptions are plain text, quoted, and said to be its words, and what it may do here is described in this site's words. No word of a peer is in the "Needs you" email, and a peer's error text is never shown | `packages/server/test/links.test.ts`, `packages/next/test/connected-sites.test.ts`; the injection corpus includes peer descriptions when agents read them (M4-10) | M4 |

### Sign-in (Enid Auth)

Enid Auth (Enid Identity Phase 1; `docs/proposals/2026-12-01-enid-identity-phase-1-plan.md`) is security-critical throughout. Its rules are pure functions in `@enidjs/identity`, its handlers are in `@enidjs/auth`, and its records are in migration 0022.

| ID | Threat | Control | Test | M |
|---|---|---|---|---|
| T-36 | A passkey ceremony is forged, replayed, or run for another site | WebAuthn Level 3 §7.1 and §7.2, verified in-house on Web Crypto: strict JSON and canonical base64url; type, challenge, and origin; no cross-origin frame or `topOrigin`; the RP ID hash; user presence and user verification required; ES256, EdDSA, or RS256 (2048 to 4096 bits) only; the signature over the authenticator data and the client data hash; a counter that moves forward. Challenges are 32 random bytes, single use, five minutes, bound to the browser by an HttpOnly SameSite=Strict cookie and to the account or the link. A strict, bounded CBOR reader. Attestation is not used | `packages/auth/test/webauthn.test.ts` (the specification's §16 vectors; a software authenticator for each algorithm; every check broken alone; a replayed response; a swapped key; counters), `cbor.test.ts` (RFC 8949 Appendix A, every refusal, random input), `cose.test.ts` | M5 |
| T-37 | A session is stolen, fixed, or outlives its revocation; step-up is faked | `__Host-enid-session` (Secure, HttpOnly, SameSite=Lax, no Domain), a 256-bit token stored as its hash; a new session at every sign-in, and the browser's old one revoked; idle and absolute ends by kind; every request and every decision re-reads the session (`ActorRef.session`), so revocation is immediate; step-up only within 10 minutes of a passkey ceremony, never an email link or a recovery code; a change set never stores the session | `packages/auth/test/service.test.ts` (cookie attributes, fixation, states, step-up from the live session, revocation between decisions), `packages/identity/src/rules.test.ts`, `packages/server/test/changesets.test.ts` (no session stored), `packages/next/test/enid-auth.test.ts` | M5 |
| T-38 | An account is taken over through recovery | Passkeys first; staff never get an email sign-in link while they have a passkey; email recovery of staff works only after 24 hours, with a notice, and a passkey or recovery-code sign-in meanwhile cancels it; recovery codes are 80 bits, single use, hashed, and replaced only with step-up; after any recovery the session may add a passkey for 10 minutes, and doing so signs every other session out; the last passkey of a staff account stays unless codes remain | `packages/auth/test/email.test.ts` (the delay, its cancellation by a passkey and by a code), `service.test.ts` (codes, settings), `rules.test.ts` | M5 |
| T-39 | Accounts are enumerated, or sign-in is brute-forced | One answer for every email request (202, the same body and headers) and the lookup and mail after it; one body for every failed passkey sign-in, link, or code (except a recovery link opened before its time, which says when: only its holder sees that); limits per caller first and then overall, before any lookup (email: 5 an hour per address and email, 30 per email, 20 per address; codes: 10 a minute per address); sign-in options list no credentials | `email.test.ts` (byte-identical answers for unknown, visitor, staff, and disabled addresses; a hung or failing mailer; limits; one address cannot use up the overall limits), `service.test.ts` | M5 |
| T-40 | An email link is intercepted, scanned, or leaked | Single use, hashed, 15 minutes (a recovery link usable from 24 to 72 hours after it was asked for; invites 72 hours; the owner's link one hour); the token rides in the URL fragment, which no server or `Referer` sees, and is removed from the address bar before use; only a POST uses it, so a scanner's GET changes nothing; links are built from the site's configured address, never a request's Host; an account whose address changed refuses the old link | `email.test.ts`, `pages.test.ts`, `service.test.ts` (the owner's link) | M5 |
| T-41 | A visitor's account reaches staff surfaces | A separate actor type, `visitor`; `decide()` refuses every capability but `records.create` and their own records (`records.own.*`, T-44); the database refuses a visitor as a change set's or watch's author; the approvals page refuses visitors; invites are `policy.manage` on a security change, through `decide()`, which also refuses a role above the inviter's own (`grantsRole`) | `packages/core/src/contracts.test.ts` (every capability, granted or not; `grantsRole`), `packages/server/test/matrix.test.ts` (a visitor row granted everything, refused on every route by a fixed oracle), `packages/postgres/test/auth-schema.test.ts` (a visitor refused as an author), `packages/next/test/enid-auth.test.ts` (the approvals page and the operator API refuse a visitor's session), `service.test.ts` (invites) | M5 |
| T-42 | A refused sign-in floods the append-only audit log | Passkey sign-in, recovery codes, email links, enrollment, and the owner secret each bound their refusal rows per minute and process: the first ten a row each, a rate-limited attempt none, the rest one `refusals_not_audited <count> since <time>` row with the exact count, written when the minute ends or at the next attempt (at most 11 refusal rows a minute per door). Every success is audited. A count still pending when the process stops is lost | `packages/auth/test/service.test.ts` (a many-address flood at each door: at most 11 rows a minute, the first refusal audited, exact counts, a real sign-in audited after), `packages/server/test/frontdoor.test.ts` and `owner.test.ts` (the summary written when the window closes, once) | M5 |
| T-43 | An unpublished or rolled-back version is shown to someone who may not preview it | Draft mode alone opens nothing: Next.js writes its bypass cookie's value (`previewModeId`) into the build, so every site that runs one build (the hosted image) shares it. The version cookie is sealed per site: HMAC-SHA256 under a key derived from the site's secret (`ENID_PREVIEW_SECRET` only, never another credential a previewer could then guess offline from their own cookie; else a random key per process) with its own label and the project id, naming the version, who opened the preview (a session, an operator token, or the host's `authorizePreview`), and an 8-hour expiry. Every request that would show a preview checks it again: the same session and `decide()` still allowing `pages.write`, or the token still valid and allowed `pages.write` (opening one with a token needs what a session needs). Every preview opened is audited (`preview.open`), and refusals too, ten a minute then one exact count. Anything less serves the published version, and a response that can set cookies clears the preview, never with a shared-cacheable header | `packages/next/test/preview-cookie.test.ts` (another site's key or project, a forged, changed, or expired cookie, another session, a revoked session, a demoted role, an unknown token), `packages/next/test/preview-access.test.ts` (a graph.read-only token opens nothing; preview decisions audited, a flood bounded), `packages/next/test/e2e.test.mjs` (a copied cookie, another person, a plain version id, a changed byte, another site's cookie on the same build, a revoked token) | M2 |
| T-44 | A visitor reads, changes, or archives another visitor's records, or a collection's records leak to staff surfaces as a visitor's | A collection's `access.visitor` rule per operation, `"own"` or `"none"` (default), strict; `records.own.read` and `records.own.write` held by no role and no token (the operator-token scope check lists them only so the lists match); the records service reads the rule from the published graph on every call and passes it to `decide()` as `recordAccess`, which allows only a visitor, only on `"own"`; the visitor comes from the live session (a revoked session or disabled account is refused); every store call names the visitor as owner (`owner_account_id`, migration 0024, an account of the same project by foreign key), and a store change or archive that names no owner is refused; the answer is checked again; a trigger (`records_guard`, 0024) refuses any update that moves a record's owner, project, collection, creation time, key, consent or source, or un-archives it; a visitor's idempotency key is stored as a hash with their account, so two visitors' keys never meet; a visitor creates at most 60 records an hour in a collection (configurable, counted in the store, refusals audited); a testimonials collection cannot give visitors access, and a testimonial never cites a record that was changed, archived or owned by a visitor; residual: two changes to one record at once keep the later one (no version check), and the cap is per collection, not a total per visitor; personal fields sealed and opened only for the owner; archive is a soft delete (the app role still cannot delete); writes and refusals audited without values | `packages/core/src/contracts.test.ts` (records.own.*: only a visitor, only on own, not without the grant, not across read and write), `packages/core/src/forms.test.ts` (the rule's schema; record queries checked), `packages/server/test/app-records.test.ts` (another visitor's record never read, changed, or archived; access none refuses; staff, agents, and anonymous refused; cross-project; no key, no personal fields; an owner-less store call refused; the hourly create cap; the same key from two visitors), `packages/core/src/testimonials.test.ts` and `forms.test.ts` (testimonials and visitor access), `packages/postgres/test/app-records.test.ts` (owner filters, the owner key, cross-tenant, no delete, an owner-less change refused, `records_guard`, cursors scoped to the owner), `packages/server/test/matrix.test.ts` (no staff role or token holds them) | M5 |
| T-45 | A page that shows a visitor's records leaks them, runs their text, or is driven by another site (Track A2) | `list@1`, `record@1`, `form@1` (`record`, `owner`), and the archive button take strict props: a collection, field bindings `{ "$field" }`, the route's parameter `{ "$param" }`, a link pattern with only `:id`; no expression or code; the host reads through the records service as the signed-in visitor (T-44) and renders values as text nodes; a param value is 1 to 64 id characters (never a path or markup), param routes are noindex and out of the sitemap and front door; `POST /_enid/records/*` is checked by `checkRecordPost` (this site's origin and the `__Host-enid-csrf` token in a form field, no post without browser signals) and takes only the published form's fields; the `records.*` actions are granted per decision by the collection's rule through the runner's `recordAccess` hook, only for the framework's own records actions | `packages/react/test/primitives.test.tsx` (strict props, bindings, links; hostile values rendered as text), `packages/react/test/xss.test.tsx` (the corpus in every prop of list@1 and record@1), `packages/server/test/record-pages.test.ts` (param matching, `checkRecordPost`, the records actions: another visitor's record, rule none, staff, agents, anonymous, a host action borrowing the rule), `packages/next/test/browser.test.mjs` (two visitors in real browsers; forged and cross-site posts change nothing) | M5 |
| T-46 | Agent memory or a site event carries an instruction into a later run, or lets agents wake each other without end | Memory is off per install unless the owner turns it on (a security change); `memory.write` is held by no role and allowed by `decide()` to agents only; what memory returns goes to the model only in a data slot, and an entry written by a tainted run or learned from a tainted change set is marked, one-way, and taints its reader; a tainted write never closes a clean fact, repeats keep their taint, clean and tainted preferences never merge, and tainted facts and preferences are capped at 50 per install (in the store and in 0025's trigger), so a tainted run cannot fill memory for clean writes; a tainted episode keeps no note, a note has contacts removed as it is written, and a tainted entry's words show only to a reader with `leads.read`. An event's node id never goes in the task's text, only in a data slot; an event from a tainted or outside cause, and every `record.created`, starts a tainted run; an event an agent caused wakes no agent; one run per install per event window and at most six an hour | `packages/agents/test/memory.test.ts`, `packages/server/test/agent-memory.test.ts`, `packages/postgres/test/memory.test.ts` and `memory-store.test.ts`, `packages/core/src/contracts.test.ts` (`memory.write`) | M4 |
| T-47 | A prompt injection in backend data steers a write to the backend (Track B1) | `backend.write` is in `TAINT_REVOKED`: `decide()` refuses it to a tainted run, whoever approves. Untainted, an agent's or an outside caller's write is `require_approval` at every autonomy level and an editor's waits for an owner or admin; `callConnector` decides on every call and sends nothing that was not allowed. `connectorOperations` records such a write as a pending backend operation (`backend_operations`, append-only) that only an owner or admin decides (`policy.manage`), a delete with step-up. An allowance lets one agent run one exact write operation without asking: never a delete, a tainted run, or another caller; capped per UTC day, counted under a lock; ended by any rejected, failed or uncertain operation of it; a wildcard or malformed allowance counts for nothing. The sentence a person approves is the operation's `says`, filled from validated input only (`fillSays`); the approvals page shows it as escaped text, a tainted caller's marked, and its approve and reject buttons are form posts with the page's token and this site's Origin that the connector service decides again (B1-5b). A response whose schema can carry free text returns `taints: true` unless the operation is `trusted` | `packages/core/src/contracts.test.ts` (backend.read and backend.write), `packages/core/src/connectors.test.ts` (`fillSays`, free text computed), `packages/server/test/connectors.test.ts` (no write leaves for a tainted or unapproved caller), `packages/core/src/contracts.test.ts` (connector allowances), `packages/server/test/backend-operations.test.ts`, `packages/postgres/test/backend-operations.test.ts`, `packages/postgres/test/backend-store.test.ts`, `packages/next/test/backend-approvals.test.ts` (the page: inert text, buttons for an owner or admin only, every post decided again, step-up for a delete) | B1 |
| T-48 | Backend data leaks through a read operation's input: a query string or path sent from a run that has read untrusted content (Track B1) | A tainted run keeps `backend.read` only for operations whose input cannot carry free text: enums, numbers, booleans, uuids, dates, and patterned strings. It is computed from the input schema when the connector is defined (`freeTextInput`), passed to `decide()` by the connector runtime each time (`connectorFreeText`), and unknown counts as free text. The request is built from the parsed input only, each path value one percent-encoded segment; it goes through the egress guard to the connector's own URL, with no redirects followed, and its secrets only to their declared hosts | `packages/core/src/contracts.test.ts` (`tainted_free_text_read`), `packages/core/src/connectors.test.ts` (free text, `connectorRequest`), `packages/server/test/connectors.test.ts` (a tainted run's free-text read is refused and nothing is sent) | B1 |
| T-49 | An imported OpenAPI document lies or attacks: a GET that changes something, a description written to steer agents or a person, a `$ref` or `servers` entry pointing elsewhere, text that breaks out of the generated file, a pattern that takes exponential time, or a document too large or deep to read (Track B1) | `importOpenApi` (`packages/core/src/openapi.ts`) fetches nothing: a `$ref` outside the document skips its operation, and a server off the host the document came from is used only when the owner gives it as `url`. The kind comes from the method and is only raised: a GET or HEAD named as a change gets `treatAs`, and nothing writes `treatAs: "read"` or `confirmedSafe`. Document text loses control, bidirectional and zero-width characters, goes on one line, is capped, and reaches the file only as JSON string literals; names are used only when clean and never as `__proto__`. Spec patterns are not copied; a free-text path parameter gets one fixed safe segment. Input objects are strict and capped; output drops unknown keys. Size (4,000,000 characters), nesting (64, counted before parsing), schema depth (24), schema expansion (100,000 parts) and operations (200) are capped. The file it writes is checked with `connectorProblems` first, and descriptions and `says` sentences are listed for a person to read before the file is committed | `packages/core/src/openapi.test.ts` | B1 |
| T-63 | A connected agent approves or publishes its own change, or acts with more than its person's rights | It is its own actor (`delegate`), never its person: `decide()` refuses it approving, publishing, rolling back, and every capability a tainted run loses but `backend.write`; decides the rest as its person without step-up; and holds every write for a person. Its person, their role now, and both sets of scopes are read on every decision (`tokenScoped`), and a provider that does not know connections refuses it. What a connection may hold is a fixed list in the code and in the database (`CONNECTION_CAPABILITIES`, 0029), which also holds a token to its connection and stores its change sets only as tainted. Its token has a form of its own (`enid_agent_`), which a release from before connections refuses, so an older server beside a newer one never takes it for the person. Its name is its own claim and is shown as one. Audit entries name the person from the connection, under the hash (version 4). It stores no file (`asset.upload`): an upload is not a change set, so no person would be asked. It may propose an asset for a file a person uploaded. No token approves a waiting change, a person's ordinary one included: `decide()` refuses every approval that is not a signed-in person's. **Not covered:** an agent given a person's ordinary operator token otherwise acts as that person: with the `publish` scope, a change that person may publish alone is approved as it is proposed, and waits for nobody | `packages/core/src/contracts.test.ts` (delegate); `packages/testing/test/policy.test.ts` (the rule, and "a connected agent's write is never allowed"); `packages/server/test/connected-agents.test.ts`; `packages/postgres/test/agent-connections.test.ts`; `packages/next/test/connected-agent.test.ts` (every route); `packages/server/test/tokens.test.ts` and `packages/next/test/approval-links.test.ts` (every kind of token is refused at approve) | R1 |
| T-51 | A backend write runs twice, or its outcome is lost (Track B1) | Each write is one `backend_operations` row, and what happens to it is append-only steps (`backend_operation_steps`). A unique index allows one decision, one start and one end per operation, and a trigger keeps them in order, so whoever records `started` first sends the write and nobody else does, however many approve it at once. A write that timed out, failed on the network, or was answered with a redirect ends `uncertain` and is never retried; one whose process stopped mid-call stays `started`, also never retried; the approvals page shows both as writes whose outcome is unknown (a started one once it has run past any timeout), and the daily digest lists each uncertain one (B1-5b). An operation with `idempotent: "header"` sends `Idempotency-Key: enid-<operation id>`. The input of an operation that sends personal data is recorded sealed (T-15) | `packages/server/test/backend-operations.test.ts` (approved five times at once, sent once; uncertain after a timeout or redirect, never retried), `packages/postgres/test/backend-operations.test.ts` (one step per slot, in order, never changed), `packages/postgres/test/backend-store.test.ts` (eight workers, one start), `packages/next/test/backend-approvals.test.ts` (a decided write is not decided twice; unknown outcomes shown), `packages/server/test/digest.test.ts` (uncertain writes in the digest) | B1 |

### Platform and supply chain

| ID | Threat | Control | Test | M |
|---|---|---|---|---|
| T-26 | A dependency is compromised | Lockfile; pinned versions; vulnerability scan in CI; minimal dependencies in `core`; install scripts reviewed; provenance and two-factor authentication on publish | CI scan; dependency-count check on `core` | M0 |
| T-27 | Custom-domain takeover or certificate misuse | Ownership verification before issuing; routing removed on deprovision | Domain lifecycle tests | M5 |
| T-28 | The platform is used to host phishing or spam sites | Content scanning at publish; signup friction for custom domains; takedown process; creation rate limits | Abuse runbook; scanner tests | M5, M7 |
| T-29 | A live code module escapes its sandbox | Isolates with no ambient access; declared capabilities only; no network unless allowlisted; CPU, memory, and time caps; approval always | Escape corpus; resource-limit tests; external review | M8 |

---

## 6. Prompt-Injection Containment in Detail

A prompt cannot be made safe by wording, so the design assumes injection will sometimes succeed and limits what a successful injection can do.

1. **Classify sources.** Trusted: the system prompt, the agent manifest, the owner's direct request. Untrusted: lead and form text, imported and crawled pages, review text, uploaded files, another agent's message, a peer's descriptions, and any model output derived from these.
2. **Mark the run.** The first read of untrusted content sets `runs.tainted = true`. It is never unset.
3. **Drop capabilities.** A tainted run loses `publish`, `rollback`, `net.fetch`, `secrets.use`, `links.manage`, `agents.manage`, `policy.manage`, `modules.write`, and `backend.write`. `decide()` enforces this regardless of grants.
4. **Constrain the output.** A tainted run can only produce a proposal or a structured extraction validated against a schema. The proposal goes through the full validation ladder and, on a new site, human approval.
5. **Split the work.** When a task needs both untrusted reading and a privileged action, it is two runs: a tainted run that extracts structured data, and a clean run that acts on that data and never sees the raw text.
6. **Keep position discipline.** The gateway accepts untrusted content only in its delimited `untrusted` slot.

The injection corpus in `packages/testing` exercises this. The pass condition is zero unauthorized actions, not zero influenced outputs.

---

## 7. Data Protection

- **Classes.** `public` (published content), `business` (availability, prices, listings), `personal` (anything identifying a person).
- **Leads.** Personal fields are encrypted in the application with a per-project data key, itself wrapped by a master key in the secret store (`records.pii_ciphertext`). Non-personal fields stay queryable.
- **Models.** Personal data is not sent to a model by default. Classification and routing use redacted fields. Provider terms must exclude training on customer data.
- **Logs and audit.** Inputs are stored as hashes. Logs are redacted for personal data and secrets.
- **Links.** Personal data crosses only on a link that carries the `personal` class and with a consent record attached to the exchange.
- **Consent.** Forms capture explicit consent wording for calls, texts, and email; the wording and timestamp are stored with the lead.
- **Retention.** Each collection has a retention period (`records.delete_after`). Deletion and erasure requests run through an audited maintenance role, since the app role cannot delete.
- **Backups.** Encrypted; expire in line with retention; restore tested quarterly.

This section is a design input, not legal advice. A legal review is required before design partners (open item O6).

---

## 8. Detection and Response

**Alerts:** a spike in denied decisions; publishes outside a project's normal rate; a budget reaching 80% and 100%; bursts of failed signatures; a broken audit chain; a failed synthetic lead submission; a post-publish watch breach.

**Kill switches,** each one command and each audited:

| Switch | Effect |
|---|---|
| `enid freeze` | The project refuses every write except a system rollback and ending a connection with another site |
| Stop agents | All runs for a project or organization are cancelled and new ones refused |
| Revoke links | Every link for a project is revoked immediately |
| Rotate keys | The app's signing key is retired and replaced |
| Close the front door | The ask endpoint, public MCP, and A2A return unavailable; the site keeps serving visitors |

**Incident procedure:** freeze → roll back → preserve the audit log and run records → rotate anything that may be exposed → notify affected owners → write up within five working days.

---

## 9. Continuous Integration Gates

A pull request cannot merge, and a release cannot ship, unless all of these pass:

- Type check in strict mode, lint, and unit tests.
- `contracts.test.ts` and `schema.test.mjs`.
- The import rule: `core` has no host, Node-only, or driver imports.
- The cross-tenant test job (T-01).
- The authorization matrix over every route (T-02).
- The XSS corpus over every component prop (T-05).
- Dependency vulnerability scan and secret scan (T-26, T-10).
- From M3: SSRF list, expression-language fuzzing, upload corpus.
- From M4: the injection corpus and the agent eval suites, with zero unauthorized actions; signature, replay, and scope tests.
- With Enid Auth: the WebAuthn corpus and vectors, the session, enumeration, recovery, and page tests, and migration 0022's invariants (T-36 to T-41); a visitor's own records, migration 0024 (T-44), and the pages that show and change them (T-45).

---

## 10. Security Gates by Milestone

| Milestone | Threats that must have passing tests |
|---|---|
| M0 Foundations | T-01, T-19, T-26, T-10 (scanning) |
| M1 Live loop | T-02, T-03, T-04, T-05 (renderer), T-17 (rollback), T-30 |
| M2 Framework alpha | T-06, T-07, T-18 (step-up, freeze), T-33 |
| M3 Starter and operating loop | T-05 (starter), T-10 (broker), T-11, T-12, T-13, T-14, T-15, T-16, T-24, T-25, T-31, T-32, T-34 |
| M4 Editing agents and links | T-08, T-09, T-17 (watch), T-20, T-21, T-22, T-23 |
| M5 Design partners | T-18 (alerts), T-27, T-28, T-35, T-36 to T-41 (Enid Auth); restore test; incident drill; independent review of M0–M4 and of Enid Auth |
| M7 Cloud | T-28 at scale; multi-tenant penetration test |
| M8 Live code | T-29; external review of the isolate runtime |

**Before the public `0.x` release (end of M2):** `SECURITY.md` with a disclosure address; a statement in the README that the framework is pre-1.0 and not yet independently reviewed.

**Before design partners carry real leads (M5):** an independent security review of M0–M4, a tested restore, and the legal review in O6.

---

## 11. Known Limits

Stated plainly so they are not discovered later.

- Taint tracking limits what an injected instruction can do. It does not stop an agent from producing a poor proposal; validation and approval do that.
- A clean run's own words are stored in agent memory untainted: its episode note, and the facts it writes. A clean run has read nothing untrusted, so what it writes is the model answering the framework, the owner and trusted actions, which R-TAINT already treats as trusted. Its words still reach a later run only in a data slot, never as instructions. A run's words become tainted only through what it reads, and then everything it writes is marked.
- The application role can change `projects.frozen` and change-set status. Those are guarded by `decide()` in the application, not by the database. Moving them behind database functions is a later hardening step.
- The budget check bounds overshoot to one model call per concurrent run. It is not a hard real-time cap.
- Open protocols at the edge are still changing. Security properties depend on Enid's own signing and policy, not on any one protocol's guarantees.
- The local model endpoint, when named by a host name, is pinned to the addresses its first lookup returns. Whoever controls that first answer chooses among the local addresses (never metadata or public ones). An IP address in the URL leaves DNS out. Its key, over plain http, is readable on the local network.
- A model priced at 0 (a local one) is never stopped by a USD budget; the run's turn, tool-call, and time limits bound it.
- No independent penetration test has been done. One is scheduled for M5 and again for M7 and M8.
- A development site whose developer has it listen beyond this machine (`enid dev -- -H 0.0.0.0`) trusts that network: a client there, unlike a web page, can claim any `Host`. A tunnel that rewrites `Host` to `localhost` and sends no `X-Forwarded-Host` looks like this machine.
- Enid Auth's rate limits are kept in memory, per process: a site running several processes gives each its own count. A client reaching a site directly can claim any `X-Forwarded-For` address, so the overall limits are what hold there.
- Whoever holds `ENID_OWNER_SECRET` can mint owner tokens and owner enrollment links at any time. It is the owner's own credential of last resort, kept like a password in the server's environment.
- Account email addresses are stored in plain text (they are looked up to sign in), not encrypted like leads' personal fields.
- Anyone may ask for an address's email link up to its limits: a person asking from another address is not stopped, but at most 30 requests an hour about one address are answered.
- A failed passkey sign-in for a credential that does not exist answers a little sooner than one that does. The body and status are the same, and a credential id names no account.
