# Connectors that keep working, and agents that sign in

**Status: proposed on 2026-12-16, for the owner's decision. Design only: no code, no migration. It changes no rule in AGENTS.md and no line of `contracts.ts`. It asks for four decisions (§4) about where two goals sit in BUILD_PLAN.**

The owner's goal for connectors (Track B1, `docs/proposals/2026-12-14-connectors.md`) goes past "connect a backend":

1. **Self-maintaining APIs.** When a connected backend changes or starts failing, an agent notices, works out the fix, and proposes it for approval. Nobody has to find out from an angry customer.
2. **Agents that sign in and manage things.** An outside agent (Claude, or any MCP client) signs in to the app as itself, gets only the permissions the owner gives it, and does real work through the app's actions and its connectors, not only edits to the site.

Most of both is already designed or built. This note says what exists, what is missing, and where the missing parts should go. It builds nothing ahead of the plan.

## 1. What already exists

| Need | Exists | Where |
|---|---|---|
| Find a regression without a model | API Monitor probes, action contracts, per-action telemetry | M3-11; SPEC §19.2 |
| Diagnose and propose a fix | API Maintenance agent: traces and history, a failing regression test on synthetic fixtures, then a change set (data) or a pull request (code, D19) that it never merges | M4-13; SPEC §19.3; `CodeChanges.openPullRequest` |
| Probe a connector | A read operation may declare `monitor` input | B1-2 (`defineConnector`) |
| See a backend that added fields | `extraKeys: "drop"` removes unknown keys and returns them as `dropped` | B1-4 (`callConnector`) |
| Connector maintenance as a planned item | "API Monitor probes and API Maintenance schema updates for connectors" | Track B2 (after week 12) |
| People sign in | Enid Auth: passkeys, sessions, step-up | Identity Phase 1, merged (enidjs/enid#1) |
| Agents call with a token | Operator tokens, scoped, minted by a signed-in person; the operator MCP endpoint requires one | M2-4; SPEC §11.1 |
| Agents sign in as themselves | OAuth 2.1 authorization server, agent registration, DPoP-bound tokens, the one-hop `delegate` actor in `decide()`, its tokens on the MCP endpoint and the API | Identity Phase 2: built on the local branch `claude/identity-phase-2` (parts 2.1 to 2.5, each reviewed). Not pushed: its plan waits for the outside security review of the design (I5) |
| Agents' permissions beyond "every write waits" | Levels, floors, the Permission Center | Identity Phase 3: designed, not built |
| A connector's writes for outside agents | Approval-gated, at most once, per-operation grants | B1-5, B1-5b |

## 2. Self-maintaining connectors: what is missing

The loop exists for the app's own actions. Four things are missing for connectors.

1. **Signals from real calls.** Today only probes reach the API Monitor. A connector's real calls also say when the backend changed: `bad_response` (the answer no longer matches `output`), `http_error` 404 or 410 (an endpoint moved), `dropped` keys (new fields). Proposed: count them per operation and per day, by code, with no request or response body. This is deterministic and uses zero tokens (rule 11).
2. **Drift in the published description.** Many backends publish their OpenAPI document. Proposed: a scheduled task re-reads it through the egress guard, parses it with the B1-3 importer (a parser of untrusted input), and compares it with the connector file. The result is a typed diff: operations added, removed or changed, and fields added, removed or retyped. It also uses zero tokens.
3. **The fix is a pull request, not a change set.** A connector's definition is code by design: hosts, sign-in and operations never come from the graph (connectors proposal §7; rules 13 and 14). So the API Maintenance agent proposes a pull request to `connectors/<name>.ts` with a regression test built on a synthetic fixture (never a real response), through the existing `CodeChanges` port. A person merges it. What the owner approves as a change set is limited to grants and allowances (data).
4. **What a maintenance pull request may change.** Proposed limits, checked in code on the pull request's diff before it is opened:
   - **May:** add an output field, make an output field optional, update a description, adjust a path the description says has moved.
   - **Never:** add an operation, change `url`, `hosts` or `signIn`, lower a kind, widen an input, or change `says`. A field that turns an output into free text is flagged, because it changes taint (T-47).
   - **Grants are never carried over silently.** A renamed or removed operation ends its grants and allowances, and the pull request says so in a sentence.
   - **Consequential semantics** (money, consent, personal data) are never changed by an automatic repair (SPEC §19.3).

Once those four parts exist, "the billing API added a field and every invoice call started failing" becomes: the Monitor counts `bad_response`, the drift check finds the new field, and the agent opens a pull request that adds it to `output`, with a test. The owner gets one notice and one pull request to merge.

## 3. Agents that sign in: what is missing

The machinery is designed and mostly built. What is missing is placement.

1. **Enid Identity Phases 2 to 4 are not in BUILD_PLAN.** Phase 2 is built on a branch and waits for its outside review; Phases 3 and 4 are designed only. Proposed: add them as their own track, in that order, with Phase 2's review as its gate.
2. **B1-7 overlaps Phase 2.** B1-7 says "the OAuth flow MCP clients use, confirmed or built". Phase 2 is that flow. Proposed: B1-7 does not build a second one. It has two parts:
   - **(a), now:** connector operations on the operator MCP. Access is by operator tokens (M2-4) whose scopes name exact operation ids. `enid invite claude` mints one for the owner to approve, so Claude can connect during the beta without new sign-in code.
   - **(b), after Phase 2 merges:** the endpoint also accepts Phase 2's `delegate` tokens. A delegate's scopes are action ids, so connector operation ids (`billing.sendReminder`) fit without a new concept.
3. **"Managing things" needs no new authority.** It means the app's own actions, connector operations, and the operator tools (history, check, rollback, freeze, propose, preview, publish), each listed to an agent only within its grants. A delegate never publishes or rolls back, and its writes wait for approval until Phase 3 adds levels. No capability is added and no rule is loosened.

## 4. Decisions for the owner

- **M1. Placement of connector maintenance (§2).** Recommended: a short track, **B1.5**, right after B1-8 and before B2's pages: real-call signals, the drift check, maintenance pull requests, and the limits in §2.4. It is the "self-maintaining APIs" headline, and its pieces already exist. Alternative: leave it in B2, after week 12, as planned.
- **M2. The fix is a pull request (§2.3).** Recommended: yes. Connector definitions stay code, and only grants and allowances are change sets. The alternative, schemas in the graph, is what the connectors proposal refused (§7).
- **M3. Enid Identity Phases 2 to 4 in BUILD_PLAN (§3.1).** Recommended: add them as a track, gated by Phase 2's outside review.
- **M4. B1-7 reuses Phase 2 (§3.2).** Recommended: B1-7(a) ships with operator tokens during the beta, and B1-7(b) waits for Phase 2. The alternative, an OAuth flow built for B1-7, would be a second authorization server to secure and review.

Nothing in this note is built until the owner decides. Each part then gets its own pull request, with tests and, where it touches security-critical code, human review.
