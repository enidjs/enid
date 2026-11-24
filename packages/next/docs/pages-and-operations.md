# Pages and operations

## A page

A `page` node's data:

```json
{
  "title": "Pricing",
  "description": "Plans and prices.",
  "slots": {
    "main": [
      {
        "id": "hero",
        "component": "box@1",
        "props": { "as": "section" },
        "slots": {
          "children": [{ "id": "headline", "component": "text@1", "props": { "text": "Pricing", "as": "h1" } }]
        }
      }
    ]
  }
}
```

- `title` and `description` become the page's `<title>` and meta description.
- `slots` holds the page's top-level instances by slot name. `header`, `main`, and `footer` render in that order, then any other slot names alphabetically.
- An **instance** is `{ "id", "component": "name@version", "props", "slots"? }`. Instance ids are stable and unique within the page; operations name instances by id, never by position.
- An instance may use only the props and slots its component declares. Unknown props or slots are rejected, never dropped.
- Leave out empty slots (`"slots": {}` and `[]` are rejected).

## A route

A `route` node maps one path to one page. Its id is `route:` followed by the path, and its data names the page node:

```json
{ "id": "route:/pricing", "type": "route", "data": { "page": "pricing" } }
```

Paths start with `/`, have no trailing slash (a request for `/pricing/` redirects to `/pricing`), and no `.` or `..` segments.

## A redirect

A `redirect` node sends a path with no page somewhere else. Its id is `redirect:` followed by the path:

```json
{ "id": "redirect:/old-pricing", "type": "redirect", "data": { "to": "/pricing" } }
```

- `to` is a path on this site, or an `https://` address on a host the deployment allows in code (`policy.redirectHosts` in `createEnidApp`). Nothing else is accepted: no `//host`, other schemes, credentials, ports, backslashes, or whitespace. The host checks the target again on every request, and answers 404 rather than follow one it does not allow.
- Redirects are permanent (308) unless `"permanent": false` (307).
- A path has a page or a redirect, never both. A redirect cannot point at another redirect, so a visitor makes one hop: point old paths straight at the final page.

## Operations

A change set's `ops` is a list of these, applied in order. Every operation names nodes and instances by id.

| Operation | Fields | Does |
|---|---|---|
| `createNode` | `nodeId`, `type`, `data` | Adds a node. Fails if the id exists. |
| `deleteNode` | `nodeId` | Removes a node. |
| `setField` | `nodeId`, `path`, `value` | Sets a field in the node's data, e.g. `"path": ["title"]`. On a page it cannot change `slots`; use the instance operations. An empty path replaces all data except `slots`. |
| `addInstance` | `nodeId`, `parentId` (or `null` for the page's own slots), `slot`, `index`, `instance` | Inserts an instance (with its children). |
| `removeInstance` | `nodeId`, `instanceId` | Removes an instance and its children. |
| `moveInstance` | `nodeId`, `instanceId`, `parentId`, `slot`, `index` | Moves an instance and its children. |
| `setProp` | `nodeId`, `instanceId`, `prop`, `value` | Sets one prop. |

Examples:

```json
[
  { "op": "setField", "nodeId": "home", "path": ["title"], "value": "Home" },
  { "op": "setProp", "nodeId": "home", "instanceId": "headline", "prop": "text", "value": "Hello" },
  {
    "op": "addInstance",
    "nodeId": "home",
    "parentId": "hero",
    "slot": "children",
    "index": 1,
    "instance": { "id": "cta", "component": "button@1", "props": { "label": "Start", "href": "/start" } }
  },
  { "op": "createNode", "nodeId": "about", "type": "page", "data": { "title": "About" } },
  { "op": "createNode", "nodeId": "route:/about", "type": "route", "data": { "page": "about" } }
]
```

There is no "remove field" or "remove prop" operation: replace the node's data with `setField` and an empty path, or re-add the instance without the prop. `enid push` does this for you when you edit files.

## Limits

| Limit | Value |
|---|---|
| Operations in one change set | 500 |
| Nodes in a graph | 10,000 |
| One node's data | 256 KB of JSON |
| JSON nesting | 32 levels |
| Instance nesting in one tree | 24 levels |
| Instances in one node | 2,000 |

A change over a limit is rejected with a finding that says how to split it.
