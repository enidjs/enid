# @enidjs/hosting

The hosting drivers: how a control plane runs Enid sites on machines it rents, through two
interfaces, so a provider can change without the platform changing. Part 1 of the hosting design
(`docs/proposals/2026-11-28-hosting-layer.md`), built to `docs/proposals/2026-11-29-hosting-part-1-plan.md`.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

## The drivers

- **`serverDriver`** (`ComputeDriver`): one Linux server, over SSH. Each site runs as a web
  container and a tick container from the one Enid image, as its own Linux user, with its own
  network, secrets, and limits, behind Caddy with on-demand certificates.
- **`flyDriver`** (`ComputeDriver`): apps with their owner's own code, each in virtual machines of
  its own on Fly.io. See [Apps on Fly.io](#apps-on-flyio).
- **`flyBuilder`**: turns such an app's source into an image, in a throwaway machine.
- **`postgresDriver`** (`DatabaseDriver`): the server's PostgreSQL. Each site has its own database
  and login. Every other database is closed to that login, and `provisionDatabase` runs with a
  temporary admin that is dropped before `createDatabase` returns.
- **`serverChecks`**: the server's backup units (from systemd) and the timed restore drill
  (`ops/backup/restore-drill`), for the control plane's alerts.
- **`fakeComputeDriver`, `fakeDatabaseDriver`** (`@enidjs/hosting/fakes`): the same rules, in
  memory, for the control plane's tests.

```ts
import { postgresDriver, serverDriver, sshRemote, sshTunnel } from "@enidjs/hosting";

const ssh = { host: "203.0.113.10", hostKey: "ssh-ed25519 AAAA...", keyRef: "ops/ssh-key", secrets };
const server = serverDriver({ remote: sshRemote(ssh), secrets, platformDomain: "sites.example.com", publicAddresses: ["203.0.113.10"] });
const tunnel = await sshTunnel(ssh, 5432);
const db = postgresDriver({ admin: `postgres://postgres:${pw}@127.0.0.1:${tunnel.port}/postgres`, secrets });

const database = await db.createDatabase({ id: "riverside", orgId, projectId, passwordRef: "site/riverside/db" });
await server.createSite({
  id: "riverside",
  image: "registry.example.com/enid/site@sha256:...",
  settings: { ENID_ORG_ID: orgId, ENID_PROJECT_ID: projectId, ENID_RESOURCE: "https://riverside.sites.example.com" },
  secrets: {
    ENID_DATABASE_URL: "site/riverside/database-url",
    ENID_OWNER_SECRET: "site/riverside/owner",
    ENID_TICK_SECRET: "site/riverside/tick",
  },
});
await server.addDomain("riverside", "www.riverside-plumbing.example");
```

Secrets are always references, resolved through the `SecretBroker` you give the driver, at the
moment they are written to the server. They travel on the SSH channel's standard input, never as
an argument, and are never logged or returned (`logs` redacts them).

## Security rules the drivers keep

- **Databases:** `enid_app` is one role for the whole cluster, so `CONNECT` is what keeps sites
  apart. Each site database admits only its own login. `postgres`, `template1`, and every other
  site's database refuse it. `createDatabase` checks this from the catalog before it returns. The
  temporary admin has `CREATEROLE`, which reaches only the roles it holds `ADMIN` on, so PostgreSQL
  16 or later is required. Each login has a connection limit.
- **Containers:** each runs as its site's user (uid 200000 and up), with every capability dropped,
  `no-new-privileges`, a read-only root filesystem, and memory, CPU, and process limits. Each has
  its own network, and its port is published on `127.0.0.1` only. Environment files are 0600
  root, in 0700 directories. The tick container holds only `ENID_TICK_SECRET`.
- **The platform's freeze:** `stopAgents` stops a site's tick container and keeps it stopped
  through restarts, updates, and resumes, until `startAgents`. `freezeDatabase` makes the site's
  database read-only from outside the site. `enid_app`'s write rights in that one database
  (tables, columns, sequences, `CREATE` on schemas) are recorded in the platform's own tables, in
  the maintenance database, and then revoked. Large-object and WAL-message functions are closed
  to `PUBLIC` in every site database. The login keeps its usual membership, so the app still
  connects and reads, and PostgreSQL refuses every write. `databaseLock` checks every kind of write
  in the catalog. Provisioning again, and restoring, keep a frozen site frozen.
- **Caddy:** the driver writes the whole Caddyfile from the sites' state, validates it, reloads
  it, and puts the old one back if the reload fails. Certificates are on demand. The `ask`
  endpoint, on `127.0.0.1:5555`, approves exactly the hostnames sites hold. Hostnames under the
  platform domain cannot be added as custom domains, and no hostname can be held by two sites.
  A site's own hostname (`<id>.<platform domain>`) answers with
  `Strict-Transport-Security: max-age=31536000; includeSubDomains`, replacing any the site sends,
  because sites may share a registrable domain with the host's dashboard. A custom domain answers
  with `Strict-Transport-Security: max-age=31536000`, for that name alone: `includeSubDomains`
  there would bind the owner's other names, which this host does not serve.
- **Usage (`caddy.perHostMetrics`, off by default):** Caddy's metrics count requests and response
  bytes per site hostname, for the control plane to read from `localhost:2019/metrics`, which
  only the server reaches. A Host header that no site block names is counted as `_other`. That
  bound is Caddy 2.11's: before it, every Host header a client sent became its own series, so
  the driver asks Caddy's version before each write and, on an older Caddy (or one that does not
  answer), writes the file without per-host metrics. It asks the `caddy` command, not the running
  server: after upgrading Caddy, restart it (`systemctl restart caddy`) before turning this on.
  On Debian 13, Caddy 2.11 is in `trixie-backports` (`apt-get install -t trixie-backports caddy`);
  the stable package is 2.6. Metrics show up at the next change to a site, which rewrites the file.
  `observe_catchall_hosts` is never written. A forced reload (every Caddyfile change) sets the counters back to zero, so a
  reader treats a smaller value as a restart.
- **SSH:** the system's `ssh`, with the user's configuration and any agent ignored, the server's
  host key pinned, and the private key in a temporary 0600 file only while a command runs.

## Apps on Fly.io

**Run only your own apps on it until the code has had an outside security review.** On the real Fly.io,
in December 2026, `test/fly-live.test.ts` and `test/fly-live-db.test.ts` showed: a hostile build and a
hostile site held in, a real app with a database of its own that no other site can open, a visitor's
sign-up, the schedule, the logs, and a site paused, started again with its limits, and deleted.

```ts
import { flyBuilder, flyDriver } from "@enidjs/hosting";

const fly = { secrets, tokenRef: "ops/fly-token", org: "example-sites", appPrefix: "example" };
const builder = flyBuilder({
  ...fly,
  baseImage: "library/node@sha256:...",
  runtime,
  cache: "/var/cache/enid-build",
  enidVersions: ["0.4.1"],
});
const built = await builder.build({ site: "riverside", source: "/tmp/riverside.tar.gz" });
if (!built.ok) throw new Error(built.message); // The owner's to fix: show it with built.log.

const sites = flyDriver({ ...fly, store, platformDomain: "sites.example.com", egressPorts: [5432] });
await sites.createSite({ id: "riverside", image: built.image, settings, secrets: { ENID_DATABASE_URL: "site/riverside/database-url" } });
```

The code in these sites is treated as hostile, so every rule is kept from outside the machine:

- **Each site** has a Fly app, a private network, and machines of its own. A network policy is in
  place, and read back, before any machine starts. It opens the web (80 and 443) and `egressPorts`,
  and nothing else; mail ports are refused. Send mail through a provider's HTTPS API.
- **Secrets** are Fly app secrets, never in a machine's configuration. The tick has a machine of
  its own, which is given only `ENID_TICK_SECRET`.
- **The database** can be a Fly app of its own in the same organization, with no public address. Name it
  in `databaseApp`, and list its port in `egressPorts`: each site then gets a private address for it in
  its own network, and reaches it as `<databaseApp>.flycast`. The address goes when the site is deleted.
  Every site can reach the database server this way, so a login for one site must open that site's
  database only, as `postgresDriver` makes them. The name must not start with `<appPrefix>-`.
- **Fly's own API** answers inside every machine, on `_api.internal:4280`, which no network policy closes.
  A site holds no token for it, and the machine's own socket (`/.fly/api`) is for root only, which a site
  is not. Root there could get an identity token (OIDC) for the site's app: trust none from this organization.
- **What the driver knows** is in the `store` you give it (a table in the control plane's database),
  never on Fly. Every step can be run again after a failure.
- **A build** runs in a machine used once and deleted whatever happens. It holds no secret, and can
  reach only the web. The source is checked first: npm's `package-lock.json`, every package from
  npm with a checksum, one `@enidjs` release you allow, no `.env` file, no links. The control plane
  makes the image from the files the build hands back, on your pinned base image, with the
  platform's own entrypoint and tick last, so an app cannot replace them. It computes the digest
  itself. Run `builder.sweep()` on a schedule: it deletes builds left by a control plane that stopped.
- **The log** of a build and of a site is text from the owner's code. Show it escaped, and give it
  to a model only as data.

### Behind your own front door

With `frontDoor`, an app has no public address at all: visitors reach it only through your server's
Caddy, over the organization's private network, so its address, certificate, headers, and error
pages are yours.

```ts
const server = serverDriver({ remote, secrets, platformDomain: "sites.example.com", appsDomain: "example-apps.net" });
const apps = flyDriver({ ...fly, store, platformDomain: "example-apps.net", egressPorts: [5432], frontDoor: server.frontDoor });
```

- **`appsDomain` is a registered domain of its own**, not a name under the platform's: an app runs its
  owner's code, and a browser lets neighbours on one domain share cookies. `serverDriver` refuses one
  that ends like `platformDomain`.
- **A new version never replaces one that works.** `updateSite` with a new image or setting starts the
  new version beside the live one, on a private port of its own, and asks it for a page through the
  server. Once it has answered twice, the front door sends visitors to it and the old one stops. If it
  crashes or does not answer in time, it is stopped instead, the live one was never touched, and the
  driver throws `unhealthy`, whose `lines` are what the new version printed (untrusted text, secrets
  removed). A version that was live can be put back the same way.
- **What a visitor sees** when an app is not live yet, paused, or not answering is one plain sentence from
  Caddy. The provider's headers (`Fly-*`, `Via`, `Server`) are taken off every answer.
- **An app's own code can still tell where it runs**, from its environment and its network. This hides the
  provider from visitors and owners, not from the app.
- `unhealthy` and `invalid_input` errors are written for the owner. Other errors are for the operator and may
  name the provider, as may an `invalid_input` about the driver's own options.

Give the driver a Fly organization that holds only sites, and an organization token
(`fly tokens create org`) with an expiry, kept in your secret broker. Leave its cross-network and
cross-organization replays off (`fly orgs cross-network-replays status`): they would let one site hand
requests to another. Do not delete a site while it is being built: storing the image makes its app
again. Fly may delete an image that no machine uses, so build again if an old one is gone. Differences from a server: a
suspended site answers with Fly's own error page (behind your own front door, with yours), `logs` has at most the last 100 lines of a day,
`SiteHandle` has no `uid` or `port`, and `resources.pids` has no meaning.

## What the server needs

The operations work sets this up (this package does not install anything):

- Linux with Docker, Caddy 2 (2.11 or later for `perHostMetrics`) run from `/etc/caddy/Caddyfile`
  with its admin API on `localhost:2019`, `curl`, `getent`, and `useradd`.
- PostgreSQL 16 or later. It listens on `127.0.0.1` for the tunnel, and on the Docker bridge
  gateway for the sites, which reach it as `db`. `max_connections` must cover every site's
  connection limit (20 each by default) plus the platform's. `pg_hba.conf`, as
  `test/docker/server/harden.sh` writes it and `pnpm test:docker` checks it:

  ```
  host all postgres,"/^enid_s_[a-z0-9_]+__(admin|restore)$" 127.0.0.1/32 scram-sha-256
  host all +enid_app 172.16.0.0/12 scram-sha-256
  host all all 0.0.0.0/0 reject
  ```

  The superuser and the drivers' short-lived logins connect from loopback (the tunnel) only. Sites'
  logins connect from the Docker networks only. Nothing else is admitted.

- A firewall: from the Docker bridges (`docker0`, `br-+`), only replies and new connections to
  5432 reach the host (also in `harden.sh`). So a site cannot reach `sshd`, Caddy's admin API, or
  anything else on the host. Also drop traffic from the bridges to `169.254.0.0/16` (the cloud's
  metadata service) and to the provider's private networks, in the `DOCKER-USER` chain. Port 5432
  is closed to the internet.
- Docker's `default-address-pools` set to small subnets (for example `/26` from `10.200.0.0/16`) in
  `daemon.json`. Each site has its own network, and the default pools run out after about 31.
- `sshd` with key-only root login (or a login with `sudo -n`), and `AllowTcpForwarding local`
  with `PermitOpen 127.0.0.1:5432`, so the database driver's tunnel can open and nothing else can.
- **Only for apps behind the front door:** a WireGuard interface joined to the Fly organization's private
  network (`fly wireguard create`), up at boot (`wg-quick`), with `AllowedIPs` only that network's
  `fdaa:...::/48` and no `DNS` line, so the server's own names do not change. Its key file is 0600. In the
  firewall, drop every new connection that comes in on it: the server calls apps, and no app calls the
  server. Sites' containers must not reach it either: drop it in `DOCKER-USER`.
- `flock` and `timeout` (util-linux and coreutils). Every command the server driver runs holds
  `/run/enid-hosting.lock`, and is stopped on the server after 540 seconds. Two drivers on one
  server take turns, but one control plane per server is still the supported setup.

**Custom domains:** the drivers check names (a hostname is held by one site only, and never under
the platform domain or a `reservedDomains` entry), not ownership. Caddy requests a certificate for
an approved hostname on its first TLS handshake. So the control plane must verify that the owner
controls a domain before it calls `addDomain`, and limit how many it adds (hosting Part 3). Until
then, domains are added by an operator, by hand.

## Tests

- `pnpm test`: schemas, the environment file, the Caddyfile, the SSH runner, the server driver on
  a simulated server, the Fly driver and builder on a simulated Fly, the fakes, and the shared contract.
- `pnpm test:pg` (with `DATABASE_URL`, a superuser): the database driver on a real PostgreSQL, with
  the cross-site attack between two sites, password rotation, a failed provisioning, restore, and
  delete.
- `pnpm test:docker`: both drivers against a real server in Docker (`test/docker/server`): the
  cross-site attack by database, file, process, and network; the `ask` endpoint end to end with
  Caddy's own CA; and the contract.
- `pnpm test:fly-build <app.tar.gz>`: a real build in Docker, of an app and of the same app turned
  hostile, and both run as sites: the app's own component, a visitor's sign-up, and the tick.
- `pnpm test:smoke`: the real server, only when `ENID_HOSTING_SMOKE_*` is set (see
  `test/smoke.test.ts`), and the real Fly.io, only when `ENID_FLY_LIVE_*` is set (see
  `test/fly-live.test.ts`).
