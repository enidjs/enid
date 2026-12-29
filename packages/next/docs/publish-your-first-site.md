# Publish your first site

This guide is for a site's owner on Nidlo, the hosting service for Enid sites, with no code: from signing up to a live site on your own domain, with its leads, and how to undo a change.

Signing up, the sign-in email, the dashboard, and support are Nidlo's own service, not part of the open-source framework these docs describe.

## 1. Sign up

At `https://cloud.nidlo.io`, choose a plan and pay. Your site is created, and an email brings a one-time link to sign in to it. The link works once. If it has expired or been used, open your site in the dashboard at `https://cloud.nidlo.io` and press **Email me a new link**.

## 2. Your live address

The site is live at once, on its own address, `<site>.nidlo.io`, with HTTPS.

Nobody else can change it. Every change to the site is a change set: it is checked, it waits for your approval when it needs one, and publishing it makes a new version of the site, which you can undo. See [Concepts](concepts.md).

## 3. Edit your pages

Open `/_enid/edit` on your site, signed in. No code is needed:

- **Pages:** every page by name. Add one from a template, from a blank page, or from a copy of another.
- **Sections:** change the words, photos, and links of each part of a page; add, remove, and reorder parts.
- **Colours and fonts:** the look of the whole site.
- **Publish:** what you changed, in sentences; preview it, publish it, or throw it away.

What you save is a draft: visitors see nothing until you publish. See [Site editor](site-editor.md).

There are two other ways to change the site:

- **Ask for it.** Where the site has the Site Manager, the Pages screen and `/_enid/approvals` have a box to describe a change: untick "Practice only" (with it ticked, the Site Manager sends nothing to you), then ask. It drafts the change, which waits on `/_enid/approvals` for you to publish or reject.
- **With the CLI.** A developer can pull the site as files, edit them, and push them back. See [Deploy with the CLI](deploy-with-the-cli.md).

## 4. Preview, approve, publish

Every proposed change has a preview: the site as it will be, which only signed-in people can open. Look at it before you approve.

On `/_enid/approvals`, **Approve and publish** puts the change live in one press: visitors see it on their next page load, with no build and no deploy. Some changes, such as a calculator's prices, ask you to sign in again first, and bring you back.

**Approve, publish later**, under "Reject it, or approve it for later", says the change may go live, and leaves it under "Approved, not live yet" until someone presses **Publish** there. A developer can do the same with `enid publish <change set id>`. See [CLI](cli.md).

## 5. Add your own domain

Open your site in the dashboard at `https://cloud.nidlo.io` and add the domain under **Web address**. It shows the exact DNS records to set at the company you bought the domain from, checks them for you, and says when the domain is connected. Then you can make it the main address. Your site keeps its first address too.

## 6. See your leads

A form on your site stores what visitors send as records in a collection, such as `leads`. A new site from the blank starter has no form yet: add one first. See [Forms](forms.md).

Open **Enquiries** in the site editor (`/_enid/edit/leads`) to read them. Each read of the personal fields is recorded in the site's audit log. To be told of each new lead, a developer adds a delivery, such as a webhook: see [Forms](forms.md#delivery).

## 7. Undo a change

Every publish makes a new version, and the earlier ones are kept. To undo a bad change, go back to the version before it.

Open **Publish** in the site editor (`/_enid/edit/publish`). "Undo this publish" goes back to the version before the live one, and "Put this version back" works for any other. Both ask first, take effect at once, and delete nothing. They need an owner or admin.

A developer can do the same with `enid history` and `enid rollback <version>` ([CLI](cli.md)). Going back is recorded in the audit log, like every change.

## 8. Billing

Open your site in the dashboard and go to **Plan and payments**. **Receipts, card, and cancelling** opens the page of Paddle, which takes the payments. To move to another plan, reply to any of Nidlo's emails.
