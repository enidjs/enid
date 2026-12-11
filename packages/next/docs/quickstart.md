# Quickstart

You need Node.js 24 or later. Development needs no database: a dev store saves the site to `.enid/dev-store.json`, and development sign-in gives you three users: `owner`, `editor`, and `viewer`.

## A new app

```bash
npx create-enid-app my-site
cd my-site
npm install
npm run dev
```

Open http://localhost:3000. You see "Welcome to your Enid site": a page from the graph, not from a file in `app/`.

To start from one page and the theme, with production on `docker compose up`, use `npx create-enid-app my-site --template blank`. To start from a whole site, use `--template marketing`: see [Marketing starter](starter.md). To start from an app whose visitors sign up and keep their own records, use `--template app`: see [Build an app](build-an-app.md). To put a site live, see [Deploy with the CLI](deploy-with-the-cli.md) or [Host it yourself](host-it-yourself.md).

## Enid in an existing Next.js app

Your app must use the App Router (`app/` or `src/app/`). In its directory:

```bash
npx @enidjs/cli init
npm install
npm run dev
```

Use the scoped name here: the app does not have the CLI yet, and `npx enid` would look for a different package called `enid`. Once `init` has added `@enidjs/cli` to the app, `npx enid` runs the installed one.

`enid init` adds files and never overwrites one. It edits only `package.json` (the `@enidjs` packages, `enid generate` in `predev` and `prebuild`, and a `dev` script that is plain `next dev`, which becomes `enid dev`: Enid's dev store and development sign-in run only in development mode, which `enid dev` turns on), `next.config` (wrapping your export in `withEnid`), and `.gitignore` (`.enid/`). If your app has its own `app/page.tsx`, your home page stays yours and Enid serves the other paths. It does not add Enid's proxy unless you pass `--with-proxy`, because the proxy sets a strict Content-Security-Policy on every route (see [Security](security.md)).

## A token for the CLI and for agents

The CLI and MCP authenticate with an operator token. On your dev site:

```bash
export ENID_URL=http://localhost:3000
export ENID_TOKEN=$(npx enid token --dev-user owner)
```

The token lasts one hour. Mint a new one the same way when it expires.

## Your first change, from files

```bash
npx enid pull graph                      # the published site as files in graph/
```

Edit `graph/page/home.json`: change the `"text"` of the instance with id `"headline"`. Then:

```bash
npx enid push graph --intent "My first change"
```

The output names the change set and its status, for example `Change set 3f2c…: approved`. Then:

```bash
npx enid preview <change set id>         # a link to see it before anyone else
npx enid publish <change set id>         # live
```

Reload http://localhost:3000. To undo it:

```bash
npx enid history                         # versions, newest first
npx enid rollback <earlier version id>
```

## Your first change, from an agent

Point an MCP client at `http://localhost:3000/_enid/mcp` with the header `Authorization: Bearer <your ENID_TOKEN>`. The agent calls `enid.propose` with an intent and operations, then `enid.publish` with the change set id. For example, these `enid.propose` arguments change the headline:

```json
{
  "intent": "A clearer headline",
  "ops": [{ "op": "setProp", "nodeId": "home", "instanceId": "headline", "prop": "text", "value": "Built with Enid" }]
}
```

See [MCP](mcp.md) for the tools, and [Pages and operations](pages-and-operations.md) for every operation.

## Next

- Add your own components in `components/`, actions in `actions/`, and agents in `agents/<name>/agent.ts`. `npm run dev` picks them up (`enid generate` writes `enid.gen.ts`).
- Before deploying, read [Configuration](configuration.md): production needs PostgreSQL and your real sign-in.
