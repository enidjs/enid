# @enidjs/cli

The `enid` command: set up Enid in a Next.js app, generate the conventions file, mint tokens,
and change a running site through change sets (`pull`, `push`, `propose`, `preview`,
`publish`, `rollback`, `history`, `check`, `freeze`), and deploy a site to Nidlo, or any other
hosting service that runs the owner API (`login`, `deploy`, `logout`).

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

In an existing Next.js app, before the CLI is installed, use the scoped name:

```bash
npx @enidjs/cli init
```

After that, `npx enid <command>` runs the installed CLI. `npx enid docs` prints where the
documentation for the installed version is; `cli.md` there lists every command. License:
Apache-2.0.
