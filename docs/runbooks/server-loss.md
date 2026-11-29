# Losing the server

Use this when the server is gone or cannot be trusted: Hetzner reports it lost, its disk failed, it will not boot, or someone other than us had a shell on it. Everything comes back from object storage: the physical backups and the archived write-ahead log hold every site's database, to within about a minute of the loss. Targets (A5.1): at most one hour of data lost, and the sites back within four hours. The drill rebuilt a server's databases from object storage in under a minute ([drills/2026-11-29-restore.md](drills/2026-11-29-restore.md)); a new server and its sites add the time to provision them.

If the server was **compromised** rather than lost, do not reuse anything from it: rebuild on a new server, and rotate every site's secrets and the backup keys afterwards ([secret-rotation.md](secret-rotation.md)). The backups are encrypted before they leave the server, but whoever had the server had their keys.

## 1. A new server

Order a server of the same type in Hetzner's console, in the same location as the object storage. Install what the server needs (`packages/hosting`'s README lists it: Docker, Caddy, and the hosting layer's user and directories). If the old server still answers at all, stop its PostgreSQL first (`docker stop enid-postgres`), so two servers never write to the same backups.

## 2. The backup settings

Put `/etc/enid/backup.env` back from the password manager (root, mode 0600), unchanged: it points at the old server's folder in the bucket, which is what is restored. Build the database image from this repository:

```bash
docker build -t enid-postgres-backup:17 ops/backup
```

## 3. Restore every database, and check one

```bash
sudo ENID_BACKUP_ENV_FILE=/etc/enid/backup.env ENID_AUDIT_VERIFY=image:<the sites' image> \
  ops/backup/restore-drill --db <any site's database> --latest --whole \
  --keep --name enid-restore --volume enid-postgres-data --lost-at "<when the server was lost>"
```

This restores the whole cluster from the newest backup, and replays every archived WAL segment to the end, into the volume `enid-postgres-data`. Every site's database comes back, and so do their logins with their passwords: the check signs in as the named site's login with a throwaway password, then puts the login's stored password back. It checks the database you named, and reports how much was lost before the loss. Run `restore-drill` again with `--db` for each other site if you want each one checked before it serves.

## 4. Start the server's PostgreSQL on it, archiving to a new folder

Give the new server its own folder in the bucket, so the old server's backups stay as they were. Edit `/etc/enid/backup.env` and set `PGBACKREST_REPO1_PATH` to a new folder, e.g. `/enid/hel1-2`. Then:

```bash
docker rm -f enid-restore
gateway=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
docker run -d --name enid-postgres --restart unless-stopped --env-file /etc/enid/backup.env \
  -p 127.0.0.1:5432:5432 -p "$gateway:5432:5432" \
  -v enid-postgres-data:/var/lib/postgresql/data enid-postgres-backup:17
docker exec -u postgres enid-postgres enid-backup init
docker exec -u postgres enid-postgres enid-backup physical full
```

The two ports are what `packages/hosting`'s README asks of the server's PostgreSQL: `127.0.0.1` for the control plane's tunnel, and the Docker bridge gateway for the sites, which reach it as `db` (`--add-host db:host-gateway`). The firewall keeps 5432 closed to the internet. The restored `pg_hba.conf` is the old server's. Then install the timers again:

```bash
sudo cp ops/backup/systemd/* /etc/systemd/system/ && sudo systemctl daemon-reload
sudo systemctl enable --now enid-backup-nightly.timer enid-backup-check.timer
```

Keep the old folder until its backups expire (four weeks).

## 5. The sites

Each site's record and env file lived on the lost server (`/srv/enid/sites/<id>/`). Recreate each site from the control plane's record and its secrets in the secret broker, with the hosting driver's `createSite`. Its database and login already exist, with their passwords, so the site connects as before. **There is no operator command for this yet:** it comes with the control plane (hosting Part 2), and until then it is a call to the driver from the operator's machine. This step, and ordering the server, are not in the drill's measured time. Time them in the first drill on real servers, against the four-hour target.

Point DNS at the new server: the platform domain's records. Owners' custom domains follow if they point at their platform hostname. Check every site:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://<site's hostname>/_enid/health
```

## 6. Tell the owners

Tell every owner how long their site was down, and the moment their data was restored to. Writes in the last minute or so before the loss may be gone (the report's recovery point says how much). If the server was compromised, follow [compromised-site.md](compromised-site.md#8-notify-the-owner) for each site.
