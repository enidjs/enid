# Backups for the hosted beta

The server's PostgreSQL (one database and one login per site) is backed up two ways, both to S3-compatible object storage (Hetzner Object Storage or Backblaze B2), both encrypted before anything leaves the server (BUILD_PLAN M5-2):

| | What | How often | Kept | Restores to |
|---|---|---|---|---|
| **Physical** (pgBackRest) | The whole cluster, plus every write-ahead-log segment as it fills | WAL continuously (a segment at least every ten minutes while anything is written); a full backup on Sundays, a differential the other nights | Four full backups (about four weeks), and the WAL between them | Any moment in those four weeks, for one database or all of them |
| **Logical** (`pg_dump`) | Each site database, and the roles without passwords | Nightly | 35 days | The moment of the dump |

The physical backups are what meets A5.1 (at most one hour of data lost, and back within four hours). The dumps are a second, independent copy: a different tool, a different key, and a format any PostgreSQL can read. A broken physical repository, or a lost passphrase, does not lose them.

Measured on November 29, 2026 ([docs/runbooks/drills/2026-11-29-restore.md](../../docs/runbooks/drills/2026-11-29-restore.md)): a lost server lost under a minute of writes, and one site's database came back to a chosen moment, checked, in seconds. Those are small databases on a laptop. On the server, add the time to download the backup, at about 100 MB/s from object storage in the same location.

## Files

| File | What it is |
|---|---|
| `Dockerfile` | The server's PostgreSQL image: `postgres:17.11-trixie` (pinned by digest), pgBackRest, age, rclone, and jq, each pinned. Archiving is on from the first start |
| `pgbackrest.conf` | pgBackRest's settings: repository, encryption, retention. No secrets |
| `backup.env.example` | Every setting and secret the backups need, with how to make each. The filled-in copy is `/etc/enid/backup.env` on the server (root, 0600) |
| `enid-backup` | Runs in the database container: `init`, `nightly`, `physical full\|diff`, `dumps`, `expire-dumps`, `check`, `info`, `list-dumps`, `get-dump` |
| `run-postgres` | Starts the server's PostgreSQL container as the sites and the control plane expect it: the host network, listening on 127.0.0.1 and docker0, `pg_hba.conf`, `max_connections`. `--replace` restarts it on a new image |
| `pg_hba.conf` | Who may connect from where. It goes to `/etc/enid/pg_hba.conf`; it is not in the backups |
| `systemd/` | The nightly backup (02:30 UTC) and the hourly check, as systemd timers on the server |
| `restore-drill` | Restores one database (or all of them) from object storage into a fresh PostgreSQL, checks it, and reports the recovery point and time. The drill, and the first half of every real restore |
| `swap-in` | Puts a restored database in place of the live one ([database-restore.md](../../docs/runbooks/database-restore.md)) |
| `skipped-pages` | Reads a restored server's log and fails if the replay skipped a page that is not another site's. `restore-drill` runs it |
| `drill/run-local` | The whole drill on a laptop with Docker: object storage (SeaweedFS over TLS), a server with two sites, writers, the nightly backup, a damaged site restored to a moment and swapped in, a lost server, and a dump |

## Why pgBackRest

pgBackRest and WAL-G both archive WAL to S3 and restore to a point in time. pgBackRest was chosen because:

- **It restores one database out of a cluster** (`--db-include`): a site's database is restored without restoring every other site's. WAL-G's partial restore is newer and documented as experimental.
- **It encrypts on the server** (`repo1-cipher-type=aes-256-cbc`) every file it writes, backups and WAL alike, with one passphrase. WAL-G encrypts too, through libsodium or OpenPGP keys, but needs more setup to do it.
- **It checks itself.** `pgbackrest check` forces a WAL switch and waits until the segment is in object storage, so the hourly check proves archiving works end to end, not only that a process is running. Every file in a backup is checksummed, and a restore verifies them.
- **It is packaged by the PostgreSQL project** (apt.postgresql.org, already configured in the official image), and it has been in wide production use since 2014, with a long record of releases and documentation.

It costs one more process to learn, and it must run where PostgreSQL's data directory is: inside the database container, which is why it is part of this image.

**Version:** pgBackRest 2.60.1 (`2.60.1-1.pgdg13+1`), on PostgreSQL 17.11. To upgrade, change the pins in `Dockerfile`, rebuild, run `drill/run-local`, and only then build the new image on the server. A pgBackRest upgrade reads repositories that older versions wrote.

## Setting it up on the server

1. **The bucket.** Make one bucket for the backups, in the same location as the server (Hetzner: Object Storage in the server's location; B2: a private bucket). Turn on versioning, with a lifecycle rule that deletes old versions after 30 days: then a backup deleted by mistake, or by someone with the server's key, is still there for a month. Make an access key limited to that bucket.
2. **The secrets.** Make the repository passphrase (`openssl rand -base64 48`) and two age key pairs (`age-keygen -pq=false`): the owner's, and one kept apart, e.g. on paper in a safe. Put every one in the password manager. **Only the age public keys go on the server**, so the server can write dumps but cannot read them. They must be classic keys: `age1` and 58 more characters. Since age 1.4, a plain `age-keygen` makes a post-quantum key (`age1pq1…`), which `enid-backup` refuses.
3. **The settings.** Fill in `/etc/enid/backup.env` from `backup.env.example`.
4. **The database.** Build the image (`docker build -t enid-postgres-backup:17 ops/backup`), copy `pg_hba.conf` to `/etc/enid/pg_hba.conf`, and start the server's PostgreSQL with `ops/backup/run-postgres`. If PostgreSQL is installed on the server itself rather than in a container, install the same pinned packages, copy `pgbackrest.conf` to `/etc/pgbackrest/` and `enid-backup` to `/usr/local/bin/`, and set `archive_mode`, `archive_command`, and `archive_timeout` as `Dockerfile`'s `CMD` does.
5. **Start it.** Run `docker exec -u postgres enid-postgres enid-backup init`, then `... enid-backup nightly` once by hand.
6. **The timers.** Run `cp ops/backup/systemd/* /etc/systemd/system/`, then `systemctl daemon-reload`, then `systemctl enable --now enid-backup-nightly.timer enid-backup-check.timer`.
7. **The alert.** A failed nightly or hourly check only leaves its unit failed (`systemctl --failed`). Something must watch these two units and page the operator: a hosting control plane can read them with `packages/hosting`'s server checks (`serverChecks().units`). Without that, a broken archive can go unnoticed, and the one-hour recovery point is at risk.
8. **The drill.** Run `restore-drill` against the real backups within a day (`--db <a site's database> --at "<an hour ago>"`, with `ENID_AUDIT_VERIFY=image:<the sites' image>`), and record the numbers next to the local ones.

## When archiving fails

The hourly check fails, and PostgreSQL logs `archive command failed`. Find the reason with `docker exec -u postgres enid-postgres pgbackrest --stanza=enid check`. It is usually the key (expired or revoked), the bucket (deleted, or out of quota), or the network.

Until archiving works again, WAL waits in `pg_wal` on the server's disk. Watch it with `du -sh` on the data directory's `pg_wal`. Past 4 GiB (`archive-push-queue-max`), pgBackRest lets PostgreSQL drop WAL rather than fill the disk and stop every site. Point-in-time restore then has a gap until the next backup: the hourly check fails and names the moment, until a backup finishes after it. Once archiving works again, run `enid-backup physical diff` at once to close it.

**A daily request cap.** Object storage that caps requests per day (a Backblaze B2 account's caps start at the free allowance, 2,500 class B and 2,500 class C requests a day for the whole account) refuses everything once the cap is spent, with `AccessDenied` and "Transaction cap exceeded" in `pgbackrest info`, until midnight UTC. Archiving every ten minutes uses a few hundred requests a day per server; a cap at the free allowance still leaves little room when several servers share the account. Raise the caps (B2: Caps & Alerts) to a few dollars a day, which costs cents.

## What a restore needs

- The image, `backup.env` (with the passphrase), and this directory. For a dump, also one age private key.
- A restore never writes into the live repository: `restore-drill` starts the restored server with `archive_mode=off`.
- The restored server starts with the image's defaults and `hot_standby=off`, so it replays WAL from a server that ran with higher settings (a sites server's `max_connections=150`). With hot standby on, PostgreSQL refuses ("recovery aborted because of insufficient parameter settings").
- Restoring one site leaves every other site's files blank (`--db-include`). The archived WAL still changes those files, and PostgreSQL stops at the first change to a blank page ("WAL contains references to invalid pages"). So `restore-drill` turns `ignore_invalid_pages` on, for a restore of one site only, and then reads the log: a skipped page that is not another site's fails the restore. With `--whole` nothing is blank, and the setting stays off.
- `restore-drill` checks the audit chain as the site's own login, in the restored server, with a throwaway password it sets for the check. Then it puts the login's stored password (its SCRAM verifier) back, so a restored server that goes live keeps every login as it was. The site's real password is never needed. On the server, give it the site image with `ENID_AUDIT_VERIFY=image:<image>`, because the image ships `@enidjs/postgres`'s `audit verify`.
- Its recovery time covers the database only: fetched, replayed, and checked. Swapping it in, starting the site, and, after a lost server, provisioning a new server and its sites come on top. [server-loss.md](../../docs/runbooks/server-loss.md) says which steps are not measured yet.
