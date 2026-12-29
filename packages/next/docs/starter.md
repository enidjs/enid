# Starters

`create-enid-app` starts a new app from a template. With no `--template` it makes the website starter, a designed site with Enid's agents installed and ready. The others:

| Template | Starts with |
|---|---|
| `website` (the default) | A small business website: four pages, a contact form, and the built-in agents. See [below](#website-starter). |
| `restaurant` | A restaurant: a priced menu, opening hours, and table bookings. See [Starters for a kind of business](#starters-for-a-kind-of-business). |
| `salon` | A salon, barber, or anyone who works by appointment: a price list, and times nobody can double-book. |
| `trades` | A plumber, electrician, builder, or cleaner: prices, how a job goes, and quote requests. |
| `marketing` | A lead-generation site for a local service business: pages, forms, a calculator, and state pages. See [Marketing starter](#marketing-starter). |
| `blank` | One page with a heading and a short text, and the theme. |
| `app` | A todo app: visitors sign up and keep their own records. See [Build an app](build-an-app.md). |
| `minimal` | One welcome page on the dev store, and no production setup. |

Every template but `minimal` runs in production with `docker compose up`: see [In production](#in-production-docker-compose-up). In each, the starter's content is published once, on the first start, as the site's first change set; after that the site changes only through change sets, and editing the files it came from changes nothing on a site that has content.

## Website starter

```bash
npx create-enid-app my-site
cd my-site
npm install
npm run dev                  # http://localhost:3000, on the dev store
```

### What you get

| Part | What |
|---|---|
| Pages | Home (a hero, the services, how it works, questions, and a call to action), Services, About, and Contact, each at its route. A header with the site's name and a menu that folds into a "Menu" button on a phone, and a footer. |
| Design | Built from the [components](components.md) (`box`, `stack`, `grid`, `text`, `icon`, `disclosure`, `link`, `button`) and nothing else. Every colour, font, and radius is in the `theme` node, served at `/_enid/theme.css`, so the site looks like its own brand, not Enid's. Change the theme and every page follows. |
| Form | `form:contact`, a name, an email, and a message, with consent to a reply, stored in `collection:messages`. See [Forms](forms.md). |
| SEO | Each page has its own title and description of the right length, and the site's title template, `%s \| My Site`, in `enid/site.ts`. The SEO scan finds nothing to fix on a fresh site. See [SEO](seo.md). |
| Agents | The Site Manager, the SEO Manager, and API Maintenance, installed at L1. See [below](#the-built-in-agents). |
| Production | `Dockerfile`, `compose.yaml`, `.env.example`, and `docker/entrypoint.sh`, as in the [marketing starter](#in-production-docker-compose-up). |

The site's name comes from the folder: `my-site` makes "My Site". The words are placeholders: replace them, with change sets, before going live.

The files:

| File | What it is |
|---|---|
| `enid/starter.json` | The pages, routes, theme, form, and collection, as graph nodes. |
| `enid/agents.ts` | The built-in agents' installs, with a note on each. |
| `enid/seed.ts` | Both together, passed to `createEnidApp({ initialGraph })`. |
| `enid/site.ts` | `createEnidApp`: the dev store in development, PostgreSQL and the owner sign-in in production, and the SEO settings. |

### The built-in agents

The starter installs three agents, published with the starter's pages on the first start. Each is an `agent` node at autonomy `L1`: it proposes change sets, and a person publishes them. Each is granted only what its work needs; none is granted `publish`, `agents.manage`, `components.write`, or `modules.write`.

| Install | Agent | Granted | Does |
|---|---|---|---|
| `agent:site-manager` | `enid.site-manager@1.0.0` | `graph.read`, `pages.write` | Turns a request in plain words into proposed page changes. Needs a model. |
| `agent:seo-manager` | `enid.seo-manager@1.0.0` | `graph.read`, `pages.write` | After the daily SEO scan, proposes fixes for what it found. A broken internal link needs no model; titles, descriptions, and alt text do. |
| `agent:api-maintenance` | `enid.api-maintenance@1.0.0` | `graph.read`, `analytics.read`, `pages.write`, `data.write` | After the API Monitor finds a regression, diagnoses it and proposes a restore with no model. Code fixes stay with you. |

The framework's own checks run with no install and no model: the API Monitor every 15 minutes, the SEO scanner every day at 06:00 UTC, and the weekly report on Mondays at 07:00 UTC. In development the first of each runs about 30 seconds after `npm run dev` starts. They spend no tokens.

**With no model key**, nothing errors and nothing spends tokens: the checks run, the SEO Manager fixes broken links, and API Maintenance proposes restores. What needs a model waits: the Site Manager says what to set when asked, and the other findings stay in the scan and the cases. Set a model key and a budget to turn the rest on: see [Models](models.md) and [Budgets](budgets.md).

See them, their grants, and whether each can work now, with `npx enid agents`, `GET /_enid/api/agents`, or on `/_enid/approvals`. See [Agents](agents.md#the-built-in-agents).

**To change one**, edit its node with a change set (an owner with step-up): give it fewer grants, raise its autonomy once you trust it, or delete the node to uninstall it. Editing `enid/agents.ts` changes nothing on a site that has content.

## Starters for a kind of business

```bash
npx create-enid-app my-place --template restaurant
npx create-enid-app my-salon --template salon
npx create-enid-app my-firm --template trades
```

Each is four designed pages with its own look, its own pictures in `public/`, and the same built-in agents and production setup as the website starter. The words, prices, and contact details are samples: replace them before you open.

| | Restaurant | Salon | Trades |
|---|---|---|---|
| Pages | Home, menu, book a table, find us | Home, prices, book, about | Home, prices, how we work, get a quote |
| Form | `form:booking` | `form:appointment` | `form:quote` |
| Records | `bookings`: day, time, and how many | `bookings`: service, day, and time | `quotes`: kind of job, how soon, and what |
| One at a time | No: you answer each request, because you have many tables | Yes: a day and time can be booked once. Archive a booking to free its time | No |
| A connected site may | Pass on a customer | Ask which times are free, and pass on a customer | Pass on a customer |

What a connected site may ask is `links` in `enid/site.ts`. It can use none of it until you approve a connection: see [Connect with another site](connected-sites.md). To change the times, prices, or services, edit the page and the collection with a change set, like anything else on the site.

## Marketing starter

The marketing starter is a lead-generation site for a local service business: pages, components, a quote form, a testimonial form, a cost calculator, programmatic state pages, and a production setup that runs with one command.

```bash
npx create-enid-app my-site --template marketing
cd my-site
npm install
npm run dev                  # http://localhost:3000, on the dev store
```

### What the marketing starter has

| Part | What |
|---|---|
| Pages | Home, three service pages, prices, areas, six state pages, a guide, a glossary, FAQ, contact, share your experience, privacy, and terms. |
| Components | Sixteen composite components (`component:marketing.*`): hero, trust bar, service card, step, price card, question, call to action, footer, and more. They are graph data, so an agent edits them with change sets like any page. See [Components](components.md). |
| Forms | `form:quote`, a quote request in steps that branch on the service, and `form:testimonial`, with consent to publish. See [Forms](forms.md). |
| Calculator | `tool:water-heater`, the cost of a new water heater, with its test vectors. See [Calculators](calculators.md). |
| Agent | The Site Manager (`agent:site-manager`, in `enid/agents.ts`), at L1: ask it for a change in your own words, and approve what it drafts. It needs a model key and a budget to work. See [Agents](agents.md#the-built-in-agents). |
| Facts | Each state page shows sourced facts. In the template they are drafts. See [Facts](facts.md). |
| Embeds | `embed@1` for YouTube (`www.youtube-nocookie.com`) and Vimeo (`player.vimeo.com`), allowed in `enid/site.ts` and `proxy.ts`. The home page's video loads only when a visitor presses play. |
| Production | `Dockerfile`, `compose.yaml`, `.env.example`, and `docker/entrypoint.sh`. |

The content is published once, on the first start, in place of the welcome page: `enid/seed.ts` passes `starterGraph()` and the agent in `enid/agents.ts` to `createEnidApp({ initialGraph })`. After that the site changes only through change sets, and editing `enid/seed.ts` changes nothing on a site that has content.

**Replace the placeholder copy before going live.** The business, its address, its prices, and its claims are examples. The template starts without invented claims: its facts are drafts, and it has no testimonials.

**The state pages start unindexed.** Each is `noindex`, with its facts in draft and none placed on the page, so it is left out of search, the sitemap, and `llms.txt`. Approving facts alone does not change that. To index a state page, in one change set:

1. Approve at least 3 of its facts: set each one's `status` to `approved`, with its `source`, `reviewer`, and `reviewBy`.
2. Place them on the page with `fact@1`.
3. Set the page's `noindex` to `false`.

Publishing refuses an indexed state page with fewer than 3 approved, current facts. See [Facts](facts.md).

### In production: docker compose up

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

### Signing in as the owner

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

### Showing a testimonial

A testimonial's words stay in its record. To show one, cite the record from a `testimonial` node and place `testimonial@1` on a page, in one change set. The starter's action `marketing.testimonial.cite` (`actions/testimonials.ts`) proposes exactly that, as you:

```bash
curl -X POST http://localhost:3000/_enid/api/actions/marketing.testimonial.cite \
  -H "Authorization: Bearer $ENID_TOKEN" -H "Idempotency-Key: $(uuidgen)" -H "content-type: application/json" \
  -d '{"input": {"record": "<record id>", "page": "home", "parent": "reviews", "slot": "items"}}'
npx enid publish <change set id>
```

It answers `{changeSet, status, findings}`: when `status` is `invalid`, `findings` says what to fix. Find the record's id with `GET /_enid/api/records?collection=testimonials`. The template's home page has no testimonials section: add one, or name another page and slot. Publishing checks that the record still exists and that the person who gave it consented to publication. See [Forms](forms.md) and [Actions](actions.md).

### The reference site

`apps/example-marketing` in the Enid repository is the same starter with its demo content (`starterGraph({ demo: true })`): a fictional plumbing business with approved facts, a video, and testimonials. Its end-to-end test runs it in production on PostgreSQL.
