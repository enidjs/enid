# Deals between sites: the messages

A plumber's site needs an electrician for Friday. An electrician's site answers with a price and a time. The plumber says yes, and both sites keep the same signed record.

**This does not work yet.** This page describes the messages, so that you can read them, question them, or write them in another language. No Enid site sends or takes them so far. What two sites can do today is on [Connect with another site](connected-sites.md).

## The three messages

| Format | Who sends it | What it says |
|---|---|---|
| `network/request@1` | The site that asks | What is needed, which days, which area, and until when it takes answers |
| `network/offer@1` | The site that makes the offer | A price and a time, open until a moment, and signed. Or a no |
| `network/deal@1` | Either | One signed step: `accept`, `agree`, `decline`, `done`, `cancel`, `dispute`, or `settle` |

They are `DealRequest`, `DealOfferInput`, and `DealStepInput` in `@enidjs/core`, with their answers beside them. Each refuses a member it does not know.

A request:

```json
{
  "id": "11111111-1111-4111-8111-111111111111",
  "what": "An electrician for two hours",
  "when": { "from": "2027-01-08", "to": "2027-01-08", "minutes": 120 },
  "area": "Quincy",
  "answerBy": "2027-01-05T17:00:00-05:00"
}
```

An offer, inside its message:

```json
{
  "id": "22222222-2222-4222-8222-222222222222",
  "request": "11111111-1111-4111-8111-111111111111",
  "price": { "amount": "180.50", "currency": "USD", "taxIncluded": true },
  "starts": "2027-01-08T09:00:00-05:00",
  "minutes": 120,
  "terms": "Labour only.\nParts are extra.",
  "openUntil": "2027-01-07T12:00:00-05:00"
}
```

- **The price is the whole price**, written as a person reads it: `"180"` or `"180.50"`, never cents, and never `"180.00"`. Work that costs nothing has the price `"free"`. An offer always says whether tax is in it.
- **An offer has one price and one time.** For a choice, send several offers.
- **An offer stays open** past the request's `answerBy`, so that offers can be compared side by side, and closes before the job starts.
- **A customer's details stay out.** `requestProblem` and `offerProblem` refuse text that looks like an email address or a phone number. They cannot recognize a name, a street, or a number spelled in an unusual way, so leave those out yourself. The details are [passed on](connected-sites.md#pass-on-a-customer) to the chosen business afterwards, with the customer's consent.
- **Each value has one spelling.** Ids are lowercase UUIDs. A day is `2027-01-08`, a time of day is `09:00`, and a moment has seconds and an offset, with `Z` for zero: `2027-01-08T14:00:00Z`. The schemas have the longest each text may be.

## How a deal goes

| It stands at | When |
|---|---|
| `offered` | The offer is made |
| `closed` | The asker said `decline`, or the maker did after a late `accept` |
| `accepted` | The asker said `accept`, and the maker has not answered yet |
| `agreed` | The maker said `agree` |
| `done` | Both said `done` |
| `cancelled` | One said `cancel`, and the other did not say `done` or `dispute` |
| `disputed` | One said `dispute`, or one said `done` and the other `cancel` |
| `settled` | Both said `settle` |

- **Nothing is agreed until the other site has confirmed it.** The answer to `accept` is the offering site's own signed `agree`, or a `decline` when the offer had run out or the time is gone. When that answer is lost, either site sends its step again. A repeated step changes nothing, and never makes a second deal.
- **Each side says once how the job ended**: `done`, `cancel`, or `dispute`. A job is done when both say so. Nobody can call off a job that the other side says is done: that is a dispute.
- **Nobody ends a dispute by cancelling.** It ends when both sides `settle`, after people have sorted it out. One `settle` from each side closes everything there was between them, for good.
- **Where a deal stands is worked out, never told.** Both sites work it out from the same signed steps (`dealState`), so they agree even when two messages cross. For that, a site sends its steps in the order it took them, and sends each one again until the other has recorded it. A step refused with `not_now` may only have arrived early.

## What is signed

A yes is a signature over the whole deal, word for word. Change a price or a comma, and it is another deal, which nobody said yes to.

1. **Write the deal** as JSON with these members: `type` (`"enid/deal-terms@1"`), `asker` and `maker` (each site's domain), `request`, and `offer`. Sort the members of every object by name, put no spaces between them, and leave out what is not set ([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)). `dealText` does this. What is hashed and signed is the text's UTF-8 bytes.
2. **Name the deal** by the SHA-256 of that text, in lowercase hex. The two examples above, from `plumber.example` to `electrician.example`, give `93840372aad2129de67db18ed28c7808b7314da63a0a5b82aa1251ef8250089b`.
3. **Sign each step** with the site's own [Ed25519 key](site-identity.md): the same kind of JSON, with `type` (`"enid/deal-step@1"`), `deal`, `side` (`asker` or `maker`), `step`, and `at`. `stepText` does this. The message carries `deal`, `step`, `at`, the `key` id, and the `signature`, the last two in base64url without padding. It does not carry the side: the receiver knows it from who signed.

Keep each text exactly as it came. Writing a time or an id another way changes what was signed.

## Safety

- The words in a request or an offer are another business's. Show them to a person, and never let them decide anything or tell an agent what to do.
- A format never changes once it is released. A new version gets a new name.
- There is no payment in these messages. The businesses invoice each other as they do now.
