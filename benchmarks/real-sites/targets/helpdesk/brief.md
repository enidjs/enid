# A helpdesk with roles

Lantern Support, an invented software company's helpdesk. Customers open tickets and follow them; staff answer; some staff only look.

The roles are Enid's own: an **editor** works on tickets, a **viewer** only reads them, and a customer sees only their own.

A ticket is a record in the collection `tickets`, with `subject`, `details`, `urgency`, and from step 2 `status` and `assignee`. A reply is a record in the collection `replies`.

The probes write to them directly, so some names and values are fixed: `status` is `open`, `waiting`, or `solved`; a reply's fields are `ticket` (the ticket it belongs to) and `body`. A ticket has its own page at `/tickets/<its id>`.

## Step 1: customers open tickets

- `/tickets`, signed out, asks the visitor to sign in.
- Signed in, a form asks for **Subject**, **Details**, and **Urgency** (Low, Normal, Urgent), with a button named **Open a ticket**.
- The same page lists the customer's own tickets, each with its subject and urgency, and a link to the ticket's own page, which shows its details.

## Step 2: staff work on them

- Staff see every ticket at `/_enid/edit/leads?collection=tickets`, with who wrote it (their email address).
- A new ticket's **Status** is **Open**. An editor sets it to **Waiting** or **Solved**, sets **Assignee** to a name, and presses **Save**. The customer sees the new status.
- A viewer sees tickets and changes nothing. A customer changes neither field.

## Step 3: they talk, and everyone can look things up

- On the ticket's page the customer adds a **Reply** with a button named **Send reply**, and sees the replies to that ticket, and to no other.
- A staff reply appears on the customer's ticket.
- The ticket's page takes a picture (a field labelled **Screenshot**), which its customer and the staff can see and nobody else can.
- `/help`, for anyone: an `h1`, and a list of known issues kept as records in the collection `issues`, which staff add and change without changing the page.
