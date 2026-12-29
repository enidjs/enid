# Connect with another site

Two Enid sites can work together. A florist's site asks a courier's site which times are free, and sends it the order. Each owner approves in plain words, and either of them can end it with one button.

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

- **It never changes your site.** It cannot publish, propose a change, or roll back. It can only read, with one exception: it may pass on a customer, which adds one record, as a form on your site does. An action of your own that `requires` a write, or `records.create`, is refused to it. `requires` is what is checked, so an action must name what its code really does.
- **It speaks only for itself.** A connection is with one site. It cannot be passed on, and a site cannot ask in another's name.
- **Everything it sends is untrusted.** Your action's own schema checks the input, and the call counts as one that has read outside text.
- **Personal information crosses only with the person's consent.** Only one thing can carry it: [passing on a customer](#pass-on-a-customer). Every other action that handles it is refused, even when it is part of the connection.
- **It is counted.** A connected site may send 120 messages a minute. A site you are not connected with may send 10, and all of those together 30, so they cannot fill your logs. Any site may ask to connect 5 times a day. A connected site may pass on about 200 customers a day.

Every call, allowed or refused, is in your audit log with the site's name.

## End a connection

Press **End this connection**. The very next call is refused, whether or not the other site can be reached. If it could not be told, the page says so, with a button to tell it again.

It needs an owner or admin, and no recent sign-in, because it has to be quick. A connection that was ended does not come back; ask again to start a new one.

A connection also ends by itself, after 30 days, 3 months, or a year, which is the longest. A request that nobody answers ends after 14 days.

The page always shows every live connection and every request that waits. Of those that are over, it shows the latest.

At most 50 requests from other sites wait at once. If another owner is told that too many wait, answer some of them, or ask that site from yours: your own requests do not count.

On a [frozen](security.md#freeze) site you can still end a connection or decline a request, but not ask or approve. Freezing does not end your connections: a connected site can go on reading, and passing on customers, until you end it, as your visitors can go on sending your forms.

## Say which times are free, and take customers

Both are ready-made, and off to begin with. Open `/_enid/connected-sites` and press **Turn on** beside either:

- **Tell connected sites which times are free.** For a collection that holds one booking for each day and time.
- **Take customers from connected sites.** For a collection with a name, an email address, and a message.

Turning one on gives nothing by itself: a site can use it once you both agree to a connection that includes it. **Turn off** works from the very next call, on every connection. Each press is an ordinary change to your site, so it needs an owner or admin who signed in recently, it is in your history, and it can be undone.

In the site's content they are `sharing` on the collection: `{ "times": true, "largestParty": 8, "customers": true }`. An agent can propose them, and an owner decides.

An app can also turn them on in its code:

```ts
export const enid = createEnidApp({
  links: {
    availability: { collection: "booking", largestParty: 8 },
    referrals: { collection: "booking" },
  },
});
```

The switches are above the code: what the owner turned off stays off. Other sites can use neither until you approve a connection that includes it.

- **`availability`** answers "which times are free on that day?" with times and nothing else: not how many bookings you have, or whose. The collection needs [`oneFor`](forms.md) with a date and a choice of times, such as `["date", "time"]`. The times are read from the choices' labels (`18:30`, `6 pm`). `largestParty` is the most people one booking may be for; without it, a question that names a number of people is refused.
- **`referrals`** stores each customer another site passes on as a new record: their details sealed, with the consent they gave, and with the deliveries you set for that collection, such as an email to you. The record's `source` is `site:` and the other site's domain. Parts go to fields of the same name: `name`, `email`, `phone`, `interest`, `message`, `date`, `time`, `party`. For other names, say which: `fields: { phone: "mobile" }`. The name, contact details, and message must go to fields that are personal, or nothing is taken.

If something is missing, the other site is told that this one is not ready, and your log says what to fix.

## Pass on a customer

A form can offer to send its visitor's details to a connected site too. When the connection lets you send that site customers, its card on `/_enid/connected-sites` has a switch for each of your forms that asks for a name and an email address. Turned on, the form gets a box of its own:

> ☐ Also send this to table.example, so they can get in touch with me.

- It is never ticked for the visitor, and never required. Details go only to the site whose box they ticked.
- It is there only while the connection is. If you turn it off, or the connection ends, while someone has the form open, they are shown the form again instead of being sent nowhere in silence.
- What goes is their name, their email address, and the rest of what they wrote, as a message. A day or a time is words in that message, and holds no place on the other site.
- The words they ticked are kept with their record, and go with their details.
- If the other site cannot be reached, it is tried again. If that never works, [What needs you](agents.md#what-needs-you) says so.

In the site's content it is `passOn` on the form: `[{ "site": "table.example", "text": "…" }]`, at most three. `text` is your own wording, and has to name the site by its address.

### In code

To choose which fields go where, or to use your form's own consent text, set a delivery instead:

```ts
import { referTo } from "@enidjs/next";

export const enid = createEnidApp({
  deliveries: {
    "send-to-courier": {
      collections: ["order"],
      deliver: referTo({
        site: "courier.example",
        consentVersions: ["share-1"],
        fields: { name: "name", email: "email", date: "day", time: "slot" },
      }),
    },
  },
});
```

- **`consentVersions`** names the versions of your form's consent text that say the details may be passed on to that site. Write such a text, give it a new version, and name it here. An order with no consent, or with another version, stays with you.
- **`fields`** says which of your fields holds each part. Nothing else is sent.
- The email address and phone number must be the ones in that record, or nothing is sent: one person's consent does not cover another.
- The wording the person agreed to, its version, and when they agreed go with their details, and the other site keeps them.
- What another site passed on to you is not passed on again: the person agreed to one site, not to the next. The deliveries of such a record cannot ask other sites anything.
- If the other site does not answer, the delivery is tried again, and the customer is stored there once. If it cannot take the customer, because someone else has that time or it is not set up, that is tried again too. When the tries run out, you see it with your other [deliveries](forms.md#delivery).

## Ask from your own code

An action gets your connections as `ctx.sites`; elsewhere on the server they are `enid.sites`:

```ts
const r = await ctx.sites?.call("courier.example", "network/availability@1", { date: "2027-01-08" });
if (r?.ok) return r.output.times; // ["09:00", "14:00"]
```

- `r.ok` is false when there is no answer. `r.reason` says why, and `r.mayHaveArrived` whether it may have reached the other site all the same. Do not guess an answer. To ask again, send the same `key`, and it is done once.
- Both sites know the two shared formats, `network/availability@1` and `network/lead@1`, so neither writes code for the other. For an action of the other site's own, use `ctx.sites.use(site, action, input, { output })` with a schema of what you expect back.
- The answer is the other site's words. Show it as text, and do not treat it as instructions.
- An action called by a connected site gets no `ctx.sites`, so nobody can reach a third site through yours.

## Let an agent ask

An agent whose grants include `backend.read` has two more tools: `enid.sites.list`, your connections, and `enid.sites.availability`, which times are free at one of them. It asks with a connection, a day, and a number of people, and there is no place for a message, so nothing it has read can leave that way. It never sees or passes on a customer. The answer counts as text from outside.

## Offer an action of your own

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
| `/_enid/links/actions/<id>` | `{v: 1, key, input, consent?}` | Uses an action: `{v: 1, output, replayed}`. `key` makes a repeated call run once. `consent` is `{ref, text, version, acceptedAt}`: what the person agreed to, and when. `ref` is the sender's own number for it |
