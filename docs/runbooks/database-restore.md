# Restoring a site's database

Use this when one site's data was lost or damaged: deleted by mistake, overwritten by a bad import, or altered by an intruder. For a whole server, use [server-loss.md](server-loss.md). A bad publish needs a rollback ([bad-publish.md](bad-publish.md)), not a restore: versions are immutable, and a restore throws away everything written since the chosen moment, leads included.

Backups ([ops/backup/README.md](../../ops/backup/README.md)): any moment in the last four weeks can be restored from the physical backups and the archived write-ahead log, losing at most about a minute. Each site also has a nightly encrypted dump, kept 35 days. Targets (A5.1): at most one hour of data lost, and the site back within four hours. The drill measured the steps below at under a minute for a small site ([drills/2026-11-29-restore.md](drills/2026-11-29-restore.md)).

## 1. Choose the moment

Find when the damage started: from the owner, from the site's audit log, or from the database's own log. Choose a moment just before it, in UTC, e.g. `2026-11-29 14:05:00+00`. Write it in the incident note, and tell the owner what will be lost: everything written to the site after that moment.

## 2. Stop the site's writes

So that nothing is written to the damaged database while you restore it:

```bash
docker stop enid-<id>-web enid-<id>-tick
```

The site is down from now until step 5. It has to be: `swap-in` refuses while the site's login has a session on the database, and a freeze would not be enough anyway, since a frozen site still takes form submissions, which the swap would then throw away.

## 3. Restore into a scratch server, and check it

```bash
sudo ENID_BACKUP_ENV_FILE=/etc/enid/backup.env ENID_AUDIT_VERIFY=image:<the site's image> \
  ops/backup/restore-drill --db <site database> --at "<the moment>" --keep --name enid-restore-<id>
```

This restores the database, as it was at that moment, into a fresh PostgreSQL in the container `enid-restore-<id>`. Nothing on the live server changes. It replays the archived write-ahead log up to the moment, and it never archives into the live repository. It then checks the audit chain as the site's own login, and prints the newest audit entry it restored. Read the report: the newest entry should be from just before your moment, and the audit chain should be `intact`.

If the archive cannot reach the moment (the moment is older than four weeks, or WAL is missing), use the newest good dump instead, with the age private key brought to the server for this only:

```bash
sudo ENID_BACKUP_ENV_FILE=/etc/enid/backup.env ENID_BACKUP_AGE_IDENTITY=/root/restore/age.key ENID_AUDIT_VERIFY=image:<the site's image> \
  ops/backup/restore-drill --db <site database> --from dump --keep --name enid-restore-<id>
docker exec -u postgres enid-postgres enid-backup list-dumps <site database>
```

The second command lists the dumps by time; pass one with `--dump <name>`. Delete the key file when you are done.

## 4. Swap it in

```bash
sudo ops/backup/swap-in --from enid-restore-<id> --db <site database> --login <site login>
```

This copies the restored database into the live server as a new database, closed to every login. Then it takes `CONNECT` from the site's login, ends its sessions, renames the damaged database aside (`<site database>_before_<time>`), renames the new one into place, and grants `CONNECT` back to the site's login only. The damaged copy is kept for the investigation. Drop it when the write-up is done.

**A restore can undo an incident response.** The freeze, the stop-agents switch, and revoked tokens are all stored in the site's database. A copy from before them comes back unfrozen, with agents allowed, and with every token that was valid then, the intruder's included if it has not expired. If you restored to a moment before any of those, redo them now, before step 5: start the web container only long enough to run `enid freeze` and `enid stop-agents` with your token, and revoke the tokens again ([secret-rotation.md](secret-rotation.md#tokens)). Rotate the owner secret again only if it changed after the moment you restored to: the secret lives in the site's environment, not its database.

Then remove the scratch server:

```bash
docker rm -f enid-restore-<id> && docker volume rm enid-restore-<id>
```

## 5. Start the site, and check it

```bash
docker start enid-<id>-web enid-<id>-tick
curl -sS https://<site's hostname>/_enid/health
```

Then check the audit chain on the live database ([compromised-site.md](compromised-site.md#6-check-the-audit-chain)), and look at the site in a browser.

## 6. Tell the owner

Tell them what was restored, the moment it was restored to, and what was lost after it: form submissions and changes made after that moment. Leads that arrived in that window may still be in their email notifications.
