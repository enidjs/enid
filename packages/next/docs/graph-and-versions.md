# The graph and versions

## The graph

An Enid site is a set of **nodes**. Each node has a stable id, a type, and JSON data that its type's schema checks:

```json
{ "id": "route:/contact", "type": "route", "data": { "page": "contact" } }
```

The types you meet first:

| Type | What it holds | Id |
|---|---|---|
| `page` | A title, a description, and a tree of component instances in named slots | Any id, such as `home` or `contact` |
| `route` | The page at one path | `route:` and the path, such as `route:/contact` |
| `redirect` | Where a path with no page sends visitors | `redirect:` and the path |
| `theme` | Colours, fonts, sizes, and radii for the whole site | `theme` |
| `form`, `collection` | Forms visitors fill in, and where their answers are kept | See [Forms](forms.md) |
| `agent` | An installed agent and the grants its owner gave it | `agent:` and the agent's name |

[Permissions](permissions.md#what-a-change-touches) lists every type. Inside a page, each component **instance** has its own id, unique in that page. Operations name nodes and instances by id, never by position, so a change keeps meaning the same thing when the page around it changes.

There is no HTML anywhere in the graph. Text props are text; rich text is a structured document; URLs are checked when the change is proposed. A component renders data, and the graph cannot carry script.

## Versions

A **version** is an immutable snapshot of the whole graph. Nothing ever edits a version: a change makes a new one, which records the version it was made from and the change set that made it. `enid history` lists them, newest first, with each one's intent and where it is live.

![Versions v1 to v4 in a row, each made from the one before by a change set. Production points at v3 and staging at v4; publishing moves the production pointer to v4, and rolling back moves it back to v3. Each version holds the whole graph: pages, routes, the theme, and the rest.](diagram-versions.svg)

## Environments

An **environment** is a name that points at one version: `production` is what visitors see, and `staging` is a second pointer you can publish to first (`enid publish <id> --env staging`). Publishing moves a pointer forward; rolling back moves it to an earlier version. Both are one atomic step, and every response a visitor gets is rendered from exactly one version, so nobody ever sees half a change.

A **preview** is a version that no environment points at yet: `enid preview` makes one from a change set and prints a link that people signed in to the site can open.

## The graph as files

`enid pull` writes a version to files, one per node (`graph/<type>/<encoded id>.json`), with `enid-base.json` recording which version they came from. `enid push` compares your files with that version and proposes the difference as one change set. You can use your editor, grep, and git on the graph without ever writing it directly.

## Where versions are kept

In development, the dev store keeps every version in `.enid/dev-store.json`; delete it to start over. In production, they are kept in PostgreSQL, with row-level security for each tenant; versions, node revisions, and the audit log are append-only tables. See [Configuration](configuration.md).
