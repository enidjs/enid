# Review changes from others

On a real site, not every change comes from the owner. An editor writes copy, an agent fixes titles, a contractor adds a page. Enid decides who may publish what, and holds the rest for a person. In this tutorial you act as an editor, a viewer, and a cautious agent, and then approve and reject their changes as the owner.

Have the app from the [Quickstart](quickstart.md) running, with `ENID_URL` set and `ENID_TOKEN` holding the owner's token.

## Tokens for other people

Development sign-in has three users, and each can mint a token. A token can only narrow what its user may do, so name the scopes you want:

```bash
export EDITOR_TOKEN=$(npx enid token --dev-user editor --scope graph.read --scope pages.write --scope publish)
export VIEWER_TOKEN=$(npx enid token --dev-user viewer --scope graph.read)
export AGENT_TOKEN=$(npx enid token --dev-user owner --scope graph.read --scope pages.write)
```

Without `--scope`, `enid token` asks for `graph.read`, `pages.write`, `publish`, and `rollback`. That works for the owner, but an editor may not roll back and a viewer may not write, so for them it is refused with `capability_not_granted`.

## An editor's small change goes through

Save this as `editor-copy.json`:

```json
{
  "intent": "Tighten the home page's opening",
  "ops": [{ "op": "setProp", "nodeId": "home", "instanceId": "home-lede", "prop": "text", "value": "We help small teams with honest, careful work. Tell us what you need." }]
}
```

```bash
ENID_TOKEN=$EDITOR_TOKEN npx enid propose editor-copy.json
```

```text
Change set 0b17…: approved
```

Changing text on an existing page is a content change. Editors may publish those, so it is `approved`, and the editor can publish it.

## An editor's deletion waits

Deleting the route that puts the home page at `/` is destructive. Save this as `editor-delete.json`:

```json
{
  "intent": "Delete the home page",
  "ops": [{ "op": "deleteNode", "nodeId": "route:/" }]
}
```

```bash
ENID_TOKEN=$EDITOR_TOKEN npx enid propose editor-delete.json
```

```text
Change set c4d4c714-8731-4cf8-a46f-17432ed2904e: awaiting_approval (editor_needs_admin)
Someone who may publish it must approve it, at http://localhost:3000/_enid/approvals/<id>, or with enid approve <id>.
```

If the editor tries to publish it anyway, it is refused:

```bash
ENID_TOKEN=$EDITOR_TOKEN npx enid publish c4d4c714-8731-4cf8-a46f-17432ed2904e
```

```text
Not allowed (editor_needs_admin). Ask an owner or admin for the capability, or for approval. (editor_needs_admin)
```

The words in brackets are the reason `decide()` gave. [Permissions](permissions.md) explains each one.

## A viewer cannot propose

```bash
ENID_TOKEN=$VIEWER_TOKEN npx enid propose editor-copy.json
```

```text
Not allowed (capability_not_granted). Ask an owner or admin for the capability, or for approval. (capability_not_granted)
```

## An agent without publish waits for you

Give an agent `AGENT_TOKEN` (put `${AGENT_TOKEN}` in its `.mcp.json`, as in [the quickstart](quickstart.md#6-let-an-agent-change-it)). It is the owner's token without `publish`, so whatever it proposes waits, however small. Try it from the CLI with this `agent-title.json`:

```json
{
  "intent": "A clearer page title",
  "ops": [{ "op": "setField", "nodeId": "home", "path": ["title"], "value": "Welcome to my site" }]
}
```

```bash
ENID_TOKEN=$AGENT_TOKEN npx enid propose agent-title.json
```

```text
Change set 01bd726e-eef1-4020-a4d5-da9a809abd3a: awaiting_approval (capability_not_granted)
```

## Approve, reject, and publish as the owner

List what waits for a person:

```bash
npx enid approvals
```

```text
c4d4c714-8731-4cf8-a46f-17432ed2904e  user:editor
    Delete the home page
    Delete "route:/"
    0 warning(s), 0 error(s)
01bd726e-eef1-4020-a4d5-da9a809abd3a  user:owner
    A clearer page title
    Set title on "home"
    0 warning(s), 0 error(s)
```

Each entry shows who proposed it, its intent, what it changes, and its findings. Approve the title and publish it:

```bash
npx enid approve 01bd726e-eef1-4020-a4d5-da9a809abd3a
npx enid publish 01bd726e-eef1-4020-a4d5-da9a809abd3a
```

`enid approve` prints `Change set 01bd726e-…: approved` and what to do next. Releases up to 0.2.1 print `Change set : approved` without the id, and a "Next" line that says `undefined`; the approval still happened there, so publish with the id you passed.

Reject the deletion, and say why:

```bash
npx enid reject c4d4c714-8731-4cf8-a46f-17432ed2904e --not-now --reason "Keep the home page"
```

`--not-now` means the change is fine but not wanted now. `--wrong` means it was a mistake; for an agent's change, that also lowers what the agent may publish on its own.

You can do the same in the browser at `/_enid/approvals`, signed in as the owner (in development, choose `owner` at `/_enid/dev-sign-in`: see [the quickstart](quickstart.md#4-change-the-site-from-files)). The page shows the old and new value of everything a change touches. **Approve and publish** puts the change live in one press; **Approve** alone leaves it under "Approved, not live yet", with a **Publish** button, until someone publishes it.

## What you learned

- Every proposal is decided by `decide()`, from who proposes it and what it touches. Small content changes by an editor go through; destructive ones wait for an owner or admin; a viewer cannot write.
- A token narrows its user's grants. An agent's token without `publish` keeps a person in the loop for every change.
- `/_enid/approvals` in the browser, or `enid approvals`, `approve`, `reject`, and `publish`, are how a person decides.

Next: [How Enid works](concepts.md), for the ideas behind all of this.
