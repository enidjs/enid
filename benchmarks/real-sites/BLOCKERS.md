# What blocked each build

The first pass, on 2026-12-22, with Enid 0.2.2 (`fd8b6d3`), using only the documentation and the tools a newcomer's agent has.

| Target | Checks passed | Security probes | Steps done |
|---|---|---|---|
| Restaurant website | 13 of 15 | 5 of 5 | 2 of 3 |
| Booking app | 4 of 17 | 1 of 6 | 0 of 3 |
| Helpdesk with roles | 2 of 18 | 1 of 8 | 0 of 3 |

In the order they stop a build:

| # | What was needed | What happened | Stops |
|---|---|---|---|
| 1 | A customer signs up in a browser | Nothing happens after **Email me a link**. The browser says: `Loading the script '/_enid/auth/client.js' violates the following Content Security Policy directive: "script-src 'nonce-…' 'strict-dynamic'"`. The site's page policy replaces the sign-in page's own | Booking, helpdesk: everything after the first page |
| 2 | A page shows what was just sent | In development, the thank-you message never appears, and a customer's own personal fields are blank on their page. Pages and form posts each make their own development key | All three |
| 3 | A list shows **2:00 pm**, as the form did | It shows `14-00`, the stored value | Booking, helpdesk |
| 4 | A status only staff set, that starts as **Requested** | `Unrecognized keys: "setBy", "startsAs"`. A collection has no rule for who sets a field, and no starting value | Booking, helpdesk |
| 5 | Staff change a record: confirm, assign, solve | No staff screen, operator API route, or action changes a record | Booking, helpdesk |
| 6 | A day in the past is refused | `Unrecognized key: "notBefore"`. A date field takes any date | Booking |
| 7 | A time is booked once | `Unrecognized key: "oneFor"`. Nothing makes a record the only one of its kind | Booking |
| 8 | A reply belongs to a ticket | `Instance "ticket-replies" (list@1) prop "where.ticket": Invalid input`. No field refers to another record, and a list or form cannot use the page's own record | Helpdesk |
| 9 | Staff answer a customer | Staff cannot create a record, and a customer reads only records they own | Helpdesk |
| 10 | A screenshot on a ticket | `Invalid discriminator value. Expected 'text' \| 'longtext' \| …`. No field holds a file | Helpdesk |
| 11 | Known issues anyone can read | `Instance "help-issues" (list@1) prop "mine": Invalid input: expected true`. Only the owner of a record reads it on a page | Helpdesk |
| 12 | Staff see who wrote a ticket | The staff screen and `GET /_enid/api/records` do not name the customer | Helpdesk |
| 13 | Search engines are told the opening hours | `Page "visit" seo.structured.type: Invalid discriminator value. Expected 'article' \| 'faq' \| 'service' \| 'product'`. The site-wide `LocalBusiness` is set in code and has no hours | Restaurant |

## The score since

| Change | Restaurant (15) | Booking (17) | Helpdesk (18) | Together (50) |
|---|---|---|---|---|
| The first pass | 13 | 4 | 2 | 19 |
| 1: the sign-in page runs its script | 13 | 10 | 5 | 28 |
| 2 and 3: pages open what forms sealed; lists show labels | 14 | 11 | 7 | 32 |
| 4: only staff set a field; it starts as the collection says | 14 | 13 | 8 | 35 |
| 6 and 7: no day that is over; one booking for each time | 14 | 16 | 8 | 38 |
| 8: a reply belongs to a ticket | 14 | 16 | 10 | 40 |
| 12: staff see who wrote a ticket | 14 | 16 | 11 | 41 |

## Smaller things that cost time

- `create-enid-app --template app` brings a to-do list that cannot be removed: `Deleting collection "collection:todos" would separate its stored records from the site`, even when it never held one.
- One mistake in a collection is reported three times, and two are misleading: `Form "form:book" stores into collection "bookings", which does not exist.` It exists; the change to it was refused.
- An option's stored value cannot be a time such as `09:00`: `Option values are lowercase letters, digits, and dashes.`
- A page's `title`, `description`, and `seo` are three operations. Replacing them together is refused, because it would drop the page's `slots`.
- Customer accounts need `visitors: { signUp: true }` in `enid/site.ts`. Only the `app` template has it, and it is code: a hosted site that is content only cannot turn it on.
- Nothing in a site's content can send an email, such as a booking's confirmation. Delivery handlers are code.
