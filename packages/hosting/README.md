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
- **Caddy:** the driver writes the whole Caddyfile from the sites' state, validates it, reloads
  it, and puts the old one back if the reload fails. Certificates are on demand. The `ask`
  endpoint, on `127.0.0.1:5555`, approves exactly the hostnames sites hold. Hostnames under the
  platform domain cannot be added as custom domains, and no hostname can be held by two sites.
- **SSH:** the system's `ssh`, with the user's configuration and any agent ignored, the server's
  host key pinned, and the private key in a temporary 0600 file only while a command runs.

## What the server needs

The operations work sets this up (this package does not install anything):

- Linux with Docker, Caddy 2 run from `/etc/caddy/Caddyfile` with its admin API on
  `localhost:2019`, `curl`, `getent`, and `useradd`.
- PostgreSQL 16 or later. It listens on `127.0.0.1` for the tunnel, and on the Docker bridge
  gateway for the sites, which reach it as `db`. `pg_hba.conf` uses `scram-sha-256` and admits
  only the Docker networks. The firewall closes 5432 to the internet.
- `sshd` with key-only root login (or a login with `sudo -n`), and `AllowTcpForwarding local`
  with `PermitOpen 127.0.0.1:5432`, so the database driver's tunnel can open and nothing else can.
- One control plane per server: a driver serializes its own operations, but two control planes
  managing one server are not coordinated.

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
