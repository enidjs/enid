# Add a page

In this tutorial you add a "Visit us" page to the site from the [Quickstart](quickstart.md) (which already has a contact page), give it a second section, change its text, and take a section away. Each step is one change set: you write the operations in a JSON file, propose them, and publish.

Before you start, have `npm run dev` running and, in a second terminal, `ENID_URL` and `ENID_TOKEN` set as in [step 2 of the quickstart](quickstart.md#2-get-a-token).

## A page and its route

A page is a `page` node: a title, a description, and a tree of component instances in named slots. A `route` node puts it at a path. Save this as `visit.json`:

```json
{
  "intent": "Add a visit page",
  "ops": [
    {
      "op": "createNode",
      "nodeId": "visit",
      "type": "page",
      "data": {
        "title": "Visit the workshop",
        "description": "Where to find us, when the door is open, and how to tell us you are coming.",
        "slots": {
          "main": [
            {
              "id": "visit-intro",
              "component": "box@1",
              "props": { "as": "section", "padding": "lg" },
              "slots": {
                "children": [
                  { "id": "visit-title", "component": "text@1", "props": { "text": "Visit us", "as": "h1" } },
                  { "id": "visit-text", "component": "text@1", "props": { "text": "Write to hello@example.com before you come, and we will put the kettle on." } }
                ]
              }
            }
          ]
        }
      }
    },
    { "op": "createNode", "nodeId": "route:/visit", "type": "route", "data": { "page": "visit" } }
  ]
}
```

Every instance has an `id` that is unique in the page. Later changes name instances by id, never by their position, so they keep working when the page around them changes. Propose it:

```bash
npx enid propose visit.json
```

```text
Change set 2c6f…: approved
Next: enid preview 2c6f…, then enid publish 2c6f….
```

If the change set is not valid, the output says what is wrong and what to change, and nothing is stored as a version. A title outside 10 to 60 characters or a missing description is not an error, but the output warns about it, because search results show them.

Publish it, with your change set's id:

```bash
npx enid publish <change set id>
```

Open http://localhost:3000/visit.

## Add a section

`addInstance` inserts an instance, with its children, into a slot. `parentId` is the instance whose slot it goes in, or `null` for the page's own slots; `index` is its place among that slot's children, from 0. Save this as `visit-hours.json`:

```json
{
  "intent": "Show when the door is open",
  "ops": [
    {
      "op": "addInstance",
      "nodeId": "visit",
      "parentId": null,
      "slot": "main",
      "index": 1,
      "instance": {
        "id": "hours-section",
        "component": "box@1",
        "props": { "as": "section", "padding": "lg", "background": "muted" },
        "slots": {
          "children": [
            { "id": "hours-title", "component": "text@1", "props": { "text": "When we are open", "as": "h2" } },
            { "id": "hours-text", "component": "text@1", "props": { "text": "Monday to Friday, 9 to 5." } }
          ]
        }
      }
    }
  ]
}
```

```bash
npx enid propose visit-hours.json
npx enid publish <change set id>
```

[Components](components.md) lists every component you can use, with its props and slots.

## Change text and the title

`setProp` sets one prop of one instance, and `setField` sets a field of the node's data, such as its title. One change set can hold several operations; they are applied in order, and published together or not at all. Save this as `visit-edit.json`:

```json
{
  "intent": "Friendlier visit text",
  "ops": [
    { "op": "setProp", "nodeId": "visit", "instanceId": "visit-text", "prop": "text", "value": "Write to hello@example.com before you come. A person answers within a day." },
    { "op": "setField", "nodeId": "visit", "path": ["title"], "value": "Visit the Enid workshop" }
  ]
}
```

```bash
npx enid propose visit-edit.json
npx enid publish <change set id>
```

## Move and remove

`moveInstance` moves an instance (with its children) to another place, and `removeInstance` takes it away:

```json
{
  "intent": "Hours first, then drop them",
  "ops": [
    { "op": "moveInstance", "nodeId": "visit", "instanceId": "hours-section", "parentId": null, "slot": "main", "index": 0 },
    { "op": "removeInstance", "nodeId": "visit", "instanceId": "hours-section" }
  ]
}
```

That example moves the section and then removes it, to show both; in practice you would only remove it. Removing an instance, like deleting a node, can always be undone by rolling back to an earlier version: see [Publish and roll back](publish-and-rollback.md).

## Do the same from files

Instead of writing operations, you can edit the graph as files and let Enid work out the operations:

```bash
npx enid pull graph
```

Pulling into the `graph/` folder from the quickstart replaces its files with the site as it is now (`enid pull` writes only into an empty folder or an earlier snapshot, never over other files). Edit `graph/page/visit.json` in your editor, then:

```bash
npx enid push graph --intent "Edit the visit page"
```

`push` makes one change set from everything you changed since the pull, against the version you pulled. If someone publishes another change before you publish yours, yours is rebased onto it when you publish, or becomes a `conflict` if you both changed the same thing: see [Change sets](change-sets.md).

## What you learned

- A page is a `page` node, and a `route` node puts it at a path.
- Changes are operations in a change set: `createNode`, `addInstance`, `setProp`, `setField`, `moveInstance`, `removeInstance`, and `deleteNode`. [Pages and operations](pages-and-operations.md) has every field of each.
- Instances are named by id, never by position.

Next: [Write a component](write-a-component.md), to put something on a page that the built-in components do not have.
