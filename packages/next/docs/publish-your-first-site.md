# Publish your first site

This guide is for a site's owner on Nidlo, the hosting service for Enid sites, with no code: from signing up to a live site on your own domain, with its leads, and how to undo a change.

> **Not all of this is released yet.** Parts marked **Coming** are being built: the site editor at `/_enid/edit`, and the dashboard where you add a domain and manage billing. Each one says what to do until it arrives. Signing up, the sign-in email, the dashboard, and support are Nidlo's own service, not part of the open-source framework these docs describe.

## 1. Sign up

At `https://cloud.nidlo.io`, choose a plan and pay. Your site is created, and an email brings a one-time link to sign in to it. The link works once: if it has expired or been used, ask support for a new one.

## 2. Your live address

The site is live at once, on its own address, `<site>.nidlo.io`, with HTTPS.

Nobody else can change it. Every change to the site is a change set: it is checked, it waits for your approval when it needs one, and publishing it makes a new version of the site, which you can undo. See [Concepts](concepts.md).

## 3. Edit your pages

**Coming: the site editor**, at `/_enid/edit` on your site, for its owner and editors:

- **Pages:** the list of pages, and a new page from a template.
- **Sections:** each section's fields in a form (text, images you upload, links, lists); add, remove, and reorder sections.
- **Theme:** colours and fonts.
- **Publishing:** preview, publish, and the list of versions to go back to.
- **Ask:** describe a change in words, and the Site Manager proposes it for you to approve.

Until it arrives, change the site in either of these ways:

- **Ask for it.** Open `/_enid/approvals` on your site, signed in. Where the site has the Site Manager, the page has a box to describe a change: untick "Practice only" (with it ticked, the Site Manager sends nothing here), then ask. It proposes the change as a change set, which appears on the same page with its old and new words, and buttons to publish, preview, or reject it.
- **With the CLI.** A developer can pull the site as files, edit them, and push them back. See [Deploy with the CLI](deploy-with-the-cli.md).

## 4. Preview, approve, publish

Every proposed change has a preview: the site as it will be, which only signed-in people can open. Look at it before you approve.

On `/_enid/approvals`, **Approve and publish** puts the change live in one press: visitors see it on their next page load, with no build and no deploy. Some changes, such as a calculator's prices, ask you to sign in again first, and bring you back.

**Approve, publish later**, under "Reject it, or approve it for later", says the change may go live, and leaves it under "Approved, not live yet" until someone presses **Publish** there. A developer can do the same with `enid publish <change set id>`. See [CLI](cli.md).

## 5. Add your own domain

**Coming: the dashboard** at `https://cloud.nidlo.io`, where you add a domain yourself. It shows the exact DNS records to set at your domain's registrar, checks them while you wait, and shows when the certificate is ready. Then you choose which address is the main one.

Until it arrives, ask support to add the domain: they send you the records to set, and the certificate follows once the records are in place. Your site keeps its first address too.

## 6. See your leads

A form on your site stores what visitors send as records in a collection, such as `leads`. A new site from the blank starter has no form yet: add one first. See [Forms](forms.md).

**Coming: a list of leads in the editor.** Until then, read them with the operator API: `GET /_enid/api/records?collection=leads`, with a token that has `leads.read`. Each read of the personal fields is recorded in the site's audit log. To be told of each new lead, a developer adds a delivery, such as a webhook: see [Forms](forms.md#delivery).

## 7. Undo a change

Every publish makes a new version, and the earlier ones are kept. To undo a bad change, go back to the version before it.

**Coming: a version list in the editor, with buttons to undo a publish or put an earlier version back.** Until then, a developer runs `enid history` to list the versions and `enid rollback <version>` to go back to one, or support does it for you. Going back is recorded in the audit log, like every change. See [CLI](cli.md).

## 8. Billing

**Coming: a link from the dashboard** to change your plan, see your invoices, and cancel. Until then, ask support.
