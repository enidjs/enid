# Agents and trust

Enid is built for agents to operate. An agent changes the site through the same change sets and the same `decide()` as a person, so what it may do is a choice you make, not something you hope its prompt respects.

![An outside agent, such as Claude Code, connects over MCP with an operator token. An installed agent is declared in code and installed by an owner with grants and an autonomy level. Both call tools that are actions or Enid's own tools; every call goes through decide(); what they propose becomes a change set that is published only if decide() allows it, or else waits for a person. Reading untrusted content taints a run, and a tainted run cannot publish.](diagram-agents.svg)

## Two kinds of agent

**Agents from outside.** Any MCP client, such as Claude Code, connects to `/_enid/mcp`. It gets Enid's operator tools (`enid.history`, `enid.check`, `enid.propose`, `enid.preview`, `enid.publish`, `enid.rollback`, and the freeze tools) and one `action.<id>` tool for each of your actions. Give it the address and it asks you to sign in and say what it may do ([how](mcp.md#connecting)): it then acts under its own name, for you, and everything it proposes waits for a person. With an ordinary operator token it acts as you, and can do exactly what that token allows. You met this kind in [step 6 of the quickstart](quickstart.md#6-let-an-agent-change-it).

**Agents you install.** You declare an agent in code, in `agents/<name>/agent.ts`, with `defineAgent`: what triggers it, the capabilities it asks for, its limits, and the autonomy it may reach. An owner installs it with a change set that creates an `agent` node, granting a subset of what it asks for. Installing one is a security change, so only an owner or admin who signed in recently may do it. Enid runs it on its triggers, with models through the model gateway and a budget. Three come with the framework: the Site Manager, the SEO Manager, and the API Maintenance agent. See [Agents](agents.md).

## What an agent may do

- **Its grants.** For an outside agent, its token's scopes; for an installed one, the grants in its install. A capability it does not hold is refused.
- **Its tools.** Each tool call is an action, authorized by `decide()` on every call, with the agent's grants at that moment.
- **What it may publish.** Proposing is cheap and reviewable; publishing is the gate. An installed agent's **autonomy level** says what it may publish on its own: L0 only reads and reports and proposes nothing, L1 proposes and every publish waits for a person, L2 may publish low-risk fixes (titles, descriptions, alt text, internal links) on pages that exist, and L3 may publish changes to existing pages that create or delete no page, route, or redirect. Data, code, security changes, deletions, and anything at rung 3 or higher always wait for a person, at every level, and so does any change with a warning.
- **Earned, not given.** An install's autonomy is a ceiling. Each kind of change starts at L1, rises one level after 20 of the agent's changes of that kind in a row were approved by a person and kept, and falls back to L1 at once when one is rolled back or rejected as wrong.

## Taint

Some content is untrusted: what visitors type in forms, pages imported from elsewhere, other agents' messages, and model output. Enid never puts it where an instruction goes. A run that reads it is **tainted** from that moment, and `decide()` takes away the capabilities an attacker would want: `publish`, `rollback`, `net.fetch`, `secrets.use`, `policy.manage`, `links.manage`, `agents.manage`, `modules.write`, and `backend.write`.

A tainted run may still read and propose. What it proposes is marked tainted, and only a signed-in person may approve or publish it. So a prompt hidden in a lead's message can at most produce a proposal that a person reads before anything changes. [Agents](agents.md#taint) has the details.

## Stopping agents

- `enid stop-agents` stops every agent run of the project at its next turn or tool call, and starts none, until `enid resume-agents`.
- `enid freeze` refuses every change to the app from everyone, people included, until it is unfrozen. See [Publish and roll back](publish-and-rollback.md#freeze).
- Every agent change that publishes is watched for 15 minutes and rolled back on its own if it breaks a page.
- Budgets cap what agents spend on models, per run, day, and month. See [Budgets](budgets.md).
