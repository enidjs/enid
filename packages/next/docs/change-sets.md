# Change sets

A change set is the only way to change an Enid site. It has an **intent**, one sentence saying why, and a list of **operations**, applied in order:

```json
{
  "intent": "A clearer headline",
  "ops": [{ "op": "setProp", "nodeId": "home", "instanceId": "headline", "prop": "text", "value": "Built with Enid" }]
}
```

It is made against a **base version**, the version it changes. `enid push`, `enid propose`, the site editor, the `enid.propose` MCP tool, an action's `ctx.propose`, and `POST /_enid/api/change-sets` all make one.

## Operations

| Operation | Does |
|---|---|
| `createNode` | Adds a node, such as a page or a route |
| `deleteNode` | Removes a node |
| `setField` | Sets a field of a node's data, such as a page's title |
| `addInstance` | Inserts a component instance, with its children, into a slot |
| `removeInstance` | Removes an instance and its children |
| `moveInstance` | Moves an instance and its children |
| `setProp` | Sets one prop of one instance |

[Pages and operations](pages-and-operations.md) has every field, and the size limits.

## What happens to one

![A proposed change set is validated. If it is not valid it ends as invalid, with findings that say what to fix. If it is valid, classify() and decide() make it approved, or awaiting_approval until a person approves or rejects it. An approved change set can be previewed, and is published as a new version; if someone published a change to the same thing first, it becomes a conflict instead.](diagram-change-set.svg)

1. **Validate.** The operations are applied to a copy of the base version, and the result is checked: every node's data fits its type, every component exists in this deployment, every prop and slot fits the component's schema, and every size is within its limit. If anything fails, the change set is `invalid`, and its **findings** say what is wrong and what to change. Quality checks (a title too long for search results, an image without alt text) add **warnings**, which do not make it invalid.
2. **Classify.** `classify()` works out how far the change reaches and its risk class from the operations and the types of the nodes they touch. Callers never supply these. See [Permissions](permissions.md#what-a-change-touches).
3. **Decide.** `decide()` asks whether the proposer may publish this change. If so, it is `approved`; if a person must agree first, `awaiting_approval`; if the proposer may not make it at all, the proposal is refused.
4. **Approve or reject.** Someone who may publish it approves (`enid approve`) or rejects it (`enid reject`), or does either at `/_enid/approvals`, where **Approve and publish** does this step and the last in one press.
5. **Preview** (optional). `enid preview` commits it to a version no environment points at, and prints a link.
6. **Publish.** `enid publish` checks permission again, with the publisher's grants as they are now, then makes the new version and moves the environment to it.

## Statuses

| Status | Means |
|---|---|
| `invalid` | Validation failed. Read the findings, fix the operations, and propose again. |
| `awaiting_approval` | Valid, and waiting for a person who may publish it. The bracketed reason says why, such as `editor_needs_admin`. |
| `approved` | Valid and approved, and not live. Anyone who may publish it can publish it: `enid publish`, or "Approved, not live yet" on `/_enid/approvals`. |
| `rejected` | A person rejected it. |
| `published` | It is part of a published version. |
| `conflict` | Something published since its base version changed the same thing. Propose it again against the current version. |

## When two changes meet

Change sets are made against a base version, and the site may move on before one is published. When you publish, Enid compares what your change set touches with everything published since its base. If none of it overlaps, your change is rebased onto the current version and published. If both changed the same thing (the same prop of the same instance, the same field, the same node), it becomes a `conflict` and nothing is published: pull again, or propose again against the current version.

## Changes from untrusted sources

A change set proposed by a run that read untrusted content (a lead's message, an imported page, another agent's output) is marked **tainted**. Only a person may approve or publish a tainted change set. See [Agents and trust](agents-and-trust.md#taint).
