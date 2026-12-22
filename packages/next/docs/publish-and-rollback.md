# Publish and roll back

Publishing and rolling back move a pointer. Neither copies, edits, or deletes a version, which is why both are fast and why every earlier state of the site is still there to go back to.

![Production points at version v3. Publishing an approved change set makes v4 and moves production to it in one atomic step. Rolling back moves production back to v3; v4 still exists and can be published again. While the project is frozen, both are refused.](diagram-publish.svg)

## Preview

`enid preview <change set>` commits a change set to a version that no environment points at, and prints a link. Only people signed in to the site can open it. Previewing needs what proposing the change needs, and a recent sign-in for a change that waits for `step_up_to_publish`. Preview first when someone should look before visitors do; `enid preview --visual` also screenshots every page before and after and compares them (see [CLI](cli.md)).

## Publish

`enid publish <change set>` (or the `enid.publish` tool, or the buttons on `/_enid/approvals` and in the site editor):

1. checks permission again, with the publisher's grants as they are now, not as they were at proposal;
2. rebases the change set onto the current version if others were published since its base, or marks it `conflict` if they changed the same thing (see [When two changes meet](change-sets.md#when-two-changes-meet));
3. makes the new version, moves the environment to it and marks the change set `published`, in one step, with a compare-and-swap, so two publishes at once cannot overwrite each other. If the server stops before that step finishes, nothing has changed and you can publish again.

`--env staging` publishes to staging instead of production.

## Roll back

`enid rollback <version>` points the environment at an earlier version, in one step. It goes only to a version that was live before, never to a preview. Nothing is lost: the newer versions stay in `enid history`, and you can publish forward again. Rolling back needs the `rollback` capability, which owners and admins hold and editors do not.

Enid also rolls back on its own in one case: an agent's change that breaks a page within 15 minutes of publishing is rolled back to the version before it. A person's publish is never rolled back automatically; you are told instead.

## Freeze

`enid freeze` is the kill switch. While a project is frozen, every change to the app is refused, on every surface, from everyone: proposals, publishes, rollbacks, actions that change things, and agents. The site keeps serving the version it had, and visitors' form submissions still arrive and their own records still save, since they change no part of the app. An agent may still note things in its memory. `enid unfreeze` lifts it, and needs step-up, so a token cannot unfreeze. See [Security](security.md#freeze).

## Drift

Code and data meet at names: a page uses `site.callout@1`, an install runs `seo@1.0.0`. If a version names a component or an agent that this deployment's code does not provide, the version fails validation: preview and rollback refuse it, and `enid check` reports it, instead of a page failing for visitors. Run `npx enid check --json` in CI against the deployed site, and keep the old version of a component when you add a new one (see [Write a component](write-a-component.md#changing-it-later)).
