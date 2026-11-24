# Configuration

## enid/site.ts

`enid init` and `create-enid-app` write this file; it is yours to change.

```ts
import { createEnidApp } from "@enidjs/next";
import { conventions } from "../enid.gen";

export const enid = createEnidApp({ conventions });
```

The routes use it: `app/%5Fenid/[...path]/route.ts` exports `enid.GET` and `enid.POST`, the catch-all page exports `enid.Page` and `enid.generateMetadata`, and `app/.well-known/oauth-protected-resource/[...path]/route.ts` exports `enid.protectedResource`.

## createEnidApp options

| Option | Default | Meaning |
|---|---|---|
| `conventions` | none | From `enid.gen.ts`: your components, actions, and agents. |
| `projectId` | `"site"` | The project this deployment serves. |
| `storage` | the dev store (development only) | Where the graph lives. Required in production. |
| `auth` | development sign-in (development only) | Who is signed in, and what they may do. Required in production. |
| `resource` | `ENID_RESOURCE`, else `http://localhost:$PORT` | This deployment's address; operator tokens are bound to it. Set it to the public URL in production. |
| `policy` | `{ imageHosts: [] }` | `imageHosts`: the hosts `image@1` may load `https:` images from, e.g. `["cdn.example.com"]`. `redirectHosts`: the hosts redirect nodes may send visitors to, e.g. `["shop.example.com"]` (default none: redirects stay on this site). |
| `seed` | `true` | On an empty project, publish a welcome page at `/`. |
| `devStoreFile` | `.enid/dev-store.json` | Where the dev store saves. |
| `keys` | `ENID_RECORDS_KEY` and `ENID_RECORDS_OLD_KEYS` | The key that encrypts personal fields and form drafts. See [Forms](forms.md#encryption). |
| `seo` | none | Site-wide SEO: `siteName`, `titleTemplate`, `defaultDescription`, `logo`, `image`, `organization`. See [SEO](seo.md). |
| `deliveries` | none | Handlers that deliver each submission, by kind. See [Forms](forms.md#delivery). |

## Development

The dev store keeps the site in memory and saves it to `.enid/dev-store.json` after each change, so restarts keep it. Delete that file to start over. Development sign-in has three users, chosen by the `enid_dev_user` cookie: `owner` (with step-up), `editor`, and `viewer`. Both refuse to run when `NODE_ENV` is `production`.

## Production

Production needs PostgreSQL and your own sign-in:

```ts
import { createEnidApp } from "@enidjs/next";
import { connectAsApp, postgresAdapter } from "@enidjs/postgres";
import { conventions } from "../enid.gen";
import { auth } from "./auth"; // your AuthAdapter and policy provider

export const enid = createEnidApp({
  conventions,
  storage: async () => postgresAdapter(await connectAsApp(process.env.ENID_DATABASE_URL!), process.env.ENID_ORG_ID!),
  auth,
  resource: "https://example.com",
  policy: { imageHosts: ["cdn.example.com"] },
});
```

- Run the migrations with a privileged connection (`migrateDatabase`), and connect the app as the least-privileged `enid_app` role: `connectAsApp` refuses a superuser or the tables' owner, because row-level security must apply.
- `auth` maps your verified session to an actor with a role (`authenticate(request)`), returns each actor's current grants (`policyContext`), and may say where to step up (`stepUpUrl`).
- Set `ENID_RESOURCE` (or `resource`) to the site's public URL.
- Set `ENID_RECORDS_KEY` if any form collects personal data (`openssl rand -base64 32`). It is read on the server only. See [Forms](forms.md#encryption).

## next.config

`withEnid` (from `@enidjs/next/config`) adds Enid's security headers and checks the settings Enid relies on. It refuses `cacheComponents`, because a nonce-based Content-Security-Policy needs every page rendered per request.
