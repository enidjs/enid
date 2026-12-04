# The site editor (Enid v1, item 2): plan

December 3, 2026. Branch `claude/site-editor-8bd21b`. A simple form editor at `/_enid/edit`, so a site's
owner and editors change and publish their site without code or the CLI. It goes in the open
framework (`packages/next`), so every Enid site has it. It is a form editor, not a canvas: the
visual Studio stays M6.

## What it is

A server-rendered page set under `/_enid/edit`, built like the approvals page (`approvals.ts`):

- **No script at all.** Every screen is HTML from the escaping `html` template; every button is
  a plain form post. It works with the keyboard and a screen reader because it is ordinary HTML
  (labels on every field, one heading per screen, a skip link, an error summary at the top that
  links to each field, no custom widgets). Reordering is "Move up" and "Move down" buttons;
  confirmation is a second page with a "Yes, delete" button.
- **A client of the existing services**, in-process, exactly as the approvals page is: the
  change-set service (propose, preview, publishAs, reject), the graph service (reads), the version
  service (history, rollback), the upload service, the records service, and the Site Manager ask.
  Each of them calls `decide()` and writes the audit entry. The editor adds no write path and no
  role check; a refusal from `decide()` is shown as a sentence, with the step-up link when the
  reason is `step_up_required`.
- **Session only.** A person signed in through the site's `AuthAdapter`, whatever it is. A bearer
  token is refused (agents and the CLI use the API). On a token-only deployment (no browser
  sign-in yet) the editor says sign-in is needed; Identity Phase 1 brings browser sign-in there.

## The draft

Every edit is a change set. Preview and Publish act on one change set, so the editor keeps one
**draft** per person: their newest open change set whose intent starts with `Site editor:`.

- A save builds the operations for that edit, adds them to the draft's operations (a later
  `setProp` or `setField` on the same target replaces the earlier one), and **proposes a new
  change set** with all of them, against the draft's base version. If it is `approved` or
  `awaiting_approval`, the previous draft is retired with the existing `reject` (kind `not_now`,
  reason `Replaced by <id> in the site editor.`). If it is `invalid`, the previous draft stays and
  the findings are shown next to the fields.
- The screens show the base version with the draft's operations applied (`applyOperations`).
- Each form carries the id of the draft it was rendered against. A save against a draft that has
  since been replaced (another tab) is refused with "reload", so no edit is lost silently. Two saves
  sent at once from the same draft both pass that check, so the previous draft is retired first,
  and `reject` moves it out of `approved` only once: the save that finds it already gone withdraws
  its own change set and is refused the same way.
- Operations are appended in the order they were made, each against the site the one before it
  left. The only shortening: a later `setProp` or `setField` on the same target replaces the
  earlier one, and deleting a node the draft created drops what the draft did to it from its
  creation on. Removing an instance the draft added stays a `removeInstance` after the add (indexes
  and the instances inside it depend on what came before).
- A draft that waits for approval (an editor deleting a page, for example) cannot be replaced by
  its author (only someone who may publish it may reject it). It is listed as "sent for
  approval" with a link to `/_enid/approvals`, and new edits start a new draft.
- Publish is `publishAs`; a conflict (someone published the same part first) is shown, with
  "Start again from the live site", which proposes the same operations against the live version.
- Discard is `reject` (kind `not_now`, reason `Discarded in the site editor.`).

Decision for the owner: retiring a replaced draft with `reject` records a rejection per save
(audited, honest, and kind `not_now`, which demotes no one). A `withdraw` in the change-set
service, with outcome `superseded`, would read better in the history and the weekly report; it
is a change to `packages/server` and is left as a follow-up.

## Screens

| Path | What |
|---|---|
| `/_enid/edit` | Pages (title, path), the draft bar (changes, Preview, Publish, Discard), links to Theme, Publishing, Leads, Approvals, and the Ask box |
| `/_enid/edit/page?id=` | A page: title, description, path (rename; a changed path leaves a redirect from the old one, unless unticked); its sections per slot, each with Edit, Move up, Move down, Remove; Add a section; Delete the page |
| `/_enid/edit/section?page=&id=` | One instance: its props as a form generated from its schema, and the items in each of its slots (Edit, Move, Remove, Add an item) |
| `/_enid/edit/add?page=&parent=&slot=[&component=]` | The component catalog, then the chosen component's form |
| `/_enid/edit/new-page` | A new page: a template, a title, and a path |
| `/_enid/edit/theme` | Colours (`<input type="color">`) and fonts (the theme's font stacks) |
| `/_enid/edit/publish` | The draft's changes and findings; Preview, Publish, Discard; the published versions with Roll back |
| `/_enid/edit/leads[?collection=]` | Form submissions, newest first, through the records API |
| `/_enid/edit/confirm?…` | The confirmation step for delete page, remove, discard, and roll back |

## Forms from the components' schemas

`editor-forms.ts` reads each component's own Zod prop schema (composites: the schema built from
their prop specs; coded components and primitives: their `z.object`), unwrapping optional and
default:

| Schema | Field |
|---|---|
| `PlainText` / `z.string()` | text input; a textarea above 200 characters; `maxlength` from the schema |
| `SafeUrl` | link: text input with a list of the site's own paths (`<datalist>`); same-site paths, `https:`, `mailto:`, `tel:` (the schema's own rules) |
| `ImageUrl` | image: the current image, a file input that uploads through the upload service (its asset node goes into the draft), or an address on an allowed image host |
| `RichText` | rich text: a textarea in a small text format (blank line between paragraphs, `## ` headings, `- ` and `1. ` lists, `> ` quotes, `**bold**`, `*italic*`, `` `code` ``, `[text](link)`), turned into the structured document and checked by the existing sanitizer (the strict `RichText` schema). Formatting the text format cannot show is reported above the field before it would be replaced |
| `z.enum` | select |
| `z.boolean` | checkbox |
| `z.number` | number input with min, max, step |
| anything else | shown, not editable here ("change it with the CLI or an agent") |

"Lists of items" are the items in an instance's slots (a composite's outlets, such as the
services in `marketing.services`): each is an instance with a stable id, edited, added, moved, and
removed like a section. Values are parsed per field, then the whole props object is checked with
the component's strict schema, and the change set's own validation runs on top.

## Page templates

A new page starts from a template: the site's own `pageTemplates` (a new optional
`createEnidApp` / `createEnidSite` option, `{ id, name, description, main }`, for starters to
export), "Blank" (the home page's header and footer around a heading), or a copy of any existing
page's sections. A new page is `createNode` page plus `createNode` route; new instance ids are
fresh and stable.

## Security

- Rule 12: no `dangerouslySetInnerHTML`, no raw HTML; every value goes through `esc()`. Rich text
  is never rendered as HTML in the editor; it is shown as its text format inside a textarea.
- Rule 6: each form post is read with a size cap, and its keys must be exactly the form's keys
  (control fields plus `p.<declared prop>`); values are parsed with strict schemas.
- CSRF: every post goes through `checkFormToken` (Sec-Fetch-Site, Origin, and the per-session
  token in a hidden field against the `__Host-enid-approvals` cookie, shared with the approvals
  page). A token (Authorization header) is refused.
- CSP: the editor sets its own policy, `default-src 'none'`, `style-src 'nonce-…'` (the proxy's
  nonce when present, else a fresh one), `img-src 'self'` plus the site's image hosts, no script,
  `form-action 'self'`, `frame-ancestors 'none'`, `base-uri 'none'`; `no-store`; `X-Frame-Options:
  DENY`.
- Leads are visitors' words: shown as text in a table, marked as submitted data, never placed
  anywhere a model or a link would act on them. Personal fields follow the records API
  (`leads.read` opens them; otherwise "withheld").
- Step-up: a `step_up_required` refusal links to the `AuthAdapter`'s `stepUpUrl`.

## Parts and tests

1. **Pure modules**: `editor-forms.ts` (schema to fields; form values to props), `editor-richtext.ts`
   (text format to and from the document), `editor-draft.ts` (merge operations, the working
   graph). Unit tests: every field kind; round trips; refusal of `javascript:` links and unknown
   formatting; op merging.
2. **Screens and edits**: `editor.ts` (routes) and `editor-render.ts` (HTML), wired into
   `site.tsx` at `/_enid/edit`. Tests on `createEnidApp` with the marketing starter (dev store,
   dev users): add, rename, delete a page; edit, add, move, remove a section and an item; upload
   an image; edit rich text; theme; each edit is a change set; stale-draft refusal.
3. **Publishing, ask, leads**: preview, publish, conflict, discard, versions, rollback; the ask box;
   leads with withheld personal fields for a role without `leads.read`.
4. **Security tests** (`test:security`): the XSS corpus over every screen's output (payloads in
   page titles, props, item text, rich text, lead fields, intents, findings, ids); the
   authorization matrix for edit, publish, roll back, and leads over owner, admin, editor,
   viewer, signed out, and a bearer token, and step-up; CSRF (no Origin, another Origin, a wrong
   or missing token, a cross-site Sec-Fetch-Site); strict keys; headers (CSP without script,
   no-store, no framing).
5. **Browser test** on the marketing starter (`createEnidApp` with `starterGraph({ demo: true })`
   under `next start`, Playwright): sign in, edit the home headline, preview it, publish it, see it
   live, roll back, see the old headline; keyboard only for the main path; the editor's pages
   run no script and report no CSP violation.
6. **Review**: a fresh independent review of the whole change; its findings fixed with tests.

Every suite must pass: `pnpm typecheck`, `lint`, `test`, `test:security`, `test:pg`, the next e2e
and browser tests.

## Out of scope

The visual Studio (M6), drag and drop, editing forms, collections, calculators, facts, and
composites themselves (rung 3 and 5: the CLI and agents), and a `withdraw` in the change-set
service (above).
