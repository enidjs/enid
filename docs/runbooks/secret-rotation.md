# Rotating secrets

Rotate on schedule (every 90 days for the backup keys, and once a year for the rest), and at once after an incident ([compromised-site.md](compromised-site.md#5-lock-the-intruder-out)) or when someone who held a secret leaves. Drilled on November 29, 2026 ([drills/2026-11-29.md](drills/2026-11-29.md)).

Rules for every step:

- Make new values with `openssl rand`. Never echo a value on a command line, where it lands in shell history and `ps`.
- **A hosted site: change the value in the secret broker, never in `/srv/enid/sites/<id>/env`.** The hosting driver writes that file from the secret broker every time it recreates the containers (`writeEnv` in `packages/hosting`). A value edited there by hand is put back to the old one on the next update, and the old secret works again.
- **A starter site** (`docker compose`): the values are in `.env`; edit it with an editor. Each step says what to run there.
- Store the new value in the password manager before you switch to it, and remove the old one after.

## Recreating a site's containers

A container reads its env file only when it is created: `docker restart` keeps the old values.

- **A starter site (docker compose):** `docker compose up -d app tick`.
- **A hosted site:** the hosting driver's `updateSite` resolves the site's secrets from the broker, writes the env files, and recreates the containers (`packages/hosting`). There is no operator command for it yet: it comes with the control plane (hosting Part 2), and until then it is a call to the driver from the operator's machine. Check afterwards that the new value took effect (each section below says how), because only that proves the old one is gone.

## The owner secret

`ENID_OWNER_SECRET` mints owner tokens: whoever holds it is the owner.

1. Make a new one: `openssl rand -base64 32`, and set it as the site's `ENID_OWNER_SECRET` (the secret broker, or `.env`).
2. Recreate the web container (above). On a starter site: `docker compose up -d app`.
3. Check: `enid owner token --scope graph.read` with the old secret is refused (`Send the owner secret`, a 401), and with the new one it prints a token. Ask for `graph.read` only: on a frozen project, a token with a write scope is refused (`project_frozen`), whatever the secret.
4. **Revoke every token** (next section). A token minted with the old secret stays good until it expires, up to 24 hours.
5. Send the new secret to the owner through the password manager's sharing.

## Tokens

Revoking needs a token whose user owns the tokens, or `policy.manage`. On a token-only site every token belongs to the one user, `owner`, so any owner token can revoke the others, frozen or not. Use the token you minted at the start (on an open project you may mint a fresh one with the new secret instead). List every token of the owner. The header goes in through a file descriptor, so the token never appears in `ps`:

```bash
curl -fsS -H @<(printf 'Authorization: Bearer %s' "$ENID_TOKEN") "$ENID_URL/_enid/api/tokens"
```

Each token shows its `id`, `label`, `scopes`, `createdAt`, `expiresAt`, and `revokedAt`, never its value. Revoke each one except your own (the newest):

```bash
curl -fsS -X POST -H @<(printf 'Authorization: Bearer %s' "$ENID_TOKEN") -H 'content-type: application/json' \
  -d '{"id": "<token id>"}' "$ENID_URL/_enid/api/tokens/revoke"
```

Find your own token by its lifetime, not by its age: it is the one whose `expiresAt` is four hours after its `createdAt` (`--ttl 14400`). Do not keep "the newest": an intruder may have minted one after yours, and a check with the new secret mints one too. Revoke every other one. Each answer is `{"revoked": true}`, and each revocation is audited as `token.revoke`. Then list again: only yours should be left without a `revokedAt`. A revoked token gets 401 at once. There is no `enid` command for this yet.

## The database login

Each site has its own login. `enid-postgres setup` creates it, or sets its password again when it already exists (`packages/postgres/src/provision.ts`), so rotating it means running setup with the new password.

1. Make a new one: `openssl rand -hex 32`.
2. **A starter site:** set it as `ENID_DB_PASSWORD` in `.env`, then `docker compose up -d --force-recreate setup app`. Setup sets the new password, and the app starts with it.
   **A hosted site:** run the database driver's `createDatabase` for the site again, which provisions again and sets the new password; put the new password in the secret broker, then recreate the containers with `updateSite`.
3. Check that no session still uses the old password (the app's pool closed when its container was recreated):

   ```bash
   docker exec enid-postgres psql -U postgres -Atc "select count(*), min(backend_start) from pg_stat_activity where usename = '<site login>'"
   ```

   Every `backend_start` should be after the rotation. End older sessions with `select pg_terminate_backend(pid) from pg_stat_activity where usename = '<site login>' and backend_start < '<rotation time>'`.
4. Check that the old password is refused and the site answers. Test the old password from where the app connects (another container, over the Docker network), not from inside the database container, whose `127.0.0.1` the PostgreSQL image may trust whatever the password is. Then `curl -sS https://<site's hostname>/_enid/health`.

## The tick secret

`ENID_TICK_SECRET` lets the tick container run the site's due work. Set a new one (`openssl rand -base64 32`) and recreate both containers. On a starter site: `docker compose up -d app tick`.

## The records key

`ENID_RECORDS_KEY` seals the personal fields of form records. Losing it makes them unreadable, so the old key is kept until nothing sealed with it is left:

1. Move the current value to `ENID_RECORDS_OLD_KEYS` (comma-separated, if there are several).
2. Set a new `ENID_RECORDS_KEY` (`openssl rand -base64 32`), and recreate the web container. Both are the site's secrets, set like the others above.

New records use the new key, and old ones still open with the old one. Rotate it after an incident only if the container or its environment may have been read. If so, also tell the owner that the personal data in their leads may have been read ([compromised-site.md](compromised-site.md#8-notify-the-owner)).

The site's own keys, which it signs its requests to other sites with, are made from this key too. After step 2 the site makes a new one by itself, and publishes the old one for 24 more hours. After an incident, do not wait: list the keys with `GET /_enid/api/site-keys`, and revoke each one that is `retiring` with `POST /_enid/api/site-keys/revoke` and `{"keyId": "..."}`. This is refused while the project is frozen, so do it as soon as the freeze is lifted.

## The backup keys

These are in `/etc/enid/backup.env` ([ops/backup/README.md](../../ops/backup/README.md)). The database container reads them when it is created, so recreating it restarts PostgreSQL for every site: do it in a quiet hour.

- **The object storage key:** create a new key limited to the bucket in the provider's console, put it in `PGBACKREST_REPO1_S3_KEY` and `PGBACKREST_REPO1_S3_KEY_SECRET`, recreate `enid-postgres`, and run `docker exec -u postgres enid-postgres enid-backup check`. Then delete the old key in the console.
- **The repository passphrase** (`PGBACKREST_REPO1_CIPHER_PASS`) cannot be changed on a repository that exists. Start a new one: set a new `PGBACKREST_REPO1_PATH` and a new passphrase, recreate `enid-postgres`, then run `enid-backup init` and `enid-backup physical full`. Keep the old passphrase in the password manager until the old repository's last backup has expired (four weeks), then delete that folder from the bucket.
- **The dumps' age keys:** add the new public key to `ENID_BACKUP_AGE_RECIPIENTS` and remove the old one. Dumps made before still need the old private key, so keep it for 35 days (the dumps' retention).
