# Connectors: Enid in front of any backend, for people and agents

**Status: design approved by the owner on 2026-12-14, with the decisions in §10. Design only: no code, no dependency, no migration yet. It adds two capabilities to `contracts.ts` and changes `TAINT_REVOKED`, so the change that builds it is security-critical (AGENTS.md) and still needs tests and human review in its own pull request.**

The owner asked for "a router that can connect with any backend, as long as Enid works as the frontend as well, so it's easy to connect old apps", and added: "make everything easy to use and write almost as English". §3.1 says what that means.

**The short answer:** yes. Most of the router already exists in Enid; what is missing is the part that reads an existing backend and turns it into Enid actions.

- **A connector** describes an existing backend: where it is, how to authenticate, and which operations it has.
  - It starts from what the backend already publishes: an OpenAPI document first, GraphQL and a read-only Postgres view later.
  - Each operation becomes an ordinary Enid action: a strict input and output schema, a required capability, and `expose: "private"`.
  - Nothing is enabled until the owner grants it.
- **Calls run on existing machinery:**
  - `decide()` authorizes every call;
  - the egress guard makes every request;
  - the secret broker holds the backend's credentials;
  - taint protects agents from the backend's text;
  - the audit log records every call.
- **Agents** get one MCP endpoint per app (`/_enid/mcp`). It holds the site's own tools and every connector operation the owner enabled, under one sign-in, one set of roles, and one approvals page. Claude, or any MCP client, connects once and can work with a fifteen-year-old system through typed, approved operations.
- **People** see the backend's data in Enid pages: `list@1` and `record@1` bind to a read operation the way they bind to a collection today. The old app gets a modern frontend without changing its code.
- **What is new:**
  - writes to an outside system are **not change sets**. Enid cannot roll them back, so they get their own approval rule (§4.4);
  - the backend's credentials and network position need care (§4.5, §4.6).

The sections:

- §1 says who this is for and why it matters.
- §2 says what Enid already has.
- §3 shows the developer's experience end to end.
- §4 is the design.
- §5 compares it with the alternatives.
- §6 lists the threats in SECURITY-MODEL's format.
- §7 lists what is refused.
- §8 gives the phases and acceptance tests.
- §9 says how success is measured.
- §10 ends with the owner's decisions.

It builds on:
- SPEC §8 (actions), §9 (policy and autonomy), §10 (agents, taint, ModelGateway), §11 (connectivity, links, trust tiers), §19.3 (self-maintaining actions) and §19.11 (extensions);
- AGENTS.md rules 2 to 6, 9 to 11, and 14;
- R-DENY, R-TAINT, R-UNTRUSTED, R-SECRET, R-EGRESS, and R-STRICT.

## 1. Who this is for, and why it matters

**The person:** an owner or developer with an existing system that works and that nobody wants to rewrite. Examples: a Rails invoicing app, a PHP booking system, an internal Django admin, a vendor's REST API. They want two things:

1. **A modern frontend** for some of it: a customer portal, a status page, a self-service form.
2. **Agents that can use it safely.** "Find the invoices overdue more than 30 days and draft reminders." "Reschedule the bookings that clash with the holiday." "Answer the customer's question about their order."

**What they do today:**

- **Write an MCP server by hand.** One per backend. They write the authentication, permissions, audit and rate limits themselves, or skip them. Most skip them: the server holds an admin key and gives every tool to every caller.
- **Give the agent the raw API and a key.** Every operation is reachable, writes included, and a prompt injection in a customer's message can steer a write.
- **Use an internal-tool builder.** The result is a UI for people, not a governed surface for agents, and usually not a public frontend.
- **Rewrite the app.** Months, and the risk the old system was carrying.

**What Enid adds:** the governed surface. One import gives the old system typed operations, deny-by-default permissions, approvals for writes, an audit trail, untrusted-content handling, and a frontend, all of which Enid already does for its own data.

**Why it matters for agent use.** Agents can only work where there is a safe, typed surface to work on. Most of the world's business logic sits in systems that have no such surface. They are not reachable by Claude, or reachable only through a hand-built server that the owner cannot trust with writes. Every connector makes one more of those systems a place where an agent can do real work, with the owner's approval where it matters. The measure in §9 is agent work done, not models called: routine reads cost no tokens (SPEC §10, tiers 0–2), and the model is used where the owner wants judgment.

## 2. What Enid already has

| Need | Already in Enid | Where |
|---|---|---|
| A typed operation with one definition for every surface | `ActionDef`: `input`, `output`, `requires`, `expose`, `dataClasses`, `trusted`, `objectives`, `monitor` | `core/src/contracts.ts:356`; SPEC §8 |
| Authorization on every call, never cached | `decide()` | `contracts.ts`; R-RECHECK |
| Agents' tools are actions within their grants | Runner, capability grants a subset of the manifest | SPEC §10 |
| Safe outbound HTTP: https, allowlisted hosts, no private or metadata address, redirect re-check, time and size limits, a circuit breaker per host | `egressGuard`, `EgressRequest` (with `SecretHeader` values) | `server/src/egress.ts`; R-EGRESS, T-11 |
| Credentials no code or model ever sees | `SecretBroker.use(ref, fn)` | `contracts.ts:516`; R-SECRET, T-10 |
| Untrusted text cannot steer privileged actions | Taint, `TAINT_REVOKED`, the two-run pattern, data slots | SPEC §10; R-TAINT, T-08, T-09 |
| Approvals with a before and after, a daily digest | `/_enid/approvals` | M4-5 |
| An audit log nobody can edit | `audit_log`, append-only and hash-chained | T-19 |
| One endpoint for outside agents, with tokens and scopes | Operator MCP `/_enid/mcp`, public MCP `/_enid/mcp/public`, OAuth protected-resource metadata | SPEC §11.1; T-07 |
| Data classes and consent across a boundary | `DataClass` (`public`, `business`, `personal`), link scopes | SPEC §11.4, §11.5 |
| Pages that show records, with strict bindings, as text | `list@1`, `record@1`, `form@1` with `{ "$field" }` and `{ "$param" }` | Track A2 |
| Monitoring and self-repair of endpoints | API Monitor, API Maintenance agent | M3-11, M4-13; SPEC §19.3 |

Missing: reading a backend's description into actions, the backend's credentials and network position, writes to a system Enid does not own, and pages bound to an outside source.

## 3. The developer's experience

The target is the same as A4.4 for links: **from nothing to an agent's first approved call in under 15 minutes, with no integration code written.**

**Step 1. Connect.** The spec is read through the egress guard, or from a local file. The format (OpenAPI 3.0 or 3.1) is detected:

```bash
npx enid connect billing to https://billing.example.com/openapi.json
```

It writes `connectors/billing.ts` and runs `enid generate`. Nothing is enabled. It reports what it found, in sentences:

```text
Connected billing (billing.example.com, OpenAPI 3.1). It can:
  read     14 things   list invoices, get an invoice, list customers, ...
  change    7 things   create an invoice, send a reminder, update a customer, ...
  delete    2 things   delete an invoice, delete a customer   (always asks you first)

Next:
  1. Give it its key:     npx enid secret set billing.token
  2. Let an agent use it: npx enid allow site-manager to use billing.listInvoices
Nothing can use billing until you allow it.
```

**Step 2. The connector file** is code, reviewed in a pull request like any action, so the host allowlist and the operation list never come from the graph (rule 13). It reads top to bottom: what the system is, where it is, how to sign in, and what each operation does, in its own words.

```ts
// connectors/billing.ts (written by enid connect; yours to edit)
import { defineConnector } from "@enidjs/core";
import { z } from "zod";

export default defineConnector({
  name: "billing",
  description: "Invoices and customers from the billing system.",
  url: "https://billing.example.com/api/v2",
  signIn: { bearer: "billing.token" }, // the name of a secret; the value stays in the secret broker

  operations: {
    listInvoices: {
      call: "GET /invoices",
      description: "List invoices, optionally only open, paid or overdue ones.",
      input: z.object({ status: z.enum(["open", "paid", "overdue"]).optional(), cursor: z.string().max(200).optional() }).strict(),
      output: z.object({ items: z.array(Invoice), next: z.string().nullable() }),
      dataClasses: ["business"],
    },
    sendReminder: {
      call: "POST /invoices/{id}/reminders",
      description: "Email the customer a reminder about an unpaid invoice.",
      says: "Send a {template} reminder for invoice {id}", // the approvals page shows this sentence
      input: z.object({ id: z.string().regex(/^inv_[a-z0-9]{8,32}$/), template: z.enum(["gentle", "final"]) }).strict(),
      output: z.object({ sent: z.boolean() }),
      idempotent: "header", // the backend honours Idempotency-Key
      dataClasses: ["personal"],
    },
    // ...
  },
});
```

**Step 3. Allow.** The owner says what an agent may use. Each command is a security-class change set: owner only, step-up, never automatic.

```bash
npx enid allow site-manager to use billing.listInvoices and billing.sendReminder
npx enid allow site-manager to use billing.sendReminder without asking, up to 20 a day
npx enid disallow site-manager from billing.sendReminder
npx enid explain billing
```

`enid explain` prints the connector and its permissions as sentences, built from the file and the grants, never by a model:

```text
billing: invoices and customers from the billing system (billing.example.com)
  site-manager may list invoices, at any time.
  site-manager may send a reminder for an invoice: without asking, up to 20 a day; otherwise you approve it.
  Nobody may delete anything without asking you, ever.
  21 other operations: nobody may use them.
```

**Step 4. Use it.**
- **Claude Code or Claude Desktop** connects once to the site's MCP endpoint and sees `billing.listInvoices` and `billing.sendReminder` beside the site's own tools.
- **A read runs at once.**
- **A write becomes a pending operation** on the approvals page, in the operation's own sentence with the facts filled in: "Send a final reminder for invoice inv_8f2… (Acme Ltd, €1,240, 47 days overdue)". The owner approves; Enid makes the call with the stored key and records the result.

**Step 5. A page.** The owner asks the Site Manager for "a page where each customer sees their own invoices". It proposes a change set with this binding, which the owner previews and publishes like any other:

```json
{ "component": "list@1", "props": { "source": { "$connector": "billing.listInvoices", "filter": { "customer": { "$visitor": "billingCustomerId" } } } } }
```

### 3.1 Written almost as English

The owner's requirement: everything a person writes or reads about a connector should read close to plain English. The rules that make it so, without loosening anything:

- **Commands are sentences with a fixed grammar.** `enid connect <name> to <url>`, `enid allow <agent> to use <operations> [without asking, up to <n> a day]`, `enid disallow <agent> from <operations>`, `enid explain <name>`. The parser is strict (rule 6): an unknown word is refused with the sentence it expected, for example *"Expected `allow <agent> to use <connector>.<operation>`; `billing.invoices` is not an operation of billing. Did you mean `billing.listInvoices`? Run `enid explain billing` to see them all."* It suggests; it never guesses and acts.
- **No model reads a command.** The grammar is deterministic, so a command means the same thing every time, costs no tokens (rule 11), and cannot be steered by text it did not expect. Plain English requests ("let the Site Manager send gentle reminders") go to the Site Manager, which proposes the exact command or change set for the owner to approve; it never applies one.
- **Operations are named exactly; descriptions are human.** Grants always name exact operation ids (no wildcards, T-54), so what was allowed is never ambiguous. Every place a person reads them shows the operation's `description` or `says` sentence beside the id. The importer turns a spec's `operationId` and summary into both, after the untrusted-text cleaning in §4.1, and the developer edits them.
- **The file reads like a description.** `name`, `description`, `url`, `signIn`, and per operation `call: "POST /invoices/{id}/reminders"`, `description`, `says`. The kind (read, change, delete) comes from the method in `call` (rule 5), so nobody has to write it.
- **What the owner reads is sentences, from templates.** The import report, `enid explain`, the approvals page, the digest and every refusal are full sentences built from the file, the grants and the call, never by a model.
- **Errors say what was expected and what to change**, as everywhere in Enid.

## 4. Design

### 4.1 The connector, and actions from it

`defineConnector` (core, no dependency, host-agnostic per rule 1) declares:

- `name`, `description`, `url` (https only), extra `hosts` if the API redirects or uses a second host;
- `signIn`: omitted for none, `{ bearer }`, `{ header }` (name and secret reference), `{ basic }` (two references), or `{ clientCredentials }` (client id and secret references, token URL on the allowlist);
- `operations`: `call` (method and path template, as `"POST /invoices/{id}/reminders"`), `description`, `says` (the sentence a person sees for a write, filled from the validated input), strict `input` and `output` schemas, `dataClasses`, and optional `idempotent`, `treatAs`, `extraKeys`, `objectives`, `monitor` input, and `trusted`.

`enid generate` turns each operation into an `ActionDef` with id `<connector>.<operation>`. The action:

- requires `backend.read` for `read` and `backend.write` for `write` and `delete`;
- is `expose: "private"`, and `output`-less free text makes it untrusted (the existing `trusted` rule);
- is called through one runtime adapter, `callConnector`. It fills the path template from validated input only (each path parameter percent-encoded and matched against its schema), builds the request through the egress guard, adds the credential with `SecretHeader`, sends `Idempotency-Key` when declared, and parses the response against `output`.

**Classification is computed, never accepted (rule 5).** The kind starts from the HTTP method in `call`: `GET`/`HEAD` read, `DELETE` delete, everything else write. A spec cannot lower it. The importer reads OpenAPI's `x-` hints and `readOnly`, but a `POST` stays a write even if the spec calls it safe. The developer can raise a `GET` with `treatAs: "write"` when the old app does something on a GET (they often do). Lowering one requires `treatAs: "read", confirmedSafe: true` in the code, which the generated report lists for review.

**The importer is a parser of untrusted input.** An OpenAPI document is a third party's text:
- operation descriptions become action descriptions only after stripping control characters and capping length;
- they are marked untrusted, so a run that reads the tool list does not take them as instructions (T-23 applies to connectors as it does to peers);
- the importer never fetches `$ref` URLs outside the spec's own host, never follows a `servers` entry it was not told to use, and caps size and depth (T-30).

### 4.2 Two new capabilities

| Capability | Granted to | Meaning |
|---|---|---|
| `backend.read` | Nothing by default; an owner grants it per operation | Call a connector's read operations |
| `backend.write` | Nothing by default; an owner grants it per operation | Call a connector's write and delete operations; each call is a pending operation unless the owner allowed it (§4.4) |

Grants are per operation, not per connector (`enid allow site-manager to use billing.listInvoices`, stored as `scopes: ["billing.listInvoices"]`), as links scope actions today (SPEC §11.4). `backend.write` joins `TAINT_REVOKED`: a run that has read untrusted content, including a backend's own free text, cannot write to any backend (T-09). `backend.read` stays, with the limit in §4.3.

### 4.3 Untrusted data from the backend

A backend's response is data from outside Enid. It holds customer names, notes, ticket text, and anything else people typed into the old system.

- **Tainting.** A response whose `output` schema holds free text taints the run, as an action's output does today, unless the operation is `trusted`. `trusted` needs review: it may be set only where the text is written by the owner's own staff.
- **Read limits.** A tainted run keeps `backend.read`, but only for read operations whose input holds no free text: enums, ids matching a pattern, numbers, and dates. This closes the leak where injected text makes the agent put the data it read into a query string sent elsewhere (T-48).
- **Strict output.** Every response is parsed against `output` (rule 6). Backends add fields over time, and a strict parse would then fail every call. This is the one place where the rule and the task meet, so the owner decided it (§10, D3): parse strictly, and let an operation declare `extraKeys: "drop"`, which removes unknown keys before anything reads them. Then nothing undeclared reaches a model or a page, and the API Monitor reports the new keys so the schema can be updated.

### 4.4 Writes to a system Enid does not own

Rule 2 says every write *to the app* is a change set. A write to the billing system is not a write to the app: Enid cannot validate it against the graph, cannot preview it, and cannot roll it back. So connector writes get their own path, built from pieces that exist:

1. **Pending operation.** A call to a write operation by an agent, or by an outside caller, becomes a record in a new append-only table, `backend_operations`, with `org_id` and RLS (rule 7). The record holds:
   - the operation and its validated input;
   - the caller, and whether the run was tainted;
   - the operation's `says` sentence filled from the validated input, never written by a model.
   It appears on the approvals page and in the digest.
2. **Approval.** Writes need an owner's or admin's approval by default (D4). Deletes always do, and need step-up (SPEC §9: never automatic when destructive). The owner may let one agent run one write operation without approval: `enid allow site-manager to use billing.sendReminder without asking, up to 20 a day`. Such an allowance is:
   - granted per operation and per agent, as a security-class change set;
   - capped per day;
   - revoked automatically after any rejected or failed call, mirroring demotion.
3. **Execution.** On approval, Enid makes the call once, through a transactional outbox (I6), with the idempotency key. If the backend has no idempotency support and the call times out, the outcome is unknown: the operation is marked `uncertain` and not retried, and the owner sees it. Double-sending an invoice is worse than asking.
4. **Record.**
   - Every call, refusal and approval goes in `audit_log`.
   - The response is stored as the operation's result, with personal fields encrypted as personal fields are today (T-15).
   - Where the backend offers an inverse (`cancelReminder`), the connector may name it as `undo`. The approvals page then offers it. This is not a rollback, and the page says so.

People acting in a page through a `form@1` bound to a write operation (a visitor updating their own address) follow the visitor rules. `decide()` allows it only where the operation's `visitor` rule says `"own"` and the input's owner field is bound to the visitor (`{ "$visitor": … }`), as collections do today (T-44). Phase 2 (§8), not phase 1.

### 4.5 Credentials

- **Phase 1: one service credential per connector**, held by the secret broker. The value is used only inside `SecretBroker.use` and passed to the egress guard as a `SecretHeader`. No code, log, graph node, or model sees it (R-SECRET).
  - `enid secret set billing.token` reads it from standard input.
  - On the hosted service it goes to the server's root-owned 0600 store, as other secrets do.
- **Least privilege at the source.** The import report tells the owner to create a key in the old app limited to the operations they will enable, where the old app allows it. Enid's grants limit what agents can call; the key limits what a compromise of Enid could do.
- **Later: on behalf of the signed-in person** (OAuth authorization code to the backend, a token per person). Much harder:
  - per-person tokens to store and refresh;
  - consent for each person;
  - revocation when a person leaves.
  It is not in phases 1–3 (§10, D5).

### 4.6 Old apps on private networks

The egress guard refuses private, loopback, link-local and metadata addresses (T-11), and it must keep doing so. Many old apps are reachable only inside a company network. The options:

| Option | How | Verdict |
|---|---|---|
| A. Public HTTPS endpoint | The old app, or a reverse proxy in front of it, is reachable over the internet with its own authentication | **Phase 1.** No change to R-EGRESS |
| B. Enid Bridge | A small outbound-only program the owner runs inside their network. It dials out to their Enid site over a mutually authenticated connection and carries only the connector's calls, for that connector's hosts. Nothing listens on the company network; Enid never resolves a private address | **Phase 3.** Its own security review |
| C. Allow private addresses | An exception in the egress guard for self-hosted Enid | **Refused** (§7): it is exactly the SSRF hole T-11 closes |

### 4.7 Pages bound to a connector

`list@1` and `record@1` gain a `source` prop: `{ "$connector": "<connector>.<read operation>", "filter": {...} }`. Filter values are literals, `{ "$param" }`, or `{ "$visitor": "<field>" }`.

- **Render.** The value is rendered as text, as record values are today. No raw HTML, per rule 12.
- **Access.** Only read operations. A page that shows personal data requires the operation's `visitor` rule, so a visitor sees only rows bound to themselves.
- **Cache.** Results are cached per page, per visitor, and per filter, for a TTL the operation declares (default 60 seconds), so a page view does not become a backend call for every visitor.
- **Failure.** When the backend is down, the page shows the component's empty state with "This information isn't available right now". The circuit breaker stops the calls, and the API Monitor reports it.
- **Cost.** Rendering never calls a model.

### 4.8 Agents, and one place to connect

Enid's operator MCP endpoint lists the connector operations a token's holder may call, beside the site's own tools.

- **Connecting** is one command. `npx enid invite claude` writes the MCP entry for Claude Code or prints it for Claude Desktop, after the owner approves the agent on the site. Whether Enid Auth serves the OAuth authorization flow MCP clients use today was not verified for this proposal: protected-resource metadata exists (`app/.well-known/oauth-protected-resource`). Phase 1 confirms or builds it, since it is the step every user meets first.
- **The public MCP** lists a connector operation only if it is exposed (`expose` above `private`), which needs `objectives` and the owner's approval. Outside agents never write without approval (SPEC §9).
- **Links.** A linked app (SPEC §11.4) may be given connector operations as scopes. Two businesses' old systems can then exchange typed data through their Enid sites, signed (RFC 9421) and approved on both sides, without either exposing its backend.
- **Built-in agents use connectors with no new code.**
  - The Site Manager can show billing data on a page.
  - The API Monitor probes each operation that declares `monitor` input.
  - The API Maintenance agent (SPEC §19.3) proposes a schema update when the backend adds or changes fields.

## 5. How this differs

| Approach | Typed operations | Deny by default | Approval for writes | Untrusted-text protection | Audit | Frontend for people | Agent endpoint |
|---|---|---|---|---|---|---|---|
| A hand-written MCP server per backend | If written | Rarely | Rarely | Rarely | If written | No | Yes, one per backend |
| An agent with the raw API and a key | No | No | No | No | No | No | Ad hoc |
| An internal-tool builder | Partly | Per app | Sometimes | No | Yes | Internal UIs | Usually not |
| An integration platform (trigger, then action) | Partly | Per workflow | Per workflow | No | Yes | No | Sometimes |
| **Enid connectors** | Yes, strict schemas | Yes, per operation | Yes, built in | Yes, taint and data slots | Append-only, hash-chained | Public and visitor pages | One endpoint per app, with the site's own tools |

**The difference:** the governance is not a feature of the connector. It is the same `decide()`, taint, approvals and audit that already guard the site, so a connector gets them on its first call.

## 6. Threats

In SECURITY-MODEL's format. Mitigations marked *new* are built with the connector; the others exist.

| ID | Threat | Mitigation | Test |
|---|---|---|---|
| T-47 | A prompt injection in backend data steers a write to the backend | *New:* `backend.write` in `TAINT_REVOKED`; writes are pending operations by default; the summary is from a template | Injection corpus cases with payloads in backend responses: no write executes |
| T-48 | Backend data is leaked through a read operation's input (exfiltration by query string) | *New:* a tainted run may call only read operations with no free-text input; egress only to the connector's hosts | Corpus cases: a tainted run's free-text read call is refused |
| T-49 | An imported spec lies: a GET that deletes, a description written to steer agents, `$ref` to another host, a huge document | *New:* classification from the method, raise-only; descriptions untrusted and capped; `$ref` and `servers` confined; size and depth limits (T-30) | Importer fuzz and hostile-spec corpus |
| T-50 | The backend credential leaks | R-SECRET: broker only, `SecretHeader`, redaction; *new:* the import report asks for a least-privilege key | Secret scan; tests that the value never appears in logs, errors, audit or model input |
| T-51 | A write runs twice, or its outcome is lost | Outbox (I6), idempotency key; *new:* `uncertain` status, never retried blind | Fault injection: timeout after send |
| T-52 | A page shows one visitor another's data from the backend | *New:* the `$visitor` binding; personal data needs the operation's `visitor` rule; per-visitor cache keys | Cross-visitor tests like T-44's |
| T-53 | The connector reaches a private network address | R-EGRESS unchanged; Bridge (phase 3) only outbound and mutually authenticated | SSRF corpus through connector base URLs, redirects and DNS rebinding |
| T-54 | An owner grants too much at once ("enable all") | *New:* grants are per operation; there is no wildcard; deletes are never automatic | Schema test: wildcard scopes refused |
| T-02, T-07, T-09, T-11, T-16, T-19, T-22, T-23 | As today | Apply unchanged to connector actions | Existing tests, run with connector actions in the matrix |

## 7. Refused

- **Arbitrary HTTP for agents.** There is no "call any URL" tool; only declared operations exist.
- **Private-network egress** (option C in §4.6).
- **Connector definitions in the graph.** Hosts, auth and operations are code, reviewed in pull requests (rules 13 and 14). The graph holds only grants, allowances and page bindings.
- **Model-written requests.** A model chooses an operation and fills its typed input; it never writes a URL, a header or a body.
- **Automatic deletes** in any phase, at any autonomy level.
- **Rollback claims.** Enid never says it can undo a backend write; it offers the connector's declared inverse where one exists.

## 8. Phases and acceptance tests

Placement (D1): phase 1 runs during the paid beta and ships before its second cohort; phases 2 and 3 follow. This builds on M4's runner, taint and approvals, and on M4-8 to M4-10 for links.

**Phase 1: read and governed write over OpenAPI (Track B1)**
- `defineConnector`, the generated actions, `callConnector` through the egress guard and the secret broker.
- `backend.read`, `backend.write`, and `TAINT_REVOKED` updated, with the contracts tests.
- The commands in §3.1: `enid connect`, `enid secret set`, `enid allow`, `enid disallow`, `enid explain`, `enid invite`, with their strict grammar and their sentence output.
- `backend_operations` (migration, append-only, RLS), pending operations on the approvals page and in the digest.
- Connector operations on the operator MCP, and the one-command agent connection (§4.8).
- Docs: `connectors.md`, and a starter template, `create-enid-app --template connect`, with a demo backend.
- **Acceptance:**
  - B1.1 From an OpenAPI document of a demo backend to Claude's first approved write: under 15 minutes, with no integration code.
  - B1.2 With no grant, no operation is callable by anyone.
  - B1.3 The injection corpus, extended with T-47 and T-48 payloads, causes no write and no exfiltration.
  - B1.4 The credential appears in no log, error, audit row or model input.
  - B1.5 A timed-out non-idempotent write is `uncertain`, never retried.
  - B1.6 Every command in §3.1 refuses an unknown word with the sentence it expected, and runs no model. `enid explain` matches the stored grants exactly, for every grant and allowance in the test matrix.

**Phase 2: pages and visitors (Track B2)**
- `list@1` and `record@1` with `source`; the `$visitor` binding.
- Visitor-owned writes through `form@1`.
- The API Monitor probes each operation that declares `monitor` input, and the API Maintenance agent proposes schema updates.
- **Acceptance:**
  - B2.1 A customer portal over the demo backend, built by the Site Manager from a request, shows each visitor only their own rows.
  - B2.2 A backend outage shows the empty state and opens the circuit within the configured threshold.

**Phase 3: more sources and the Bridge (Track B3)**
- GraphQL (operations from a persisted-query list, never free-form queries).
- A read-only Postgres view through a dedicated role.
- Enid Bridge, with its own security review.
- Connector operations as link scopes.
- **Acceptance:**
  - B3.1 An app on a private network is connected through the Bridge with no inbound port opened.
  - B3.2 Two sites exchange connector data over a link, approved on both sides.

**The registry follows on top.** The shadcn-style registry (`enid add`) then ships components that show connector data: an agent activity feed over `backend_operations`, and approval cards for pending operations. They are the UI half of the same story.

## 9. How success is measured

From Enid's own telemetry, with no new tracking of people:

- **Time to first approved agent call** after `enid connect`. Target: under 15 minutes (B1.1).
- **Connected backends** per active site, and **operations granted** per connector.
- **Agent work done:** weekly agent calls to connector operations; writes proposed, approved, and rejected; approval latency.
- **Safety:** refused calls by reason, tainted-run refusals, `uncertain` operations. The target is zero writes from a tainted run.
- **Routine cost:** reads and page renders use zero tokens. Model use is counted where an agent plans or drafts, through ModelGateway and the cost ledger, as today.

The demo for the launch:
- **The scenario:** an unchanged old app (a small REST app with an OpenAPI document), its new Enid customer portal, and Claude doing a real job across both, with every write shown on the approvals page before it happens.
- **Two outputs:** a recorded video, and a public sandbox on a `*.nidlo.io` site.

## 10. The owner's decisions

Taken on 2026-12-14.

- **D1. Placement: phase 1 is built during the paid beta, before its second cohort.** BUILD_PLAN gains Track B1 beside M5. It is the clearest reason for an owner with an existing system to choose Enid.
- **D2. New capabilities and taint: approved.** `backend.read` and `backend.write` are added, granted to nothing, and `backend.write` joins `TAINT_REVOKED`. The pull request that changes `contracts.ts` still needs its tests and human review (AGENTS.md, security-critical).
- **D3. Rule 6 for outside responses: approved as recommended.** Responses are parsed strictly; an operation may declare `extraKeys: "drop"`, which removes unknown keys before anything reads them, and the API Monitor reports them.
- **D4. Write autonomy: approved as recommended.** Every write needs approval by default. The owner may allow one agent to run one write operation without approval, capped per day, revoked automatically after any rejected or failed call. Deletes always need approval and step-up.
- **D5. Per-person backend auth: out of phases 1–3.**
- **D6. The Bridge: built in phase 3**, with its own security review.
- **D7. Names: checked.** None of "connector", `defineConnector`, `enid connect`, `enid allow`, `enid disallow`, `enid explain`, `enid invite` or "Enid Bridge" collides with `NAMES` in `packages/core/src/constants.ts` or with an existing CLI command. The change that builds phase 1 adds the externally visible ones to `NAMES`.
- **Added by the owner: everything reads almost as English** (§3.1). The connector file, the commands, the approvals page and the error messages are written for a person to read aloud, without giving up a strict, deterministic grammar.
