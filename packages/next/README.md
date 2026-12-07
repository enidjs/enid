# @enidjs/next

The Next.js adapter (App Router, Next.js 16). Read against the docs bundled with the installed
`next` package.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

## Setup

```ts
// next.config.ts
import { withEnid } from "@enidjs/next/config";
export default withEnid({});
```

```ts
// proxy.ts: a fresh CSP nonce on every request
import { enidProxy } from "@enidjs/next";
export const proxy = enidProxy({ imageHosts: ["cdn.example.com"] });
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
```

```ts
// site.ts
export const site = createEnidSite({ projectId, storage, registry, policy: { imageHosts: ["cdn.example.com"] }, authorizePreview });
```

```ts
// app/[[...slug]]/page.tsx
export default site.Page;
export const generateMetadata = site.generateMetadata;
```

```ts
// app/%5Fenid/[...path]/route.ts   ("%5F" is "_": folders starting with "_" are private in the App Router)
export const GET = site.GET;
```

`withEnid` is plain JavaScript, exported as `@enidjs/next/config`, because Next.js loads
`next.config` with Node, which does not strip types from files in `node_modules`.

## Behaviour

- **One version per request.** Each request reads the published version id (or the preview
  version) once and resolves everything from it, so a response never mixes versions. A page is
  found through the route node `route:<path>`.
- **Rendered per request.** A nonce-based Content-Security-Policy requires dynamic rendering, and
  Next.js documents Partial Prerendering as incompatible with it, so `withEnid` refuses
  `cacheComponents`. The compiled render plan is cached in memory per version and page; versions
  never change, so it never needs purging.
- **Headers.** `nosniff`, a strict referrer policy, `X-Frame-Options: DENY`, no `X-Powered-By`;
  `/_enid/*` is `no-store` and `noindex`.
- **Preview.** `GET /_enid/preview?version=<id>&path=/x` needs the request allowed (deny by
  default), a version in the project, and a same-site path. `authorizePreview`, when given,
  decides; otherwise the signed-in person may preview when `decide()` allows them `pages.write`
  (owners, admins, and editors; not viewers), from `previewPolicy`, the policy your services
  decide with (createEnidApp passes its own), or `auth` when it is a policy-context provider. It turns on draft
  mode and remembers the version in an HttpOnly cookie; pages then render that version, noindex.
  `GET /_enid/preview/exit` turns it off.
- **Purge.** `site.purge(nodeIds, origin)`, from a Route Handler after a publish, expires the
  `enid:<project>:<node>` cache tags (`revalidateTag(tag, { expire: 0 })`) for app data cached with
  them, and requests `warmPaths` after the response.

## Tests

```bash
pnpm --filter @enidjs/next test:e2e   # next build, then next start and HTTP checks
```
