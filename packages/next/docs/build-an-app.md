# Build an app

An Enid app is graph data, like an Enid site: its data model, its forms, its pages, and its routes are nodes, changed through change sets and live without a build. This page builds a todo app from `create-enid-app --template app`: visitors sign up, add todos, open, edit, and archive them, and see only their own. Then an agent adds a page, and the owner adds a field.

You need Node.js 24 or later. Development needs no database.

## 1. Create the app

```bash
npx create-enid-app my-app --template app
cd my-app
npm install
npm run dev
```

Open http://localhost:3000. The home page, like every page here, comes from the graph. The app is in `enid/app.json`, published as one change set on the first start:

| Node | What it is |
|---|---|
| `collection:todos` | The data model: `title`, `notes`, and `done`, none of them personal, and the access rule `{ "visitor": { "create": "own", "read": "own", "update": "own", "archive": "own" } }`. |
| `form:todo-new`, `form:todo` | The forms that add a todo (title and notes) and edit one (title, notes, and done). |
| `todos` at `route:/todos` | `list@1` with `"mine": true`, linking each todo to `/todos/:id`, and `form@1` with `"owner": "visitor"` to add one. |
| `todo` at `route:/todos/:id` | `record@1` bound to `{ "$param": "id" }`, `form@1` with `"record": { "$param": "id" }` to edit it, and `button@1` with `"action": "archive"`. |

Both todo pages are `noindex`: they show one visitor's data. See [Forms](forms.md#records-an-app-can-use) for the access rule and the components, and [Pages and operations](pages-and-operations.md) for routes.

`enid/app.json` is only the first content. After the first start, the app changes through change sets; editing the file changes nothing. Use `enid pull` to get the live graph as files.

## 2. Sign up

Choose **Sign in or sign up** and enter an email address. The app signs its visitors in with Enid Auth, which is built in. In development there is no mail server, so the sign-up link is printed in the terminal that runs `npm run dev`:

```
[enid] Mail to ann@example.com (development: not sent): Finish signing up to localhost
Open this link to finish signing up to localhost. It works once, for 15 minutes:

http://localhost:3000/_enid/sign-in/email#t=...
```

Open the link: you are signed in as a visitor. On **Your account** (`/_enid/account`) add a passkey, and sign in with it next time.

- A visitor is the app's own customer, never staff: every operator route and every change to the app refuses them. See [Sign-in](auth.md#staff-and-visitors).
- In development, visitors' accounts and sessions are kept in `.enid/` (beside the dev store's file, with only hashes of their secrets), so every process of `npm run dev` knows them and a restart keeps them. The todos themselves are kept in memory by the process that made them, as all records are in development: a restart empties every list. Delete `.enid/` to start over. You, running the app, still use development sign-in and `enid token --dev-user owner`.
- The template turns this on with `visitors: { signUp: true }` in `enid/site.ts`. In production, sign-up needs a mailer: fill in `enid/mailer.ts`.

## 3. Use it

Open **My todos** (`/todos`):

1. **Create.** Add a todo with the form. It is stored as a record that you own.
2. **List.** It appears in the list, newest first, linked to `/todos/<id>`.
3. **Open.** The todo's page shows its title, notes, and whether it is done.
4. **Edit.** Change it with the form on that page, which starts filled in from the record.
5. **Archive.** The **Archive** button takes it out of your list. Archiving is a soft delete.

Everything a record holds is shown as text, never as markup.

Now sign up as a second visitor, in a private window. Their `/todos` is empty, and the first visitor's `/todos/<id>` shows "This todo is not here", the same as for an id that does not exist, with no form and no archive button. Every query names the signed-in visitor as the owner, so another visitor's record is never read, changed, or archived.

## 4. An agent adds a page

An agent changes the app the way it changes a site: with a change set. Mint a token and connect the agent over MCP at `http://localhost:3000/_enid/mcp` (see [MCP](mcp.md)):

```bash
export ENID_TOKEN=$(npx enid token --dev-user owner)
```

Say it proposes a page of the todos that are done, at `/todos/done`:

```json
{
  "intent": "A page of the todos that are done",
  "ops": [
    {
      "op": "createNode", "nodeId": "done", "type": "page",
      "data": {
        "title": "Done", "noindex": true,
        "slots": { "main": [{
          "id": "done-list", "component": "list@1",
          "props": { "collection": "todos", "mine": true, "primary": { "$field": "title" },
                     "where": { "done": true }, "link": "/todos/:id", "title": "Done", "empty": "Nothing done yet." }
        }] }
      }
    },
    { "op": "createNode", "nodeId": "route:/todos/done", "type": "route", "data": { "page": "done" } }
  ]
}
```

`enid.propose` validates it and returns the change set's id and status; `enid.publish` puts it live. `/todos/done` is an exact route, so it wins over `/todos/:id`. Each visitor sees only their own todos there, as on `/todos`. Nothing was built or deployed.

From files instead: `npx enid pull graph`, add `graph/page/done.json` and `graph/route/route%3A%2Ftodos%2Fdone.json`, then `npx enid push graph --intent "A page of the todos that are done"` and `npx enid publish <change set id>`. See [Quickstart](quickstart.md).

## 5. The owner adds a field

A new field changes the collection, its schema. That is rung 3, so publishing it needs a person who signed in recently, and a token never counts as a recent sign-in (see [Security](security.md#step-up)). An agent may still propose it, if its token has `data.write`, the capability for collections, which you ask for with `--scope data.write`. The change then waits as `awaiting_approval (step_up_to_publish)` until you approve it at `/_enid/approvals`. Here the owner does it all.

The change set adds a `due` date to the collection and to the edit form:

```json
{
  "intent": "Todos get a due date",
  "ops": [
    { "op": "setField", "nodeId": "collection:todos", "path": ["fields", "due"],
      "value": { "type": "date", "label": "Due", "personal": false } },
    { "op": "setField", "nodeId": "form:todo", "path": ["steps", 0, "fields"],
      "value": [{ "field": "title", "required": true }, { "field": "notes" }, { "field": "done" }, { "field": "due" }] }
  ]
}
```

In development, the owner's development session counts as a recent sign-in. Send the change set with it to the [operator API](operator-api.md), then publish:

```bash
CSRF=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
enid_api() {
  curl -s -X POST "http://localhost:3000/_enid/api/$1" -H "Origin: http://localhost:3000" \
    -H "Cookie: enid_dev_user=owner; __Host-enid-csrf=$CSRF" -H "x-enid-csrf: $CSRF" \
    -H "Content-Type: application/json" -d "$2"
}
enid_api change-sets "$(cat due-date.json)"        # prints the change set, with its id
enid_api change-sets/<change set id>/publish '{}'
```

The edit form on every todo's page now asks for the due date, and saves it. Records stored before the change simply have none. Fields are added or deprecated, never removed or retyped, and a personal field never becomes non-personal: see [Changing a collection](forms.md#changing-a-collection).

In production, the owner signs in with a passkey at `/_enid/sign-in` and presses **Approve and publish** on the agent's change at `/_enid/approvals`, which says what it does first, with the old and new value of each field.

## What the quickstart test checks

`packages/next/test/app-starter.test.ts` runs all of this against `next dev`: it creates the app with `--template app`, signs a visitor up with the printed link, adds a passkey and signs in with it, then creates, lists, opens, edits, and archives a todo. A second visitor sees none of it, gets the missing notice on the first visitor's URL, and has their posts for it refused. An agent's token adds the done page over MCP, and the owner adds the due-date field.

## Next

- [Forms](forms.md#records-an-app-can-use): access rules, `list@1`, `record@1`, record forms, and the archive button.
- [Components](components.md): every component and its props.
- [Sign-in](auth.md): passkeys, email links, sessions, and visitors.
- [Host it yourself](host-it-yourself.md): the app in production with PostgreSQL, where visitors' accounts and records are kept.
