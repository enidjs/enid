# Marketing starter

The marketing starter is a lead-generation site for a local service business: pages, components, a quote form, a testimonial form, a cost calculator, programmatic state pages, and a production setup that runs with one command.

```bash
npx create-enid-app my-site --template marketing
cd my-site
npm install
npm run dev                  # http://localhost:3000, on the dev store
```

## What you get

| Part | What |
|---|---|
| Pages | Home, three service pages, prices, areas, six state pages, a guide, a glossary, FAQ, contact, share your experience, privacy, and terms. |
| Components | Sixteen composite components (`component:marketing.*`): hero, trust bar, service card, step, price card, question, call to action, footer, and more. They are graph data, so an agent edits them with change sets like any page. See [Components](components.md). |
| Forms | `form:quote`, a quote request in steps that branch on the service, and `form:testimonial`, with consent to publish. See [Forms](forms.md). |
| Calculator | `tool:water-heater`, the cost of a new water heater, with its test vectors. See [Calculators](calculators.md). |
| Facts | Each state page shows sourced facts. In the template they are drafts. See [Facts](facts.md). |
| Embeds | `embed@1` for YouTube (`www.youtube-nocookie.com`) and Vimeo (`player.vimeo.com`), allowed in `enid/site.ts` and `proxy.ts`. The home page's video loads only when a visitor presses play. |
| Production | `Dockerfile`, `compose.yaml`, `.env.example`, and `docker/entrypoint.sh`. |

The content is published once, on the first start, in place of the welcome page: `enid/seed.ts` passes `starterGraph()` to `createEnidApp({ initialGraph })`. After that the site changes only through change sets, and editing `enid/seed.ts` changes nothing on a site that has content.

**Replace the placeholder copy before going live.** The business, its address, its prices, and its claims are examples. The template starts without invented claims: its facts are drafts, and it has no testimonials.

**The state pages start unindexed.** Each is `noindex`, with its facts in draft and none placed on the page, so it is left out of search, the sitemap, and `llms.txt`. Approving facts alone does not change that. To index a state page, in one change set:

1. Approve at least 3 of its facts: set each one's `status` to `approved`, with its `source`, `reviewer`, and `reviewBy`.
2. Place them on the page with `fact@1`.
3. Set the page's `noindex` to `false`.

Publishing refuses an indexed state page with fewer than 3 approved, current facts. See [Facts](facts.md).

## In production: docker compose up

```bash
cp .env.example .env         # fill in every value; each line says how to make it
docker compose up            # the site on http://localhost:3000
```

If a value is missing or not valid, `docker compose up` stops before the database starts and lists each one with the command that makes it. The list comes after the image is built, which takes a few minutes the first time. With `docker compose up -d`, read it with `docker compose logs check`.

| Value | Make it with | What it is |
|---|---|---|
| `POSTGRES_PASSWORD` | `openssl rand -hex 32` | The database's admin password. Only the database and the setup step hold it. The database keeps the first one it was given, so set it once. |
| `ENID_DB_PASSWORD` | `openssl rand -hex 32` | The app's own database login, a member of `enid_app` with nothing more. To change it, change it here: the setup step sets it on the next start. |
| `ENID_ORG_ID`, `ENID_PROJECT_ID` | `uuidgen` | The organization's and the project's ids. Choose them once and keep them. |
| `ENID_RECORDS_KEY` | `openssl rand -base64 32` | Seals the forms' personal fields. Keep it: without it the records cannot be read. |
| `ENID_TICK_SECRET` | `openssl rand -base64 32` | Authenticates the tick. 32 characters or more. |
| `ENID_OWNER_SECRET` | `openssl rand -base64 32` | Signs the owner in with `enid owner token`. 32 characters or more. |
| `ENID_PREVIEW_SECRET` | `openssl rand -base64 32` | Seals preview cookies, so a preview lasts across restarts. 32 characters or more. Its own value: never reuse another secret. |
| `ENID_RESOURCE` | | The site's public address with no path, e.g. `https://www.example.com`. Use `http://localhost:3000` to try it. |
| `ENID_TRUSTED_PROXIES` | | The number of proxies in front of the site that set `X-Forwarded-For`, usually `1` (Caddy or nginx ending TLS). The rate limits read the visitor's address from it. See [Security](security.md#visitor-addresses). |

The two passwords go into database URLs, so they must be 24 to 128 letters and digits. `ENID_PORT` is optional: the port on this machine (default 3000). It is published on `127.0.0.1` only.

**Other values.** Each service gets only the values it needs, named in `compose.yaml`. To give the app another value from `.env` (`ENID_RECORDS_OLD_KEYS` is there already), add it to the app's `environment` the same way.

**Development.** `npm run dev` reads `.env` too, but it keeps to the dev store and `localhost`: `enid/site.ts` uses the database and the public address only in production.

**HTTPS.** The app serves plain HTTP on port 3000, published on `127.0.0.1` only. For a public `https://` address, put a reverse proxy on the same machine in front of it (Caddy or nginx, with `ENID_TRUSTED_PROXIES=1`). The port is not published on every interface because Docker's published ports go around host firewalls such as ufw: a client that reached the app directly could skip the proxy and write its own `X-Forwarded-For`. If the proxy runs on another machine, change `127.0.0.1` in `compose.yaml` to a private address only it can reach.

The services start in this order:

| Service | What it does |
|---|---|
| `check` | Checks that every value is set, or stops with the list. It builds the image the others use. |
| `db` | PostgreSQL 17, with its data on the `db` volume. |
| `setup` | `enid-postgres setup`: applies the migrations, creates or updates the app's login, and makes sure the organization and the project exist. It runs on every start and changes nothing that is already right. See [Configuration](configuration.md). |
| `app` | `next start` on port 3000, logged in as the app's own login. It never holds the admin password. After a restart it waits for the database before it starts. |
| `tick` | `POST /_enid/tick` every minute, for form deliveries and scheduled work. |

`docker compose down` stops the site and keeps the data. `docker compose down -v` also deletes the database.

`.env` holds secrets. It is in `.gitignore` and `.dockerignore`, so it stays out of git and out of the image.

## Signing in as the owner

The starter signs people in with Enid Auth. The owner makes a passkey once, from a link the owner secret mints:

```bash
export ENID_OWNER_SECRET=...  # the value in .env
npx enid owner invite --url http://localhost:3000
```

Open the link it prints, create a passkey, and save the recovery codes. Then sign in at `/_enid/sign-in`, review changes at `/_enid/approvals`, and manage passkeys and sessions at `/_enid/account`. See [Sign-in](auth.md).

For the CLI, the operator API, and MCP, mint a token with the same secret:

```bash
export ENID_TOKEN=$(npx enid owner token --url http://localhost:3000)
npx enid pull graph
```

The secret is sent only over https, or over plain http to this machine. See [CLI](cli.md) and [Security](security.md).

## Showing a testimonial

A testimonial's words stay in its record. To show one, cite the record from a `testimonial` node and place `testimonial@1` on a page, in one change set. The starter's action `marketing.testimonial.cite` (`actions/testimonials.ts`) proposes exactly that, as you:

```bash
curl -X POST http://localhost:3000/_enid/api/actions/marketing.testimonial.cite \
  -H "Authorization: Bearer $ENID_TOKEN" -H "Idempotency-Key: $(uuidgen)" -H "content-type: application/json" \
  -d '{"input": {"record": "<record id>", "page": "home", "parent": "reviews", "slot": "items"}}'
npx enid publish <change set id>
```

It answers `{changeSet, status, findings}`: when `status` is `invalid`, `findings` says what to fix. Find the record's id with `GET /_enid/api/records?collection=testimonials`. The template's home page has no testimonials section: add one, or name another page and slot. Publishing checks that the record still exists and that the person who gave it consented to publication. See [Forms](forms.md) and [Actions](actions.md).

## The reference site

`apps/example-marketing` in the Enid repository is the same starter with its demo content (`starterGraph({ demo: true })`): a fictional plumbing business with approved facts, a video, and testimonials. Its end-to-end test runs it in production on PostgreSQL.
