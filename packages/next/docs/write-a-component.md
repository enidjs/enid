# Write a component

Pages are built from components. Enid has sixteen built-in ones (see [Components](components.md)); when you need something they do not cover, you write your own in React, and pages use it by name like any other. In this tutorial you write a callout box and put it on the home page.

Have the app from the [Quickstart](quickstart.md) running, with `ENID_URL` and `ENID_TOKEN` set.

## Write it

Create `components/callout.tsx`:

```tsx
// components/callout.tsx
import type { ReactNode } from "react";
import { z } from "zod";
import { defineComponent, PlainText, SafeUrl } from "@enidjs/core";

export const callout = defineComponent({
  id: "site.callout",
  version: 1,
  props: z.object({
    title: PlainText(80),
    linkText: PlainText(40).optional(),
    href: SafeUrl.optional(),
  }),
  slots: ["children"],
  render: (props, slots) => (
    <aside className="callout">
      <strong>{props.title}</strong>
      {slots.children as ReactNode}
      {props.linkText && props.href ? <a href={props.href}>{props.linkText}</a> : null}
    </aside>
  ),
});
```

- `id` and `version` name it. Pages refer to it as `site.callout@1`.
- `props` is a strict schema: a page that gives it a prop it does not declare, or a value that does not fit, is refused when the change set is proposed, never at render time.
- `PlainText(80)` is text of at most 80 characters, rendered as text. `SafeUrl` accepts `https:`, `mailto:`, `tel:`, a path on this site, or an anchor, and nothing a browser would run as script. There is no prop type for HTML.
- `slots` names the places other instances can go; `render` gets each slot's rendered children.

`npm run dev` notices the new file and runs `enid generate`, which adds it to `enid.gen.ts`. To check that file by hand, as CI does:

```bash
npx enid generate --check
```

```text
enid.gen.ts is up to date.
```

## Use it on a page

Put a callout in the home page's `hero` section, after the headline and the text under it. Save this as `callout.json`:

```json
{
  "intent": "Add opening hours to the home page",
  "ops": [
    {
      "op": "addInstance",
      "nodeId": "home",
      "parentId": "hero",
      "slot": "children",
      "index": 2,
      "instance": {
        "id": "hours-callout",
        "component": "site.callout@1",
        "props": { "title": "Opening hours", "linkText": "Contact us", "href": "/contact" },
        "slots": {
          "children": [{ "id": "hours", "component": "text@1", "props": { "text": "Monday to Friday, 9 to 5" } }]
        }
      }
    }
  ]
}
```

```bash
npx enid propose callout.json
npx enid publish <change set id>
```

Reload http://localhost:3000. The page now has:

```html
<aside class="callout"><strong>Opening hours</strong><p class="enid-text">Monday to Friday, 9 to 5</p><a href="/contact">Contact us</a></aside>
```

Style it in your app's own CSS, for example in a stylesheet that `app/layout.tsx` imports. The site's theme is served as CSS variables (from `/_enid/theme.css`), such as `--enid-color-accent`, `--enid-color-surface`, and `--enid-font-body`, so your component can follow it:

```css
.callout { display: block; padding: 16px; border-radius: 12px; background: var(--enid-color-surface); }
.callout a { color: var(--enid-color-accent); }
```

The theme itself is data: see [Components](components.md#theme).

## Agents can use it too

An agent sees your component the same way: it proposes an `addInstance` with `"component": "site.callout@1"`, and the change set is checked against your schema. `npx enid check` reports which components this deployment provides, and whether the published version uses only those:

```bash
npx enid check
```

```text
Version 3f36c770-3919-47cc-b754-20c48cb9d4cc validates against this deployment.
```

## Changing it later

Pages keep naming `site.callout@1`. A change that keeps old pages valid (a new optional prop, a different look) can stay at version 1. A change that would break them (a renamed or newly required prop) needs version 2: keep the version 1 definition, add a second `defineComponent` with `version: 2`, and move pages over with change sets. If the code stops providing a version that a published page uses, `enid check` fails and preview and rollback refuse that version, instead of a page breaking for visitors; see [drift](publish-and-rollback.md#drift).

## What you learned

- A component is `defineComponent` in `components/`, with a strict prop schema and named slots.
- Pages and agents use it by `id@version`, and every use is checked against its schema.
- Its props are text and checked URLs, never HTML.

Next: [Give agents an action](add-an-action.md), to give agents and people a typed function to call.
