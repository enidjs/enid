# Concepts

## The graph

The site is a set of typed **nodes**, each with a stable id and JSON data. Node types include `page`, `route`, `fact`, `theme`, `component` (a composite component), `agent`, and others. A **page** holds a tree of component instances; a **route** maps a path to a page. See [Pages and operations](pages-and-operations.md).

## Versions and environments

A **version** is an immutable snapshot of the whole graph. Versions never change; a change makes a new one. An **environment** (`production` or `staging`) points at one version. Publishing moves that pointer, atomically, with a compare-and-swap; rolling back moves it to an earlier version. Every response is rendered from exactly one version.

## Change sets

A **change set** is an intent (one sentence: why) and a list of **operations**. Its life:

1. **Propose.** The operations are applied to a copy of the base version and checked: every component exists, every prop and slot validates, sizes are within limits. An invalid change set is recorded as `invalid`, with findings that say what to fix.
2. **Classify.** The platform computes the change's **rung** (0 to 6: how far it reaches, from content to code) and **risk class** (content, structure, data, logic, code, security) from what the operations touch. Callers never supply these.
3. **Authorize.** The caller needs the write capability for each node type it touches. If the caller may also publish this change, it becomes `approved`; otherwise `awaiting_approval`, and someone who may publish approves it.
4. **Preview** (optional). An unpublished version you can open in the browser.
5. **Publish.** Authorization is checked again with current grants. If something else was published meanwhile, the change rebases onto it; if both touched the same thing, it becomes `conflict` and must be proposed again.

## Authorization

Every request is decided from the caller's **current** grants, every time: nothing is cached between propose, approve, and publish.

| Role | Capabilities |
|---|---|
| owner, admin | all capabilities but a visitor's own records (`records.own.*`), an agent's memory (`memory.write`), and a connector's operations (`backend.*`, granted per operation) |
| editor | graph.read, pages.write, data.write, components.write, publish, analytics.read, leads.read |
| viewer | graph.read, analytics.read |

A change to a [fact](facts.md) is data: an agent never publishes one without a person's approval. Editors cannot make security-class changes or rung-6 (code module) changes; their changes at rung 3 or higher, and destructive ones, wait for an owner or admin to approve. Owners and admins need **step-up** (a recent sign-in) for rung 3 and up and for security changes. An operator token can only narrow its user's grants, and never counts as step-up. See [Security](security.md).

## Freeze

Freezing a project is the kill switch: every write is refused, on every surface, until it is unfrozen. The site keeps serving. Unfreezing needs step-up.

## Drift

Code and data meet at component and agent references. A version that uses a component (or names an agent) this deployment does not provide fails validation: preview and rollback refuse it, and `enid check` reports it, instead of a page failing to render.

## Code and data

Code lives in git: components, actions, agents, and your app. Content, structure, and declarative logic live in the graph. `enid pull` writes the graph to files and `enid push` turns your edits back into a change set, so you can work on the graph with ordinary tools without bypassing review.
