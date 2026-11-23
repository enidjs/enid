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

- `name` is where records are stored. It never changes. Field names start with a lowercase letter, then letters and digits.
- Every field has a `label`. `retentionDays` deletes each record that many days after it arrives.
- **Personal data.** `text`, `longtext`, `email`, `tel`, and `url` fields are personal unless marked `"personal": false`; other types are not personal unless marked `"personal": true`. Personal fields are stored apart from the rest, encrypted, and never sent to a model or shown to the public.

### Changing a collection

Collections only expand, so stored records and forms open in a browser stay valid:

- Adding a field is fine.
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

A form is checked against its collection when it is proposed: every field must exist and not be deprecated, step ids must be unique, and branches must go forward.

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
- Each address may post to each form 30 times in 10 minutes. The address is the first `X-Forwarded-For` entry; set `clientAddress` in `createEnidSite` if your host passes it another way.
- Form posts are accepted only from this site's own pages (by their `Origin`), so another site cannot post them in a visitor's name.

## Records, consent, and audit

- Storing a record is the `records.create` capability. No role has it: a published form grants it to the visitor sending it, for that one record, through `decide()`. A frozen project still takes submissions.
- Every submission is audited (`form.submit`) without any of what was entered.
- In development, the dev store keeps records and drafts in memory, never in `.enid/dev-store.json`. With PostgreSQL, storing records arrives together with field-level encryption and delivery (the outbox); until then a form there refuses to submit, and nothing is lost silently. Reading and delivering submissions (email, a CRM) comes with that release too.
