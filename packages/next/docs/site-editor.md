# Site editor

`/_enid/edit` is a form editor for the people who run the site: change pages, sections, and the theme, preview, publish, and roll back, without code or the CLI. It is plain HTML forms with no script at all, and it works with any `AuthAdapter`. It is not a canvas: each section is edited through a form built from its component's prop schema.

## Who may use it

Anyone signed in to the site who may read it. Every button goes through the same change-set and version services as the [operator API](operator-api.md), and what a person may do there is decided by `decide()` for each request, never by the editor:

| Role | Edit | Publish | Roll back | Leads |
| --- | --- | --- | --- | --- |
| owner, admin | yes | yes | yes | yes |
| editor | yes; deleting a page waits for approval | yes | no | yes |
| viewer | no: they can look, and a save is refused | no | no | no |

A request with an `Authorization` header (an agent's or the CLI's token) is refused: the editor is for people. Anyone not signed in is sent to the auth adapter's `stepUpUrl`, or refused when it has none; in development, the refusal links to `/_enid/dev-sign-in`, where you choose a user.

## Screens

- **Pages:** every page with its paths, home first. Add a page from a template, from a copy of another page, or blank; change a page's title, description, and path (the old path redirects to the new one); delete a page after confirming. The home page cannot be deleted.
- **A page:** its sections, in order. Edit, remove (after confirming), move up or down, and add a section from the site's components.
- **A section:** a form from the component's props: text, rich text (paragraphs, through the rich-text rules), images (an address, or an upload when uploads are on), links (with the site's paths offered), lists of items (each item its own section), choices, and switches. A prop the form cannot edit is shown read-only.
- **Theme:** the colours and fonts of the theme node.
- **Publish:** what the unpublished changes do, with their warnings; Preview, Publish, and Discard; the published versions, each with Roll back.
- **Leads:** the site's forms and their records, read through the records service. Every value is shown as text.
- **Ask:** a request to the Site Manager, when it is installed. It proposes changes for approval, which appear on `/_enid/approvals`.

## Drafts

Each person has one draft: an open change set of theirs whose intent starts with `Site editor:`. Every save proposes a new change set holding the draft's operations and the new ones, against the draft's base version, and then retires the old draft by rejecting it as "not now" (so the history shows each save). A save that needs someone else's approval (for example an editor deleting a page) sends the whole draft to the approvals page, where it waits; new edits start a new draft.

Each form carries the draft's id. A form from an older tab, after a save in another tab, is refused, and so is the second of two saves sent at once from the same draft: reload the page and make the change again.

Preview shows the site with the draft applied, in this browser only, until you choose "leave the preview" on the Publish screen. If someone else published first, Publish says so and offers to start the draft again from the live site with the same changes. Added and moved sections keep their place beside their neighbours. If a change would remove work published since, or its place is no longer clear, the editor says which one, proposes nothing, and lists your changes so you can make them again.

## Page templates

`createEnidApp({ pageTemplates })` adds starting points for a new page, beside a blank page and copies of existing pages. Each one is the main slot of a page; the header and footer come from the home page, and every instance gets a fresh id.

```ts
import type { PageTemplate } from "@enidjs/next";

const pageTemplates: PageTemplate[] = [
  {
    id: "offer",
    name: "Offer page",
    description: "A heading and a call to action.",
    main: [
      { id: "title", component: "text@1", props: { text: "A new offer", as: "h1" } },
      {
        id: "cta",
        component: "marketing.cta@1",
        props: { heading: "Get a quote", text: "We reply within one business day.", label: "Contact us", href: "/contact", tone: "accent" },
      },
    ],
  },
];
```

A template is validated with the change set that uses it, like any other content.

## Security

- No new write path: every edit is a change set, validated, decided by `decide()`, and audited.
- Every string from the graph, a change set, or a lead is rendered as text. There is no script on any screen, and no HTML from the graph.
- The responses send `Content-Security-Policy: default-src 'none'` with `style-src` limited to the page's nonce, `img-src` limited to this site and the image hosts, `form-action 'self'`, and `frame-ancestors 'none'`, with `X-Frame-Options: DENY` and `Cache-Control: no-store`. The [proxy](security.md#content-security-policy) leaves this policy in place.
- Every post carries the page's token in a hidden field, which must match the `__Host-enid-approvals` cookie, and must come from this site (an `Origin`, and `Sec-Fetch-Site` when the browser sends it). Each form sends exactly its fields: an unknown or repeated field is refused, as are forms over 256 KiB (an upload: the image limit plus 512 KiB) and other content types.
