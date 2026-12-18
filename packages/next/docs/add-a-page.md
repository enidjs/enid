# Add a page

In this tutorial you add a contact page to the site from the [Quickstart](quickstart.md), give it a second section, change its text, and take a section away. Each step is one change set: you write the operations in a JSON file, propose them, and publish.

Before you start, have `npm run dev` running and, in a second terminal, `ENID_URL` and `ENID_TOKEN` set as in [step 2 of the quickstart](quickstart.md#2-get-a-token).

## A page and its route

A page is a `page` node: a title, a description, and a tree of component instances in named slots. A `route` node puts it at a path. Save this as `contact.json`:

```json
{
  "intent": "Add a contact page",
  "ops": [
    {
      "op": "createNode",
      "nodeId": "contact",
      "type": "page",
      "data": {
        "title": "Contact the team",
        "description": "How to reach us: email, phone, and the hours we answer.",
        "slots": {
          "main": [
            {
              "id": "intro",
              "component": "box@1",
              "props": { "as": "section", "padding": "lg" },
              "slots": {
                "children": [
                  { "id": "contact-title", "component": "text@1", "props": { "text": "Contact us", "as": "h1" } },
                  { "id": "contact-text", "component": "text@1", "props": { "text": "Write to hello@example.com and we answer within a day." } }
                ]
              }
            }
          ]
        }
      }
    },
    { "op": "createNode", "nodeId": "route:/contact", "type": "route", "data": { "page": "contact" } }
  ]
}
```

Every instance has an `id` that is unique in the page. Later changes name instances by id, never by their position, so they keep working when the page around them changes. Propose it:

```bash
npx enid propose contact.json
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

Open http://localhost:3000/contact.

## Add a section

`addInstance` inserts an instance, with its children, into a slot. `parentId` is the instance whose slot it goes in, or `null` for the page's own slots; `index` is its place among that slot's children, from 0. Save this as `contact-hours.json`:

```json
{
  "intent": "Show when we answer",
  "ops": [
    {
      "op": "addInstance",
      "nodeId": "contact",
      "parentId": null,
      "slot": "main",
      "index": 1,
      "instance": {
        "id": "hours-section",
        "component": "box@1",
        "props": { "as": "section", "padding": "lg", "background": "muted" },
        "slots": {
          "children": [
            { "id": "hours-title", "component": "text@1", "props": { "text": "When we answer", "as": "h2" } },
            { "id": "hours-text", "component": "text@1", "props": { "text": "Monday to Friday, 9 to 5." } }
          ]
        }
      }
    }
  ]
}
```

```bash
npx enid propose contact-hours.json
npx enid publish <change set id>
```

[Components](components.md) lists every component you can use, with its props and slots.

## Change text and the title

`setProp` sets one prop of one instance, and `setField` sets a field of the node's data, such as its title. One change set can hold several operations; they are applied in order, and published together or not at all. Save this as `contact-edit.json`:

```json
{
  "intent": "Friendlier contact text",
  "ops": [
    { "op": "setProp", "nodeId": "contact", "instanceId": "contact-text", "prop": "text", "value": "Write to hello@example.com. A person answers within a day." },
    { "op": "setField", "nodeId": "contact", "path": ["title"], "value": "Contact the Enid team" }
  ]
}
```

```bash
npx enid propose contact-edit.json
npx enid publish <change set id>
```

## Move and remove

`moveInstance` moves an instance (with its children) to another place, and `removeInstance` takes it away:

```json
{
  "intent": "Hours first, then drop them",
  "ops": [
    { "op": "moveInstance", "nodeId": "contact", "instanceId": "hours-section", "parentId": null, "slot": "main", "index": 0 },
    { "op": "removeInstance", "nodeId": "contact", "instanceId": "hours-section" }
  ]
}
```

That example moves the section and then removes it, to show both; in practice you would only remove it. Removing an instance, like deleting a node, can always be undone by rolling back to an earlier version: see [Publish and roll back](publish-and-rollback.md).

## Do the same from files

Instead of writing operations, you can edit the graph as files and let Enid work out the operations:

```bash
npx enid pull graph
```

Pulling into the `graph/` folder from the quickstart replaces its files with the site as it is now (`enid pull` writes only into an empty folder or an earlier snapshot, never over other files). Edit `graph/page/contact.json` in your editor, then:

```bash
npx enid push graph --intent "Edit the contact page"
```

`push` makes one change set from everything you changed since the pull, against the version you pulled. If someone publishes another change before you publish yours, yours is rebased onto it when you publish, or becomes a `conflict` if you both changed the same thing: see [Change sets](change-sets.md).

## What you learned

- A page is a `page` node, and a `route` node puts it at a path.
- Changes are operations in a change set: `createNode`, `addInstance`, `setProp`, `setField`, `moveInstance`, `removeInstance`, and `deleteNode`. [Pages and operations](pages-and-operations.md) has every field of each.
- Instances are named by id, never by position.

Next: [Write a component](write-a-component.md), to put something on a page that the built-in components do not have.
