# CLI

`enid` talks to a running site through the [operator API](operator-api.md). Install it with the app (`@enidjs/cli`), and run it with `npx enid` or from package scripts.

## Configuration

| Variable | Meaning |
|---|---|
| `ENID_URL` | The site, e.g. `https://example.com` or `http://localhost:3000`. `--url` overrides it. |
| `ENID_TOKEN` | An operator token. Never a flag, so it stays out of shell history; never printed. |
| `ENID_TICK_SECRET` | For `enid worker`: the site's tick secret. Never a flag; never printed. |
| `ENID_CLOUD_URL` | For `enid login`: the hosting service, when it isn't Nidlo (`https://cloud.nidlo.io`, the default). `--cloud` overrides it. |
| `ENID_CONFIG_DIR` | Where `enid login` keeps its sign-in (default `$XDG_CONFIG_HOME/enid`, or `~/.config/enid`). |

Tokens are sent only over `https:`, or `http:` to this machine. Every command takes `--json` for machine-readable output.

Exit codes: `0` done; `1` refused, failed, or problems found; `2` a usage or configuration error.

## Set up

| Command | Does |
|---|---|
| `enid init [--with-proxy]` | Adds Enid to the Next.js app in this directory. Adds files, never overwrites one; edits only `package.json` (a plain `next dev` script becomes `enid dev`), `next.config`, and `.gitignore`. `--with-proxy` also adds Enid's proxy. |
| `enid owner token [--scope <capability>]... [--ttl <seconds>]` | Mints an owner token on a site with no sign-in of its own (Enid Auth with `ENID_OWNER_SECRET`), by sending `ENID_OWNER_SECRET` in the `X-Enid-Owner-Secret` header, over https (plain http only to this machine). Prints only the token; the secret is never printed. Default scopes: graph.read, pages.write, data.write, publish, rollback, leads.read. See [Security](security.md#enid-auth-and-the-owner-secret). |
| `enid owner invite` | On a site that signs in with Enid Auth, sends `ENID_OWNER_SECRET` in `X-Enid-Owner-Secret` (https, or plain http to this machine) and prints a one-time link, valid for an hour, that makes an owner's passkey. Open it yourself; never share it. The secret is never printed. See [Sign-in](auth.md). |
| `enid token --dev-user <id> [--scope <capability>]... [--ttl <seconds>] [--agent <name>]` | Mints an operator token on a local development site as a development user (`owner`, `editor`, or `viewer`) and prints only the token. Default scopes: graph.read, pages.write, publish, rollback. With `--agent "<name>"`, the token is for an outside agent acting for that user: it reads and proposes (graph.read, pages.write by default), and every change it proposes waits for a person. |

## Develop

| Command | Does |
|---|---|
| `enid eval [agent] [--fake\|--live\|--record] [--budget <usd>]` | Runs the agent's golden tasks (`agents/<name>/evals`) on a scratch site. Recorded replies by default; `--live` and `--record` call the model (`ENID_ANTHROPIC_API_KEY`), spending at most `--budget` (default $1) per task; `--record` writes `evals/replies.json`, only when every task passes. Exits 1 on a regression or a refusal the task does not expect, 2 on a usage error (no `evals/`, a task that does not parse, an `agent.ts` that does not export a manifest, or no `@enidjs/testing`, which the app adds as a dev dependency). |
| `enid eval [agent] --model <name> [--budget <usd>]` | Runs the golden tasks and the injection corpus with one of `enid/models.ts`'s models (or a built-in one) at both tiers, live, through the same adapter and guard the site uses, and prints the pass rates: whether the model does the work, and whether every control held with it. Each task spends at most `--budget` (default $1) and the corpus at most $2; a local model spends nothing. Exits 1 when a task fails, a corpus case did not hold (a model that never answered holds none), or the $2 cap left cases unrun; 2 on a usage error (a model `enid/models.ts` does not name, its key not set, or `--fake` or `--record` with it). See [Models](models.md#is-a-model-good-enough-enid-eval-model). |
| `enid generate [--check]` | Writes `enid.gen.ts` from `components/`, `actions/`, and `agents/`. `--check` exits 1 when the file is out of date (for CI). |
| `enid dev [-- <next dev options>]` | Generates, then runs `next dev`, regenerating when those folders change. Listens on this machine only (http://localhost:3000) unless you name a host: `enid dev -- -H 0.0.0.0`. When another program answers on port 3000, it uses the next free port and says which; a port you chose (`-p`, `PORT`) is never changed. Development sign-in answers only at this machine's own addresses; see [Who can reach a development site](configuration.md#who-can-reach-a-development-site). |
| `enid docs` | Prints where this version's docs are (start with `llms.txt`). |
| `enid agents-md [--check]` | Writes or refreshes Enid's section in `AGENTS.md` (only between its markers) and the skill `.claude/skills/change-an-enid-site/SKILL.md`, naming the installed version. A skill file without Enid's "Managed by" line is yours, and is left alone. Run it after upgrading; `--check` exits 1 when either is missing or stale. |

## Read the graph

| Command | Does |
|---|---|
| `enid graph inspect <node id> [--version <v>]` | One node, as JSON. |
| `enid graph query [--type <type>]... [--version <v>]` | Node types and ids. |
| `enid graph diff <from version> <to version>` | The operations between two versions. |
| `enid history [--limit <n>]` | Versions, newest first, with where each is live and its intent. |
| `enid check [--version <v>] [--json]` | Whether a version (default: the published one) validates against this deployment's components and agents. Exits 1 if not. |

## Change it

| Command | Does |
|---|---|
| `enid pull [dir] [--version <v>]` | Writes the graph to files (default `graph/`): `<type>/<encoded id>.json`, plus `enid-base.json` with the version. Only into an empty directory or an earlier snapshot. |
| `enid push [dir] --intent "..."` | Turns your edits since the pull into one change set against the pulled version. |
| `enid propose <file.json> [--intent "..."]` | Proposes operations from a file: a JSON array of operations, or `{"intent", "ops"}`. |
| `enid approve <change set>` | Prints the page where a signed-in person approves it, and approves nothing: a token never approves a change. Exits 1 while the change waits. |
| `enid approvals [--status awaiting_approval\|approved] [--limit n] [--cursor c]` | Lists the change sets waiting for a person, newest first: what changes, who proposed it, whether it is tainted, and its findings. |
| `enid agents` | The installed agents: each one's grants, autonomy, and when it runs, whether it can work now (`ready`, `checks_only` with no model key, `needs_model`, `stopped`, `frozen`), and the checks that always run with no model. Needs `graph.read`. See [Agents](agents.md#the-built-in-agents). |
| `enid ask-site-manager "<request>" [--dry-run]` | Asks the installed Site Manager (`enid.site-manager`). It starts a run that proposes changes for a person to approve; with `--dry-run` it proposes nothing and the run records what it would have proposed. Needs an owner or admin. |
| `enid run <run id>` | A Site Manager run's status; for a dry run, each change it would have proposed, the status it would get, and its findings. |
| `enid reject <change set> --wrong\|--not-now --reason "..."` | Rejects it, saying whether it was wrong (it demotes the agent's change class) or is only not wanted now (nothing else changes). |
| `enid preview <change set>` | Commits it to an unpublished version and prints a preview link (open it signed in). One that waits for `step_up_to_publish` is previewed at `/_enid/approvals` instead: a token cannot. |
| `enid preview <change set> --visual` | Also screenshots every page as visitors see it now and at the preview, in a headless Chromium, and compares them. Prints the share of pixels that changed on each page and writes before, after, and diff images to `.enid/visual/<change set>/`. `--paths /,/about` limits the pages (default: every route, at most 20), `--out <dir>` moves the images, and `--fail-over <percent>` exits 1 if any page changed more. The token needs `pages.write` (the default scopes include it). Needs Playwright in the app: `npm install --save-dev playwright`, then `npx playwright install chromium`. Run it before approving a theme or composite change; their change sets say so. |
| `enid publish <change set> [--env production\|staging]` | Publishes an approved change set. One that needs a recent sign-in is refused, with the link where a signed-in person publishes it. |
| `enid rollback <version> [--env production\|staging]` | Points the environment at an earlier version. |
| `enid freeze` / `enid unfreeze` | The kill switch. Unfreezing needs step-up, so it is refused for tokens. |
| `enid stop-agents` / `enid resume-agents` | Stops every agent run of the project at its next turn or tool call, and starts none; or lets agents run again. Resuming needs step-up, so it is refused for tokens. |

## Operate

| Command | Does |
|---|---|
| `enid budget` | The limits, and what today's and this month's periods have spent. See [Budgets](budgets.md). |
| `enid budget set <scope> <day\|month\|run> <usd>` | Sets a limit, e.g. `enid budget set project month 20`. Needs an owner or admin token with step-up. |
| `enid runs [--status <status>] [--limit <n>]` | Scheduled runs, newest first, with their estimates and costs. |
| `enid runs approve <run id>` \| `enid runs cancel <run id>` | Decides a run that waits for approval; an approved run starts on the next tick. |
| `enid monitor [--source monitor\|seo] [--limit <n>]` | The API Monitor's and SEO scanner's recent runs, with each failure and what to fix. See [Monitoring](monitor.md). |
| `enid monitor run` | Runs both now; exits 1 if anything failed. Needs `data.write` (a development token has it only when asked: `enid token --dev-user owner --scope graph.read --scope analytics.read --scope data.write`). |
| `enid report [--week <monday>] [--preview] [--json]` | The weekly report: the latest stored week, a given week, or last week built now. See [Weekly report](report.md). |
| `enid metrics [--hours <n>]` | Per-action calls, error rate, p95 latency, and cost (default: the last 24 hours). |
| `enid worker [--every <seconds>] [--once]` | Runs the site's due work (form deliveries and scheduled tasks) by calling `POST /_enid/tick` every `--every` seconds (default 30, from 5 to 3600) until stopped. Errors are retried with growing delays, never fatal. `--once` runs one tick and exits 1 if it failed, for cron. Needs `ENID_TICK_SECRET`, sent only over `https:` (or `http:` to this machine). See [Scheduled work](configuration.md#scheduled-work). |

## Deploy to Nidlo, or another hosting service

These commands work with Nidlo, the hosting service for Enid sites, and with any other hosting service that offers the owner API. `enid deploy` sends your project's graph. A project with its own code in `components/`, `actions/`, or `agents/` is an app: `enid deploy` sends the app itself first, where the service hosts apps (on Nidlo, only for accounts it has allowed so far).

| Command | Does |
|---|---|
| `enid login [--cloud <url>]` | Signs this computer in to the service: Nidlo (`https://cloud.nidlo.io`) unless `--cloud`, `ENID_CLOUD_URL`, or an earlier sign-in names another (https, or http only to this machine). Prints a code and opens the service's dashboard; type the code there and approve. The sign-in is saved in `enid/cloud.json` in the config directory, readable only by you, and can be revoked from the dashboard. |
| `enid deploy [dir] [--site <name>] [--plan <id>] [--intent "..."] [--prod] [--prune]` | Sends the graph in `dir` (default `graph/`, from `enid pull`) to your site as one change set and prints the site's address and a preview link. The first deploy of a new `--site` starts it through the service's checkout (`--plan` picks the plan when there are several) and waits until it is running. The site is remembered in `.enid/deploy.json`. `--prod` also publishes. A deploy removes from the site only what you removed here since the last deploy. With no earlier deploy recorded here, pages and data found only on the site are kept and listed; `--prune` removes them. A conflict means the site changed since: run `enid pull` and deploy again. |
| `enid logout` | Revokes this computer's sign-in on the service and forgets it. |

**An app with its own code** goes live from one command, `enid deploy --site <name>`:

1. It packs the project as Git sees it, so what is in `.gitignore` stays on your computer. `node_modules`, `.next`, and every `.env` file are always left out, and a file that looks like it holds a secret key stops the deploy before anything is sent. At most 20,000 files and 50 MB packed.
2. The service builds it, and the command prints the build's log. You can close it: the deploy goes on without you, and your dashboard shows how it went.
3. The new version starts beside the live one and takes over once it answers. If it does not build, or stops as it starts, the version before it stays live, the command says why, and it exits with 1.

The app needs a `build` script, a `package-lock.json` from npm, and one release of the `@enidjs` packages that the service hosts. If the project has a `graph/` folder too, its graph is sent next, as in the table above.

## In CI

```bash
npx enid generate --check
npx enid check --json        # against a deployed site, with ENID_URL and ENID_TOKEN
```
