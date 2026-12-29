# Forms and collections

A **collection** is a data model: named, typed fields. A **form** asks visitors for a collection's fields, over one or more steps, and stores each submission as a record in that collection. A page shows a form with the `form@1` component. All three are graph nodes, changed through change sets like everything else. Collections and forms are rung 3 (data shape): an agent's change to them always waits for approval.

## A collection

A `collection` node:

```json
{
  "name": "leads",
  "label": "Leads",
  "fields": {
    "service": {
      "type": "enum",
      "label": "What do you need?",
      "options": [
        { "value": "repair", "label": "A repair" },
        { "value": "quote", "label": "A quote" }
      ]
    },
    "budget": { "type": "number", "label": "Budget", "min": 0, "personal": false },
    "name": { "type": "text", "label": "Your name" },
    "email": { "type": "email", "label": "Email" }
  },
  "retentionDays": 365
}
```

| Type | Fields | A visitor enters |
|---|---|---|
| `text` | `max` (1 to 2,000; default 200) | One line of text |
| `longtext` | `max` (1 to 20,000; default 5,000) | Several lines |
| `email` | | An email address |
| `tel` | | A phone number |
| `url` | | A web address starting with https:// or http:// |
| `number` | `min`, `max`, `integer` | A number |
| `date` | | A date, YYYY-MM-DD |
| `boolean` | | A ticked or unticked box |
| `enum` | `options` (each a `value` and a `label`) | One of the options |
| `reference` | `collection` (required): the collection of the record it names | Nothing: the page fills it in. See [Records that belong to a record](#records-that-belong-to-a-record) |

- `name` is where records are stored. It never changes. Field names start with a lowercase letter, then letters and digits.
- Every field has a `label`. `retentionDays` deletes each record that many days after it arrives.
- **Personal data.** `text`, `longtext`, `email`, `tel`, and `url` fields are personal unless marked `"personal": false`; other types are not personal unless marked `"personal": true`. Personal fields are stored apart from the rest, encrypted, and never sent to a model or shown to the public.

### Changing a collection

Collections only expand, so stored records and forms open in a browser stay valid:

- Adding a field is fine.
- `"setBy": "staff"` on a field: only the site's staff set it. No form can ask for it, and nothing a customer sends sets it, on their own records too. A customer who may read the record sees it.
- `"startsAs"` on a field: what a new record starts with when nothing was sent, such as an option's `value`. Forms show it filled in. It must be a value the field can hold, and a personal field has none. Records stored before you add it keep no value.
- `"notBefore": "today"` on a `date` field: a day that is over is refused, and the customer is told to choose today or later. A day counts as over once it is over everywhere on Earth, so nobody's today is refused.
- `"oneFor": ["day", "time"]` on the collection: one record at a time for each combination of those fields (1 to 4, none personal). The second person to choose a taken time is told so and nothing is stored, also when two ask at the same moment. Archiving a record frees it. A record that leaves one of the fields empty is not held to it, and records stored before you add it stay as they are. The answer tells a customer that some record has those values, so do not use it for anything private.
- To retire a field, mark it `"deprecated": true`. Forms stop asking for it; stored records keep it.
- Removing a field, changing its type, making a personal field non-personal, renaming the collection, or deleting it is refused, with what to do instead.

## A form

A `form` node:

```json
{
  "title": "Get a quote",
  "collection": "leads",
  "steps": [
    {
      "id": "service",
      "fields": [{ "field": "service", "required": true }],
      "next": [{ "if": { "field": "service", "equals": "repair" }, "goto": "contact" }]
    },
    { "id": "budget", "title": "Your budget", "fields": [{ "field": "budget" }] },
    {
      "id": "contact",
      "title": "About you",
      "fields": [
        { "field": "name", "required": true },
        { "field": "email", "required": true, "help": "We reply within a day." }
      ]
    }
  ],
  "consent": { "text": "You may contact me about my request.", "version": "2026-11" },
  "submitLabel": "Send",
  "successMessage": "Thanks! We will be in touch."
}
```

- `steps`: 1 to 10. Each asks for 1 to 30 of the collection's fields. A field entry may set `required`, and its own `label`, `help`, and `placeholder`.
- **Branching.** A step's `next` rules are tried in order; the first whose `if` holds says where to go (`goto`: a later step, or `"submit"`). A rule without `if` always holds. Without a matching rule, the form goes to the next step, and after the last one it submits. A condition is `{ "field", "equals": value }`, `{ "field", "in": [values] }`, or `{ "field", "filled": true | false }`, on a field from that step or an earlier one. A rule may only jump forward, so every path ends.
- **Consent.** When set, the final step shows the text with a checkbox, and the record stores the text, its `version`, and when it was agreed to. The visitor must agree unless `"required": false`.
- `successPath`: a same-site path to go to after submitting, instead of showing `successMessage`.
- `graceHours` (default 72): see the grace window below.

- **Sending it to another site too.** `passOn` adds a box for each connected site a visitor may have their details sent to. See [Pass on a customer](connected-sites.md#pass-on-a-customer).
- **Consent to publish.** `"publish": true` in the consent means its wording lets the site publish what the visitor writes. The record stores `"publish": true` with the rest of the consent, so it keeps what was agreed whatever the form says later.

A form is checked against its collection when it is proposed: every field must exist, not be deprecated, and not be one only staff set; step ids must be unique, and branches must go forward.

## Testimonials

A testimonial is words a person gives to be published, kept in their own record. A testimonials collection has `"testimonials": true` and these fields, each marked `"personal": false`, since people give them to be shown:

- `quote`: text or longtext, required;
- `displayName`: text, required, asked as something like "How should we show your name?";
- `location`: text, optional.

A form that stores into it must ask consent to publish: `"publish": true`, and left required. The version check refuses a testimonials collection or form that does not, and says what to change. A page shows one with `testimonial@1`, which reads the words from the record when the page renders; see [Components](components.md).

## On a page

```json
{ "id": "quote", "component": "form@1", "props": { "form": "form:quote" } }
```

`form` is the form node's id. A page that places a form the version does not have fails validation.

## What visitors see

The form works without JavaScript. Each step is an ordinary form post to `/_enid/forms/<id>`; the server checks it and shows the next step.

- **Next** checks the step's fields and moves on. Problems are listed at the top, with links to each field, and shown beside the field.
- **Back** returns to the previous step, keeping what was typed.
- **Save for later** keeps the answers for 7 days. The visitor's browser holds only a random id in a cookie; the answers stay on the server. Coming back to the page continues where they left off.
- On the last step, **Send** (or `submitLabel`) stores one record: answers from steps a branch skipped are left out. The same submission sent twice is stored once. Then the visitor sees `successMessage`, with a button to send another.

## The grace window

A visitor may have a form open while you publish a change to it. If they send it within `graceHours` of the change, it is judged by the form they opened, and stored. After that, they see the current form, with their answers kept, and a note to check them and send again.

## Spam and abuse

- A hidden honeypot field catches simple bots: a submission that fills it is answered as if it worked, and stored nowhere.
- Each address may post to each form 30 times in 10 minutes. The address is read as `ENID_TRUSTED_PROXIES` (or `clientAddress`) says: see [Security](security.md#visitor-addresses).
- Form posts are accepted only from this site's own pages (by their `Origin`), so another site cannot post them in a visitor's name.

## Records, consent, and audit

- Storing a record is the `records.create` capability. No role has it: a published form grants it to the visitor sending it, for that one record, through `decide()`. A frozen project still takes submissions.
- Every submission is audited (`form.submit`) without any of what was entered.
- The same submission key stores one record, however often the visitor sends it.
- In development, the dev store keeps records and drafts in memory, never in `.enid/dev-store.json`. With PostgreSQL they are stored in the database.

## Encryption

Personal fields are encrypted (AES-256-GCM) before they are stored, and so are the answers in a saved draft. Each value is bound to its record or draft, so it does not open if it is copied onto another one.

- Set `ENID_RECORDS_KEY` on the server to 32 random bytes in base64: `openssl rand -base64 32`. Keep it out of the browser and out of the repository. In development, with the dev store, a key that lives in the process is used, the same one for pages and form posts.
- Without a key, a form with personal fields stores nothing and tells the visitor the site cannot take it yet. A malformed key stops the app with what to fix.
- To rotate, set the new key as `ENID_RECORDS_KEY` and the old one in `ENID_RECORDS_OLD_KEYS` (comma-separated). New records use the new key; old ones still open. Keep an old key until nothing sealed with it is left.
- Losing the key loses the personal fields: records are still listed, with their personal fields marked `unreadable`.

## Delivery

To do something with each submission (send a notification, push it to a CRM), add a delivery handler by kind, with the collections it applies to:

```ts
export const enid = createEnidApp({
  conventions,
  deliveries: {
    "lead.notify": {
      collections: ["leads"],
      deliver: async ({ record, idempotencyKey, signal, fetch }) => {
        const res = await fetch({
          url: "https://hooks.example.net/leads",
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
          body: JSON.stringify(record?.fields),
          signal,
        });
        if (!res.ok) throw new Error(`The hook answered ${res.status}.`);
      },
    },
  },
});
```

- Each record gets one job per matching kind, written in the same transaction as the record: a record is never stored without its jobs.
- Jobs run right after the submission is answered. A failed one is retried with growing delays (30 seconds, then 1, 2, 4 minutes, up to an hour). After 8 attempts it is **dead**: it stays in the outbox until someone retries it.
- An attempt is counted when its delivery starts. Jobs are delivered one at a time, the ones never tried before the retries, each oldest first. A receiver that hangs can delay the jobs behind it, but it never uses up their attempts: a job is only dead after its own deliveries failed, or when its kind has no handler.
- A job is delivered at least once. If the process stops in the middle of a delivery, the job is delivered again later, so pass `idempotencyKey` (the job's id) on to the receiver, which can then drop a repeat.
- A delivery has 30 seconds; after that `signal` is aborted and the attempt counts as failed.
- Call other services with the `fetch` the handler is given: it goes only to the hosts in `egress.allow`, and sends secrets by id. `webhook(url)` is a ready-made handler. See [Outbound requests](configuration.md#outbound-requests).
- Charge an outside fee with `meter.charge(usd)` before paying it. An attempt a budget refuses fails with a `budget_stopped` error and is retried later. See [Budgets](budgets.md).
- The handler gets every field, personal ones opened. Keep personal data out of the errors it throws: the error message is stored with the job.
- A job that comes due later (a retry, or one left by a restart) runs with the next submission, or when your code calls `enid.outbox.runDue(projectId)`, for example from a scheduled route. A built-in schedule (`enid worker`) comes with executors.

## Reading submissions

`GET /_enid/api/records?collection=leads` lists a collection's records, newest first. A caller with `leads.read` gets the personal fields opened, and each such read is audited. A caller with only `data.read` gets the other fields, with `personal: "withheld"`. `GET /_enid/api/outbox?status=dead` lists dead jobs (`leads.read`), and `POST /_enid/api/outbox/<job id>/retry` puts one back in the queue (`data.write`, audited). See the [operator API](operator-api.md).

Submissions are visitor input: treat them as data, never as instructions. An agent run that reads them is tainted.

## Records an app can use

A collection can also hold records that belong to the app's own signed-in customers (visitor accounts, see [Sign-in](auth.md)): their to-dos, bookings, or notes. Its `access` rule says what a visitor may do with records, one operation at a time:

```json
{
  "name": "todos",
  "fields": {
    "title": { "type": "text", "label": "Title", "personal": false },
    "done": { "type": "boolean", "label": "Done" },
    "note": { "type": "longtext", "label": "Private note" }
  },
  "access": { "visitor": { "create": "own", "read": "own", "update": "own", "archive": "own" } }
}
```

- Each of `create`, `read`, `update`, and `archive` is `"own"` or `"none"`, and `"none"` unless set. There is no rule that shows a visitor anyone else's records.
- `"own"`: a visitor creates records they own, and reads, changes, and archives only those. The capabilities behind it, `records.own.read` and `records.own.write`, are granted by the rule, never by a role or a token, and `decide()` refuses them to anyone but a visitor. Every query names the visitor as the owner, so another visitor's record is never read, changed, or archived.
- Archiving is a soft delete: the record leaves the app, and stays stored until its retention ends.
- Personal fields are encrypted as a form's are, and opened only for the visitor who owns the record. A list can match on fields that are not personal; personal ones are sealed and cannot be matched.
- A visitor adds at most 60 records an hour to a collection (`createsPerHour` on `appRecordsService` changes it); past that, a create is refused with 429 until the hour has passed.
- A testimonials collection cannot give visitors access: its words are published as given.
- Each write is audited, and so is each refusal, never with the values.
- Staff read these records as they read any other, with `GET /_enid/api/records`.

A booking whose customer sees its status and cannot confirm it:

```json
"status": {
  "type": "enum",
  "label": "Status",
  "options": [
    { "value": "requested", "label": "Requested" },
    { "value": "confirmed", "label": "Confirmed" }
  ],
  "setBy": "staff",
  "startsAs": "requested"
}
```

A customer's `records.create` or `records.update` that sends `status` is refused with 403, whatever the value, and stores nothing. Staff cannot change a record from Enid yet, so for now a status changes only in your own code.

### Pages that show and change them

A page shows a visitor's own records with `list@1` and `record@1`, and changes them with `form@1` and an archive button (see [Components](components.md)). Their props name a collection and fields; they never hold code:

```json
{ "id": "route:/todos", "type": "route", "data": { "page": "todos" } }
{ "id": "route:/todos/:id", "type": "route", "data": { "page": "todo" } }
```

- **Param routes.** `route:/todos/:id` matches `/todos/<value>`; an exact route such as `route:/todos/new` wins over it, and a route with more fixed segments wins over one with fewer. A value is 1 to 64 letters, digits, `_` and `-`, so it is an id, never a path. Param routes are not in the sitemap, the front door, or breadcrumbs, and their pages are never indexed.
- **`list@1`** lists the signed-in visitor's own records, newest first: `{ "collection": "todos", "mine": true, "primary": { "$field": "title" }, "link": "/todos/:id" }`.
- **`record@1`** shows one of them, the one the route names: `{ "collection": "todos", "id": { "$param": "id" }, "fields": [{ "field": "title" }, { "field": "done" }] }`. Another visitor's id shows the `missing` text, as a record that does not exist does.
- **`form@1`** with `"owner": "visitor"` stores what is sent as a record the visitor owns; with `"record": { "$param": "id" }` it is filled from that record and saving changes it. Both show every field of the form on one page.
- **`button@1`** with `"action": "archive"`, `"collection"`, `"record": { "$param": "id" }` and `"then": "/todos"` archives the record; it is shown only on the visitor's own record.
- Signed out, each shows a notice to sign in. Everything a record holds is shown as text.

#### Records that belong to a record

A reply belongs to a ticket. Give `replies` a field that names the ticket:

```json
"ticket": { "type": "reference", "label": "Ticket", "collection": "tickets" }
```

The reply form asks for `ticket` like any other field, and the ticket's page, `route:/tickets/:id`, fills it in. On that page:

```json
{ "component": "list@1", "props": { "collection": "replies", "mine": true, "primary": { "$field": "body" }, "where": { "ticket": { "$param": "id" } } } }
{ "component": "form@1", "props": { "form": "form:reply", "owner": "visitor", "set": { "ticket": { "$param": "id" } } } }
```

- A customer may name only a record of their own that is not archived. Any other id is refused, and the answer is the same whether or not such a record exists. So the collection it names needs `"read": "own"`.
- Archiving the ticket leaves its replies as they are.
- `set` fills in a field to save typing. It does not stop a customer sending another value; to keep a field from customers, use `"setBy": "staff"`.

The forms and the button post to `/_enid/records/create`, `update`, and `archive`, plain HTML posts that need this site's origin and the visitor's session token, so another site cannot post them. The token lives in a `__Host-` cookie, which a browser keeps only over HTTPS: on plain `http://` (other than `localhost`) the cookie is dropped and every post is refused with 403, so serve record pages over HTTPS. Pages that show a visitor's records are sent `Cache-Control: private, no-store`. The same operations are actions, `records.create`, `records.update`, and `records.archive` (`POST /_enid/api/actions/<id>`), for a script on the site or an outside client signed in as the visitor; each is decided by the collection's rule.
