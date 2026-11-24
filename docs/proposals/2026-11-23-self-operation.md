# Self-operation addendum (proposal, November 23, 2026)

**Status: merged.** This is the proposal as received, written under the earlier working name AgentWeb. It was merged into `SPEC.md` §19 and `BUILD_PLAN.md` version 2.2 on November 23, 2026, with these decisions (SPEC §18):

- **D17.** The features are built under the Enid name, in the milestones that already cover each one; M3 is finished first.
- **D18.** Autonomy defaults stay: a new site starts at L1 and earns more. Conservative, Balanced, and Advanced are the owner-facing names for L1, L2, and L3.
- **D19.** Agents repair data through change sets; for code they open a pull request with a failing test and the fix. Deploying code stays a human step.
- **D20.** The application graph in PostgreSQL is the digital twin; observed relationships supplement it.

Where the proposal and SPEC differ, SPEC governs. Its open questions became SPEC open items O7–O10 or are answered by the decisions above.

---

## 1. Strategic direction

Positioning: an open-source framework for self-operating software, paired with a fully managed creator platform and agent hosting cloud. Not primarily a prompt-to-website generator.

Its distinguishing proposition is that applications are self-describing, observable, and maintainable through native, typed capabilities. AI agents can operate and improve them within permissions, budgets, tests, and deployment controls. Routine user requests and application traffic run as conventional software without LLM inference.

Product audiences:

- Nontechnical owners: describe a product, launch it without configuring infrastructure, and use hosted agents to maintain it.
- Developers: use React/TypeScript, custom components, APIs, and extensions with familiar tooling; expose capabilities to agents automatically.
- Agent developers: create interoperable agents, workflows, modules, and integrations; publish free or commercial packages.

Foundational principles:

1. AI-native, not AI-dependent: ordinary page views, APIs, and workflows must not require LLM calls.
2. Everything is a typed capability that can be surfaced to UI, API, agents, and workflows subject to permissions.
3. Applications maintain an Application Digital Twin: a structured representation of components, entities, dependencies, policies, tests, metrics, and changes.
4. Everything important is observable, versioned, and testable.
5. Agents have scoped authority, budgets, audit trails, and approval rules.
6. Routine intelligence should become validated deterministic workflows where appropriate.
7. The framework is open and portable, with an optional managed hosting and agent execution product.
8. No-code and code are two interfaces over the same application runtime.

## 2. Flagship technical innovations

**2.1 Application Digital Twin / Universal Application Graph.** A queryable, versioned graph of pages, routes, components, templates and themes; data entities, schemas, relationships and migrations; API endpoints and typed actions; workflows, triggers and integrations; agents, tools, policies, permissions and budgets; tests, runtime metrics, traces and incidents; deployment versions and improvement history. Before a proposed change, run dependency and impact analysis (for example, renaming `Customer.email` identifies affected forms, APIs, workflows, components, and tests); unknown or dynamic dependencies are explicit risks. Potential SDK: `app.analyzeChange({ entity: "Customer", field: "email", operation: "rename" })`. Start with relational tables and JSONB in PostgreSQL; the declared model is authoritative, supplemented with observed traces.

**2.2 Universal Capability Registry.** `defineCapability()`: a typed business action with input/output contracts, implementation, exposure surfaces, permissions, tests, telemetry, and maintenance settings. One declaration powers a form action, an HTTP endpoint, an agent tool, a workflow step, a monitoring contract, and a test scaffold. The declaration does not prove generated behavior correct.

**2.3 Self-evolving / self-managed APIs.** APIs carry schemas and versioned contracts, latency/throughput/error/availability objectives, tracing and contract monitoring, regression and compatibility tests, dependency mapping, regression diagnosis, safe optimization candidates (caching, indexes), and canary, verification, rollback, and escalation. Example: p95 rises from 250 ms to 1,800 ms; deterministic monitoring triggers the API agent, which inspects traces, finds a likely slow query, proposes an optimization, tests with sanitized data, checks the contract, and stages a release under policy. Consequential semantics such as financial calculations are never silently altered.

**2.4 Workflow Compiler.** Recurring natural-language instructions become approved, tested deterministic workflows: intent → workflow spec → static validation → sandbox tests → approval → schedule → telemetry → exception escalation → versioned improvements. Outputs use trusted, typed primitives; unrestricted generated code runs in a sandbox and is deployed separately.

**2.5 Native Agent Operating System.** Each installed agent has identity and version, goals, triggers, schedules and event subscriptions, tool and data permissions with secrets by reference, working memory, tasks, checkpoints and history, budgets, concurrency and rate limits, policy-based execution with approvals and rollback, and outcome metrics. No permanently running LLM sessions: a scheduler and event bus wake workers only when there is work, and model calls go through a cost-aware gateway.

**2.6 Self-healing runtime.** Deterministic health checks, known-safe repair playbooks, retry/backoff, circuit breakers, monitoring, canaries, and rollback. AI is invoked for novel diagnosis, not every retry. Financial or irreversible actions need protections beyond version rollback.

**2.7 Application evolution history.** Record the triggering incident or opportunity, evidence, proposed change, affected capabilities, tests, approver, cost, measured outcome, and whether it was kept or reverted.

## 3. Additional core framework features

- **3.1 Agent-aware React components** with typed edit contracts and supported agent operations, discoverable by the editor and by authorized agents.
- **3.2 Agent-accessible applications** over SDK, HTTP, MCP, and browser-agent protocols such as WebMCP. Discovery never implies authorization.
- **3.3 Generative UI that persists** as versioned production UI from trusted component schemas (evaluate A2UI); visual and AI editing share one representation.
- **3.4 Autonomous testing and safe replay:** contract, permission, visual, accessibility, journey, compatibility, and performance tests; agents generate regression tests from failures; replay only sanitized or synthetic fixtures.
- **3.5 Autonomous data layer:** typed collections, migration awareness, query telemetry, index suggestions, conservative migrations; no unrestricted production SQL for agents.
- **3.6 Sandboxed, portable extensions:** signed, versioned packages with permission manifests; WASM components for narrow workloads, containers or microVMs where full access is needed.
- **3.7 Cost-aware execution engine:** cached pages, typed functions for forms and APIs, scripts or compiled workflows for audits, rules then a small model for classification, an advanced model only for complex bounded tasks; track tokens, compute, storage, egress, and outside fees; hard budgets; estimates before costly tasks.

## 4. Managed platform for nontechnical owners

Automatic business setup; a business goal engine; one-click agent teams; an application time machine that separates reversible state from external side effects; operations autopilot. Autonomy presets: Conservative (proposals only), Balanced (low-risk reversible changes applied), Advanced (broader, scoped). Hosting: application runtime, agent cloud, control plane, security plane. Fully managed AI, bring-your-own model keys where practical, a self-hosted runtime, and plans with explicit included usage and overage limits.

## 5. Fifteen feature opportunities and priorities

Self-evolving APIs (P0), digital twin (P0), workflow compiler (P1), hosted agent operating system (P0), self-healing runtime (P1), autonomous data layer (P1), capability registry (P0), agent marketplace (P2), agent-aware components (P1), browser and agent-accessible apps (P1), persisted generative interfaces (P1), autonomous regression testing (P0/P1), sandboxed extensions (P1), cost-aware execution (P0), business goal engine (P2).

## 6. Technologies to evaluate

React and TypeScript; PostgreSQL with JSONB and pgvector; MCP and browser-agent interfaces; AG-UI; A2UI; Vercel AI SDK; Cloudflare Workers, Durable Objects, and Agents SDK; Temporal or an equivalent durable workflow engine; OpenTelemetry GenAI conventions; Playwright; WASM Component Model and WASI; container or microVM sandboxes; S3-compatible storage, caches, and standard auth. Products such as Lovable, Replit, Wix, Builder.io, Vercel, and Cloudflare cover parts of this vision; "first" should not be claimed without verification.

## 7. Developer adoption

A compelling `create-…-app` start; a permissively licensed core and simple CLI; an agent-native marketing starter with real tests, forms, analytics, and two operational agents; transparent benchmarks of build and deploy time, runtime overhead, agent cost, and repair success; React, TypeScript, npm, familiar routing, and conventional deployment; extension contracts, SDK, test harness, contribution guide, and governance; effortless managed deployment; community components before marketplace commissions; trustworthy telemetry, security reviews, and backward compatibility.

## 8. Recommended order

- **P0:** capability registry; digital twin with impact analysis; SSR and live versioned pages; typed form, API, and data actions; sandboxed change proposal, validation, and rollback; telemetry, policy engine, cost metering; hosted event-triggered agents; API Maintenance and SEO agents; CLI, docs, reference site. Exit test: an outside authorized agent inspects an app, proposes and publishes a page change, and investigates a controlled API regression, with recorded costs and versions.
- **P1:** workflow compiler; agent-aware components and package contracts; regression tests and safe replay; browser and tool interfaces; persisted generative UI and visual designer; data access and migration advisor; portable sandboxed extensions; self-healing playbooks.
- **P2:** marketplace; business goal engine; agent teams; advanced time machine and cross-project patterns; enterprise governance.

## 9. Launch demonstration

Create (a site from a description, with forms, CMS, lead capture, SEO, and a calculator API); repair (a seeded API regression detected, diagnosed, fixed, tested, staged); operate without prompting (a scheduled SEO fix, versioned, with its cost); extend from the community (a package limited to approved capabilities). Pass criteria: every action logged, every mutation policy-verified, no model call on ordinary requests, a visible budget, and rollback shown.

## 10. Open questions (as received)

Where the graph lives and how custom code declares dependencies; which changes are runtime configuration versus code deployment; what counts as a safe low-risk repair and who approves policy changes; which runtime and workflow engine support multi-tenant isolation at acceptable cost; the minimum template; signing, review, billing, and revocation of agent packages; the cost budget for a profitable low-traffic site; which standards to adopt versus wrap; and the benchmark that would make a developer choose the framework.

## 11. Positioning

Tagline: the open-source framework for self-operating software. Developers: native capabilities for observation, safe change, autonomous maintenance, and agent interoperability. Owners: create a site or product and let a hosted AI team run its approved operations without configuring servers, databases, queues, or models. Architecture: conventional, fast, and affordable in normal operation; intelligence only when useful, with strict controls.
