# @enidjs/hosting

The hosting drivers: how a control plane runs Enid sites on machines it rents, through two
interfaces, so a provider can change without the platform changing. Part 1 of the hosting design
(`docs/proposals/2026-11-28-hosting-layer.md`), built to `docs/proposals/2026-11-29-hosting-part-1-plan.md`.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

## The drivers

- **`serverDriver`** (`ComputeDriver`): one Linux server, over SSH. Each site runs as a web
  container and a tick container from the one Enid image, as its own Linux user, with its own
  network, secrets, and limits, behind Caddy with on-demand certificates.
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
  secrets: { ENID_DATABASE_URL: "site/riverside/database-url", ENID_OWNER_SECRET: "site/riverside/owner", ENID_TICK_SECRET: "site/riverside/tick" },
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
  a simulated server, the fakes, and the shared contract.
- `pnpm test:pg` (with `DATABASE_URL`, a superuser): the database driver on a real PostgreSQL, with
  the cross-site attack between two sites, password rotation, a failed provisioning, restore, and
  delete.
- `pnpm test:docker`: both drivers against a real server in Docker (`test/docker/server`): the
  cross-site attack by database, file, process, and network; the `ask` endpoint end to end with
  Caddy's own CA; and the contract.
- `pnpm test:smoke`: the real server, only when `ENID_HOSTING_SMOKE_*` is set (see
  `test/smoke.test.ts`).
