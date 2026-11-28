# Facts

A fact is a sourced, reviewed statement that a page shows by key: a rate, a price, a guarantee, a licence number. Regulated statements live only in facts, so each one has a source, a reviewer, and a date by which it is reviewed again.

## A fact

```json
{
  "key": "apr.min",
  "statement": "Rates start at 5.99% APR for qualified borrowers.",
  "status": "approved",
  "source": { "url": "https://example.com/rates", "title": "Rate sheet", "retrievedAt": "2026-11-01" },
  "reviewer": "Dana Lee, compliance",
  "reviewBy": "2027-05-01",
  "scope": { "state": "texas" }
}
```

- A fact is a `fact` node, versioned with the rest of the site: it is previewed, published, and rolled back like a page.
- `key`: lowercase letters, digits, `.`, `_`, and `-`, unique in the site. Pages refer to the key.
- `status`: `draft`, `approved`, or `retired`. An approved fact needs `source` (an `https://` address and the day it was read), `reviewer`, and `reviewBy`.
- `reviewBy`: after this day the fact is **stale**. Pages that already show it keep it, but a change that newly shows it, or that touches a page showing it, is refused until someone reviews it and sets a new date.
- `scope`: the combination it is specific to (see below).

A change to a fact is classed as data. An agent can propose one but never publishes it alone, at any autonomy level: a person approves it. Editors and above publish facts as they publish pages.

## On a page

```json
{ "id": "rate", "component": "fact@1", "props": { "fact": "apr.min" } }
```

`fact@1` shows the statement as text, as a paragraph or, with `"as": "span"`, within a line. A page may show only approved facts: a change that shows a draft, retired, missing, or stale fact is refused, and so is retiring or deleting a fact that a page shows. Should a page show a fact that is not approved anyway, nothing is rendered in its place.

**Through a composite.** A composite component can pass one of its props to `fact@1` (`"fact": { "$prop": "key" }`). The key a page gives that prop, or the prop's default when the page leaves it out, is checked as if the page placed `fact@1` itself, nested composites included. A composite whose default names a fact that is not approved is refused. So is a change to a composite that would make a page show a missing or unapproved fact. Facts shown through a composite count toward a combination page's minimum.

## The content policy

The node `policy:content` lists the site's regulated terms and the limits for combination pages:

```json
{
  "regulatedTerms": ["APR", "guaranteed", "FDIC", "% off"],
  "programmatic": { "minFacts": 3, "weeklyCap": 50 },
  "forbiddenTerms": ["cheapest", "best in town"],
  "claims": [{ "name": "phone", "current": "0113 496 0000", "outdated": ["0113 496 0999"] }]
}
```

- Page text that contains a regulated term is refused, with the instance that says it: its title, description, SEO fields, and the props of every instance, rich text included. Say it with an approved fact and `fact@1` instead. A composite component is checked as it shows when placed with no props: its own text, its defaults, and the composites it nests. A change to a composite also re-checks the pages that use it, and words it now puts on one of them are refused, naming the composite.
- Terms match whole words, ignoring case (`APR` matches "Low APR" but not "April"). A term that starts or ends with a symbol, such as `% off`, matches wherever it appears. Terms are plain text, never patterns. Text is read as a reader sees it, so `che­apest` with a hidden hyphen, or with a Cyrillic "с", still matches: every run of white space, and each character that shows as a space (a Hangul filler), is one space; characters that show nothing (soft hyphens, zero-width spaces and joiners, bidi controls) are ignored; compatibility forms are folded; accents and other combining marks are ignored (`cafe` matches "café"); and in a word with any Latin letter, look-alike letters (Cyrillic, Greek, Armenian, and Latin small capitals, in either case) read as Latin. A word wholly in another script is read as itself, so a Cyrillic or Greek site's own words are never misread as Latin ones. Text that a reader could read differently from the checks (a bidi control, or look-alike letters in or among Latin words) is a quality warning, `text.unclear`, which holds an agent's change for a person. `text@1` instances side by side set `as` to `span`, `strong`, `em`, `small`, or `code` read as one text. A page's words include what its composites render: their own text and their defaults, where they are placed. A page whose composites nest more than 32 deep, or expand into more than 20,000 parts, is refused (`composite.too_large`), never checked in part.
- **Forbidden terms** are never said: a changed page whose words use one is refused, with a fix. Its words are all of them, at any depth: the title, description, and SEO text, every text prop, and each rich-text block read whole, so a word split across bold and plain runs is still one word. Addresses, ids, and option values are not words (a value with no spaces under a key such as `href`, `id`, `variant`, or `type`): forbidding "free" does not refuse a link to `/free-quote`. Words under such a key, with spaces between them, are read, and so is anything under it that is not a single string. A page too large to read whole (more than 50,000 pieces of text) is refused, never passed unread.
- **Claims** the site makes in more than one place must agree. List each one's current wording and the outdated ones: a changed page that still states an outdated wording is refused, and told the current one. A claim stated once, as a fact shown with `fact@1`, always agrees.
- Forbidden terms and outdated claims match like regulated terms: whole words, ignoring case, plain text.
- The policy is a security-class node: owners and admins change it, with step-up. A change to it lists, as warnings, the pages its regulated terms, forbidden terms, and outdated claims would now refuse. A changed page is checked whole, so those pages must be fixed when they next change.

## Combination pages

A programmatic page for one combination, such as roofing in Texas, says so:

```json
{ "title": "Roofing in Texas", "combination": { "state": "texas", "service": "roofing" }, "slots": { "main": ["..."] } }
```

- It is indexed only if it shows at least `minFacts` (default 3) approved, current facts whose `scope` is exactly its combination. Otherwise publishing it is refused unless it sets `"noindex": true`: consolidate it into a broader page, add facts, or publish it unindexed.
- `"noindex": true` on any page sends `robots: noindex, follow`, so search engines leave the page out but follow its links.
- At most `weeklyCap` (default 50) combination pages are published in any 7 days, counted from the published history when the change is proposed and again when it is published.
- A combination has 1 to 4 dimensions, with lowercase names and values (`new-york`).
