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

- Page text that contains a regulated term is refused, with the instance that says it: its title, description, SEO fields, and the props of every instance, rich text included. Say it with an approved fact and `fact@1` instead. A composite component is checked as it shows when placed with no props: its own text, its defaults, and the composites it nests. A change to a composite also re-checks the pages that use it, whatever else the change touches: each use of a regulated, forbidden, or outdated term it adds to one of them is refused (or held, if it only reads that way), naming the composite. Uses the page already had are counted, so they hide no new one.
- Terms match whole words, ignoring case (`APR` matches "Low APR" but not "April"). In scripts written without spaces (Chinese, Japanese, Thai, Lao, Khmer, Burmese) a term needs no word boundary, and their letters are a boundary for a Latin term beside them ("実質年率APRで" says `APR`). A symbol that folds into letters or digits ends a word (`Guaranteed™`, `cheapest¹`, `APR²`), and so does every modifier letter that folds into a letter, such as a superscript or subscript (`cheapestᵃ`, `Guaranteedª`, `cheapestꟲ`), and every letter that looks like punctuation (the click letters `ǃ`, the glottal stop `ʔ`, the saltillo `ꞌ`, the sinological dot `ꞏ`, the modifier apostrophe `ʼ`, the ʻokina). A term that starts or ends with a symbol, such as `% off`, matches wherever it appears. Terms are plain text, never patterns.
- Text is read two ways. **The plain reading** is the text as it shows: each run of white space, and each character that shows as a space (a Hangul filler, the Braille blank), is one space; characters that show nothing (soft hyphens, zero-width spaces and joiners, bidi controls, the Arabic tatweel) are ignored; compatibility forms are folded (full-width letters read as plain ones). Letters and their accents are kept, so every site's own words, in any script, read as themselves (`ano` does not match "año"). A term in the plain reading is refused, as above.
- **The loose reading** also reads look-alike letters as the Latin letter they look like (from Cyrillic, Greek, Armenian, Cherokee, and Lisu, and Latin small capitals, in either case), and ignores the accents on Latin and look-alike letters (marks on other letters, such as Hindi vowel signs, are kept). A term found only in the loose reading, or only where two pieces of text meet (a span beside a link, two instances side by side, a composite's parts beside the text around it), is a warning, `policy.unclear`: it holds an agent's change for a person, who can approve it as it is. Each use is counted where it stands (its term, the text it is in, a page field by its path such as `seo.title` or an instance's prop by the instance's id, and the words around it there), so a change answers for each use it adds or moves to another text, never for the uses it leaves where they were. A use where two pieces meet is counted by where both pieces are and the words on both sides. An instance keeps its words wherever it moves on the page, even if its component changes: moving it is not a new use. So `сheapest` with a Cyrillic "с", or "chea" in one instance beside "pest" in the next, waits for a person. Other look-alike letters are not read as Latin, but a word that mixes them with Latin letters is held as unclear (below).
- A site whose own words would read as a term in the loose reading says so with `ownLetters`: `{ "ownLetters": { "accents": true, "scripts": ["Cyrillic"] } }`. With `accents`, the accents a language writes on Latin letters read as themselves (grave, acute, circumflex, tilde, macron, breve, dot above, diaeresis, hook above, ring, double acute, caron, horn, comma below, cedilla, ogonek: a Turkish site's "şık" is not "sik"); a dot above `i` or `j`, which shows nothing, and any other mark, such as a dot or line below, are still ignored, so a Vietnamese or Yoruba word written with a dot below that reads as a term without it is still held; with `scripts` (any of `Cyrillic`, `Greek`, `Armenian`, `Cherokee`, `Lisu`), a word wholly in one of them reads as itself (a Russian site's "сор" is not "cop"). The cost is that such a word, written to look like a Latin term (or a term written with those accents), is no longer held; a word that mixes scripts still is, as unclear.
- Text that a reader could read differently from the checks is a quality warning, `text.unclear`, which holds an agent's change too: each bidi control, each word whose letters are in more than one script (Latin beside Han, kana, Hangul, or Bopomofo is one way of writing, the micro and ohm signs are not a script, and letters that look like punctuation, such as the ʻokina in "Hawaiʻi", part words), in any prop, list items included.
- A page's words include what its composites render: their own text and their defaults, where they are placed. A page whose composites nest more than 32 deep (as rendering allows), or expand into more than 100,000 pieces (each copy an outlet places counts) or 2,000,000 characters (every string counts, ids and addresses too, and each copy of a bound default), is refused (`composite.too_large`), never checked in part.
- **Forbidden terms** are never said: a changed page whose words use one is refused, with a fix. Its words are all of them, at any depth: the title, description, and SEO text, every text prop and each string in a list prop, and each rich-text block read whole, so a word split across bold and plain runs is still one word. Addresses, ids, and option values are not words (a value with no spaces under a key such as `href`, `id`, `variant`, or `type`): forbidding "free" does not refuse a link to `/free-quote`. Words under such a key, with spaces between them, are read, and so is anything under it that is not a single string. A page too large to read whole (more than 50,000 pieces of text) is refused, never passed unread.
- **Claims** the site makes in more than one place must agree. List each one's current wording and the outdated ones: a changed page that still states an outdated wording is refused, and told the current one. A claim stated once, as a fact shown with `fact@1`, always agrees.
- Forbidden terms and outdated claims match like regulated terms: whole words, ignoring case, plain text.
- The policy is a security-class node: owners and admins change it, with step-up. A change to it lists, as warnings, the pages its regulated terms, forbidden terms, and outdated claims would now refuse. A changed page is checked whole, so those pages must be fixed when they next change.

### The agent text backstop

While the policy names any term, an agent's change to what a page shows waits for a person (`policy.review`, a warning). That is the default, `"always"`: a person reads the change before it is published. It reads every string, number, and true-or-false value a page holds, each with where it sits by structure (the components it is inside, their slots, and the prop), so it holds new text, text removed, the same text in a new order (two pieces that now meet), and the same text moved to another component, prop, or slot. Control characters show nothing and are dropped before any check. It also holds a route or redirect pointed at another page, and a change to anything else on a node the checks read. Two things are not read: a rich-text node's type and a heading's level, and a prop whose values the component fixes as an enum or a literal (a tone, a size, an icon name), which chooses among words the code wrote, not an agent's. A true-or-false prop is read, since it can show or hide text. A change whose reading is the same, such as new ids for the same words, is not held. A person's change is never held (the warning shows, but holds nothing). On a site with a policy, an L2 agent's low-risk fixes wait too.

A site that wants its agents to publish ordinary text on their own sets `"unusual"`. Then an agent's change waits only when its new text has a character outside the site's usual writing, or when the text's skeleton reads as a policy term.

**The site's usual writing** is an allowlist. For Latin, it is A–Z with the usual accents, read with their marks as one letter, plus ß æ œ ø ł đ ð þ ı ħ ŋ ª º, the ʻokina, and the modifier apostrophe (no dot above i or j, no repeated mark). For other scripts, it is their letters and own marks that NFKC leaves as they are, with no modifier letters but the kana long-vowel mark. In any script it also allows ASCII; a line break or tab; the no-break, narrow no-break, and thin spaces; the soft hyphen; emoji (not the enclosed letters, and not flags); the punctuation and signs of ordinary copy (’ ‘ “ ” „ ‚ « » ‹ › ¡ ¿ ‐ ‑ – — − … • · § № ™ © ® ° ± × ÷ ½ ¼ ¾ ¹ ² ³ ′ ″ ‰ ≤ ≥ µ, ¢ £ ¥ and the other currency signs, and ← ↑ → ↓ ✓ ✔ ★ ☆). Characters that show nothing are never plain, except a zero-width joiner or non-joiner between two letters of a listed script written with them (Persian, Sinhala, Indic scripts), a zero-width space between letters of Thai, Lao, Khmer, or Burmese, and the joiner inside an emoji.

**The skeleton** reads each new text, and each pair of pieces where they meet, for every term, punctuated ones too ("risk-free", "100% guaranteed"). It reads the allowed look-alikes as letters (ħ as h, ł as l, × as x, © as c, € as e, ₵ as c, ₱ as p, ¡ as i, § as s, @ as a, $ as s, and 〇 〡 as o and l), and digits written for letters as letters ("ch3apest", "3xclusive"). It drops signs and narrow spaces inside a word ("chea·pest", "ri$k-free") and at the edge of a piece beside another, and joins letters spelled one by one ("c h e a p e s t"). It also tries each plain-letter swap: I for l ("Ioans"), rn for m ("rnortgage"), and 1, |, ! for i or l. It reads the site's text with no `ownLetters`, so a Russian site's "сор" holds beside a Latin term "cop", since a reader sees "cop". A term found there holds the change.

`"unusual"` is a filter, not a proof: a plain-letter word that only a reader would take for a term, which no rule above reads, gets through. Keep `"always"` where that matters. `"off"` leaves agents to the checks above.

```json
{ "forbiddenTerms": ["cheapest"], "agentText": { "review": "unusual", "scripts": ["Latin", "Cyrillic"] } }
```

- `scripts` (default `["Latin"]`, read in `"unusual"`): the scripts the site writes in. `Latin` is A–Z with the usual accents and the named letters above. `Latin_Extended` adds the dot and line below with tone marks over them (Vietnamese, Yoruba: ạ ẹ̀ ọ́ ḍ ṭ), the letters of African alphabets (ɓ ɗ ɛ ɔ ə ƙ ƴ ʋ ɣ ɖ ƒ ɲ), and the rest of Latin Extended-B, but never the click letters or ɂ. For Chinese, Japanese, and Korean, list `Han`, `Hiragana`, `Katakana`, `Hangul`, or `Bopomofo`: their full-width forms, CJK punctuation (、。「」〒〜), ※ ♪, and circled numbers are allowed with them. Other scripts allow their letters, their own marks (Devanagari vowel signs, Arabic harakat), and the punctuation their writing uses (the danda, the Arabic comma); the Arabic tatweel is never plain.
- `ownLetters` shapes the loose reading (what `policy.unclear` sees). `agentText.scripts` shapes the allowlist. A site in another script sets both.

The loose reading is frozen: new look-alike or hidden-character cases are left to the backstop, not added to it. Text drawn in an image, or in an embedded video's own title, is not read by any check: an agent's new image or embed is reviewed as a page change, as before.

## Combination pages

A programmatic page for one combination, such as roofing in Texas, says so:

```json
{ "title": "Roofing in Texas", "combination": { "state": "texas", "service": "roofing" }, "slots": { "main": ["..."] } }
```

- It is indexed only if it shows at least `minFacts` (default 3) approved, current facts whose `scope` is exactly its combination. Otherwise publishing it is refused unless it sets `"noindex": true`: consolidate it into a broader page, add facts, or publish it unindexed.
- `"noindex": true` on any page sends `robots: noindex, follow`, so search engines leave the page out but follow its links.
- At most `weeklyCap` (default 50) combination pages are published in any 7 days, counted from the published history when the change is proposed and again when it is published.
- A combination has 1 to 4 dimensions, with lowercase names and values (`new-york`).
