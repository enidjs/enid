# A site is down

Use this when a site does not answer, answers slowly, or answers with errors. Work from the outside in: is it the site, the database, the proxy, or the server?

## 1. Is it one site or all of them?

```bash
curl -sS -o /dev/null -w '%{http_code} %{time_total}s\n' https://<site's hostname>/_enid/health
```

`200` means the app is up. It does not mean the database answers: once a site is set up, the health check stops asking the database, so check the database itself (step 3) when pages error but health is `200`. If one site fails and the others answer, go to step 2. If every site fails, go to step 4.

## 2. The site's containers

On the server:

```bash
docker ps -a --filter name=enid-<id>- --format '{{.Names}} {{.Status}}'
docker logs --tail 100 --timestamps enid-<id>-web
```

The usual causes, as the logs say them:

| The log says | Cause | Fix |
|---|---|---|
| `These values are not set, or not valid` | A setting is missing or malformed | Fix it in the site's record or the secret broker, not in the env file, then recreate the containers ([secret-rotation.md](secret-rotation.md#recreating-a-sites-containers)) |
| `password authentication failed` | The database login and the env file disagree, often after a half-finished rotation | Finish the rotation: [secret-rotation.md](secret-rotation.md#the-database-login) |
| `The database (db:5432) did not answer for a minute` | PostgreSQL is down or unreachable | Step 3 |
| `JavaScript heap out of memory`, or the container is `OOMKilled` | The site ran out of memory | Restart it (`docker restart enid-<id>-web`); if it recurs, raise its memory limit |
| A graph that does not validate | A published version names a component this image lacks | `enid check`, then [bad-publish.md](bad-publish.md) |

A container that is only stuck, with nothing in its log: `docker restart enid-<id>-web`. A restart does not reread the env file.

## 3. The database

```bash
docker exec enid-postgres pg_isready -U postgres
docker exec enid-postgres psql -U postgres -Atc "select datname, numbackends from pg_stat_database where datname not like 'template%'"
df -h /var/lib/docker
```

A full disk stops PostgreSQL for every site. The usual reason is write-ahead log waiting for object storage: check `docker exec -u postgres enid-postgres enid-backup check` and [ops/backup/README.md](../../ops/backup/README.md#when-archiving-fails). If a site's data is damaged, use [database-restore.md](database-restore.md).

## 4. Every site: the proxy or the server

```bash
systemctl status caddy --no-pager
journalctl -u caddy --since "30 min ago" --no-pager | tail -50
docker info --format '{{.ServerVersion}} {{.ContainersRunning}} running'
uptime && free -m && df -h /
```

If Caddy is down, `systemctl restart caddy`. If its configuration is refused, the hosting driver keeps the previous file and restores it when a reload fails. If the server does not answer over SSH, check Hetzner's console (the server's status, and its rescue system). If it is gone, use [server-loss.md](server-loss.md).

## 5. Afterwards

Tell the owners of the sites that were down how long it lasted, and why. If the site was down longer than an hour, write it up.
