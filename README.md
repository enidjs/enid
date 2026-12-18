# Enid

A framework layered on Next.js in which the application is live, versioned data. Pages,
components, and actions live in a graph; every change to it is a change set that is
proposed, checked, approved, and published, and can be rolled back. Coding agents and people
operate the site through the same typed, permissioned actions: the `enid` CLI, an operator
API, and an MCP endpoint.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes.

## Start

You need Node.js 24 or later. A new app:

```bash
npx create-enid-app my-site
cd my-site
npm install
npm run dev
```

Or in an existing Next.js app (App Router):

```bash
npx @enidjs/cli init
npm install
npm run dev
```

Development needs no database: a dev store and development sign-in run out of the box.
Production needs PostgreSQL and your own sign-in.

## Documentation

The docs ship inside `@enidjs/next`, matched to the installed version, at
`node_modules/@enidjs/next/docs/` (start with `llms.txt`; `npx enid docs` prints the path). The
same pages are in [packages/next/docs](packages/next/docs), and `apps/docs` builds them into the
site at [enidjs.org](https://enidjs.org), which deploys itself from `main`. New to Enid? Start with
the [quickstart](https://enidjs.org/quickstart.html).

## Packages

| Package | What it is |
|---|---|
| `@enidjs/core` | The graph, change sets, classification, and authorization. No host dependencies. |
| `@enidjs/react` | Primitives, the page-tree renderer, and the Content-Security-Policy. |
| `@enidjs/server` | Web-standard handlers: operator API, MCP, actions, history, tokens. |
| `@enidjs/postgres` | Storage on PostgreSQL 14+, with row-level security per tenant. |
| `@enidjs/next` | The Next.js adapter, and the bundled docs. |
| `@enidjs/cli` | The `enid` command. |
| `create-enid-app` | Creates a new app. |

## Contributing and security

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup, the checks, how
pull requests are tested, and where to find a first issue; [AGENTS.md](AGENTS.md) has the rules
every change keeps, for people and coding agents alike. Everyone taking part follows the
[Code of Conduct](CODE_OF_CONDUCT.md).

[SPEC.md](SPEC.md) describes the framework, [SECURITY-MODEL.md](SECURITY-MODEL.md) the threats
and the rules that answer them, and [SECURITY.md](SECURITY.md) how to report a vulnerability
privately. Do not open a public issue for one.

## License

[Apache-2.0](LICENSE).
