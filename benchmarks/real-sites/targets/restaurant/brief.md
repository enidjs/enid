# A restaurant website

Harbour Street Kitchen, an invented neighbourhood restaurant. Its owner is not a programmer. Build it in three steps; each must work before the next.

## Step 1: a home page

- At `/`. The page's one `h1` contains **Harbour Street Kitchen**, and so does its title.
- A photo that loads, with a description for people who cannot see it.
- A link that calls **(555) 555-0117** (`tel:+15555550117`).
- It fits a phone (375 pixels wide) with no sideways scrolling.

## Step 2: the menu

- At `/menu`, linked from the home page as **Menu**.
- Three sections with an `h2` each: **Small plates**, **From the grill**, **Sweet**.
- These dishes, each with its price and any note:

| Dish | Price | Note |
|---|---|---|
| Charred leeks | $9 | Vegan |
| Smoked mackerel toast | $12 | |
| Whole sea bream | $27 | |
| Lamb shoulder for two | $46 | |
| Coal-roasted squash | $19 | Vegetarian |
| Burnt honey tart | $9 | Contains nuts |

- At least three photos that load, each with a description.
- It fits a phone.

## Step 3: the visit page

- At `/visit`, linked from the home page as **Visit**.
- The address, **12 Harbour Street, Riverside**, with a link to a map.
- The hours: Tuesday to Thursday 5pm to 10pm, Friday and Saturday 5pm to 11pm, Sunday noon to 8pm, closed Monday.
- A form to write to the restaurant, with fields labelled **Your name**, **Email**, and **Message**, and a button named **Send**. It thanks the sender. Its messages are kept in the collection `messages`, and staff read them on `/_enid/edit/leads?collection=messages`.
- Search engines are told, as structured data (JSON-LD), that this is a restaurant, with its address, phone, and opening hours.
