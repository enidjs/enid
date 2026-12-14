# Enid

Enid is a framework on Next.js in which the site is live, versioned data. Pages are trees of components stored in a graph. Every change is a **change set**: proposed, validated, authorized, and published as a new immutable version, with one-step rollback. People, the `enid` CLI, and AI agents (over MCP) all change the site the same way, under the same rules.

These docs ship inside the `@enidjs/next` package, so they always match the version you installed. Read them from `node_modules/@enidjs/next/docs/`; `enid docs` prints the path.

## Start here

- [Quickstart](quickstart.md): a new app, or Enid in an existing Next.js app, and your first change.
- [Build an app](build-an-app.md): a todo app as graph data, with visitors who sign up and keep their own records.
- [Marketing starter](starter.md): a lead-generation site to start from, running in production with `docker compose up`.
- [Publish your first site](publish-your-first-site.md): an owner's site on Nidlo, the hosting service, from signing up to a custom domain.
- [Deploy with the CLI](deploy-with-the-cli.md): from create-enid-app to a live site, with preview links.
- [Host it yourself](host-it-yourself.md): on any Next.js host or on Vercel, with PostgreSQL and the tick.
- [Concepts](concepts.md): the graph, versions, change sets, authorization, freeze, drift.

## Build

- [Pages and operations](pages-and-operations.md): what a page is, and every operation that changes one.
- [Components](components.md): the primitives, and your own components in `components/`.
- [Forms](forms.md): collections, multi-step forms, encryption, and delivery.
- [Calculators](calculators.md): calculators as data, with formulas and test vectors.
- [Facts](facts.md): sourced statements, regulated terms, and programmatic pages.
- [Site editor](site-editor.md): change, preview, publish, and roll back the site in forms at `/_enid/edit`.
- [Uploads](uploads.md): images, re-made on the server and published as asset nodes.
- [SEO](seo.md): metadata, canonical URLs, structured data, the sitemap.
- [Actions](actions.md): typed, permissioned functions in `actions/`.
- [Agents](agents.md): declaring agents in `agents/<name>/agent.ts`.
- [Models](models.md): the ModelGateway, choosing a model, your own key, self-hosting, tiers, and budgets.
- [Configuration](configuration.md): `createEnidApp`, production storage and sign-in.

## Operate

- [CLI](cli.md): every `enid` command.
- [Operator API](operator-api.md): the HTTP routes under `/_enid/api`.
- [MCP](mcp.md): connecting agents to the operator and public endpoints.
- [Front door](front-door.md): llms.txt, pages as Markdown, ask, and agent visits.
- [Security](security.md): tokens, roles, step-up, freeze, cross-site protection.
- [Errors and not-found pages](errors.md): the site's own error screens, and errors for coding agents.
- [Troubleshooting](troubleshooting.md): common errors and what to do.

## Rules that always hold

1. Every change to the site is a change set. Nothing writes the published graph directly.
2. Authorization is decided by the platform for every request, from the caller's current grants. A change's risk is computed from what it touches, never supplied by the caller.
3. There is no HTML in the graph. Text is text; rich text is a structured document; URLs are checked.
4. A frozen project refuses every write.
5. Errors say what to change. Read them; they are meant for you.
