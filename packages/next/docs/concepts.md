# How Enid works

An Enid app is a Next.js app with two halves. Code, in git, says what the app can do. Data, in a versioned graph, says what the site is. Everything that changes the data goes through one path, and that path is the same for a person, the CLI, and an agent.

![Code in git (components, actions, agents) is built into the deployment. The graph's versions are kept in storage. The site editor, the enid CLI and operator API, and agents over MCP all send change sets to the change-set service, which validates, classifies, and asks decide() before anything is published. The renderer serves visitors one published version.](diagram-architecture.svg)

## Code and data

| | In code (git, deployed) | In the graph (data, published) |
|---|---|---|
| What | Components, actions, agents, and your own Next.js routes | Pages, routes, redirects, the theme, forms, calculators, facts, and installed agents |
| Changed by | A pull request and a deploy | A change set, published in seconds |
| Checked by | Your tests and CI | Validation, `classify()`, and `decide()` on every change |
| Undone by | Reverting and deploying again | `enid rollback`, in milliseconds |

The two meet at names. A page names a component as `text@1` or `site.callout@1`; an installed agent names the agent it runs. The deployment says which names it provides, and a version that names something it does not provide is refused, so code and data cannot drift apart without anyone noticing.

## One path for every change

1. A caller proposes a **change set**: an intent and a list of operations. See [Change sets](change-sets.md).
2. Enid applies the operations to a copy of the current version and **validates** the result: every component exists, every prop fits its schema, every limit holds.
3. `classify()` works out what the change touches: how far it reaches (its rung, from 0 for content to 6 for code) and its risk class. The caller never says.
4. `decide()` decides, from the caller's current grants and that classification, whether the change is approved, waits for a person, or is refused. See [Permissions](permissions.md).
5. Publishing makes a new immutable **version** and points the environment at it. Rolling back points it at an earlier one. See [The graph and versions](graph-and-versions.md) and [Publish and roll back](publish-and-rollback.md).

## Who can make changes

- **People**, in the site editor at `/_enid/edit` (see [Site editor](site-editor.md)) or with the CLI.
- **The CLI and scripts**, with an operator token, through the operator API under `/_enid/api` (see [CLI](cli.md) and [Operator API](operator-api.md)).
- **Agents**, over MCP at `/_enid/mcp` with a token, or as agents you write and an owner installs. See [Agents and trust](agents-and-trust.md).

They all reach the same change-set service, so they all get the same checks. No surface has a shortcut.

## The concepts, one page each

- [The graph and versions](graph-and-versions.md): nodes, ids, immutable versions, and environments.
- [Change sets](change-sets.md): operations, statuses, and what happens when two changes meet.
- [Permissions](permissions.md): capabilities, roles, `classify()`, `decide()`, and tokens.
- [Agents and trust](agents-and-trust.md): agents from outside and agents you install, autonomy, and taint.
- [Publish and roll back](publish-and-rollback.md): preview, publish, rollback, freeze, and drift.
