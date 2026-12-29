# create-enid-app

Creates a new Next.js app with Enid wired in: the routes, the page, the proxy, the
conventions, and a managed `AGENTS.md` section. By default it starts from the website starter:
four designed pages, a contact form, a theme, and Enid's built-in agents (the Site Manager, the
SEO Manager, and API Maintenance) installed at autonomy L1, with a production setup for
`docker compose up` and PostgreSQL.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

```bash
npx create-enid-app my-site
cd my-site
npm install
npm run dev
```

`npx enid agents` lists the agents and whether each can work now. With no model key they run
the checks that need none, and nothing spends tokens.

For a kind of business: `--template restaurant` (a menu and table bookings), `--template salon`
(prices and appointments nobody can double-book), and `--template trades` (prices and quote
requests). Each has its own design.

Other templates: `--template marketing` (a lead-generation site), `--template blank` (one page),
`--template app` (visitors sign up and keep their own records), and `--template minimal` (one
welcome page, no production setup). See `starter.md` in the docs.

You need Node.js 24 or later. Development runs on a built-in dev store and development
sign-in; production needs PostgreSQL and your own sign-in. The documentation ships with
`@enidjs/next`, in `node_modules/@enidjs/next/docs/`. License: Apache-2.0.
