# Permissions

Every request that reads or changes an Enid site is decided by one function, `decide()`, from `@enidjs/core`. Nothing else makes a permission decision, and nothing caches one: the same change is decided again when it is proposed, approved, and published, from the caller's grants at that moment.

![decide() takes who is asking (the actor and their role), what they hold (their granted capabilities, narrowed by their token's scopes), what they ask to do (a capability), and what the change touches (its classification from classify()), together with whether the project is frozen and whether the run is tainted. It answers allow, require_approval, or deny, always with a reason.](diagram-decide.svg)

## Capabilities

A **capability** is one kind of thing a caller may do, such as `pages.write` (propose page changes), `publish`, or `rollback`. [Security](security.md#capabilities) lists them all. People get capabilities from their role; agents get them from what an owner grants when installing them. New capabilities are granted to nothing.

## Roles

| Role | Capabilities |
|---|---|
| owner, admin | all capabilities but a visitor's own records (`records.own.*`), an agent's memory (`memory.write`), and a connector's operations (`backend.*`, granted per operation) |
| editor | graph.read, pages.write, data.write, components.write, publish, analytics.read, leads.read |
| viewer | graph.read, analytics.read |

A capability is necessary but not enough: `decide()` also looks at what the change touches. An editor holds `publish`, yet a destructive change or one at rung 3 or higher waits for an owner or admin, and an editor may never make security changes or code changes (rung 6). Owners and admins need **step-up**, a recent sign-in, to approve or publish a change at rung 3 or higher and for security changes.

Proposing and publishing are decided apart. An owner or admin without step-up, and so an owner's token, may still propose a change at rung 3 or higher when they hold its capability: it is stored as `awaiting_approval (step_up_to_publish)`, and an owner or admin who signed in recently previews and approves it on the approvals page. A security change is refused without step-up, and nothing is stored.

## What a change touches

`classify()` reads a change set's operations and the types of the nodes they touch, and works out:

- its **rung**, from 0 to 6: how far the change reaches, from content to code;
- its **risk class**: content, structure, data, logic, code, or security;
- whether it is **destructive** (deletes something) and whether it changes **routing** (creates or deletes a page, route, or redirect).

The highest rung and risk class among its operations win. A field or prop edit on a node of each type is classified as:

| Node type | Rung | Risk class |
|---|---|---|
| `page` | 0 | content |
| `asset` | 0 | content |
| `fact` | 0 | data |
| `testimonial` | 0 | data |
| `route` | 1 | structure |
| `redirect` | 1 | structure |
| `theme` | 2 | structure |
| `collection` | 3 | data |
| `form` | 3 | data |
| `tool` | 3 | data |
| `rule` | 4 | logic |
| `action` | 4 | logic |
| `agent` | 4 | security |
| `policy` | 4 | security |
| `link` | 4 | security |
| `component` | 5 | logic |
| `module` | 6 | code |

Adding, moving, or removing instances on a page, and creating or deleting a page, is rung 1 (structure). The caller never supplies any of this: a request that tries is refused.

## What decide() answers

`decide()` answers `allow`, `require_approval`, or `deny`, always with a reason. These are its answers to "may this person publish this change?" for three changes, from the real function:

| Change | Classified as | owner | editor | viewer |
|---|---|---|---|---|
| Set a headline's text | rung 0, content | allow (`role_owner`) | allow (`role_editor`) | deny (`capability_not_granted`) |
| Add a route | rung 1, structure, routing | allow (`role_owner`) | allow (`role_editor`) | deny (`capability_not_granted`) |
| Delete a page | rung 1, structure, routing, destructive | allow (`role_owner`) | require_approval (`editor_needs_admin`) | deny (`capability_not_granted`) |

The reason is what you see in brackets in the CLI, as in `awaiting_approval (editor_needs_admin)`. Reasons you will meet early:

| Reason | Means |
|---|---|
| `capability_not_granted` | The caller, or their token, does not hold the capability. |
| `editor_needs_admin` | An editor's change is destructive or reaches rung 3; an owner or admin must approve it. |
| `step_up_to_publish` | The proposal is stored and waits. An owner or admin who signed in recently previews, approves, and publishes it; a token cannot. |
| `step_up_required` | An owner or admin must sign in again before this. Tokens never count as step-up. |
| `approval_needs_sign_in` | Only a signed-in person approves a change that waits, at `/_enid/approvals`. No token does, whatever its scopes. |
| `project_frozen` | The project is frozen, so every write is refused. See [Publish and roll back](publish-and-rollback.md#freeze). |
| `tainted_run` | The run has read untrusted content, so it lost `publish` and the other capabilities in the taint list. See [Agents and trust](agents-and-trust.md#taint). |
| `autonomy_propose` | An agent at autonomy level L1 proposes, and a person publishes. |
| `autonomy_observe_only` | An agent at autonomy level L0 only reads and reports: it may not propose. An owner can raise its level. |
| `unclassified_publish` | A publish that names no change is refused to everyone. An action that requires `publish` meets this: have it propose a change set instead ([Actions](actions.md)). |

## Tokens

An operator token is a user's grant, narrowed. Its scopes can only remove capabilities, never add them, and it never counts as step-up. That is why `enid token --dev-user editor` with its default scopes (which include `rollback`) is refused: an editor does not hold `rollback`. Name the scopes the token needs with `--scope`. Mint tokens with as little as the job needs: an agent that only drafts needs `graph.read` and `pages.write`, and without `publish` everything it proposes waits for a person. See [Security](security.md).
