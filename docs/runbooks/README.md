# Runbooks

What to do, command by command, when something goes wrong with a hosted beta site (BUILD_PLAN M5-3). The procedure behind all of them is SECURITY-MODEL.md's: **freeze → roll back → preserve the audit log and run records → rotate anything that may be exposed → notify affected owners → write up within five working days.** On a token-only site (the beta), the first two swap places: [compromised-site.md](compromised-site.md) says why.

| When | Runbook |
|---|---|
| A site does not answer, or answers with errors | [site-down.md](site-down.md) |
| A published change broke or defaced a site | [bad-publish.md](bad-publish.md) |
| A site's credentials, owner, or server may be in someone else's hands | [compromised-site.md](compromised-site.md) |
| An agent is spending, looping, or proposing what it should not | [runaway-agent.md](runaway-agent.md) |
| A site's data was lost or damaged | [database-restore.md](database-restore.md) |
| The server is gone | [server-loss.md](server-loss.md) |
| A secret must change (scheduled, or after an incident) | [secret-rotation.md](secret-rotation.md) |

The drills, with their measured times, are in [drills/](drills/). The restore drill is `ops/backup/drill/run-local`, and the incident drill is `node ops/incident-drill/run-local.mjs`. Run both after any change to the backups, the database image, or these runbooks, and at least once a quarter.

## Conventions

Every command in these runbooks exists today. `pnpm test:ops` checks that each `enid` and `enid-backup` command they name is a real one, and that each file they name under `ops/` is there.

**Where things are on the server.** There is one Hetzner server, and `names()` in `packages/hosting` derives every name from the site's id:

| Thing | Where |
|---|---|
| A site's web and tick containers | `enid-<id>-web`, `enid-<id>-tick` |
| A site's settings and secrets | In the control plane's secret broker; the hosting driver writes them to `/srv/enid/sites/<id>/env` (root, 0600) each time it recreates the containers, so change them in the broker, never in that file |
| The site's database and login | One database and one login per site, on the server's PostgreSQL (container `enid-postgres`, image `ops/backup/Dockerfile`) |
| Backup settings | `/etc/enid/backup.env` (root, 0600); the scripts and their guide are in `ops/backup/` |
| Secrets, kept off the server | The password manager: each site's secrets, the backup repository passphrase, the object storage key, and the age private keys for the dumps |

A starter site run with `docker compose` (the drills, or an owner who hosts their own) has the same pieces: `.env` instead of `/srv/enid/sites/<id>/env`, and the services `db`, `setup`, `app`, and `tick`.

**Signing in as the operator.** Beta sites run the token-only owner sign-in. Put the site's `ENID_OWNER_SECRET` in the environment by reading it from the site's env file. Never paste it into a command line, a chat, or a ticket. Then:

```bash
export ENID_URL=https://<site's hostname>
export ENID_TOKEN=$(enid owner token --scope graph.read --scope pages.write --scope publish --scope rollback --scope policy.manage --ttl 14400)
```

`policy.manage` is needed for `enid freeze` and `enid stop-agents`; the default scopes do not include it. **Mint this token before you freeze, and keep it for the whole incident:** a frozen project refuses every write capability, so it refuses to mint a token with `rollback`, `policy.manage`, or any other write scope, even with the right secret (`project_frozen`). Only a read-only token can be minted while frozen. The token lasts four hours (`--ttl` allows up to 86400 seconds). A token never counts as a recent sign-in, so **`enid unfreeze`, `enid resume-agents`, and `enid budget set` are refused for every token**. On a token-only site, that means a freeze cannot be lifted from the CLI ([compromised-site.md](compromised-site.md#known-gap-lifting-a-freeze)).

**Writing it down.** Open an incident note when you start, with the time, who is on it, and each command with the time you ran it. The audit log records every action the site took, but not what you saw or decided.
