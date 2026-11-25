# create-enid-app

Creates a new Next.js app with Enid wired in: the routes, the page, the proxy, the
conventions, and a managed `AGENTS.md` section.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

```bash
npx create-enid-app my-site
cd my-site
npm install
npm run dev
```

For a lead-generation site to start from, with a production setup for `docker compose up` and PostgreSQL:

```bash
npx create-enid-app my-site --template marketing
```

You need Node.js 24 or later. Development runs on a built-in dev store and development
sign-in; production needs PostgreSQL and your own sign-in. The documentation ships with
`@enidjs/next`, in `node_modules/@enidjs/next/docs/`. License: Apache-2.0.
