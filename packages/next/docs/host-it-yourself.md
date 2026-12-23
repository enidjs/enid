# Host it yourself, including on Vercel

An Enid app is a Next.js app. It runs wherever Next.js runs, `next build` and `next start` or a platform that builds Next.js for you, with three more things: PostgreSQL, a tick every minute or so, and a few values in its environment. This guide is for running it on a host you choose: Vercel, your own server, or any other that runs Next.js. Nidlo, a hosting service for Enid sites, is another option: see [Deploy with the CLI](deploy-with-the-cli.md). Hosting it yourself is also how you run code of your own (components, actions, agents), which Nidlo does not run yet.

## What it needs

| Need | What |
|---|---|
| Node.js | 24 or later. |
| PostgreSQL | 14 or later, where you can create roles. The app's pages, versions, records, and uploaded images all live there, so the app keeps nothing on its own disk. |
| The tick | `POST /_enid/tick` every minute or few, for form deliveries and scheduled work. See [Scheduled work](configuration.md#scheduled-work). |
| HTTPS | The public address must be `https://`. The app serves plain HTTP; your platform or a reverse proxy ends TLS. Don't expose `next start` to the internet directly: Next.js passes on an `X-Forwarded-For` the client wrote, so the rate limits need a proxy that replaces it. With Docker, publish the app's port on `127.0.0.1` (or a private address only the proxy reaches), never on every interface: Docker's published ports go around host firewalls such as ufw. |

## The values

| Variable | Who holds it | What |
|---|---|---|
| `ENID_DATABASE_URL` | The app, and setup | The app's own database login. Setup creates it as a member of `enid_app` with nothing more; the app refuses to connect as a superuser or the tables' owner. |
| `ENID_DATABASE_ADMIN_URL` | Setup only | An admin login, for the migrations and for creating the app's login. Never give it to the running app. |
| `ENID_ORG_ID`, `ENID_PROJECT_ID` | The app, and setup | UUIDs you choose once (`uuidgen`) and keep. |
| `ENID_RESOURCE` | The app | The public address with no path, e.g. `https://www.example.com`. Tokens are bound to it. The app refuses to start in production without it. |
| `ENID_TRUSTED_PROXIES` | The app | The number of proxies in front of the app that set `X-Forwarded-For`: `1` behind one reverse proxy (Caddy, nginx) or on Vercel, which replaces the header. The rate limits read the visitor's address that many entries from the right; the app refuses to start in production without it (or `clientAddress` in `createEnidApp`). See [Security](security.md#visitor-addresses). |
| `ENID_OWNER_SECRET` | The app | For Enid Auth (passkeys) and the owner's invite link and CLI token, if you have no sign-in of your own: 32 characters or more (`openssl rand -base64 32`). See [Security](security.md#enid-auth-and-the-owner-secret). |
| `ENID_RECORDS_KEY` | The app | Seals the forms' personal fields (`openssl rand -base64 32`). Keep it: without it the records cannot be read. See [Forms](forms.md#encryption). |
| `ENID_TICK_SECRET` | The app, and whatever calls the tick | Authenticates the tick: 32 characters or more. |
| `ENID_NOTIFY_EMAIL` | The app | Optional. Who is emailed when something needs a person. Needs a `mailer` in the app. |
| `ENID_PREVIEW_SECRET` | The app | The preview cookie's key is derived from it (32 characters or more). Use a random value made for it (`openssl rand -base64 32`); no other secret stands in for it. Without it, a random key per process: previews end on restart and do not carry across instances. The starters' `.env.example` and `compose.yaml` include it. See [Security](security.md#preview). |
| `ENID_ANTHROPIC_API_KEY` | The app | Optional: lets agents use models. Without it there are none. See [Models](models.md). |

None of these is public: never give one a `NEXT_PUBLIC_` name.

## The steps, on any host

1. **Create the app** with `npx create-enid-app my-site` (or `--template blank` or `--template marketing`). Its `enid/site.ts` uses PostgreSQL and the owner sign-in in production and the dev store in development. To add Enid to an app you have, see [Configuration](configuration.md#production).
2. **Set up the database** before each release starts, from a machine that holds the admin URL: `npx enid-postgres setup`. It applies the migrations, creates or updates the app's login, and makes sure the organization and the project exist. It is safe to run every time.
3. **Build and start**: `next build`, then `next start`, with the values above in the app's environment.
4. **Call the tick** from your host's scheduler, or run `enid worker` on any machine that can reach the site (below).
5. **Sign in** as the owner: `npx enid owner token --url https://www.example.com`, with `ENID_OWNER_SECRET` set, prints a token for the CLI, the operator API, and MCP.

```bash
ENID_URL=https://www.example.com ENID_TICK_SECRET=... npx enid worker          # calls the tick until stopped
ENID_URL=https://www.example.com ENID_TICK_SECRET=... npx enid worker --once   # one tick, for cron
```

On one server, the templates do all of this with `docker compose up`: see [Starters](starter.md#in-production-docker-compose-up), which every template but `minimal` shares.

## On Vercel

> **Not yet tested end to end by the Enid project.** The steps follow from what Enid needs and how Vercel runs Next.js. Report what you find.

1. **PostgreSQL.** Use a managed PostgreSQL where you can create roles. Keep its admin connection string out of the Vercel project.
2. **Setup.** Run `npx enid-postgres setup` with `ENID_DATABASE_ADMIN_URL`, `ENID_DATABASE_URL`, `ENID_ORG_ID`, and `ENID_PROJECT_ID` set, from your machine or from CI, before each deploy that brings a new Enid release. Not in Vercel's build: the build would then hold the admin URL.
3. **The project.** Import the repository as a Next.js project. In its environment variables for Production, set every value the app holds from the table above, but never `ENID_DATABASE_ADMIN_URL`. Set `ENID_RESOURCE` to the address visitors use, your own domain once it is added.
4. **The tick.** Vercel's cron jobs send `GET` requests, and the tick is a `POST` with the `X-Enid-Tick-Secret` header, so call it from somewhere else: a scheduled CI job that runs `npx enid worker --once` with `ENID_URL` and `ENID_TICK_SECRET`, or `enid worker` on any machine that stays up.
5. **Preview deployments.** Vercel builds them in production mode too, and the build stops with "createEnidApp needs storage and auth in production" unless they have the values. Either turn preview deployments off, or give the Preview environment its own database, ids, and secrets, never the production ones. To see a change to the site's content before it goes live, use the site's own preview links, which need no deployment: see [Deploy with the CLI](deploy-with-the-cli.md#5-preview-links).

The dev store writes a file, which Vercel does not keep, so a deployment on Vercel always needs PostgreSQL.
