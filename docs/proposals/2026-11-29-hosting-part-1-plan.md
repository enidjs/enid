# Hosting, Part 1: implementation plan (the drivers)

> **For agentic workers:** one commit for the part, a fresh review after it, and fixes from the review in their own commit. The owner approves the push. Steps use checkbox syntax.

**Goal:** Part 1 of the hosting design: the open-source drivers in a new package, `packages/hosting` (`@enidjs/hosting`). A server driver runs each site on one Linux server over SSH (Docker, Caddy). A PostgreSQL driver gives each site its own database and login on that server's PostgreSQL. Each driver has a fake, and integration tests run against local Docker, including the cross-site attack. A live smoke test runs only with real credentials.

**Design:** `docs/proposals/2026-11-28-hosting-layer.md`, approved by the owner on November 29, 2026, with C1–C6 and the November 29 amendment (our own Hetzner server first). Section 2 of the launch plan, `2026-11-27-launch-plan.md`. Read them with this plan. Where they disagree, the design wins: stop and ask.

**Tech:** TypeScript strict, Node 24, zod 4, tsx tests. PostgreSQL 16 or later for the database driver. The OpenSSH client (`ssh`) on the control plane. Docker, Caddy 2, and PostgreSQL on the server. **No new npm dependency:** zod and `@enidjs/postgres` are already in the workspace, and SSH is the system's `ssh` binary, run with `node:child_process` and no shell.

## Global constraints

- **AGENTS.md rules 1–14 hold.** In particular:
  - nothing in `core` changes, and `core` gets no dependency (rule 1);
  - parse at every boundary: every driver method parses its input with a strict zod schema, and the driver parses what it reads back from the server (its state files, `docker inspect`) the same way (rule 6);
  - secrets are references: a site's secrets arrive as references and are resolved through a `SecretBroker` (core's interface) only at the moment they are written to the server. They are never logged, returned, put in an error, or passed as a command-line argument: they travel on the SSH channel's standard input (rule 10);
  - only `packages/postgres/src/connect.ts` opens database connections: the database driver uses two admin helpers exported from `@enidjs/postgres` (`withAdmin`, and a new `withAdminSession` for statements that cannot run in a transaction, such as `CREATE DATABASE`). The lint rule is not loosened (M0-5);
  - no `eval`, `new Function`, or shell built from untrusted strings: each remote command is an argument list, and every value in it is checked first (rule 13);
  - rule 14 (the egress guard) covers requests made for the app or for a site's data. The drivers make no HTTP requests. They connect only to the one server their operator configures, over SSH with a pinned host key, and to its PostgreSQL through that connection. No host comes from a request, a site, or the graph. (This is a point for the review.)
- **Security-critical, each with tests in the same commit and "Needs review" in its message:** provisioning (both drivers' create, update, and delete), secrets (resolution, the environment file, logs redaction), the Caddy `ask` endpoint (the generated configuration), and the database grants.
- **Errors are fix instructions. Ids are stable:** a site is addressed by its id, never by position. Every name on the server (Linux user, containers, network, database, logins) is derived from the id by one function.
- **Every suite passes before the commit:** `format:check`, `typecheck`, `lint`, `test`, `test:security`, `test:lint-rules`, `test:repo`, `test:supply-chain`, `test:release`, `test:secrets`, `test:pg` on PostgreSQL, `test:pack`, and the new `test:docker`.

## Decisions within the design

1. **The admin connection never leaves the database driver.** The design's sketch has `createDatabase` return the admin connection to the caller. Here, `createDatabase(spec)` makes a temporary admin login for that one database, runs `provisionDatabase` with it, and drops it before returning. The caller gets the site's database and login names, and no credential. This is stricter: the admin connection exists only while provisioning, and no caller can keep it. Running `createDatabase` again on an existing site provisions again with a fresh temporary admin: that applies a new release's migrations, or rotates the site's password.
2. **The temporary admin** has `LOGIN`, `CREATEROLE`, a random password, and `VALID UNTIL` 30 minutes. It holds `ADMIN` on `enid_app` (no inheritance, no `SET`), and `CONNECT` on its one database only. After provisioning, the platform grants `enid_app` to the site's login itself, because memberships the temporary admin granted disappear with it (checked on PostgreSQL 17). It then reassigns everything the temporary admin owns to the site's owner role (`NOLOGIN`, with no members) and drops it. PostgreSQL 16 or later is required, since before 16 `CREATEROLE` could change any non-superuser role, including other sites' logins. Older servers are refused with a fix instruction.
3. **The grants:** `enid_app` is one role for the whole cluster, so every site's login inherits its table grants in every database. `CONNECT` is therefore the boundary. On each site's database: `CONNECT` and `TEMPORARY` are revoked from `PUBLIC`, and `CONNECT` is granted to that site's login only. On the other sites' databases, `postgres`, and `template1`, `CONNECT` and `TEMPORARY` are revoked from `PUBLIC` and from `enid_app`. On every database but its own, they are revoked from that site's login. Then the driver checks from the catalog that the login can connect to its own database and nothing else, and refuses to finish otherwise, naming the database that is still open. (On a shared test server, databases the driver does not manage can be named as allowed to stay open; production never sets that option.) The cross-site test checks both: site A's login cannot connect to site B's database, and cannot read B's rows even through any database it can reach.
4. **The secrets:** each site has its own Linux user and group, with ids from a range kept for sites (200000 and up, one slot per site, so no site shares an id with another or with a user in the image). Its environment file is `/srv/enid/sites/<id>/env`, mode 0600, owned by root, in a 0700 directory. Docker reads it when the container starts. Each container runs as its site's user, so one site's process cannot read another's environment through `/proc`, even outside its container. The tick container gets only `ENID_TICK_SECRET` and the web container's address.
5. **The containers:** a web container and a tick container per site, on a network of the site's own. They run with every capability dropped, `no-new-privileges`, a read-only root filesystem with small `tmpfs` mounts for `/tmp` and Next's cache, and memory, CPU, and process limits. The web port is published on `127.0.0.1` only, so another container cannot reach it, and Caddy on the host can. PostgreSQL on the host is reached as `db`, which is the starter image's name for it.
6. **Caddy and the `ask` endpoint:** the driver writes the whole Caddyfile from the sites' state, then validates and reloads it, and restores the previous file if the reload fails. Every hostname has a site block with `tls { on_demand }`, so a certificate is requested only when the first visitor arrives (after the owner has pointed DNS), not before. The `ask` endpoint is a Caddy listener on `127.0.0.1:5555`. It answers 200 only when `domain` exactly matches a hostname the control plane approved. Anything else, malformed values included, gets 404. Hostnames are checked strictly before they reach the file: lowercase letters, digits, and hyphens, at least two labels, and no IP address. A custom domain under the platform domain is refused, and a hostname another site holds is refused. No other process runs on the server for this.
7. **Restore:** `restore(id, at)` takes the newest backup at or before `at` from a `BackupSource` (an interface; the nightly dumps and the write-ahead log are the backups part, A5.1). It loads the backup into a new database with the same owner and grants. After loading, it sets that owner and the closed ACL again, since a loader may have recreated the database. Then it swaps it in: it takes `CONNECT` away from the site's login, ends its sessions, renames the old database aside, renames the new one into place, and grants `CONNECT` back. The old copy is kept until the site is deleted. Until the write-ahead log is archived, "at" means the newest dump at or before that time, and the driver reports which one it used.
8. **One control plane per server.** A driver serializes its own operations. Two control planes managing one server is not supported, and the README says so.

## Review focus

1. **Cross-site reach:** can site A's login connect to any database but its own, or read B's rows any other way? Can A's container or A's Linux user read B's environment file or B's process environment? Can A's container reach B's container or the `ask` endpoint?
2. **The admin connection:** does any admin credential outlive `createDatabase`, reach a caller, or keep a grant after it is dropped? Does a failed provisioning leave the temporary admin behind?
3. **The `ask` endpoint and Caddy:** can any hostname, approved or not, change the Caddyfile's structure? Can a site take another's hostname or one under the platform domain? Does a deleted or suspended site keep routes or approvals it should not?
4. **Secrets:** can a secret reach a log, an error, a command line, or a returned value? Can a value with a newline add a variable to the environment file?
5. **Commands:** can any input reach the remote shell unquoted, or name a path outside the site's directory?

---

## Part 1: the drivers (one commit)

### Task 1.1: the package, the interfaces, and the schemas

**Files:** `packages/hosting/{package.json,tsconfig.json,tsconfig.test.json,README.md}`, `src/index.ts`, `src/schemas.ts`, `src/drivers.ts`; `tools/pack-install.test.mjs` and `tools/publish.mjs` (the new package in both lists).

- [ ] `ComputeDriver` and `DatabaseDriver` as in the design, with the two changes above (`createDatabase(spec)`, and `logs`), and a `BackupSource` interface for restore.
- [ ] Strict zod schemas for every input and output: `SiteId`, `Hostname`, `SiteSpec`, `SiteChange`, `SiteHandle`, `SiteStatus`, `DomainStatus`, `DatabaseSpec`, `SiteDatabase`. Unknown keys are refused.
- [ ] `HostingError` with a `code` and a message that says what to change.
- [ ] **Tests:** each schema refuses unknown keys, bad ids, bad hostnames (IP addresses, one label, uppercase, a trailing dot, over-long labels), and environment names that are not allowed.

### Task 1.2: the remote runner (security-critical)

**Files:** `src/remote.ts`. Test: `test/remote.test.ts`.

- [ ] `Remote.run({ argv, stdin })`, and `sshRemote(options)`: `ssh` with the user's configuration ignored (`-F /dev/null`), `BatchMode`, a pinned host key in a temporary known-hosts file, `StrictHostKeyChecking=yes`, the private key from the secret broker in a temporary 0600 file removed after the command, and each argument quoted for the remote shell. Standard input carries secrets. It never goes into an error message.
- [ ] `sshTunnel(options, remotePort)`: a local forward to the server's PostgreSQL, for the database driver.
- [ ] **Tests:** quoting round-trips every byte that is allowed; the `ssh` arguments (no user configuration, the host key pinned); an error carries the exit code and standard error, never standard input; the key file is removed after success and after failure.

### Task 1.3: the server driver (security-critical)

**Files:** `src/server-driver.ts`, `src/caddy.ts`, `src/env.ts`. Tests: `test/caddy.test.ts`, `test/env.test.ts`, `test/server-driver.test.ts`.

- [ ] createSite, updateSite, suspendSite, resumeSite, deleteSite, addDomain, domainStatus, status, and logs, each idempotent, each step checked, each name from the site id.
- [ ] The environment file from settings and resolved secrets. A value with a newline, a carriage return, or a NUL is refused, naming the variable and never the value.
- [ ] The Caddyfile from the sites' state: the `ask` listener, a block for each live site, a "paused" answer for a suspended one, and nothing for a deleted one.
- [ ] Logs with every one of the site's secret values replaced by `[secret]`.
- [ ] **Tests (with a recording remote):** the `docker run` flags (user, capabilities, read-only, limits, loopback port); the secret never in an argument; delete removes routing first, then containers, network, secrets, and the user; a second site cannot take a hostname; a custom domain under the platform domain is refused; Caddyfile injection attempts are refused before the file is written; a failed reload restores the previous file.

### Task 1.4: the PostgreSQL driver (security-critical)

**Files:** `src/postgres-driver.ts`; `packages/postgres/src/connect.ts` and `src/index.ts` (export `withAdmin`, add `withAdminSession`). Tests: `test/postgres.pg.test.ts` (in `test:pg`).

- [ ] createDatabase (provisioning with the temporary admin, then the grants, then dropping the admin), deleteDatabase (ends sessions, drops the database, its kept copies, the login, and the owner role), restore.
- [ ] Refuses PostgreSQL before 16, and a platform login that is not a superuser, with fix instructions.
- [ ] **Tests on PostgreSQL:**
  - two sites: each login connects to its own database and reads its own rows;
  - site A's login cannot connect to B's database, `postgres`, or `template1`;
  - `enid_app` has no `CONNECT` anywhere;
  - no temporary admin remains, and its password no longer works;
  - provisioning again rotates the password, and the old one fails;
  - a failed provisioning drops the temporary admin;
  - restore brings back the rows of the backup, the grants hold after it, and B is untouched;
  - delete removes everything, and B still works;
  - PostgreSQL 14 is refused (in CI's PostgreSQL 14 job).

### Task 1.5: fakes, the shared contract, and the integration tests (security-critical)

**Files:** `src/fakes.ts`, `test/contract.ts`, `test/fakes.test.ts`, `test/docker.test.ts` and `test/docker/` (a test server image: Docker in Docker, `sshd`, Caddy, with PostgreSQL run on the server), `test/smoke.test.ts`; the `test:docker` script and a CI job.

- [ ] Fakes that keep the same rules as the real drivers (hostnames, suspension, idempotency), sharing the schemas and error codes.
- [ ] One contract suite, run against the fakes in `test` and against the real drivers in `test:docker`.
- [ ] **The cross-site attack, against real containers and a real PostgreSQL on the test server:**
  - from inside A's container, with A's own credentials, B's database refuses the connection and B's rows cannot be read;
  - inside A's container, B's secret values appear nowhere (environment, files, processes);
  - on the server, as A's Linux user, B's environment file and B's process environment cannot be read;
  - A's container cannot reach B's web port or the `ask` endpoint.
- [ ] **The `ask` endpoint, end to end:** an approved hostname gets a certificate from Caddy's internal CA and reaches its site; an unapproved one fails the TLS handshake; a deleted site's hostname is no longer approved.
- [ ] **The live smoke test** runs only when `ENID_HOSTING_SMOKE_*` is set: it creates a throwaway site and its database on the real server, checks status and the cross-site refusal, and deletes them.

## Not in this part

- The control plane, the provisioner, the audit of its actions, and the site image (Part 2, in `enid-cloud`). The hosted image will need its entrypoint to accept a full `ENID_DATABASE_URL` without `ENID_DB_PASSWORD`. That is noted for Part 2.
- Domain ownership verification and billing (Part 3). The backups themselves, and the timed restore drill (Part 4, A5.1).
- Installing Docker, Caddy, and PostgreSQL on the server: the README lists what the server needs, for the operations work.
