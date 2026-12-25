# A compromised site

Use this when someone else may hold a site's owner secret, an operator token, its database login, or its container: an owner reports a change they did not make, the audit log shows actions from an address or at an hour that is not theirs, a secret was pasted somewhere it should not be, or the site serves something its owner did not publish.

The goal, in order: stop the harm visitors see, stop further writes, keep the evidence, lock the intruder out, and tell the owner. Drilled on November 29, 2026 ([drills/2026-11-29.md](drills/2026-11-29.md)): about two minutes from the first command to the owner's notice.

## 1. Sign in

Sign in as in [README.md](README.md#conventions), with `--scope rollback --scope policy.manage --ttl 14400`, **now, before anything else**: once the project is frozen (step 3), no token with a write scope can be minted until it is unfrozen, and every later step uses this one. Start the incident note.

## 2. Roll back what the intruder published

Do this **before** freezing. On a frozen project only the system may roll back (`packages/server/src/history.ts`), and the database refuses to move a frozen project's pointer at all (`enid.publish`, migration 0001). A token-only site cannot be unfrozen from the CLI (step 9), so a freeze first would leave the defacement up.

```bash
enid history --limit 10
enid rollback <the last version the owner made>
```

`enid history` lists versions newest first, with where each is live and its intent. Pick the newest one the owner recognises, not just the one before: the intruder may have published more than once. Check the site in a browser.

## 3. Freeze

```bash
enid freeze
```

Every change to the site is now refused on every surface (API, CLI, MCP, and agents), and the site keeps serving the version from step 2. Form submissions are **not** stopped: visitors' leads still arrive (`records.create` is not a write a freeze refuses). A second `enid history` should show nothing newer than your rollback.

## 4. Stop agents, and keep the evidence

```bash
enid stop-agents
```

Then copy what the investigation needs, before anything is rotated or restarted. On the server:

```bash
sudo install -d -m 700 /root/incidents
docker exec enid-postgres pg_dump -U postgres -Fc <site database> | sudo tee /root/incidents/<date>-<id>.dump >/dev/null
docker logs --timestamps enid-<id>-web 2>&1 | sudo tee /root/incidents/<date>-<id>-web.log >/dev/null
sudo chmod 600 /root/incidents/*
```

The dump holds the audit log, change sets, run records, and tokens (their hashes, never their values). Keep both files until the write-up is done; they contain the site's data, so they stay on the server or in the encrypted backups, never in a ticket or a chat.

## 5. Lock the intruder out

Follow [secret-rotation.md](secret-rotation.md), in this order:

1. **The owner secret** (in the secret broker on a hosted site, never in the env file by hand), then **revoke every token** except yours, with your token from step 1. Rotating the secret alone is not enough: a token minted before it stays good until it expires, up to 24 hours. While the project is frozen, the new secret mints only read-only tokens, which is enough to check it works.
2. **The database login.**
3. **The tick secret**, and the records key if the container or its environment may have been read. The site's own keys come from the records key: revoke the old one too, as soon as the freeze is lifted ([the records key](secret-rotation.md#the-records-key)).

If the server itself may be compromised (a shell on it, not only a site's secret), stop here and follow [server-loss.md](server-loss.md): rebuild on a new server from backups, rotate every site's secrets, and the backup keys too.

## 6. Check the audit chain

```bash
docker exec enid-<id>-web sh -c 'DATABASE_URL="$ENID_DATABASE_URL" node_modules/.bin/tsx node_modules/@enidjs/postgres/src/audit-cli.ts verify "$ENID_ORG_ID"'
```

On a starter site, run it in the `app` service with `DATABASE_URL="postgres://enid_web:${ENID_DB_PASSWORD}@db:5432/enid"`. `ok` means no entry was changed or removed. `FAIL` means the log was altered, which only a database superuser could do: treat the server as compromised (step 5, last paragraph).

## 7. Find what happened

In the evidence dump or on the live database, the audit log answers who did what. With the site's login (the app's own view, under row-level security), or as `postgres` on the server:

```bash
docker exec enid-postgres psql -U postgres -d <site database> -c "select at, actor_type, actor_id, action, target, decision, reason from audit_log where at > now() - interval '7 days' order by seq"
```

Look for `owner.token` (each sign-in, allowed or refused), `token.revoke`, `change.propose` and `change.publish` (with the `change_set_id`), `version.rollback`, and `project.freeze`. `actor_id` is `owner` for every token-only sign-in, so the times and the change sets tell the owner's actions from the intruder's. Note in the incident note when the intruder first appears and everything they changed.

## 8. Notify the owner

Within 24 hours of finding it, and before the site is reopened. Send this by email from the support address, filled in:

```text
Subject: Security incident on your site <hostname>

Hello <owner's name>,

On <date and time, UTC> we found that someone other than you <what happened: e.g. used a stolen
sign-in token to publish a change to your home page>.

What we did:
- <time>: restored your site to the version you published on <date> (<what visitors saw in between>).
- <time>: froze the site so no further change can be made. Visitors still see it, and its forms
  still take enquiries.
- <time>: replaced your owner secret, revoked every sign-in token, and replaced the site's
  database password. The old ones no longer work.

What we know: <first sign of the intruder, what they changed, what they could read>.
What we do not know yet: <open questions>.

What you need to do: <e.g. nothing / sign in with the new owner secret we will send separately>.
<If personal data may have been read: what data, and that we will tell you what this means for
your own obligations to your customers.>

We will send you a written account within five working days. Reply to this email, or call
<number>, with any question.

<name>, Enid
```

Send the new owner secret separately, through the password manager's sharing, never in the email.

## 9. Reopen

Unfreeze and resume agents only after the cause is closed and the owner knows.

### Known gap: lifting a freeze

`enid unfreeze` and `enid resume-agents` need a recent sign-in (step-up), and no token is ever one. The beta's sites run the token-only owner sign-in, so **today there is no supported way to unfreeze a beta site**. Until the owner decides on a break-glass procedure (BUILD_PLAN M5-3, SECURITY-MODEL T-35), a frozen beta site stays frozen. Do not change the `frozen` flag in the database by hand. That would skip the decision, the step-up, and the audit entry that unfreezing is meant to have. While frozen, the site serves its pages and takes form submissions, but no change, rollback, or agent run.

## 10. Write it up

Within five working days: the timeline from the incident note, the cause, what was exposed, what changed so it cannot happen again, and the owner's notice. Keep it with the drills in [drills/](drills/) if it teaches something the runbooks should say.
