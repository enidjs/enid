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
| `auth` | development sign-in in development; Enid Auth in production when `ENID_OWNER_SECRET` is set | Who is signed in, and what they may do. Pass your own to keep your app's sign-in. |
| `resource` | `ENID_RESOURCE`; in development `http://localhost:$PORT` | This deployment's address; operator tokens are bound to it. Required in production: the app refuses to start without it. |
| `trustedProxies` | `ENID_TRUSTED_PROXIES` | The number of proxies in front of the app that set `X-Forwarded-For` (1 for one). The rate limits read the visitor's address that many entries from the right. In production, this or `clientAddress` is required. See [Security](security.md#visitor-addresses). |
| `clientAddress` | none | `(request) => string`: the visitor's address read your own way (a platform header), in place of `trustedProxies`. |
| `policy` | `{ imageHosts: [] }` | `imageHosts`: the hosts `image@1` may load `https:` images from, e.g. `["cdn.example.com"]`. `redirectHosts`: the hosts redirect nodes may send visitors to, e.g. `["shop.example.com"]` (default none: redirects stay on this site). |
| `embeds` | none: no video frames | The video players `embed@1` may use: `"youtube"` (from youtube-nocookie.com) and `"vimeo"`. Pass the same list to `enidProxy({ embeds })` in `proxy.ts`, which opens the Content-Security-Policy's `frame-src` to exactly those players on every page. An `embed@1` for a provider not listed fails validation. |
| `initialGraph` | none | A new project's first content, published in place of the welcome page as one change set, e.g. `starterGraph()` from `@enidjs/starter-marketing`. A graph that does not validate stops the app with what to fix. |
| `pageTemplates` | none | Starting points for a new page in the [site editor](site-editor.md#page-templates), beside a blank page and copies of existing pages: `{ id, name, description?, main }`, where `main` is the page's main-slot instances. |
| `visitors` | none | `{ signUp: true }`: the app's own customers sign up by email link and may add a passkey (Enid Auth). In development it also turns their sign-in on beside development sign-in. See [Sign-in](auth.md#staff-and-visitors). |
| `mailer` | none; in development with `visitors`, the terminal | `{ send({ to, subject, text }) }`: sends Enid Auth's links, and what needs the owner. See [Sign-in](auth.md#email). |
| `notifyEmail` | `ENID_NOTIFY_EMAIL` | Who is emailed when something needs a person: one address, or several with commas (at most 10). Needs a `mailer`. See [What needs you](agents.md#what-needs-you). |
| `seed` | `true` | On an empty project, publish a welcome page at `/`. |
| `devStoreFile` | `.enid/dev-store.json` | Where the dev store saves. |
| `keys` | `ENID_RECORDS_KEY` and `ENID_RECORDS_OLD_KEYS` | The key that encrypts personal fields and form drafts. See [Forms](forms.md#encryption). The site's own keys are made from `ENID_RECORDS_KEY` too (always from the variable, not from `keys`). See [Site identity](site-identity.md). |
| `seo` | none | Site-wide SEO: `siteName`, `titleTemplate`, `defaultDescription`, `logo`, `image`, `organization`. See [SEO](seo.md). |
| `deliveries` | none | Handlers that deliver each submission, by kind. See [Forms](forms.md#delivery). |
| `schedules` | none | Tasks that run on a cron schedule, by name; names starting with `enid.` are the framework's own (the [API Monitor and SEO scanner](monitor.md), and the [weekly report](report.md)). See [Scheduled work](#scheduled-work). |
| `inline` | on in development, off in production | Run due work in this process every 30 seconds. |
| `egress` | none: every outbound request is refused | `{ allow: [...] }`, the hosts delivery handlers and scheduled tasks may call. See [Outbound requests](#outbound-requests). |
| `prices` | every price 0 | `{ computeMsUsd, egressGbUsd, storageGbUsd }` in USD, for the cost ledger and budgets. See [Budgets](budgets.md). |
| `frontDoor` | on | `false` turns off the [front door](front-door.md): llms.txt, pages as Markdown, the agent card and catalog, ask, and the public MCP `ask` tool. It uses `seo.siteName` and `seo.defaultDescription` as the site's name and description, and `resource` as its address. |
| `agentSignIn` | on, when the storage keeps it (PostgreSQL and the dev store do) | `false`: outside agents cannot [connect by signing in](mcp.md#connecting), and those that did stop within 15 minutes. Tokens you mint go on working. |
| `secrets` | none | Secrets by id: the environment variable that holds each, and the hosts it may be sent to. See [Outbound requests](#outbound-requests). |
| `links` | every request waits for a person | `availability` and `referrals`, each `{ collection }`: a connected site can ask which times are free, and pass on a customer. See [Connect with another site](connected-sites.md#say-which-times-are-free-and-take-customers). `{ sameOrganization: "approve" }`: another site of your own organization, proven by its key, is connected without anyone pressing Approve. See [Connect with another site](connected-sites.md#your-own-sites). |
| `models` | the built-in models, when `ENID_ANTHROPIC_API_KEY` is set | The site's models, from `enid/models.ts`: providers (your own keys, an OpenAI-compatible server, one local endpoint), models with their prices, and the model for each tier. See [Models](models.md#choosing-a-model). |

## Development

The dev store keeps the site in memory and saves it to `.enid/dev-store.json` after each change, so restarts keep it. Delete that file to start over. `next dev` runs the app in more than one process: they share that file, one operation at a time (under `.enid/dev-store.json.lock`), so every process serves the same site and none overwrites another's change. When a process stops while it holds that lock, the others take it over at once; loading the app without serving a request takes no lock. A scheduled slot runs once among them. Form records, deliveries, and drafts are not in the file; each stays in the process that made it. Use PostgreSQL to share those too. Development sign-in has three users, chosen by the `enid_dev_user` cookie: `owner` (with step-up), `editor`, and `viewer`. Choose one at `/_enid/dev-sign-in`, a page that exists only in development with this default sign-in (anywhere else it answers 404); the site editor, the approvals page, and preview links point to it when nobody is signed in. Both refuse to run when `NODE_ENV` is `production`. With `visitors` set, visitors also sign up and sign in with Enid Auth in development, their links printed in the terminal when there is no `mailer`, and their accounts and sessions kept in `.enid/dev-store.identity.<project>.json` beside the dev store's file, shared the same way; see [Sign-in](auth.md#staff-and-visitors).

The dev store and development sign-in are the defaults only in development mode, which is explicit: `ENID_DEV=1`, which `enid dev` (`npm run dev`) sets. Running `next dev` yourself, or `next start` without `NODE_ENV=production`, is not development mode, so an app with no `storage` or `auth` refuses to start and says what to set. Development sign-in lets anyone sign in as the owner, so it never switches on by accident on a machine others can reach.

### Who can reach a development site

`enid dev` listens on this machine only: open http://localhost:3000 (http://127.0.0.1:3000 works too). To listen elsewhere, name a host, which goes to `next dev` as it is: `npx enid dev -- -H 0.0.0.0`.

When another program already answers on port 3000 of this machine, `enid dev` uses the next free port, up to 3010, and prints the address. The other `enid` commands then need it: `ENID_URL=http://localhost:3001`. When you choose the port, with `npx enid dev -- -p 4000` or `PORT=4000`, and it is taken, `enid dev` stops and says so.

Development sign-in, its cookie, and everything they let you do (the editor, approvals, previews, minting tokens) answer only when the request is addressed to `localhost`, a name ending in `.localhost`, `127.0.0.1`, or `[::1]`, whatever host the site listens on. When a proxy or tunnel sends `X-Forwarded-Host`, that must be one of them too. At any other address the pages are served as to a visitor who is not signed in, and `/_enid/dev-sign-in` answers 403.

To sign in from another address (a phone on your network, a tunnel), list its exact host name, without the port, in `ENID_DEV_HOSTS`, separated by commas:

```bash
ENID_DEV_HOSTS=192.168.1.20 npx enid dev -- -H 0.0.0.0
```

Everyone who can reach the site at that address can then sign in as its owner and call your actions with the keys in your environment, so do it only on a network you trust, and only while you need it. Next.js has its own list for loading its development files from another address, [`allowedDevOrigins`](https://nextjs.org/docs/app/api-reference/config/next-config-js/allowedDevOrigins) in `next.config.ts`. Naming a wider host with `-H` is a risk by itself: a program on your network (unlike a web page) can claim any address in its request, `localhost` included.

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

- Set the database up with `npx enid-postgres setup` before the app starts, on every start (it is idempotent). It reads `ENID_DATABASE_ADMIN_URL` (the admin login, used for this step only), `ENID_DATABASE_URL` (the app's own login, created or updated as a member of `enid_app` with nothing more), and `ENID_ORG_ID` and `ENID_PROJECT_ID` (UUIDs chosen once): it applies the migrations, sets up the login, and ensures the organization and project exist. Pass `projectId: process.env.ENID_PROJECT_ID` to `createEnidApp`.
- Connect the app as that login with `connectAsApp`: it refuses a superuser or the tables' owner, because row-level security must apply.
- A storage function that fails (the database is down when the app starts, say) is called again by the next request, at most once a second, so the app recovers without a restart. Until it succeeds, pages fail and `GET /_enid/health` answers 503, so a health check or load balancer sees it.
- `auth` maps your verified session to an actor with a role (`authenticate(request)`), returns each actor's current grants (`policyContext`), and may say where to step up (`stepUpUrl`).
- Set `ENID_RESOURCE` (or `resource`) to the site's public URL. Without it the app refuses to start.
- Set `ENID_TRUSTED_PROXIES` (or `trustedProxies`) to the number of proxies in front of the app, usually 1, or pass `clientAddress`. Without either the app refuses to start: the rate limits need the visitor's real address. See [Security](security.md#visitor-addresses).
- Set `ENID_RECORDS_KEY` if any form collects personal data (`openssl rand -base64 32`). It is read on the server only. See [Forms](forms.md#encryption).
- Set `ENID_TICK_SECRET` and run due work on a schedule (see below).
- To let agents use models, set `ENID_ANTHROPIC_API_KEY`, or pass `models` from `enid/models.ts` and set the keys it names. Without either there are none, and nothing else changes. See [Models](models.md).
- Without a sign-in of your own, set `ENID_OWNER_SECRET` instead of passing `auth`: the site signs people in with Enid Auth (passkeys). Make the owner's passkey with `enid owner invite`, and mint CLI and MCP tokens with `enid owner token`. Pass `mailer` to turn on email links and `visitors: { signUp: true }` for your customers. See [Sign-in](auth.md).

## Scheduled work

Due work is the outbox (form deliveries waiting or being retried) and the tasks the app schedules:

```ts
export const enid = createEnidApp({
  conventions,
  schedules: {
    "report.weekly": { cron: "0 9 * * 1", run: async ({ slot, signal }) => { /* … */ } },
  },
});
```

- `cron` has the five standard fields, in UTC: minute, hour, day of month, month, day of week (0 or 7 is Sunday). Each is `*`, a number, a range `1-5`, a step `*/15`, or a list `1,15`. Names like `MON` and shortcuts like `@daily` are not accepted; an error says what to write.
- Each task runs once for each time its schedule matches, however many ticks or servers try at once. A tick that comes late runs the latest slot it missed, once (looking back up to a week). A task has 60 seconds by default (`timeoutMs`, up to 10 minutes); `signal` is aborted when the time is up, and the run is recorded as failed. A failure does not stop the other tasks.
- A task gets `fetch` for calling other services, through the egress guard: see [Outbound requests](#outbound-requests).
- A task gets `meter` too: `meter.charge(usd)` before paying an outside fee. Its time and bytes are recorded, and charged to its budgets. A task may set `estimateUsd`: above its run limit, each run waits for an owner's approval. See [Budgets](budgets.md).
- **In development**, the app runs due work in its own process every 30 seconds (`inline`).
- **In production**, something must call `POST /_enid/tick` with the header `X-Enid-Tick-Secret` set to `ENID_TICK_SECRET` (32 or more characters, e.g. `openssl rand -base64 32`; without it the route is off). Either a cron job of your host (every minute is fine), or `enid worker` on any machine that can reach the site:

```bash
ENID_URL=https://example.com ENID_TICK_SECRET=… npx enid worker
```

The tick answers with what it did: the deliveries sent, failed, and dead, and each task's slot and status.

## Outbound requests

Delivery handlers and scheduled tasks call other services through the `fetch` they are given, never the global one. It goes only to the hosts you allow, and sends secrets it never shows your code:

```ts
import { createEnidApp, secretHeader, webhook } from "@enidjs/next";

export const enid = createEnidApp({
  conventions,
  egress: { allow: ["api.example-crm.com", "hooks.example.net"] },
  secrets: {
    crm: { env: "CRM_API_KEY", hosts: ["api.example-crm.com"] },
    hook: { env: "HOOK_SIGNING_SECRET", hosts: ["hooks.example.net"] },
  },
  deliveries: {
    "lead.crm": {
      collections: ["leads"],
      deliver: async ({ record, idempotencyKey, signal, fetch }) => {
        const res = await fetch({
          url: "https://api.example-crm.com/v1/leads",
          method: "POST",
          headers: { authorization: secretHeader("crm", "Bearer {secret}"), "content-type": "application/json", "idempotency-key": idempotencyKey },
          body: JSON.stringify(record?.fields),
          signal,
        });
        if (!res.ok) throw new Error(`The CRM answered ${res.status}.`);
      },
    },
    "lead.hook": { collections: ["leads"], deliver: webhook("https://hooks.example.net/leads", { sign: "hook" }) },
  },
});
```

- **Allowed hosts.** An entry is a host (`api.example.com`), every subdomain of one (`*.example.com`, not the bare domain), or a host with a port (`api.example.com:8443`; the default is 443). IP addresses and `localhost` are never allowed. Without `egress`, every request is refused with what to add.
- **Every request, and every redirect**, must be `https`, have no user name or password in the URL, and go to an allowed host. The host is resolved, and if **any** address it resolves to is private, loopback, link-local (including cloud metadata such as `169.254.169.254` and `fd00:ec2::254`), carrier-grade NAT, documentation, multicast, or reserved (IPv4 written inside IPv6 included), the request is refused. The connection goes to the address that was checked, so the name cannot be re-pointed in between.
- **Limits.** At most 3 redirects. One time limit for the whole request (`timeoutMs`, default 10 seconds, up to 60); responses up to 1 MiB (`maxBytes`, up to 10 MiB); request bodies up to 1 MiB. Headers the guard sets (`host`, `content-length`, `transfer-encoding`, `connection`, and the like) cannot be given.
- **Secrets.** Declare each by id, with the environment variable that holds it (not one starting with `NEXT_PUBLIC_` or `ENID_`) and the hosts it may go to, which must also be allowed. Use it by id: `secretHeader("crm", "Bearer {secret}")` as a header value, or `sign: { secret: "hook" }` to sign the body. Your code never sees the value: it is read only when the request goes out, only for a listed host, and it is replaced with `[secret:crm]` wherever it comes back (the response body and headers, an error message, and the error stored with a failed delivery or task). A redirect to another origin drops secret headers, the signature, and any `authorization` or `cookie` header. Every use of a secret is recorded in the audit log, with the host, and so is every refused request.
- **Signatures.** `sign` adds `X-Enid-Signature: t=<unix seconds>,v1=<hex>`, the HMAC-SHA256 of `<t>.<body>` under the secret. The receiver recomputes it with the shared secret, compares in constant time, and rejects old timestamps.
- **`webhook(url, options)`** is a delivery handler that POSTs `{ id, kind, record }` as JSON, with the job id as `Idempotency-Key`, optionally signed. A job with no record (`enid.digest`, `enid.urgent`) is sent as `{ id, kind, record: null, payload }`, where `payload` holds `text` and `json`. A 2xx answer delivers the job; anything else is retried.
- **Circuit breaker.** After 5 failures in a row to one host (a network error, a time out, or a 5xx answer), calls to it are refused for 30 seconds with an error that says until when; then one call is let through, and its result closes the circuit or opens it again. A 4xx answer is not a failure of the host. `enid.circuits()` lists hosts with failures.
- **Model providers.** `api.anthropic.com` and every hosted provider in `enid/models.ts` are refused, even when they are allowed, and so is the declared local model endpoint (a private address, like any other): models are called only through the ModelGateway, with its own keys and budget. No secret may name a model key's variable or list a provider's host. See [Models](models.md).
- Errors are `EgressError`s with a `code` (`destination_not_allowed`, `address_blocked`, `timeout`, `too_large`, `circuit_open`, `secret`, …) and a message that says what to change.

## next.config

`withEnid` (from `@enidjs/next/config`) adds Enid's security headers and checks the settings Enid relies on. It refuses `cacheComponents`, because a nonce-based Content-Security-Policy needs every page rendered per request.
