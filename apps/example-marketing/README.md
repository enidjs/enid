# example-marketing

The reference marketing site: the marketing starter (`@enidjs/starter-marketing`) with its demo content, a fictional plumbing business, on Enid. `npx create-enid-app my-site --template marketing` gives the same site with placeholder copy and draft facts; see `packages/next/docs/starter.md`.

```bash
pnpm install
pnpm --filter example-marketing dev               # http://localhost:3000, on the dev store
export ENID_TOKEN=$(npx enid token --dev-user owner)
npx enid pull graph                               # the site as files
```

Its tests run it in production on real PostgreSQL (`ENID_TEST_DB=postgres`, and `DATABASE_URL` for a server of your own):

```bash
ENID_TEST_DB=postgres pnpm --filter example-marketing test:e2e    # setup, build, start, then every page, the forms, the owner's flow, ask
ENID_TEST_DB=postgres pnpm --filter example-marketing test:cwv    # A3.8: Core Web Vitals live against static copies, with Lighthouse
```

`test:cwv` needs Chrome (set `CHROME_PATH` to choose one).
