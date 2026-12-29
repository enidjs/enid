# Deploy with the CLI

This guide is for developers: create an app, build it on your machine, and put it live on Nidlo, the hosting service for Enid sites, with `enid deploy`, with preview links for your changes.

## 1. Create the app

You need Node.js 24 or later.

```bash
npx create-enid-app my-site --template blank       # one page and the theme
cd my-site
npm install
npm run dev                                        # http://localhost:3000
```

The templates:

| Command | Starts with |
|---|---|
| `npx create-enid-app my-site` | The website starter: four designed pages, a contact form, and the built-in agents installed at L1. Production on `docker compose up`. See [Starters](starter.md#website-starter). |
| `npx create-enid-app my-site --template restaurant` | A site for a restaurant, with table bookings. `salon` and `trades` are the same idea for those businesses. Production on `docker compose up`. See [Starters](starter.md#starters-for-a-kind-of-business). |
| `npx create-enid-app my-site --template blank` | One page with a heading and a short text, and the theme. Production on `docker compose up` with PostgreSQL. |
| `npx create-enid-app my-site --template marketing` | A whole lead-generation site: pages, forms, a calculator. Production on `docker compose up`. See [Marketing starter](starter.md#marketing-starter). |
| `npx create-enid-app my-site --template minimal` | The welcome page, on the dev store. No production setup. |
| `npx create-enid-app my-app --template app` | A todo app: visitors sign up and add, list, open, edit, and archive their own todos. Production on `docker compose up`, with a mailer for sign-up. See [Build an app](build-an-app.md). |

The starter's content is published on the first start, in place of the welcome page. After that the site changes only through change sets.

## 2. Build it locally

Change the site from files, then publish:

```bash
export ENID_URL=http://localhost:3000
export ENID_TOKEN=$(npx enid token --dev-user owner)
npx enid pull graph                                # the site as files in graph/; edit graph/page/home.json
npx enid push graph --intent "My first change"     # prints the change set id
npx enid publish <change set id>
```

Or let an agent do it over MCP. See [Quickstart](quickstart.md) and [Pages and operations](pages-and-operations.md).

## 3. Deploy to Nidlo

```bash
npx enid login                                     # signs you in to Nidlo
npx enid deploy                                    # creates the site, then pushes your changes
```

- `enid login` signs you in to Nidlo from the terminal: it shows a code, and you approve it in your dashboard at `https://cloud.nidlo.io`, signed in there.
- The first `enid deploy` creates a hosted site, with the same plans and checkout as signing up on the web. It pushes your project's graph to the site as a change set, then prints the site's address and a preview link.
- Each later `enid deploy` pushes what changed since the last one, as a new change set, with its preview link. Publish it when it looks right.

**What runs on Nidlo.** A hosted site runs Enid's release, so it serves what is in its graph: pages, Enid's components and composites, forms, calculators, facts, and the theme.

**An app with its own code.** A project with `components/`, `actions/`, or `agents/` is an app: `enid deploy --site <name>` sends the code, the service builds it, and the new version takes over once it answers ([The CLI](cli.md#deploy-to-nidlo-or-another-hosting-service)). Nidlo does not take apps from every account yet, and `enid deploy` says so if it does not take yours. Until then, host the app yourself, on Vercel or anywhere that runs Next.js: see [Host it yourself](host-it-yourself.md).

## 4. Push to any site you can reach

`enid push` works against any Enid site you have a token for: a hosted site, or your own in production.

```bash
export ENID_URL=https://www.example.com
export ENID_OWNER_SECRET=...                       # the site's owner secret, if it runs the owner sign-in
export ENID_TOKEN=$(npx enid owner token)
npx enid pull graph
npx enid push graph --intent "New pricing page"
```

## 5. Preview links

Every change set can be seen before it is published:

```bash
npx enid preview <change set id>                   # prints a link; open it signed in
npx enid preview <change set id> --visual          # also compares screenshots of every page
npx enid publish <change set id>                   # live
```

A preview is the site as it will be, seen only by people signed in to it. To undo a publish, `npx enid history` lists the versions and `npx enid rollback <version>` goes back to one. See [CLI](cli.md).

## 6. Your own domain

Open your site in the Nidlo dashboard at `https://cloud.nidlo.io` and add the domain under **Web address**. It shows the DNS records to set, and tells you when the domain is connected. See [Publish your first site](publish-your-first-site.md#5-add-your-own-domain).
