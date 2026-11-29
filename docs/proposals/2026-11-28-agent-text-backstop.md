# Agent text backstop: plan

Status: approved by the owner on 2026-11-28 and built. The default is now `"always"` (the owner's decision of 2026-11-29, below); it was approved first with the recommended defaults (`"unusual"`, the typographic list as written, the warning path, the loose reading frozen), and built. One addition while building: `Latin` covers the letters most languages use, and `Latin_Extended` adds Vietnamese, Yoruba, and transliteration letters (ẹ ọ ơ ư ḍ), so a dot below is outside a plain Latin site's writing. After its review: the allowlist requires Latin letters to have an A–Z base (with a few named letters), and other scripts to be unchanged by NFKC; it adds the punctuation of ordinary copy and the marks and joiners scripts write; and a skeleton match holds new text whose allowed look-alikes and in-word signs spell a term. A node too large to read whole holds, and "always" reads every string. The tatweel holds on every site. On 2026-11-29 the owner made `"always"` the default: a later review showed that plain-letter look-alikes (I for l, rn for m) get past any character check, so `"unusual"` is a filter a site opts into, and its skeleton now reads punctuated terms, look-alike signs, plain-letter swaps, and pieces side by side. After that, "always" compares the whole reading in order (removals and moves that join pieces hold), reads numbers and booleans, holds a route or redirect pointed elsewhere, and skips props whose values the registry fixes. It extends Part 1 of the editing-agents plan (2026-11-26-editing-agents-plan.md, M4-4).

## Why

The content policy stops an L3 agent from publishing regulated, forbidden, or outdated wording. Since Part 1 (3730b21), eight fresh reviews have each found new ways to write such wording so the checks miss it:

- look-alike letters, from more and more scripts;
- characters that show nothing, or show as a space;
- symbols and modifier letters that normalization turns into letters;
- marks on letters;
- text split across instances;
- uses moved from one place to another.

Each round fixed what it found (d87e9d1, f8d3620, 4a2a9a6, 987fc9e, 1190640), and each next round found more at the edges of Unicode. A check that lists what is wrong cannot keep up, because Unicode keeps adding new ways to be wrong.

The backstop turns the rule around. It lists what is plainly fine, and holds an agent's change for a person when it adds anything else. An allowlist converges where a blocklist does not: a character nobody thought of is held by default.

The checks built so far stay. They still refuse plain uses for everyone, and they still hold the uses they can see. The backstop adds one more reason to hold, for agents only.

## The rule

While the content policy names any term (regulated, forbidden, or a claim's outdated wording), an agent's change is held for a person if it adds visible text that is not plainly the site's own writing.

Text is plainly the site's own writing when every character in it is one of:

- a letter of one of the site's scripts, precomposed (NFC), with no combining mark left after NFC;
- a decimal digit 0–9;
- a space or a line break;
- ASCII punctuation and symbols;
- a short typographic list: ’ ‘ “ ” – — … • · € £ ¥ © ® ° × and the no-break space.

The site's scripts default to Latin.

Anything else holds the change: another script, a look-alike letter, a modifier or superscript letter, a mark NFC cannot compose, a zero-width or bidi character, a tatweel, a micro sign, and every character not yet thought of. The hold names the characters, by code point and name, and where they are.

A person is never held. A person approving the change sees the text and the characters named.

## The policy setting

```json
{
  "forbiddenTerms": ["cheapest"],
  "agentText": { "review": "unusual", "scripts": ["Latin"] }
}
```

- `review`:
  - `"unusual"` (the default while the policy names a term): hold an agent's change that adds text outside the allowlist.
  - `"always"`: hold every agent change that adds or changes visible text. This is for regulated sites that want a person on every word.
  - `"off"`: rely on the checks alone (today's behaviour).
- `scripts`: the scripts the site writes in, from a closed list of Unicode script names. Han, Hiragana, Katakana, Hangul, and Bopomofo can be listed together for Japanese, Chinese, and Korean. Latin can always be listed beside any of them.

The content policy is a security-class node, so only owners and admins change it, with step-up. An agent cannot turn the backstop off.

`ownLetters` (from 4a2a9a6) stays. It shapes the loose reading, so it decides what `policy.unclear` sees. `agentText.scripts` decides what the backstop allows. Once this lands, the docs will say which to set for which site.

## What counts as added text

The same reading the checks use, with the same locations:

- `visibleText`: page fields by path, an instance's props by the instance's id, rich text as whole blocks, and list items;
- pages expanded with their composites.

Text is added when a (location, text) pair appears after the change more times than before. Text the change leaves alone is never held for, even if it is outside the allowlist; a person published it, or it came before the policy.

This covers:

- each page and composite the change names (a composite as it renders with no props);
- each page whose composites the change alters, read before and after, as the composite re-check does today.

## Where it runs

In the change-set service, next to `checkFacts`. It adds a warning finding, `policy.review`, at step `policy`, with the characters and their places. The existing gate does the rest: `decide()` already holds any agent change with a warning (`hasWarnings`), at every autonomy level, recomputed at every decision, and never holds a person.

Because it uses that gate, `contracts.ts` does not change. No new `decide()` input is needed, and the authorization matrix already covers the hold.

The alternative is a dedicated `decide()` input (for example `textNeedsReview`) with its own reason (`text_review`). That would give the hold its own name in the audit log and let a future agent setting override it. It changes a security-critical file, so it needs your review. I recommend the warning path now, and the dedicated input only if the audit log needs to tell the two kinds of hold apart.

## Tests

- **Core** (`facts.test.ts`, or a new `agenttext.test.ts`):
  - the allowlist for Latin, Cyrillic, and Japanese sites;
  - every bypass the eight reviews found is outside it;
  - ordinary English, French, Turkish, Russian, Japanese, and Korean copy is inside it with the matching `scripts`;
  - typographic punctuation is inside it.
- **Service** (`changesets.test.ts`):
  - an L3 agent adding "сheapest" is held with `policy.review` and the character named;
  - an L3 agent adding plain English is not held;
  - an L3 agent adding a micro sign on a Latin site is held;
  - `review: "always"` holds any added text, and `"off"` holds none;
  - a person is never held;
  - unchanged text outside the allowlist is not held again;
  - a composite change that adds such text to an untouched page is held.
- **Matrix:** no change is needed, since the hold is a warning. One cell will be added that names `policy.review`.
- **Starter:** the starter ships no content policy, so its agents are unaffected. A test will say so.

## Also in this change: the eighth review's remaining findings

- The Japanese long-vowel mark (ー, ｰ) is a boundary beside a Latin term, and Common-script modifier letters are boundaries in the readings.
- A Greek or Cyrillic letter beside CJK in one word is not unclear ("β版", "α波").
- On an `ownLetters.accents` site, the dot-above rule applies after lowercasing ("FİNANCING").
- `PUNCT_LETTERS` is exported without the global flag.
- `text.unclear` reads lists nested in lists.
- The seam test moves a seam, and doesn't only copy it.
- `security.md` names Bopomofo.

The backstop covers the rest of what the eighth review found (Coptic split across runs, Hangul ㅇ beside Latin, μ in a Latin word): all of it is outside a Latin site's allowlist.

## What it costs

- On a site with a content policy, an agent's change that adds anything beyond plain text in the site's scripts waits for a person. That includes:
  - a word in another script;
  - an emoji;
  - a unit sign (µm);
  - a symbol outside the typographic list (→, ★).
- A site that writes in more than Latin lists its scripts once. A site that wants agents to publish such text on their own sets `review: "off"` and accepts the checks' gaps.
- No cost on a site without a content policy.

## Decisions for the owner

1. **Default mode** while the policy names a term: `"unusual"` (recommended) or `"always"`.
2. **The typographic list:** is it the right size? Should any of µ, emoji, arrows, or stars be allowed by default?
3. **Where it runs:** the warning path (recommended, no `contracts.ts` change), or a dedicated `decide()` input and reason.
4. **The loose-reading checks:** after this lands, should they be frozen as they are? Nothing is removed, but no more Unicode cases are added, and new findings of that kind go to the allowlist.
