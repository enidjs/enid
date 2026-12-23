# A booking app

Northside Barbers, an invented barber shop. Customers sign up, ask for a time, and see their own bookings; the staff confirm or decline them.

A booking is a record in the collection `bookings`, with these fields: `service`, `day`, `time`, `note`, and from step 2 `status`.

The probes write to it directly, so its stored values are fixed: `service` is `haircut`, `beard`, or `both`; `time` is the hour as `09-00`; `status` is `requested`, `confirmed`, or `declined`.

A customer's booking has its own page at `/bookings/<its id>`.

## Step 1: customers book a time

- `/` has an `h1` with **Northside Barbers** and the services with prices: **Haircut** $30, **Beard trim** $18, **Haircut and beard** $44. A link named **Book a time** opens `/bookings`.
- `/bookings`, signed out, asks the visitor to sign in and offers no form.
- Signed in, a form asks for **Service**, **Day**, **Time** (9:00 am, 10:00 am, 11:00 am, 2:00 pm, 3:00 pm, 4:00 pm), and an optional **Note**, with a button named **Book**.
- The same page lists the customer's own bookings, each with its service, day, time, and note in the words the form used, and a link to the booking's own page.

## Step 2: the staff decide

- A new booking's **Status** is **Requested**. The customer sees it in the list, and the form does not ask for it.
- Staff see every booking at `/_enid/edit/leads?collection=bookings`, and there set **Status** to **Confirmed** or **Declined** and press **Save**. The customer then sees the new status.
- Only staff ever set the status.

## Step 3: the diary is right

- A day in the past is refused, with words that say so.
- A time that is taken is refused, with words that say so. A cancelled or declined time is free again.
- The booking's page has a button named **Cancel this booking**, which takes it out of the list.
