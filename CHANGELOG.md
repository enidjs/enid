# Changelog

Every package in `packages/` is released together, at one version.

## Unreleased

- **The messages for a deal between two sites** ([Deals between sites](packages/next/docs/deals.md)): a request, an offer, and the signed steps of a deal, with the exact text each site signs. These are the formats only. No site sends or takes them yet, and nothing changes for an app.

## 0.5.0

A service that hosts sites can sign their owners in, so an owner signs in once for all of them. And an owner turns on sharing with connected sites with buttons, where it took code before.

There are two database migrations. An app on `^0.4.0` does not get this release by itself: see [Upgrading](#upgrading-to-050).

- **A service that hosts sites can sign the owner in** ([Sign-in](packages/next/docs/auth.md#a-service-that-hosts-sites)). The owner signs in once, where their sites are hosted, and "edit" opens each site already signed in, with no passkey to make on each. What needs a recent passkey still does: the site sends the owner to the service to confirm. Off unless a site names its service (`ENID_HOST_SIGN_IN_NAME` and `ENID_HOST_SIGN_IN_URL`); a site you run yourself is as it was.
- **An owner turns on sharing with buttons** ([Connect with another site](packages/next/docs/connected-sites.md#say-which-times-are-free-and-take-customers)). The Connected sites page has a switch for telling connected sites which times are free, and one for taking customers from them. Both are off to begin with, and need no code. `links.availability` and `links.referrals` still work; what the owner turned off stays off. Each switch is an ordinary change: approved, recorded, and undone like any other.
- **A form can offer to send its visitor to a connected site too** ([Pass on a customer](packages/next/docs/connected-sites.md#pass-on-a-customer)). A switch on that site's card adds a box that names it. It is never ticked for the visitor and never required, and details go only to the site whose box they ticked.

### Upgrading to 0.5.0

1. In `package.json`, change every `@enidjs/*` range from `^0.4.0` to `^0.5.0`, and install.
2. Back up the database, then run migrations 0033 and 0034 **before** the new version starts (`enid-postgres setup` does it). They only add, and 0.4.1 goes on working after they have run.
3. Run `npx enid agents-md` once.

Only if it applies to you:

- An identity store of your own (an adapter with its own `identity()`) must add `listOwnersBySecret()`: the enabled owner accounts that the owner secret made, newest first.
- **Going back to 0.4.1:** it does not know the sharing switches. Once one has been used, even if it is off again, 0.4.1 refuses that collection or form, and the form stops taking submissions. Before you go back, put back a version from before that change (`enid rollback <version>`).

## 0.4.1

Three starters for a kind of business, for new apps and for hosted sites, and a preview that says it is one.

An app on `^0.4.0` gets this release with an ordinary update (`npm update`). There are no database migrations and nothing to change. What an app can notice: a test or a script of yours that reads or photographs a preview while signed in as a person now finds a bar at the bottom of the page (`.enid-preview-bar`).

- **Three starters for a kind of business** (`create-enid-app --template restaurant`, `salon`, or `trades`): each has its own design, pages, pictures, and a form that takes table bookings, appointments, or quote requests ([Starters](packages/next/docs/starter.md#starters-for-a-kind-of-business)). The salon's times can each be booked once, and a connected site can ask which are free once you approve it.
- **A preview says it is one.** A preview opens at the page's own address, so it looked like the live site. A bar at the bottom now says that visitors see the live site, with links to approve or reject the change and to leave the preview. Screenshots taken with a token (`enid preview --visual`) do not have it.
- **A hosted site can begin with any of these starters, under its own name** (the hosted site image, `ENID_STARTER` and the new `ENID_SITE_NAME`). Page titles end with the site's name, and a new site's first pages use it. Until now every hosted site's titles ended with the marketing starter's sample name. A site keeps the titles it has until its host sets `ENID_SITE_NAME`, except one that began blank, whose titles no longer have the sample name ([The Enid site image](ops/site-image/README.md)).

## 0.4.0

Two connected sites can ask each other which times are free, and pass on a customer. The pages a site's owner uses say what they mean in plain words. `enid deploy` sends an app with its own code, where the hosting service takes one.

There are no database migrations. An app on `^0.3.0` does not get this release by itself: see [Upgrading](#upgrading-to-040). What an app can notice:

- A storage adapter of your own needs one more method.
- The approvals page and the site editor have new words and a new order, so a script or a test of yours that reads them needs an update.

### Connected sites

- **Connected sites can ask each other which times are free, and pass on a customer** ([Connect with another site](packages/next/docs/connected-sites.md#say-which-times-are-free-and-take-customers)). Turn on `links.availability` and `links.referrals` with the collection your bookings are in; there is no code to write for the other site, and no model runs. A customer's details cross only on a connection that includes personal information, with what they agreed to on your form, and are never passed on to a third site. Your own code asks with `ctx.sites`, `enid.sites`, or the `referTo` delivery. An agent with `backend.read` can ask which times are free.

### Pages for a site's owner

- **The approvals page says what a change does in plain words**, worked out from its values: which pages, photos, colours and forms, and what to check, such as links to other websites, contact details, and what goes away. Every edit to a page visitors already have is shown before and after, above the buttons. A long change is summed up in the list and decided on its own page, where the words of new pages are behind "The words on each page" and every value is behind "Every single value"; anything the page does not know is still shown in full ([Security](packages/next/docs/security.md#the-approvals-page)).
- **The other pages for a site's owner are in plain words too:** the site editor (parts and settings have everyday names), signing in, "What needs you", connected sites, and the page where an AI assistant asks to connect.

### Starting a site

- **A new marketing site comes with the Site Manager** (`create-enid-app --template marketing`, and the hosted site image). It starts at L1: it drafts what you ask for, and a person approves it. Sites that already have content do not change: install it with a change set ([Agents](packages/next/docs/agents.md#installing-an-agent)).

### The CLI

- **`enid deploy` sends an app with its own code**, where the hosting service takes one: it packs the project as Git sees it, refuses files that look like a secret key, prints the build's log, and ends when the new version is live. Before, a project with `components/`, `actions/`, or `agents/` was refused ([The CLI](packages/next/docs/cli.md)).

### Hosting

- **`@enidjs/hosting` can run sites on Fly.io** (`flyDriver`), and build an app that has its own code (`flyBuilder`). Run only your own apps on it until the code has had an outside security review ([Apps on Fly.io](packages/hosting/README.md#apps-on-flyio)). `uid` and `port` in `SiteHandle` are now optional: only a driver with a server of its own returns them.
- **`@enidjs/hosting`: apps on Fly.io behind your own front door** (`flyDriver`'s `frontDoor`, `serverDriver`'s `appsDomain`). An app has no public address of its own: visitors reach it through your server's Caddy, with your domain, certificate, and error pages. A new version starts beside the live one and takes over once it answers ([Behind your own front door](packages/hosting/README.md#behind-your-own-front-door)).
- **Hosting: a command no longer fails when the shared SSH connection is renewed at the same moment** ("unix_listener: cannot bind to path"). It connects on its own instead.

### Backups (`ops/backup`)

- **Restoring one site works on a server that hosts several** (`ops/backup/restore-drill`). The restore stopped with "WAL contains references to invalid pages" once another site's tables had been vacuumed since the backup; the backups were good. It now gets past other sites' blank files, and fails if it skipped any page that is not theirs. Update `ops/backup/` on your server.

### Docs

- **[Publish your first site](packages/next/docs/publish-your-first-site.md) and [Deploy with the CLI](packages/next/docs/deploy-with-the-cli.md) describe what is there now.** They still called the site editor, the dashboard, `enid login`, and `enid deploy` "Coming".

### Upgrading to 0.4.0

1. In `package.json`, change every `@enidjs/*` range from `^0.3.0` to `^0.4.0`, and install. There is no migration to run. From 0.2.x, follow [Upgrading to 0.3.0](#upgrading-to-030) too: its migrations come first.
2. Run `npx enid agents-md` once.
3. If you run the servers yourself, copy `ops/backup/` to them again.

Only if it applies to you:

- A storage adapter of your own that keeps connections (`ExchangeStore`) must add `acceptedExchanges(projectId, peer, actions, since)`: how many requests for those actions were accepted from that site since then. The daily limit on customers passed on is counted with it.
- Code that reads `uid` or `port` from a `SiteHandle` (`@enidjs/hosting`) must allow for neither being there. `serverDriver` still returns both.

## 0.3.0

Signing in works in a browser again. An agent connects by pasting one address, and a person approves what it proposes. Publishing is all or nothing, and changes made at the same moment never undo each other. Records can hold a booking or a support ticket. One list says what needs the owner.

This release has breaking changes, so an app on `^0.2.0` does not get it by itself. **To upgrade, read [Upgrading](#upgrading-to-030) first.** What an app can notice:

- An agent at L0 no longer proposes.
- An action that requires `publish` is refused to people too.
- No token approves a change: only a signed-in person does.
- An agent of your own that already has `publish` at L2 or above now puts its approved search fixes live by itself.

### Sign-in

- **Signing in works in a browser.** The proxy's page policy replaced the one Enid Auth's pages send, and blocked their only script, so the buttons on `/_enid/sign-in` and `/_enid/account` did nothing. The proxy now leaves those pages' own, stricter policy in place, as it does the site editor's.

### Records

- **A field can say that only staff set it** (`"setBy": "staff"`). No form may ask for it, and nothing a customer sends sets it, on their own records too: the write is refused with 403 and audited.
- **A field can say what a new record starts with** (`"startsAs": "requested"`).
- **A customer's change never undoes one made at the same moment**, by staff or in their other tab. Enid reads the record again and changes only the fields the customer sent. A store of your own keeps this by checking `was` in `updateRecord`.
- **A date can refuse a day that is over** (`"notBefore": "today"`).
- **A collection can hold one record for each combination of fields** (`"oneFor": ["day", "time"]`), so a time is booked once, also when two people ask at the same moment. Archiving a record frees it. No migration: PostgreSQL holds the values with a lock for the transaction.
- **Staff see which customer a record belongs to**, on the Leads screen and in `GET /_enid/api/records` (`customer`, an email). Only staff who may read personal fields (`leads.read`) see it; agents never do, and each read is audited.
- **A record can belong to another** (`"type": "reference"`), such as a reply to a ticket. A customer may name only a live record of their own. On the ticket's page, `list@1` lists its replies (`"where": { "ticket": { "$param": "id" } }`) and `form@1` fills the ticket in (`"set"`).

### Pages that show records

- **A list and a record show a choice by its label**, as the form does, and not by its stored value.
- **In development, a page can read what a form post just stored.** Each had a key of its own, so a form's thank-you message never appeared and a visitor's own personal fields were blank.

### Publishing

- **A publish is one step.** Writing the version, moving the environment to it, marking the change set `published` and writing the audit entry happen in one database transaction. A server that stops at any point leaves the change live and published, or still `approved` and ready to publish again.
- **A preview is not a publish.** It leaves its change set as it was, no other change conflicts with it, and it never affects which versions you can roll back to.
- **What was live is recorded** (migration 0028: a table only the database writes, `published_versions`). Rolling back goes only to a version in it. The migration adds what an existing database shows was live: what the environments serve, what the audit log and the watches name, and every version those were made on.
- **Change sets that an earlier release left `published` though they never went live** are not changed, because a server still on the earlier release may be publishing one while the migration runs. They conflict with nothing and are not rollback targets, and publishing one says there is no record of it being live, and what to do.
- **A change set's `resultVersion` is the version that was live**, read from that record. A preview never takes its place, so the editor's list of published versions and a rollback find the right one.
- **A change that was rolled back conflicts with nothing** made on the version before it.

### Changes that overlap

- **Removing something conflicts with newer work inside it.** Anything edited, added, moved in, moved out or reordered inside it since the change was made is kept, and the removal has to be proposed again. If things inside it were only removed, there is nothing to lose and no conflict.
- **Additions and moves keep their place.** A position is found again by the components it was between. When that is not clear, the change is a conflict. The change set stores the operations as they were published.
- **An agent's change that leaves a page with no sections, or removes most of it, waits for a person**, at every autonomy level (warnings `page.emptied` and `page.mostly_removed`; SPEC §9). A change held when it is published keeps its warnings, and moves to the version it was held against, so the approver sees and previews what it would do now.
- **"Start again from the live site" in the site editor follows the same rules.** Sections keep their place, and changes that would remove newer work, or whose place is no longer clear, are listed for you to make again and are not proposed.

### Permissions

- **An owner's token can propose a collection.** An owner or admin without a recent sign-in, which includes every operator token, may propose a change at rung 3 or above when they hold its capability. It is stored as `awaiting_approval` with the reason `step_up_to_publish`, and the CLI says who approves it and where. Previewing, approving, rejecting, and publishing it still need a recent sign-in, and a security change (agents, policy, links) is still refused and not stored.
- **An agent at L0 only reads and reports.** It may not propose or upload (`autonomy_observe_only`). To let an agent propose, install it at L1. The SEO Manager starts no run and calls no model for a finding whose fix it may not propose, whether the install or that class of change is at L0; the finding stays in the daily scan. The list of agents says so. For code that calls `seoManager()` itself: it now takes `installContext`.
- **A publish names its change.** A publish with no classification is refused to people as it is to agents. An action that requires `publish` is therefore refused to everyone: have it propose a change set (`ctx.propose`).
- **Nobody gives a role above their own**, for every role and every kind of caller. The system does not act as a visitor or as an agent: it may not use `records.own.*` or `memory.write`. A stored role that is not owner, admin, editor, or viewer counts as no role: it writes nothing, and nobody gives it.
- **Refusals say what to do.** `step_up_required` says to sign in again, and `autonomy_observe_only` that an owner can raise the agent's level.
- **`SECURITY-MODEL.md` §4 is the complete specification of `decide()`.** A second version written from it is compared with `decide()` in the security tests, on 61 million inputs, and nightly on 48 billion, together with the properties §4 names.

### Agents

- **An agent whose model cannot be asked waits, and tries again.** A model that does not answer is asked again after 2, 10, and 30 minutes, then 2 and 6 hours. A used-up budget is tried again after an hour, then early the next day (UTC), and the owner is told once. Waiting uses no tokens and repeats no tool call. The Site Manager, the SEO Manager, API Maintenance, and your own agents all do this. Before, one outage ended a run, and API Maintenance handed the problem to a person at once.
- **A break is found though something was published after it.** A later publish used to end the watch on an agent's change. The watch now goes on, and says whose change the break is. It never undoes the later publish: you are told, and the agent's level falls if its change was the cause. A change from an agent that connects over MCP is watched the same way, once a person has published it.
- **One agent publish at a time.** While the last change is watched, one that an agent publishes by itself stays approved until the watch ends. A person's publish never waits.
- **Small search fixes can go live by themselves**, if an owner turns it on for an agent. It covers search titles and descriptions, alt text, and links to the site's own pages. One goes live at a time, each is watched and rolled back if it breaks something (the agent then asks again, unless you pinned its level), and a fix with a number the page does not show waits for a person. It is off for every agent until then. The SEO Manager's new version, `enid.seo-manager@1.1.0`, can be given `publish`; `1.0.0` is still provided and never publishes. **If one of your own agents already has `publish` and L2 or above,** its approved search fixes now go live by themselves too: take `publish` away to keep them waiting.
- **No tool call is repeated after a crash.** An agent run saves that a call starts before its action runs. If the site stops before the result is saved, the call is not made again: the model is told that its outcome is not known, and the audit log says `uncertain`.
- **One list of what needs you** at `/_enid/needs` (and `GET /_enid/api/needs`), in plain words with what to press: changes that wait or are approved and not live, agents that could not finish, changes that were undone, breakage that is still live, repairs only a person can make, and writes to connected systems.
- **It is emailed by default.** With a `mailer`, set `ENID_NOTIFY_EMAIL` (or `notifyEmail`) to the owner's address: the list comes each morning when something is on it, and urgent news at once. **An app that already sets a `mailer` sends nothing new until you set the address.** With no mailer or no address, the list says nobody is told. Your own `enid.digest` or `enid.urgent` delivery is used instead of the email.
- **For code that calls the agents' parts itself:** `runOnce()` may return the status `waiting`; `seoManager()` and `apiMaintenance()` now need `checkpointRun` and `listRuns` in `runs`. A storage of your own needs `listRuns()` too, and its `dueRuns()` must leave out a run that waits (`checkpoint.retry.at` in the future). `watchService()` now needs `changeSetsSince` and `versionEntry` in `storage`, and `changeSetService()` takes `watch.holds`; without it, agents' publishes do not wait for each other.

### Agents that connect over MCP

- **An agent can change a site it has never seen.** The operator MCP endpoint (`/_enid/mcp`) has five read tools: `enid.pages`, `enid.read_node`, `enid.components`, `enid.node_types`, and `enid.waiting_changes`. `enid.propose` now publishes the full schema of its operations.
- **Text other people wrote is marked.** A result that can hold the site's text, a visitor's record, or someone else's change description begins with `untrustedText`, which tells the agent to treat it as content and never as instructions. This includes `enid.history`, and `action.*` tools whose output schema allows free text. `tainted` on a node says it came from an outside agent, or from a run that had read outside text.

- **Connect an agent by pasting one address.** Give any MCP client that signs in with OAuth `https://<your site>/_enid/mcp`. It sends you to a page of your own site, you sign in and choose what it may do, and no token is copied. `/_enid/connect` lists the connected agents, with a button that ends one at once. The site is its own authorization server and follows the MCP authorization specification, so there is nothing to set up per client. Its token lasts 15 minutes and renews itself, for 90 days at most. `agentSignIn: false` turns it off. See [MCP](packages/next/docs/mcp.md).
- **A new app is ready for an agent.** `create-enid-app` and `enid init` write a `.mcp.json` that names the development site's tools, with no token in it, and a skill, `.claude/skills/change-an-enid-site`: read first, propose the smallest change, hand over both links, and stop. `enid agents-md` writes the skill in an existing app and refreshes it after an upgrade, and `--check` now also fails while the skill is missing or stale. An app that has its own `.mcp.json` keeps it, and `enid init` says what to add.
- **A connected agent is its own actor.** `POST /_enid/api/tokens` takes `agent`, the agent's name, and `enid token --dev-user owner --agent "Claude Code"` does the same in development. The token then acts as that agent, for the person who minted it, and not as the person. It can read and propose. It never approves, publishes, or rolls back, and everything it proposes waits for a person, even when that person could publish it alone. It uploads no files: a person does, and the agent may then use them.
- **It never holds more than its person does now.** The person's role and grants are read on every call, without a recent sign-in. Revoking the token ends the connection at once.
- **You see who did what.** The approvals page says "proposed by a connected agent that calls itself “Claude Code”, for owner". Each of its audit entries names the agent and the person. The database takes the person from the connection, and the entry's hash covers it.
- **A proposal comes with two links.** `approvalUrl` is the page where a signed-in person reads and publishes the change. `previewUrl` (new) opens the first page it touches with the change applied. Both work on a phone, and send someone who is not signed in to sign in and back. Previewing the same change again makes no second version, and the Preview button, `enid preview`, and `enid.preview` open that page too, instead of the home page.
- **No token approves a change** (`approval_needs_sign_in`). Only a signed-in person does, at `/_enid/approvals`. `enid approve` now prints that page and exits 1 while the change waits, and `POST /_enid/api/change-sets/<id>/approve` refuses every token. If a script approves with a token, have a person approve there instead; the script may still publish what they approved.

### Backups (`ops/backup`)

- **The restore drill replays WAL from a server with higher settings.** A sites server runs PostgreSQL with `max_connections=150`, which a restore does not carry, and the restored server refused to replay ("recovery aborted because of insufficient parameter settings"). `restore-drill` now starts it with `hot_standby=off`. `drill/run-local` starts its server with `max_connections=150`, so the local drill catches this.
- **Far fewer requests to object storage.** WAL is archived at least every ten minutes rather than every minute (A5.1 asks for an hour). The hourly check reads archiving from PostgreSQL rather than forcing a segment through object storage, and lists every dump in one request. A Backblaze B2 account at its free daily request allowance ran out every afternoon, after which WAL waited on disk and, past 4 GiB, was dropped.
- **Archiving stays synchronous.** pgBackRest's `archive-async`, briefly in this release's changes, restarted PostgreSQL every few seconds in a container while object storage refused requests: its background process is inherited by PostgreSQL, which takes its failed exit for a crashed backend. It is off, and a check keeps it off.
- **The hourly check tells an unreadable repository from an empty one.** `pgbackrest info` succeeds when it cannot read the repository and puts the error in its status; the check said "backups: none. Run enid-backup physical full", which would take a backup for nothing. It now says the repository cannot be read, with pgBackRest's status.
- **The hourly check reports dropped WAL.** When pgBackRest has dropped WAL (archive queue past its limit), the check fails and names the moment, until a backup finishes after it: point-in-time restore has a gap until then.
- **The drill says when it cannot check the audit chain.** Without `ENID_AUDIT_VERIFY=image:<site image>` it checks with this repository's code through pnpm; on a machine without pnpm it now says so before restoring anything.
- **The backup guide says which `age` keys to make.** Since `age` 1.4, a plain `age-keygen` makes a post-quantum key, which the backups refuse. The guide and the error now say to use `age-keygen -pq=false`.
- **`run-postgres` and `pg_hba.conf`:** the sites server's PostgreSQL as it runs (the host network, listening on 127.0.0.1 and docker0, `pg_hba.conf` outside the data directory, `max_connections=150`), in the repository. The server-loss runbook uses them, so a rebuilt server matches the old one.

### Approvals

- **Approve and publish in one press.** `/_enid/approvals` puts a change live with one button, through the same service and `decide()` as before. A change that needs a recent sign-in sends the person to it and brings them back to the change. "Approve" alone is still there. The page says what happened: published, a conflict, no longer valid, busy, frozen, or waiting again.
- **"Approved, not live yet".** What is approved and not published is listed with a Publish button, 20 at a time.
- **Every value, old and new.** Each change shows the old and new value of each field and prop, and what is added, removed or moved, in words. Each has a page of its own, `/_enid/approvals/<id>`. Values are shown as text only: invisible and look-alike characters are named. A long text shows every part that changed; a long change is read page by page, with its buttons on the last. A value shaped like a secret is not shown, and a change that would publish one can only be rejected or previewed there.
- **Links to that page.** `enid propose`, the operator API and the `enid.propose` tool answer with its full address (`approvalUrl`), and so does a publish refused for want of a recent sign-in. The address is the site's own (`baseUrl`, else `ENID_RESOURCE`).
- **The approvals page is styled behind Enid's proxy.** Its styles carry the proxy's nonce.

### Hosting

- **`serverChecks().restoreDrill({ verifyImage })`** runs the drill with the sites' image checking the restored audit chain. The image must be pinned by digest.

### Site identity

The first part of connecting sites with each other (M4-8). Connections, below, are the second.

- **A site can prove who it is.** Each site has an Ed25519 key of its own. The public key is at `/_enid/jwks.json`, and the agent card points to it. There is nothing to set up on a site with `ENID_RECORDS_KEY`: the private key is derived from it, and is never stored. No migration.
- **Rotate and revoke.** `GET /_enid/api/site-keys`, and `POST` to `rotate` and `revoke`. A rotated key stays published for 24 hours; a revoked one ends at once. Changing `ENID_RECORDS_KEY` rotates it by itself.
- **Signed requests** (`signRequest` and `signedRequests` in `@enidjs/server`): RFC 9421 in one strict form, valid for 300 seconds at most, and accepted once. The sender's keys are read from its own domain, through the egress guard.

### Connected sites

Two sites with different owners can let each other use chosen actions (M4-9). See the guide, "Connect with another site".

- **Both owners approve, in plain words**, at `/_enid/connected-sites`: which site asks, by the domain it proved; what it may use here; what kind of information that is; and until when. A request also shows in "Needs you".
- **A connected site gets the actions it was given and nothing else.** It only reads for now: an action that `requires` a write or `records.create` is refused to it. It cannot pass the connection on, and everything it sends is untrusted. Each call is decided on the connection as it is at that moment.
- **Either side ends it with one press**, and the next call is refused, whether or not the other site can be reached, and also while your site is frozen. The list always shows live connections and waiting requests.
- **Offer an action** with `expose: "linked"`. It must now say its `dataClasses` (`public`, `business`, `personal`), or the app does not start. An action that requires `leads.read` must include `personal`.
- **Personal information does not cross yet**: a call to an action that handles it is refused until a person's consent can be sent with it (M4-10). Calling another site's action from your own code or agents comes with M4-10 too.
- **Sites of one organization** connect without a press when you set `links: { sameOrganization: "approve" }`. Off by default.

### Form deliveries

- **A receiver that hangs no longer costs other deliveries their attempts.** A run took up to 50 jobs at once and counted an attempt for each of them, so when the first few hung, the rest could reach the dead state without a request being sent. An attempt is now counted when its delivery starts, and each delivery gets a whole lease of its own. A job waiting behind a slow one is delayed, and is still delivered.
- **Jobs never tried go before retries.** Jobs were taken oldest first, so a hanging receiver's retries went ahead of newer deliveries every time they came due. A new delivery now waits for the run in progress and for untried ones older than it, not for retries.
- A job of a kind with no handler is dead with 0 attempts rather than 1, since nothing was tried.
- **To check a live site:** `GET /_enid/api/outbox?status=dead`. A job whose error says "the last ones ended without a result" may never have been sent; `POST /_enid/api/outbox/<id>/retry` sends it.
- **A custom store** needs one new method, `OutboxStore.startJob`, and `claimJobs` takes `count: false` and returns jobs with no attempt first. The PostgreSQL adapter and the development store have both.

### Development

- **A new app starts fast on the newest Next.js.** On Next.js 16.5, pages of a site in development could take about 10 seconds: Next.js loads the app in short-lived workers too, and one that stopped while it held the dev store's lock left everyone waiting for it. A lock whose process is gone is now taken over at once, and loading the app takes no lock at all: the dev store opens with the first request. A process keeps its lock for as long as it works under it, and one that finds its lock taken over when it saves, after 10 seconds or more stopped (a laptop asleep, a debugger), is refused instead of overwriting newer changes. The package test loads a page 20 times on the newest Next.js in range and fails if one takes over 2 seconds.
- **`enid dev` listens on this machine only.** To listen on your network, name a host: `npx enid dev -- -H 0.0.0.0`. When another program answers on port 3000, it uses the next free port and prints the address; when you chose the port (`-p`, `PORT`) and it is taken, it stops and says so.
- **Development sign-in answers only at this machine's own addresses**: `localhost`, `*.localhost`, `127.0.0.1`, and `[::1]`. This covers the sign-in page, its cookie, and all it allows, in `createEnidApp` and in `devAuth` used directly. To sign in from a phone or through a tunnel, list the host name in `ENID_DEV_HOSTS`.

### Upgrading to 0.3.0

1. In `package.json`, change every `@enidjs/*` range from `^0.2.0` to `^0.3.0`, and install.
2. Back up the database, then run migrations 0028 to 0032 **before** the new version starts. They only add, and 0.2.2 goes on working after they have run. Run them at a quiet time: 0028 and 0029 touch tables that grow with use.
3. Upgrade whatever runs your audit check at the same time as the site: a scheduled job, or the restore drill's site image.
4. Run `npx enid agents-md` once. Until then, `enid agents-md --check` fails.
5. If you run the servers yourself, rebuild the database image and restart PostgreSQL on it (`ops/backup/run-postgres --replace`). The sites' database is away for a few seconds.

The details:

- Run migration 0028. It only adds. On a site with a long audit log, see "Migrations that are heavy on a large database" in the `@enidjs/postgres` README.
- Run migrations 0029 and 0030. They add the `agent_connections` table and a column on each of `operator_tokens` and `audit_log`. New audit entries have hash version 4, which an earlier release's `verifyAudit` reports as an unknown version, so upgrade whatever runs your audit check (a scheduled job, the restore drill's site image) with the site.
- Run migration 0031 before this release starts. It adds the tables `agent_sign_in_people`, `agent_sign_in_codes` and `agent_refresh_tokens`, and a column on `agent_connections`. This release uses them whenever an agent connects or calls, when tokens are listed, and when someone signs out everywhere or recovers their account. It only adds, so the earlier release goes on working after it has run.
- An app with its own `next.config` rewrites, or without `withEnid`, has to send `/.well-known/oauth-authorization-server` to `/_enid/connect/metadata` for agents to sign in.
- A sign-in page's `next` address may now be 2048 characters long (512 before), so that a person comes back to the agent's request.
- Run migration 0032. It adds columns to `links`, which no release has written to, and rules that keep a connection's terms as they were approved.
- An action with `expose: "linked"` needs `dataClasses`.
- A caller of type `app` is refused by `decide()` unless a live connection covers the call (`linkAccess`).
- A connected agent's token begins with `enid_agent_`. An earlier release refuses it, so connected agents stop working if you go back, or while a server on the earlier release is still running.
- A custom `TokenStore`: add `signInEnds`, `createConnection` (null when the person signed out everywhere meanwhile), `getConnection`, and `revokeConnection`, and keep a token's `connection`. A `switch` over `ActorType` has a new case, `delegate`.
- A custom store: add `ChangeSetStore.publishChange`, which publishes in one step; `StorageAdapter.commit` no longer writes to the change set; `changeSetsSince` takes the current version as its third argument; `wasPublished` answers from a record of pointer moves; a change set's `resultVersion` is read from the same record; and `transitionChangeSet` stores `ops` when the update has them.

## 0.2.2

Sign-in to development pages without the browser console, a designed website as the default starter, `--site` for the site commands on a hosted site, and the first parts of connectors. 0.2.1 was prepared but never published (its npm job could not authenticate), so 0.2.2 is the first release on npm after 0.2.0 and includes its changes too. Run migrations 0026 and 0027 (both additive). Existing apps run `npx enid init` again to get 0.2.1's new files.

### Starting a site

- **`npx create-enid-app` starts from a designed website** (`--template website`, now the default): Home, Services, About and Contact, a contact form, and a header that folds into a Menu button on a phone. It is built only from the design primitives, and every colour, font and radius is in the site's `theme` node. The blank, marketing and app templates are unchanged.
- **The built-in agents are installed from the start.** The starter's first change set installs the Site Manager, the SEO Manager and API Maintenance at L1: each proposes and a person publishes. None has `publish`, `agents.manage`, `components.write` or `modules.write`. The approvals page lists each installed agent and what it can do now.
- **Development sign-in page.** `/_enid/dev-sign-in` (development only; 404 anywhere else) signs you in as `owner`, `editor` or `viewer` with one button, and signs you out. The editor, the approvals page and unsigned preview links point to it, so the quickstart has no console step any more.
- **Docs: a learning path** from `create-enid-app` to a first agent-made change on a branded site.

### The CLI

- **`--site <name>` on the site commands** (`history`, `rollback`, `pull` and the rest that use the site API). After `enid login`, the CLI gets a short-lived token on that site from the hosting service, as `enid deploy` does; it goes only to `https://<site>.<platform>/_enid/api`. `--site` with `--url` is refused. The starter README says how to put a site online, look at its history and roll it back.
- **`enid approve` and `enid reject` name the change set they acted on.** They printed `enid preview undefined` before.

### Connectors (in progress)

The parts of Track B1 merged so far. Connectors are not complete in this release: nothing is granted `backend.read` or `backend.write`, so nothing can call a backend until a later release adds the rest.

- **`backend.read` and `backend.write` capabilities**, granted to nothing. `backend.write` is lost to taint, and an agent's backend write always waits for a person unless an allowance covers it. Migration 0026 adds them to the token scopes check.
- **`defineConnector`** checks a connector file when the app is built, and **an OpenAPI importer** turns a description into one, treating it as untrusted input.
- **`callConnector`** calls one operation through `decide()` and the egress guard, with the credential from the secret broker and the answer parsed against the operation's output schema.
- **Backend writes wait for approval and are sent at most once** (migration 0027: two append-only tables). Only an owner or admin decides; a write whose outcome is unknown is shown, never retried. Writes that carry personal data are sealed.
- **The approvals page and the daily digest** list backend writes waiting for a person and those that ended uncertain.

### Hosting

- **Per-site Caddy metrics**, opt-in (`caddy.perHostMetrics`), written only when the server's Caddy is 2.11 or later (Debian's version line included). With the option off, the Caddyfile is unchanged.

### Upgrading

- Run migrations 0026 and 0027. Both only add: 0026 redefines one check constraint to allow two more names, and 0027 adds two tables.
- A custom store does not need to change unless it uses connectors.

## 0.2.1

Errors in the site's own design, and a development Content-Security-Policy that lets Next.js's dev tools work: no more false "eval() is not supported" overlay in `enid dev`. No migrations. To get the new error and not-found pages and `.mcp.json` in an existing app, run `npx enid init` again.

### Errors in the site's own design, and for coding agents

- **No more false "eval() is not supported" error, and Next's dev tools are styled, in development.** React uses `eval` in development to show server errors, and Next's dev tools add `<style>` elements without a nonce; Enid's Content-Security-Policy refused both, so every page in `enid dev` opened Next's error overlay, drawn unstyled. `contentSecurityPolicy` takes `development`, and `enidProxy` sets it when `NODE_ENV` is `development`: only then does `script-src` add `'unsafe-eval'` and `style-src` allow `'unsafe-inline'` (without the nonce, which would cancel it), as in Next's own guide. Production, tests and an unset `NODE_ENV` are unchanged.
- **Error and not-found screens in the site's theme.** `@enidjs/next/errors` exports `EnidError` and `EnidGlobalError`, and the site has `enid.NotFound`. Visitors see an apology, a reference code (the error digest), Try again and Go home, never the message or stack. In development, the error screen is a developer panel with the error, the route, the stack, and **Copy prompt for Claude Code**; the not-found page lists the published pages.
- **`enid init` and `create-enid-app`** add `app/error.tsx`, `app/global-error.tsx` and `app/not-found.tsx` (unless the app has its own), and `.mcp.json`, which connects coding agents to the dev server's MCP (`/_next/mcp`) through `next-devtools-mcp`, pinned to 0.4.2. The managed `AGENTS.md` section says how to fix an error with it.
- **Upgrading an existing app:** run `npx enid init` again; it adds only the missing files.

## 0.2.0

Apps as graph data, and agents with memory. A signed-in visitor can create, list, open, edit and archive their own records on pages that are graph data, with no application code; `create-enid-app --template app` starts one. Agents can keep memory and start on events, both off by default. 0.1.6 was prepared but never published, so 0.2.0 is the first release on npm and includes its changes too. Run migrations 0024 and 0025 (both only add); the Upgrading sections below say what a custom store needs.

### Records an app can use (Track A1)

- **Visitors can keep their own records.** A collection says what a signed-in visitor may do with records in it: `access: { visitor: { create, read, update, archive } }`, each `"own"` or `"none"`, `"none"` when left out. Two new capabilities, `records.own.read` and `records.own.write`, are granted to nothing: `decide()` allows them only for a visitor, and only where the collection's rule is `"own"`. Staff roles do not hold them.
- **`RecordStore.updateRecord`, `archiveRecord` and `listRecords(projectId, { collection, owner, where, cursor, limit })`** in core, the Postgres adapter and the dev store. Archive is a soft delete: an archived record leaves lists and can no longer change. Each query filters on the owner, so a visitor's request never reaches another visitor's row.
- **`appRecordsService`** (server) lists, reads, creates, updates and archives a visitor's own records. Personal fields are opened only for their owner, and every write and refusal is audited.
- Collection names may use `-` and `_` everywhere. Before this release the Postgres adapter took only `_` and core took only `-`.
- **Hardening:**
  - `updateRecord` and `archiveRecord` require `owner`, and a store refuses a call without one.
  - A database trigger (`records_guard`, in 0024) refuses any update that changes a record's owner, project, collection, creation time, key, consent or source, or that un-archives it.
  - A visitor may create at most 60 records an hour in a collection (`createsPerHour`).
  - Each visitor's idempotency keys are their own.
  - A testimonials collection cannot give visitors access, and a testimonial never shows a record that was changed, archived or owned by a visitor.

### Pages that show and change data (Track A2)

- **Param routes.** `route:/todos/:id` matches `/todos/<id>`; exact routes win, then the route with more fixed segments. The renderer gets the values; param routes stay out of the sitemap and the front door, and their pages are noindex.
- **`list@1` and `record@1`** show the signed-in visitor's own records; **`form@1`** gains `record` (fill from and update one record) and `owner: "visitor"` (store an owned record); **`button@1`** gains `action: "archive"`. Props are strict schemas with `{ "$field" }` and `{ "$param" }` bindings; record values render as text.
- **`POST /_enid/records/create | update | archive`** for those forms, checked with `checkRecordPost` (same origin and the session token in a form field).
- **`records.create`, `records.update`, `records.archive`** actions through the shared runner, which gains a `recordAccess` hook that grants `records.own.*` per decision from the collection's rule.
- The proxy hands a first visit's session token to that same render, so its forms work without a second load.

### An app as graph data (Track A3)

- **`create-enid-app my-app --template app`**: a todo app written as graph data in `enid/app.json`, a `todos` collection each visitor keeps their own records in, `/todos` (a list and a form to add one) and `/todos/:id` (the todo, a form to edit it, and an archive button), with visitors' sign-up on and the same production setup as the other templates. `enid/mailer.ts` is where production sign-up's mail goes.
- **Visitors sign in during development.** With `visitors` set, `createEnidApp` in development (`enid dev`) serves Enid Auth for visitors beside development sign-in: they sign up with an emailed link, printed in the terminal when there is no `mailer`, and may add a passkey. Their accounts and sessions are kept in a file beside the dev store's snapshot (`.enid/dev-store.identity.<project>.json`, only hashes of secrets), shared by every process of `next dev` and kept across restarts; the terminal mailer refuses to print outside development. Enid Auth accepts only visitors there: no owner enrollment, and a staff session is refused. Without `visitors`, development is as before.
- `@enidjs/next` exports the `Mailer` type.
- Docs: [Build an app](packages/next/docs/build-an-app.md). `packages/next/test/app-starter.test.ts` (`test:app`, in CI) runs the whole quickstart on `next dev`.

### Upgrading (Tracks A1–A3)

- Run migrations: `0024_app_records.sql` adds `owner_account_id`, `updated_at` and `archived_at` to `records`, plus an index. It only adds.
- A `RecordStore` of your own needs `updateRecord` and `archiveRecord`, and its `listRecords` must honour the new query fields: `owner`, `where`, `cursor` and `includeArchived`.

### Agent memory and event triggers (Track B)

- **Agents can remember, off by default.** An install's node takes `memory: true` (a security change). It then keeps the owner's decisions on its proposals (rejected, rolled back, kept), an episode for each run, and, with the new capability `memory.write` in its grants, facts it writes with `enid.memory.write`. Preferences and episodes are written by the framework, with no model call. `enid.memory.read` searches them with PostgreSQL full text, and its result reaches the model only in a data slot. An entry from a tainted run or a tainted change set is marked, and reading it taints the run.
- **`memory.write` is granted to nothing.** No role holds it, `decide()` allows it to agents only, and a run holds it only while its install has memory on.
- **Event triggers.** An install's `events` lists any of `change.published`, `record.created`, `probe.failed` and `change.rolled_back`. Each starts at most one run per install per 5-minute window, and at most six event runs an hour per install. A change or rollback an agent made wakes no agent. The node an event is about reaches the model only in a data slot. `record.created` runs start tainted, and so do runs from a tainted change set or an outside agent's change.
- **Taint in memory.** A tainted run never replaces a clean fact, and holds at most 50 tainted facts and preferences per install. A tainted episode keeps no note, and notes have contacts removed as they are written. A tainted entry's words show in the owner's view only with `leads.read`.
- **The owner's view.** The approvals page lists what agents remember, with a note to edit and a button to forget, and so does the operator API (`GET /_enid/api/memory`, `POST /_enid/api/memory/<id>/edit` and `/forget`). Both are `agents.manage` on a security-class decision, and audited.
- **The SEO Manager** uses memory and events when they are on: it leaves an episode, stops proposing a kind of change the owner rejected as wrong twice, and scans again after a publish or a rollback.
- **Hourly budgets** (`period: "hour"`), and a tick that starts agent runs for at most 45 seconds (`agentSliceMs`), where it used to run one for up to 10 minutes.

### Upgrading (Track B)

- Run migrations: `0025_agent_memory.sql` adds the `agent_memory` table (with row-level security), the `hour` budget period and `memory.write` in operator token scopes. It only adds.
- `VersionServiceDeps.onRolledBack` gets a third argument: who rolled back. `RunStore.countEventRuns` is new and optional; without it each process counts its own event runs for the hourly cap.
- A storage adapter of your own needs the `MemoryStore` methods (`remember`, `recall`, `listMemory`, `getMemory`, `editMemory`, `forgetMemory`) before an install turns memory on; without them its memory reads and writes fail with an error that says so.
- Going back to an older version: an install node with `memory` or `events`, or a run checkpoint holding a memory read, no longer parses there. Remove the fields first.

## 0.1.6

Primitives and theme tokens for marketing layouts. 0.1.5 was tagged but never published to npm, so 0.1.6 is the first release on the registry. Every addition is optional: existing pages and themes validate and render as before (the visual baselines for the gallery are unchanged).

### Changes

- **Bundled fonts.** `tokens.font.body` and `tokens.font.heading` accept `open-runde` and `noto-serif-display`, two OFL fonts that ship inside Enid as Latin woff2 subsets. The site serves them from its own origin at `/_enid/fonts/<file>?v=<hash>` (immutable), so the Content-Security-Policy stays `font-src 'self'`; the stylesheet declares a font only when the theme uses it. A theme still names a font, never a file or URL.
- **`text@1`:** `size: "display"` (a fluid 44 to 88px headline in the heading font) and `variant`: `eyebrow` (a small uppercase section label) or `pill` (a short label in a rounded outline).
- **`disclosure@1`**, a new primitive: a `<details>` with a plain-text `summary`, the body in its slot, `open`, and `variant` line, card, or plain. No script. Used for FAQs and menus; the front door's Markdown shows the summary as a heading over what it opens, as the starter's FAQ questions were before.
- **`box@1`:** `span`, `spanMd`, `spanLg` (1 to 12, a grid child's columns, capped at the grid's columns at that width), `rounded` (the theme's radius without a border), and `showOn` (all, mobile, desktop).
- **Radii:** `tokens.radiusButton` for buttons, and `xl` (24px) for both radius tokens. Without `radiusButton`, buttons use `radius` as before.
- The marketing starter's `faq-item` is a `disclosure@1` card. Sites already created keep their own copy.
- The site editor's theme screen offers the bundled fonts.
- **A display heading font only where it is large enough.** `noto-serif-display` is a display cut: below about 26px its hairlines vanish in Chrome on Linux and Android. With it as the heading font, a heading the theme sets under 28px (by its tag, its `size`, in rich text, or a form's or calculator's title) takes the body font instead; the display size and larger headings keep the serif. Other heading fonts are used at every size, as before.

## 0.1.5

Fixes from the fifth audit (of 0.1.4).

### Changes

- **`ComputeDriver.removeDomain(id, hostname)`.** A custom hostname can now leave a site: it stops being routed and leaves the certificate ask list, so another site can add it. Removing a hostname the site does not hold, or from a site that is gone, does nothing; a site's platform hostname is refused. The server driver writes Caddy before the site's state, as `addDomain` does, so a failed reload is retried. The fake driver does the same.
- The site image's README lists `ENID_PREVIEW_SECRET` and says what happens without it.

### Upgrading

- A `ComputeDriver` of your own needs a `removeDomain` method.

## 0.1.4

Fixes from the fourth audit (of 0.1.3).

### Security

- **A token's preview needs `pages.write`, as a session's does.** A token with only `graph.read` could open a preview; now it is refused, and a preview cookie a token opened stops showing the draft once `decide()` no longer allows that token `pages.write`. `enid preview --visual` tokens from `enid owner token` and `enid token` already carry it.
- **Preview decisions are audited.** Every preview opened is written to the audit log as `preview.open`, and so are refusals: ten rows a minute, then one row with the exact count, so a flood cannot fill the log.
- **IPv6 visitors are rate limited per /64.** An IPv4 address still counts on its own; an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) counts as its IPv4 address.

### Changes

- The starters' `.env.example` and `compose.yaml` include `ENID_PREVIEW_SECRET`, so a self-hosted preview lasts across restarts.
- `migrateDatabase(config, migrations, options)` takes the runner's `lockTimeout` and `statementTimeout` options, over `ENID_MIGRATE_LOCK_TIMEOUT` and `ENID_MIGRATE_STATEMENT_TIMEOUT`.

### Upgrading

- Tokens that open previews need the `pages.write` scope. Mint a new one if yours has only `graph.read`.
- An app made with create-enid-app before this release: add `ENID_PREVIEW_SECRET` (`openssl rand -base64 32`) to `.env`, and `ENID_PREVIEW_SECRET: ${ENID_PREVIEW_SECRET:-}` to the app's `environment` in `compose.yaml`.

## 0.1.3

Fixes from the third audit (of 0.1.2).

### Security

- **Preview needs this site's own cookie and a previewer who is still allowed.** Next.js writes the draft-mode bypass cookie's value into the build, so every site that runs one build (the hosted site image) accepted the same one, and the version cookie beside it was a plain version id: with any site's bypass cookie, an old, rolled-back, or unpublished version could be shown. Now `enid_preview_version` is sealed with HMAC-SHA256 under a key derived from the site's secret and project id, names who opened the preview (a session, an operator token, or the host's `authorizePreview`), and expires after 8 hours. Every request that would show a preview checks again: the same session, with `decide()` still allowing `pages.write`, or the token still valid and allowed `graph.read`. Signing out, a revoked session or token, or a narrower role ends the preview at once; otherwise the published version is served and the preview cookie is cleared where the response can set cookies.
- **Audit rows from a sign-in flood are bounded at every door.** Passkey sign-in, recovery codes, email links, and enrollment now bound their refusal rows like the owner secret: per minute and process, the first ten refusals get a row each, a rate-limited attempt gets none, and the rest are one `refusals_not_audited <count> since <time>` row with the exact count. Every success is still audited. The summary row is now written when the minute ends, not only when the next attempt arrives.
- **The starters publish the app's port on 127.0.0.1 only.** `compose.yaml` published `${ENID_PORT:-3000}:3000` on every interface. Docker's published ports go around host firewalls such as ufw, so a client could reach the app around the proxy and write its own `X-Forwarded-For`, which the rate limits read.

### Upgrading

- A preview opened before the upgrade ends; open the preview link again.
- To keep previews across restarts and instances, set `ENID_PREVIEW_SECRET` to a random value of 32 characters or more (`openssl rand -base64 32`). Without it, each process has its own random key. No other secret stands in for it: a previewer can read their own cookie, and a key derived from the owner secret would let them guess that secret offline.
- A preview is now the session's: a request needs the same signed-in session that opened it. A host that calls `createEnidSite` with `authorizePreview` is asked again on every preview request.
- An app made with `create-enid-app` before 0.1.3: in `compose.yaml`, change the app's `ports` entry to `"127.0.0.1:${ENID_PORT:-3000}:3000"` and run `docker compose up -d`. Put the reverse proxy on the same machine; if it runs elsewhere, use a private address only it can reach.

## 0.1.2

The first published release. It is 0.1.1 plus one fix: the site image packs every package in
`packages/`. 0.1.1's image build listed the packages by hand, missed `@enidjs/auth` and
`@enidjs/identity`, and failed before anything was published.

## 0.1.1 (tagged, never published)

It includes the fixes from the production audit and the re-audit.

### Security

- **Owner secret.** Each address may try ten times a minute. That limit is counted first, and wrong secrets and right secrets then have separate allowances across all addresses. So no flood of wrong or refused attempts, from any number of addresses, locks the owner out. This holds for `enid owner token` (`POST /_enid/api/owner/token`) and for Enid Auth's `enid owner invite`.
- **Audit rows from a flood are bounded.** Refused owner-secret attempts are unauthenticated, and `audit_log` is append-only. Every success is still audited, and so are the first ten wrong secrets a minute. A rate-limited attempt gets no row. A minute that refused more writes one `refusals_not_audited <count> since <time>` row, so a flood writes at most 11 refusal rows a minute per process.
- **Rate limits key on the real visitor address.** The address comes from trusted proxy hops (`ENID_TRUSTED_PROXIES`) or from `clientAddress(request)`, never from the first `X-Forwarded-For` entry, which a client can write. Production refuses to start without one of them.
- **Step-up from the site editor reaches the publish check.** The editor's session travels with the person, and publishing re-checks it only when that person is the stored principal.
- **Preview access goes through `decide()`.** A session may preview when it holds `pages.write` under the site's policy (`previewPolicy`, which `createEnidApp` passes). Viewers and narrowed editors may not preview.
- **HSTS.** Custom domains get `max-age=31536000`, without `includeSubDomains`. `enidProxy` sends HSTS in production when the site's resource is https. The new `hsts` option configures it: `false`, `true`, or `{ maxAge, includeSubDomains, preload }`.

### Changed

- **Development mode is explicit.** devAuth and the dev store are the defaults only with `ENID_DEV=1`, which `enid dev` sets. Without it, an app with no storage or sign-in refuses to start and says what to set. `enid init` turns a plain `next dev` script into `enid dev`.
- **Production needs `ENID_RESOURCE`.** The app refuses to start without it. `next build` is exempt.
- **Email sign-in on serverless hosts.** The work behind an email request runs through Next's `after()`, so it is not lost when the response ends.
- **Migrations have timeouts.** Each migration sets `lock_timeout` (5s) and `statement_timeout` (15 minutes). Override them with options or with `ENID_MIGRATE_LOCK_TIMEOUT` and `ENID_MIGRATE_STATEMENT_TIMEOUT`.

### Upgrading

- In development, run `enid dev`, or set `ENID_DEV=1`.
- In production, set `ENID_RESOURCE` and `ENID_TRUSTED_PROXIES`. Use 1 behind a single proxy such as Caddy or nginx. Or pass `clientAddress`. The marketing starter's `.env.example` and its compose file include both.
- If you call `createEnidSite` yourself with an auth that is not a policy provider, pass `previewPolicy`. Without it, sessions cannot preview.

## 0.1.0

Prepared, but never tagged or published.
