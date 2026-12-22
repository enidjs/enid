# MCP

Enid serves two MCP endpoints, with separate tool lists, so a configuration mistake cannot put an operator tool on the public one.

| Endpoint | For | Authentication |
|---|---|---|
| `POST /_enid/mcp` | Operating the site: reading, proposing, publishing, rolling back, actions | `Authorization: Bearer <operator token>` only |
| `POST /_enid/mcp/public` | Anyone: the `ask` tool and actions exposed to anonymous callers | none; 60 requests a minute per address |

Both speak MCP 2026-07-28 (stateless: every request carries its version and client capabilities in `_meta`, with the `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` headers) and the initialization-based 2025-11-25 and 2025-06-18 (`initialize`, then `tools/list` and `tools/call`). Responses are JSON (no SSE). No sessions are created.

## Connecting

Give your MCP client the URL and the header:

```json
{
  "url": "http://localhost:3000/_enid/mcp",
  "headers": { "Authorization": "Bearer <your operator token>" }
}
```

Mint the token with `enid token --dev-user owner` on a dev site, or `POST /_enid/api/tokens` while signed in (see [Security](security.md)). Without a token the endpoint answers `401` with `WWW-Authenticate: Bearer resource_metadata="<site>/.well-known/oauth-protected-resource/_enid/mcp"`, the protected-resource metadata (RFC 9728) for clients that discover authorization.

## Operator tools

| Tool | Arguments | Does |
|---|---|---|
| `enid.history` | `limit?` | Versions, newest first |
| `enid.check` | `version?` | Validates a version against this deployment |
| `enid.propose` | `intent`, `ops`, `base?` | Proposes a change set ([operations](pages-and-operations.md)); `approvalUrl` in the result is the page where a person reads and publishes it. One at rung 3 or above, such as a new collection, waits for a person who signed in recently |
| `enid.preview` | `changeSet` | Commits it to an unpublished version; returns the preview path. A change that waits for `step_up_to_publish` is previewed by a person who signed in recently, not with a token |
| `enid.publish` | `changeSet`, `env?` | Publishes an approved change set |
| `enid.rollback` | `version`, `env?` | Points the environment at an earlier version |
| `enid.freeze_status` | | Whether the project is frozen |
| `enid.freeze` | `frozen` | The kill switch (unfreezing needs step-up, which tokens never have) |
| `action.<id>` | the action's input | Each action in `actions/` |

A refusal (missing scope, frozen project, invalid proposal) is a tool result with `isError: true` and a message saying why; read it and adjust. Each call is authorized by the token's scopes and its user's current grants, exactly like the HTTP API.

## Typical agent flow

1. `enid.check` or `enid.history` to see what is live.
2. `enid.propose` with a clear intent and the smallest set of operations. If the result is `invalid`, fix what the findings say and propose again.
3. `enid.preview` when a person should look first.
4. `enid.publish` when the change is `approved`. If it is `awaiting_approval`, give the person `approvalUrl` from the proposal: signed in, they read every value it changes there, and publish it. A change that needs a recent sign-in (`step_up_required`) is published there too; a token cannot.
5. If something is wrong after publishing, `enid.rollback` to the previous version.

## Public tools

The public endpoint lists `ask` (with the [front door](front-door.md) on) and `action.<id>` for each action whose definition says `expose: "anonymous"`, and nothing else. Callers there are anonymous.

`ask` takes `{"question": "..."}` and returns a passage quoted from the published pages with its sources, or `answered: false`. No model is used. Over 60 requests a minute from one address, the endpoint answers `429` with `Retry-After`.
