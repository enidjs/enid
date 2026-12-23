# Quickstart

In this page you create an Enid site, meet the agents it comes with, change it from files, undo the change, and then let an AI agent change it. Every command here was run on a fresh app, and the output shown is what it printed.

You need Node.js 24 or later. You do not need a database: in development, a dev store keeps the site in `.enid/dev-store.json`, and development sign-in gives you three users: `owner`, `editor`, and `viewer`.

## 1. Create the app

```bash
npx create-enid-app my-site
cd my-site
npm install
npm run dev
```

Open http://localhost:3000. You see a small business website, "Good work, explained plainly", with Home, Services, About, and Contact pages, a contact form, and a menu that folds away on a phone. It is the website starter, the default: see [Starters](starter.md#website-starter). None of it is a file in `app/`: each page is a `page` node in the site's graph, its colours and fonts are the graph's `theme` node, and the app renders them.

The new app has these parts:

| Path | What it is |
|---|---|
| `enid/site.ts` | `createEnidApp`: storage, sign-in, and settings. In development it uses the dev store and development sign-in; in production, PostgreSQL. |
| `enid/starter.json`, `enid/seed.ts` | The starter's pages, theme, and form. They are published once, on the first start, as the site's first change set. After that the site changes only through change sets. |
| `enid/agents.ts` | The built-in agents' installs, published with the starter. |
| `app/[[...slug]]/` | Renders the graph's pages at their routes. |
| `app/%5Fenid/` | Enid's own routes under `/_enid`: the operator API, MCP, preview, and the site editor. |
| `proxy.ts` | Sets a strict Content-Security-Policy on every response. |
| `components/`, `actions/`, `agents/` | Your code: components pages can use, actions agents and people can call, and agents. |
| `enid.gen.ts` | Generated from those three folders by `enid generate`, which `npm run dev` runs. Do not edit it. |
| `AGENTS.md` | Instructions for coding agents that work in this app. |

To start from something else, pass a template: `--template blank` (one page and the theme), `--template marketing` (a lead-generation site for a local service business, see [Marketing starter](starter.md#marketing-starter)), `--template app` (visitors sign up and keep their own records, see [Build an app](build-an-app.md)), or `--template minimal` (one welcome page, no production setup). Every template but `minimal` runs in production with `docker compose up`.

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

## 3. Meet the built-in agents

The site came with Enid's agents installed. List them:

```bash
npx enid agents
```

```text
enid.api-maintenance@1.0.0  checks_only  L1  (agent:api-maintenance)
  granted: graph.read, analytics.read, pages.write, data.write
  runs: after an API Monitor run that finds a regression
  Diagnoses regressions and proposes restores with no model. One it cannot place, or a code fix, needs a model key and a budget; until then it goes to a person.
enid.seo-manager@1.0.0  checks_only  L1  (agent:seo-manager)
  granted: graph.read, pages.write
  runs: after the daily SEO scan
  Points broken internal links at the closest page with no model. Titles, descriptions, and alt text need a model key and a budget; until then those findings stay in the scan.
enid.site-manager@1.0.0  needs_model  L1  (agent:site-manager)
  granted: graph.read, pages.write
  runs: when you ask it (enid ask-site-manager, or the box on /_enid/approvals)
  Plans with a model: set a model key and a budget, then ask it for a change. Until then, asking it says what to set.

No model key is set: what needs no model still runs, and nothing spends tokens.
Always on, with no model: API Monitor (every 15 minutes), SEO scanner (every day at 06:00 UTC), Weekly report (every Monday at 07:00 UTC).
```

Each agent is at autonomy `L1`: it proposes change sets and a person publishes them. Each has only the capabilities its work needs, and none can publish or install agents. With no model key they do the work that needs none: the SEO scanner and the API Monitor run on their schedule (the first time about 30 seconds after `npm run dev` starts), and the SEO Manager and API Maintenance turn what they find into proposals. Nothing spends tokens until you set a model key and a budget: see [Agents](agents.md#the-built-in-agents) and [Models](models.md).

To run the checks now, mint a token with the capabilities they need:

```bash
ENID_TOKEN=$(npx enid token --dev-user owner --scope graph.read --scope analytics.read --scope data.write) npx enid monitor run
```

```text
monitor at 2026-12-17T04:20:29.302Z: 15 passed, 0 failed
seo at 2026-12-17T04:20:29.305Z: 4 passed, 0 failed
```

The starter's four pages pass the SEO scan: each has its own title and description of the right length, every link resolves, and every image has alt text. See [SEO](seo.md) and [Monitor](monitor.md).

## 4. Change the site from files

Write the published site to files:

```bash
npx enid pull graph
```

```text
Pulled 14 nodes of version 307df8a9-a232-42e4-a98c-faad86fe9e90 into /path/to/my-site/graph.
```

`graph/` now has one file per node: `page/home.json` and the other pages, `route/route%3A%2F.json` (the route that puts the home page at `/`) and the other routes, `theme/theme.json`, the contact form and its collection, the three agent installs, and `enid-base.json` (the version you pulled). Open `graph/page/home.json` and change the `"text"` of the instance whose `"id"` is `"home-headline"`:

```json
{ "id": "home-headline", "component": "text@1", "props": { "text": "Hello from my first change", "as": "h1", "size": "display", "weight": "regular", "align": "center" } }
```

Turn your edit into a change set:

```bash
npx enid push graph --intent "My first change"
```

```text
Change set e7b1122e-0c19-419e-875b-6cd86aa41bdb: approved
Next: enid preview e7b1122e-0c19-419e-875b-6cd86aa41bdb, then enid publish e7b1122e-0c19-419e-875b-6cd86aa41bdb.
```

Nothing visitors see has changed yet. The change set was checked (the component exists, its props are valid) and it is `approved` because you are the owner. An editor's riskier change would be `awaiting_approval` instead: see [Permissions](permissions.md).

Look at it before anyone else does, then publish it. Use your own change set id:

```bash
npx enid preview e7b1122e-0c19-419e-875b-6cd86aa41bdb
npx enid publish e7b1122e-0c19-419e-875b-6cd86aa41bdb
```

`preview` prints a link to an unpublished version, which only someone signed in may open. Open it: in development you land on the development sign-in page, which lists three users, `owner`, `editor`, and `viewer`. Choose `owner`, and you are sent back to the preview. You can open that page yourself at http://localhost:3000/_enid/dev-sign-in to switch users or sign out.

Signing in there also lets you into the site editor at `/_enid/edit` and the approvals page at `/_enid/approvals`, which also lists the agents and what each can do now. Choose `editor` or `viewer` to see the site as them. The page exists only in development (`npm run dev`, which sets `ENID_DEV=1`), and only at this machine's own addresses, such as `localhost` ([how to allow another](configuration.md#who-can-reach-a-development-site)); a deployed site answers 404 there.

`publish` prints `Published: version 5338f136-… is live.` Reload http://localhost:3000: the headline has changed.

## 5. Undo it

```bash
npx enid history
```

```text
5338f136-470d-4fef-a7cd-5c4df236d8ba	2026-12-17T04:20:13.792Z	production	My first change
3e6c28c8-5d84-43e6-aa93-99b74bc1a2fb	2026-12-17T04:20:13.639Z	-	My first change
c1e726fb-e9cd-4aa3-bdd1-d9fc9c8dc846	2026-12-17T04:20:11.776Z	-	The site's first content
307df8a9-a232-42e4-a98c-faad86fe9e90	2026-12-17T04:20:11.754Z	-	The site's first content
38d7f837-3a8a-467a-ad5c-717bcb4900b5	2026-12-17T04:20:11.638Z	staging
```

Each line is a version: its id, when it was made, where it is live, and its intent. The second line is the preview you made. "The site's first content" can appear twice: `next dev` may start the app twice at once, and each tried to publish the starter; the second was refused as a conflict, so one of them was never live. Roll back to the version `enid pull` printed, the one that was live before your change:

```bash
npx enid rollback 307df8a9-a232-42e4-a98c-faad86fe9e90
```

```text
Rolled back from 5338f136-470d-4fef-a7cd-5c4df236d8ba to 307df8a9-a232-42e4-a98c-faad86fe9e90 in 17 ms.
```

Reload: the old headline is back. Nothing was deleted; production just points at an earlier version. See [Publish and roll back](publish-and-rollback.md).

## 6. Let an agent change it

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
Using the enid tools, change the home page's headline (node home, instance home-headline) to "Built with Enid", then publish it.
```

The agent calls the `enid.propose` tool with an intent and operations, then `enid.publish` with the change set's id. Any other MCP client works the same way: give it the URL and the header. [MCP](mcp.md) lists every tool.

To see exactly what the agent sends, make the same call yourself:

```bash
curl -s http://localhost:3000/_enid/mcp \
  -H "Authorization: Bearer $ENID_TOKEN" \
  -H "Content-Type: application/json" \
  -H "MCP-Protocol-Version: 2025-06-18" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"enid.propose","arguments":{"intent":"A clearer headline","ops":[{"op":"setProp","nodeId":"home","instanceId":"home-headline","prop":"text","value":"Built with Enid"}]}}}'
```

The answer ends with the result:

```json
"structuredContent": { "id": "768a90fb-d452-4ea2-8a07-85939179994f", "status": "approved", "findings": [], "reason": "role_owner" }
```

Publish it with `npx enid publish <id>`, or with the `enid.publish` tool and `{"changeSet": "<id>"}`.

An agent can do only what its token allows. To keep a person in the loop, give the agent its own token without `publish`, and put `${AGENT_TOKEN}` in `.mcp.json` in place of `${ENID_TOKEN}`:

```bash
export AGENT_TOKEN=$(npx enid token --dev-user owner --scope graph.read --scope pages.write)
```

A token can also be made for the agent itself, so that its changes carry its name and always wait for a person: see [Connect an agent](mcp.md#connect-an-agent).

The agent's change sets then wait as `awaiting_approval` until you approve and publish them with your own token: see [Review changes from others](review-changes.md).

The built-in Site Manager does this inside the site, from a request in plain words. It plans with a model, so until a model key is set, asking it says what to set:

```bash
ENID_TOKEN=$(npx enid token --dev-user owner --scope agents.manage) npx enid ask-site-manager "Add a pricing page"
```

```text
This site has no model configured, so the Site Manager cannot run. Set up the model gateway first.
```

See [Models](models.md) to set one up, and [Agents](agents.md#the-built-in-agents) for what it does.

## Enid in an existing Next.js app

If you already have a Next.js app that uses the App Router (`app/` or `src/app/`), add Enid to it instead of step 1. In the app's directory:

```bash
npx @enidjs/cli init
npm install
npm run dev
```

Use the scoped name the first time: the app does not have the CLI yet, and `npx enid` would look for a different package called `enid`. Once `init` has added `@enidjs/cli`, `npx enid` runs the installed one.

`init` lists what it did. It adds files and never overwrites one; it changes only `package.json` (the `@enidjs` packages, and a `dev` script of `next dev` becomes `enid dev`), `next.config` (wrapped in `withEnid`), and `.gitignore` (`.enid/`). It does not add Enid's proxy unless you pass `--with-proxy`, because the proxy's strict Content-Security-Policy can block your own inline scripts (see [Security](security.md)).

`init` does not add the website starter or the built-in agents: your app keeps its own pages and design. Enid starts with one welcome page, and an owner can install an agent later with one change set (see [Agents](agents.md#installing-an-agent)).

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

Open http://localhost:3000/hello. Steps 4 to 6 work the same from here, on the `hello` page.

## Next

- [Add a page](add-a-page.md): pages, routes, and sections, with every operation you need.
- [How Enid works](concepts.md): what a change set, a version, and `decide()` are.
- Before you deploy, read [Configuration](configuration.md): production needs PostgreSQL and real sign-in.
