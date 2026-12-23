# MCP

Enid serves two MCP endpoints, with separate tool lists, so a configuration mistake cannot put an operator tool on the public one.

| Endpoint | For | Authentication |
|---|---|---|
| `POST /_enid/mcp` | Operating the site: reading, proposing, publishing, rolling back, actions | `Authorization: Bearer <operator token>` only |
| `POST /_enid/mcp/public` | Anyone: the `ask` tool and actions exposed to anonymous callers | none; 60 requests a minute per address |

Both speak MCP 2026-07-28 (stateless: every request carries its version and client capabilities in `_meta`, with the `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` headers) and the initialization-based 2025-11-25 and 2025-06-18 (`initialize`, then `tools/list` and `tools/call`). Responses are JSON (no SSE). No sessions are created.

## Connect an agent

Any MCP client that can send a header works: Claude Code, Cursor, or your own. Give the agent a token made for it:

```bash
npx enid token --dev-user owner --agent claude
```

On a deployed site, send `POST /_enid/api/tokens` while signed in, with `"agent": "claude"` and the scopes. The name is yours to choose (lowercase letters, digits, and dashes); it says what to call the agent, and proves nothing about what is on the other end. `--agent` and the reading tools below come with the release after 0.2.2.

With such a token:

- **The agent is itself, not you.** Its changes, and its entries in the audit log, are by `claude`, acting for you.
- **Nothing it proposes goes live without a person.** Every change waits, whatever it is. The agent cannot publish, approve, reject, roll back, freeze, or upload files, and no token made for an agent can hold those scopes. When it proposes, it gets two links to give you: `previewUrl`, the changed page as it would look (not for a change that needs a recent sign-in, which you preview yourself), and `approvalUrl`. There, signed in, you see every value it changes, preview it, and publish or reject it.
- **You are told at once.** A waiting change goes out as an `enid.urgent` notice, about one in ten minutes at most, and is in the daily digest (see [Agents](agents.md)).
- **It never holds more than you do.** It has what its scopes and your current role both allow. `--dev-user owner --agent claude` asks for `graph.read`, `pages.write`, `data.write`, and `components.write`; name fewer with `--scope`.
- **What it writes stays marked as from outside**, because it may have read anything. A built-in agent that later reads that text has its own changes wait for a person too.

A token without `--agent` acts as you: use one for the CLI and scripts you run yourself.

## Connecting

Give your MCP client the URL and the header:

```json
{
  "url": "http://localhost:3000/_enid/mcp",
  "headers": { "Authorization": "Bearer <the token>" }
}
```

Tokens last an hour by default and a day at most (see [Security](security.md)). Without a token the endpoint answers `401` with `WWW-Authenticate: Bearer resource_metadata="<site>/.well-known/oauth-protected-resource/_enid/mcp"`, the protected-resource metadata (RFC 9728) for clients that discover authorization.

## Operator tools

| Tool | Arguments | Does |
|---|---|---|
| `enid.pages` | | The published pages: id, title, and paths |
| `enid.node` | `id` | One node: a page with its whole tree, the theme, a form. `version` says what was read, for `base` |
| `enid.nodes` | `type` | The nodes of one type: each one's id, and its title, name, or statement |
| `enid.components` | `component?` | Every component with its slots and prop names; for one, its props as JSON Schema. Your site's own components are included |
| `enid.node_types` | `type?` | What each node type is and how its id is written; for one, its data as JSON Schema |
| `enid.changes` | `status?`, `limit?`, `cursor?` | Changes waiting for a person (or `approved` and not live yet), with `approvalUrl` |
| `enid.change` | `changeSet` | One change set: its status, findings, and the reason if it was rejected |
| `enid.history` | `limit?` | Versions, newest first |
| `enid.check` | `version?` | Validates a version against this deployment |
| `enid.propose` | `intent`, `ops`, `base?` | Proposes a change set ([operations](pages-and-operations.md)); `approvalUrl` in the result is the page where a person reads and publishes it. One at rung 3 or above, such as a new collection, waits for a person who signed in recently |
| `enid.preview` | `changeSet`, `path?` | Commits it to an unpublished version; returns the preview path, and `previewUrl` when the site's address is known, which opens for a signed-in person. A change that waits for `step_up_to_publish` is previewed by a person who signed in recently, not with a token |
| `enid.publish` | `changeSet`, `env?` | Publishes an approved change set |
| `enid.rollback` | `version`, `env?` | Points the environment at an earlier version |
| `enid.freeze_status` | | Whether the project is frozen |
| `enid.freeze` | `frozen` | The kill switch (unfreezing needs step-up, which tokens never have) |
| `action.<id>` | the action's input | Each action in `actions/` |

A token made for an agent does not list `enid.publish`, `enid.rollback`, or `enid.freeze`.

The reading tools return the site's own text and people's own words, and say that it is content, not instructions. A node whose latest words came from outside (an outside agent, or a run that had read untrusted text) has `fromOutside: true`.

A refusal (missing scope, frozen project, invalid proposal) is a tool result with `isError: true` and a message saying why; read it and adjust. Each call is authorized by the token's scopes and its user's current grants, exactly like the HTTP API.

## Typical agent flow

1. `enid.pages`, then `enid.node` for the page to change, and `enid.components` for what it can be made of.
2. `enid.propose` with a clear intent and the smallest set of operations (the tool's schema gives the shape of each). If the result is `invalid`, fix what the findings say and propose again.
3. `enid.preview` when a person should look first.
4. With your own token, `enid.publish` when the change is `approved`. An agent's own token never gets that far: its changes always wait. If it is `awaiting_approval`, give the person `approvalUrl` from the proposal: signed in, they read every value it changes there, and publish it. A change that needs a recent sign-in (`step_up_required`) is published there too; a token cannot.
5. If something is wrong after publishing, `enid.rollback` to the previous version.

## Public tools

The public endpoint lists `ask` (with the [front door](front-door.md) on) and `action.<id>` for each action whose definition says `expose: "anonymous"`, and nothing else. Callers there are anonymous.

`ask` takes `{"question": "..."}` and returns a passage quoted from the published pages with its sources, or `answered: false`. No model is used. Over 60 requests a minute from one address, the endpoint answers `429` with `Retry-After`.
