# Connect with another site

Two Enid sites can work together. A restaurant can let a hotel check whether a table is free; the hotel can let the restaurant check whether a room is free. Each owner approves in plain words, and either of them can end it with one button.

No model takes part, so a question from one site to the other costs no tokens.

## Connect

You need two sites, each on its own `https` domain with [its own key](site-identity.md), and at least one action that a site offers to others.

1. Open `/_enid/connected-sites` on your site and type the other site's address. You see what it offers. Nothing is shared by looking.
2. Tick what your site wants to use there, and what it may use on yours. Press **Ask**.
3. The other owner sees the request on the same page of their site, and in [What needs you](agents.md#what-needs-you): who asks, what it may use, what kind of information that is, and until when. They press **Approve and connect** or **Decline**.

Asking is your approval, and theirs is the second. Until both are there, neither site can use anything of the other.

Asking and approving need an owner or admin who signed in recently.

## What a connected site can do

Only the actions both owners agreed to, and only until the day the connection ends.

- **It never changes your site.** It cannot publish, propose a change, or roll back. For now it can only read: an action that `requires` a write, or `records.create`, is refused to it. `requires` is what is checked, so an action must name what its code really does.
- **It speaks only for itself.** A connection is with one site. It cannot be passed on, and a site cannot ask in another's name.
- **Everything it sends is untrusted.** Your action's own schema checks the input, and the call counts as one that has read outside text.
- **Personal information does not cross yet.** An action that handles it can be part of a connection, but each call is refused, because it also needs a record of the person's consent, and there is no way to send one yet.
- **It is counted.** A connected site may send 120 messages a minute. A site you are not connected with may send 10, and all of those together 30, so they cannot fill your logs. Any site may ask to connect 5 times a day.

Every call, allowed or refused, is in your audit log with the site's name.

## End a connection

Press **End this connection**. The very next call is refused, whether or not the other site can be reached. If it could not be told, the page says so, with a button to tell it again.

It needs an owner or admin, and no recent sign-in, because it has to be quick. A connection that was ended does not come back; ask again to start a new one.

A connection also ends by itself, after 30 days, 3 months, or a year, which is the longest. A request that nobody answers ends after 14 days.

The page always shows every live connection and every request that waits. Of those that are over, it shows the latest.

At most 50 requests from other sites wait at once. If another owner is told that too many wait, answer some of them, or ask that site from yours: your own requests do not count.

On a [frozen](security.md#freeze) site you can still end a connection or decline a request, but not ask or approve. Freezing does not end your connections: a connected site can go on using the actions that only read, until you end it.

## Offer an action to other sites

Give the action `expose: "linked"`, and say what kind of information it handles:

```ts
import { defineAction } from "@enidjs/core";
import { z } from "zod";

export default defineAction({
  id: "table.check",
  description: "Check whether a table is free",
  input: z.object({ party: z.number().int().min(1).max(20), day: z.iso.date() }),
  output: z.object({ free: z.boolean() }).strict(),
  requires: "graph.read",
  expose: "linked",
  dataClasses: ["business"],
  objectives: { p95Ms: 500, errorRate: 0.01 },
  run: async ({ input }) => ({ free: input.party <= 6 }),
});
```

- `description` is what your owner reads before approving, so write it as a plain sentence.
- `dataClasses` is one or more of `public` (anyone can see it already), `business` (times, prices, what is free), and `personal` (about a person). It is required. An action that requires `leads.read` must include `personal`.
- Any Enid site can read the list of what you offer. Only a connected one can use it.

If you later change `dataClasses` to more than the owners agreed to, or stop offering the action, calls to it are refused until the sites connect again.

## Your own sites

Sites of one organization, in the same database, can connect without anyone pressing Approve. Turn it on in the site that is asked:

```ts
export const enid = createEnidApp({ links: { sameOrganization: "approve" } });
```

The other site proves it with its key. Everything else stays the same: each call is signed, limited to what was asked for, and you can end it. After you end or decline one, the next request waits for you.

## For your own tools

The same is in the [operator API](operator-api.md): `GET /_enid/api/links`, and `POST` to `/_enid/api/links`, `/look`, `/approve`, `/end`, and `/tell`.

## The messages between sites

Each is a `POST` with a JSON body, [signed](site-identity.md#how-a-request-is-signed) by the site that sends it. Unknown fields are refused.

| Route | Body | Does |
|---|---|---|
| `/_enid/links/offer` | `{v: 1}` | Answers with the site's name and the actions it offers |
| `/_enid/links/request` | `{v: 1, request, name, asks, offers, dataClasses, expiresAt}` | Asks to connect. It gives nothing by itself |
| `/_enid/links/approved` | `{v: 1, request, terms}` | Says the owner approved. `terms` is a hash of what was agreed, and must match what was asked |
| `/_enid/links/ended` | `{v: 1, request}` | Says the connection, or the request, is over |
| `/_enid/links/actions/<id>` | `{v: 1, key, input}` | Uses an action: `{v: 1, output, replayed}`. `key` makes a repeated call run once |
