# A bad publish

Use this when a published change broke a site: a page errors or looks wrong, a form stopped working, or the owner wants yesterday's site back. If someone other than the owner published it, use [compromised-site.md](compromised-site.md) instead, which starts with the same rollback.

A rollback points the environment at an earlier version. Versions are immutable, so nothing is lost, and the bad version stays in the history to look at. It restores versions, not the outside world: an email a form already sent, or a call a delivery already made, stays done.

## 1. Sign in, and find the last good version

Sign in as in [README.md](README.md#conventions) (the default scopes plus `rollback` are enough).

```bash
enid history --limit 10
```

Each line is a version id, when it was made, where it is live (`production`, `staging`, or `-`), and its intent. Find the newest version from before the problem.

To see what changed between them:

```bash
enid graph diff <good version> <bad version>
```

## 2. Check that the good version still validates, then roll back

```bash
enid check --version <good version>
enid rollback <good version>
```

`enid check` exits 1 if the version names a component or agent this deployment no longer has; `enid rollback` refuses it too (`version.drift`), and names what is missing. Roll back to a version that passes instead, or redeploy a host that has the component. `enid rollback` also refuses a version that was never published, such as a preview.

The rollback prints how long it took (milliseconds). Check the site in a browser, and run `enid history --limit 3` to see `production` on the good version.

## 3. If the project is frozen

A frozen project refuses every rollback except the system's, and a token cannot unfreeze ([compromised-site.md](compromised-site.md#known-gap-lifting-a-freeze)). That is why the compromised-site runbook rolls back before it freezes. If a project is already frozen, the bad version stays live until the freeze is lifted.

## 4. Afterwards

Tell the owner what was rolled back and why (`enid history` shows the intent of the bad change). Fix the change itself in a new change set (`enid propose`, `enid preview`, then **Approve and publish** on its approvals page), rather than publishing the bad version again.
