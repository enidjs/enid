# What Enid is, and why

Enid is a framework on Next.js in which your site is live, versioned data. People, the `enid` command, and AI agents all change it the same way: they propose a change set, Enid checks it and decides who may publish it, and publishing makes a new version that you can roll back in one step.

## Why it exists

When an AI agent edits an ordinary Next.js site, it edits the code. Anything is possible, nothing in the app knows what a change means, and undoing one takes a deploy. That is too much power for small edits, and too little control for the person who owns the site.

Enid moves the parts of a site that change often (its pages, content, forms, and calculators) out of code and into a graph of typed data. Every change to that data is small, typed, checked, and reversible, whoever makes it. Code stays in git for what really is code: your components, actions, and agents.

![People, the enid CLI, and AI agents send change sets; Enid validates each one, classifies it, and decides it with decide(); an approved change set is published as a new immutable version that the live site serves, and rolling back points the site at an earlier version.](diagram-loop.svg)

## What you get

- **Pages as data.** A page is a tree of components, such as `text@1`, `box@1`, or one of your own, stored as JSON in a versioned graph.
- **One way to change things.** A change set is an intent (one sentence: why) and a list of operations, such as `setProp`. The CLI, the operator API, the site editor, and MCP all make change sets.
- **Permissions decided by the platform.** `decide()` decides every request from the caller's current grants and from what the change touches, which Enid works out itself. An editor's deletion waits for an owner, a viewer's change is refused, and an agent that has read untrusted text cannot publish.
- **Versions you can go back to.** Every publish makes an immutable version. Rolling back moves a pointer, and takes milliseconds.
- **Agents as operators.** Point any MCP client at your site's `/_enid/mcp`, or declare agents in code that an owner installs with the grants they choose.
- **No HTML in the data.** Text is text, rich text is a structured document, URLs are checked, and every page has a strict Content-Security-Policy.

## What you need

- Node.js 24 or later.
- A new app (`npx create-enid-app`) or an existing Next.js app that uses the App Router.
- For development, nothing else: a dev store and development sign-in run out of the box. For production, PostgreSQL 14 or later.

## Where to go next

1. [Quickstart](quickstart.md): a running site, a change from files, and a change from an agent.
2. The tutorials, in order: [Add a page](add-a-page.md), [Write a component](write-a-component.md), [Give agents an action](add-an-action.md), and [Review changes from others](review-changes.md).
3. [How Enid works](concepts.md): the ideas behind what you just did, one page each.
4. When you are ready to put a site live: [Deploy with the CLI](deploy-with-the-cli.md) or [Host it yourself](host-it-yourself.md).

Every page is in the sidebar in that order, and [All topics](https://enidjs.org/topics.html) lists every section from A to Z.

## Rules that always hold

1. Every change to the site is a change set. Nothing writes the published graph directly.
2. Authorization is decided by the platform for every request, from the caller's current grants. A change's risk is computed from what it touches, never supplied by the caller.
3. There is no HTML in the graph. Text is text; rich text is a structured document; URLs are checked.
4. A frozen project refuses every write.
5. Errors say what to change. Read them; they are meant for you.

## About these docs

These docs ship inside the `@enidjs/next` package, so the copy in your app always matches the version you installed: read them in `node_modules/@enidjs/next/docs/`, starting with `llms.txt` (`npx enid docs` prints the path). The site at https://enidjs.org is built from the same files on the main branch, so it can describe a version that is not on npm yet; the version is in the header.

> Enid is in early development (before 1.0). Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose.
