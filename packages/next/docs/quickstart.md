# Quickstart

In this page you create an Enid site, change it from files, undo the change, and then let an AI agent change it. Every command here was run on a fresh app, and the output shown is what it printed.

You need Node.js 24 or later. You do not need a database: in development, a dev store keeps the site in `.enid/dev-store.json`, and development sign-in gives you three users: `owner`, `editor`, and `viewer`.

## 1. Create the app

```bash
npx create-enid-app my-site
cd my-site
npm install
npm run dev
```

Open http://localhost:3000. You see "Welcome to your Enid site". That page is not a file in `app/`: it is a `page` node in the site's graph, and the app renders it.

The new app has these parts:

| Path | What it is |
|---|---|
| `enid/site.ts` | `createEnidApp`: storage, sign-in, and settings. In development it uses the dev store and development sign-in. |
| `app/[[...slug]]/` | Renders the graph's pages at their routes. |
| `app/%5Fenid/` | Enid's own routes under `/_enid`: the operator API, MCP, preview, and the site editor. |
| `proxy.ts` | Sets a strict Content-Security-Policy on every response. |
| `components/`, `actions/`, `agents/` | Your code: components pages can use, actions agents and people can call, and agents. |
| `enid.gen.ts` | Generated from those three folders by `enid generate`, which `npm run dev` runs. Do not edit it. |
| `AGENTS.md` | Instructions for coding agents that work in this app. |

To start from more than one page, pass a template: `--template blank` (one page and the theme, with production on `docker compose up`), `--template marketing` (a whole site, see [Marketing starter](starter.md)), or `--template app` (visitors sign up and keep their own records, see [Build an app](build-an-app.md)).

## 2. Get a token

The CLI and agents act on the site with an operator token. Leave `npm run dev` running, open a second terminal in `my-site`, and run:

```bash
export ENID_URL=http://localhost:3000
export ENID_TOKEN=$(npx enid token --dev-user owner)
```

The command prints one line about the token and puts the token itself in `ENID_TOKEN`:

```text
Token for owner on http://localhost:3000, scopes graph.read pages.write publish rollback, expires 2026-12-16T15:10:05.992Z.
```

The token lasts one hour (`--ttl 86400` makes one that lasts a day, the most). When the CLI says "Set ENID_TOKEN to an operator token", the token has expired or was exported in another terminal: run the second line again.

## 3. Change the site from files

Write the published site to files:

```bash
npx enid pull graph
```

```text
Pulled 2 nodes of version b967939e-b989-455d-aab5-38498300860c into /path/to/my-site/graph.
```

`graph/` now has one file per node: `page/home.json` (the page), `route/route%3A%2F.json` (the route that puts it at `/`), and `enid-base.json` (the version you pulled). Open `graph/page/home.json` and change the `"text"` of the instance whose `"id"` is `"headline"`:

```json
{ "id": "headline", "component": "text@1", "props": { "text": "Hello from my first change", "as": "h1" } }
```

Turn your edit into a change set:

```bash
npx enid push graph --intent "My first change"
```

```text
Change set 769b1b5e-8269-48b9-b51e-53f789994675: approved
Next: enid preview 769b1b5e-8269-48b9-b51e-53f789994675, then enid publish 769b1b5e-8269-48b9-b51e-53f789994675.
```

Nothing visitors see has changed yet. The change set was checked (the component exists, its props are valid) and it is `approved` because you are the owner. An editor's riskier change would be `awaiting_approval` instead: see [Permissions](permissions.md).

Look at it before anyone else does, then publish it. Use your own change set id:

```bash
npx enid preview 769b1b5e-8269-48b9-b51e-53f789994675
npx enid publish 769b1b5e-8269-48b9-b51e-53f789994675
```

`preview` prints a link to an unpublished version, which only someone signed in may open. Open it: in development you land on the development sign-in page, which lists three users, `owner`, `editor`, and `viewer`. Choose `owner`, and you are sent back to the preview. You can open that page yourself at http://localhost:3000/_enid/dev-sign-in to switch users or sign out.

Signing in there also lets you into the site editor at `/_enid/edit` and the approvals page at `/_enid/approvals`. Choose `editor` or `viewer` to see the site as them. The page exists only in development (`npm run dev`, which sets `ENID_DEV=1`); a deployed site answers 404 there.

`publish` prints `Published: version fed106a2-… is live.` Reload http://localhost:3000: the headline has changed.

## 4. Undo it

```bash
npx enid history
```

```text
fed106a2-7e93-4e5f-8933-a0e70599bd89	2026-12-16T14:10:27.971Z	production	My first change
4dea8fed-8289-4e77-86ef-a6f0844f860a	2026-12-16T14:10:27.715Z	-	My first change
b967939e-b989-455d-aab5-38498300860c	2026-12-16T14:09:44.720Z	-	Welcome page
85b7d9e0-75c3-41f2-bfce-b830262c8bf5	2026-12-16T14:09:44.704Z	staging
```

Each line is a version: its id, when it was made, where it is live, and its intent. The second line is the preview you made. Roll back to the "Welcome page" version:

```bash
npx enid rollback b967939e-b989-455d-aab5-38498300860c
```

```text
Rolled back from fed106a2-7e93-4e5f-8933-a0e70599bd89 to b967939e-b989-455d-aab5-38498300860c in 7 ms.
```

Reload: the old headline is back. Nothing was deleted; production just points at an earlier version. See [Publish and roll back](publish-and-rollback.md).

## 5. Let an agent change it

Agents change the site over MCP, at `http://localhost:3000/_enid/mcp`, with the same token in an `Authorization` header. They get the same checks and permissions as the CLI.

With Claude Code, add a file called `.mcp.json` to `my-site`:

```json
{
  "mcpServers": {
    "enid": {
      "type": "http",
      "url": "http://localhost:3000/_enid/mcp",
      "headers": { "Authorization": "Bearer ${ENID_TOKEN}" }
    }
  }
}
```

Claude Code fills in `${ENID_TOKEN}` from your environment, so the token is never written to the file. Start `claude` in the terminal where you exported `ENID_TOKEN`, approve the `enid` server when it asks, and ask:

```text
Using the enid tools, change the home page's headline (node home, instance headline) to "Built with Enid", then publish it.
```

The agent calls the `enid.propose` tool with an intent and operations, then `enid.publish` with the change set's id. Any other MCP client works the same way: give it the URL and the header. [MCP](mcp.md) lists every tool.

To see exactly what the agent sends, make the same call yourself:

```bash
curl -s http://localhost:3000/_enid/mcp \
  -H "Authorization: Bearer $ENID_TOKEN" \
  -H "Content-Type: application/json" \
  -H "MCP-Protocol-Version: 2025-06-18" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"enid.propose","arguments":{"intent":"A clearer headline","ops":[{"op":"setProp","nodeId":"home","instanceId":"headline","prop":"text","value":"Built with Enid"}]}}}'
```

The answer ends with the result:

```json
"structuredContent": { "id": "57984731-d1f2-4300-b04f-c7b720a21c13", "status": "approved", "findings": [], "reason": "role_owner" }
```

Publish it with `npx enid publish <id>`, or with the `enid.publish` tool and `{"changeSet": "<id>"}`.

An agent can do only what its token allows. To keep a person in the loop, give the agent its own token without `publish`, and put `${AGENT_TOKEN}` in `.mcp.json` in place of `${ENID_TOKEN}`:

```bash
export AGENT_TOKEN=$(npx enid token --dev-user owner --scope graph.read --scope pages.write)
```

The agent's change sets then wait as `awaiting_approval` until you approve and publish them with your own token: see [Review changes from others](review-changes.md).

## Enid in an existing Next.js app

If you already have a Next.js app that uses the App Router (`app/` or `src/app/`), add Enid to it instead of step 1. In the app's directory:

```bash
npx @enidjs/cli init
npm install
npm run dev
```

Use the scoped name the first time: the app does not have the CLI yet, and `npx enid` would look for a different package called `enid`. Once `init` has added `@enidjs/cli`, `npx enid` runs the installed one.

`init` lists what it did. It adds files and never overwrites one; it changes only `package.json` (the `@enidjs` packages, and a `dev` script of `next dev` becomes `enid dev`), `next.config` (wrapped in `withEnid`), and `.gitignore` (`.enid/`). It does not add Enid's proxy unless you pass `--with-proxy`, because the proxy's strict Content-Security-Policy can block your own inline scripts (see [Security](security.md)).

If your app has its own `app/page.tsx`, your home page stays yours, and Enid's welcome page at `/` is hidden behind it. So make your first change a new page somewhere else. Save this as `hello.json`:

```json
{
  "intent": "Add a hello page",
  "ops": [
    {
      "op": "createNode",
      "nodeId": "hello",
      "type": "page",
      "data": {
        "title": "Hello from Enid",
        "description": "A first page served by Enid from the graph, next to the app's own pages.",
        "slots": {
          "main": [{ "id": "headline", "component": "text@1", "props": { "text": "Hello from Enid", "as": "h1" } }]
        }
      }
    },
    { "op": "createNode", "nodeId": "route:/hello", "type": "route", "data": { "page": "hello" } }
  ]
}
```

Then, with the token from step 2:

```bash
npx enid propose hello.json
npx enid publish <change set id>
```

Open http://localhost:3000/hello. Steps 3 to 5 work the same from here, on the `hello` page.

## Next

- [Add a page](add-a-page.md): pages, routes, and sections, with every operation you need.
- [How Enid works](concepts.md): what a change set, a version, and `decide()` are.
- Before you deploy, read [Configuration](configuration.md): production needs PostgreSQL and real sign-in.
