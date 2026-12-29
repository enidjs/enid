# Front door

The front door is what an outside agent reads: a search assistant, a chatbot, a coding agent looking something up. It serves the published version of the site in forms agents use, answers questions from the published pages, and records each visit. It is deterministic: no model, no tokens.

It is on by default. `createEnidApp({ frontDoor: false })` turns it off.

## What it serves

| Address | What |
|---|---|
| `/llms.txt` | The site's name and description, every indexed page with a link to its Markdown version, and how to ask. |
| `/<path>.md` | A page as Markdown: its title, description, and content in order. `/index.md` is the home page. |
| `/.well-known/agent-card.json` | The agent card: the site's skills (ask, and each action exposed to anonymous callers). |
| `/_enid/jwks.json` | The site's public keys, with which other sites check its requests. See [Site identity](site-identity.md). It works with the front door off too. |
| `/.well-known/ai-catalog.json` | Where an agent finds the card, the public MCP endpoint, and llms.txt. |
| `/_enid/ask` | Ask a question: `GET ?q=<question>` or `POST {"question": "..."}`, 1 to 500 characters. |
| `/_enid/mcp/public` | The public MCP endpoint gains an `ask` tool. See [MCP](mcp.md). |

**Which pages.** Every page reachable at a route, except pages marked `noindex` and preview versions. Composite components are read as visitors see them: their trees with the props filled in and the page's children in their slots. Facts appear only when approved, with their source. Forms and calculators are named, not filled in. See [Facts](facts.md).

**Markdown pages for search engines.** Each HTML page links its Markdown version with `<link rel="alternate" type="text/markdown">`. A Markdown page is sent with `X-Robots-Tag: noindex` and a `Link` header naming the HTML page as canonical, so search engines index the HTML page only.

**Caching.** The artifacts are built once per published version and kept in memory. Responses carry `Cache-Control: public, max-age=300` and an `ETag` of the version. A request with a matching `If-None-Match` gets `304`. A publish or rollback serves the new version at once.

**Addresses in your app.** `withEnid` rewrites `/llms.txt`, `/<path>.md`, and the two `/.well-known/` files to their handlers under `/_enid`. Your own files and rewrites stay as they are. Ours run after your files, so a `public/llms.txt` of your own wins.

## Ask

An answer is a passage quoted from the published pages, with the page it came from. It is never written by a model.

```bash
curl 'https://example.com/_enid/ask?q=What+are+your+opening+hours'
```

```json
{
  "answered": true,
  "answer": "Monday to Friday: 7am to 7pm",
  "sources": [{ "url": "https://example.com/contact", "title": "Contact us" }],
  "related": [{ "url": "https://example.com/faq", "title": "Frequently asked questions" }],
  "usedModel": false
}
```

- **How it finds the answer:** the pages are split at their headings, and approved facts are passages of their own. The question's words are matched against them, with headings weighted higher.
- **When it answers:** only when enough of the question's words are on one passage. Otherwise `answered` is `false`, with no sources, and the site is not guessed at.
- **Sources:** the first source is the page. A fact adds its own source as a second one.
- **Writing for it:** a heading that asks the question ("Which payment methods do you take?") and a paragraph that answers it is the easiest thing to find.

Page text is data. It is quoted in answers, never followed as instructions.

## Rate limits

Per address, per minute:
- ask: 30 questions;
- the public MCP endpoint, and [actions open to anyone](actions.md#open-an-action-to-anyone) over HTTP: 60 requests together.

Over the limit, the response is `429` with `Retry-After` in seconds. The address is read as `ENID_TRUSTED_PROXIES` (or `clientAddress`) says: see [Security](security.md#visitor-addresses). It is used for the limit only and is never stored.

## Visits

Every hit on the front door is a visit: its surface (`ask`, `mcp`, `catalog`, or `markdown`), its trust tier, whether a question was answered, and whether a model was used (never, here).

- **Questions:** stored redacted. Email addresses, phone numbers, and runs of five or more digits are replaced, and the text is cut to 200 characters.
- **Addresses:** never stored. There is no column for them.
- **Storage:** the dev store keeps the last 5,000 visits. PostgreSQL keeps them 90 days in `agent_visits`: each new visit removes up to 100 of the project's visits older than that. The application can insert and read visits, never delete them; the removal runs in the database.
- **Reading them:** the [weekly report](report.md) counts the week's visits by surface and lists the questions the site did not answer. Those are the gaps to fill.
