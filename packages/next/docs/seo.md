# SEO

Every page gets a title, a description, a canonical URL, link-preview tags, and structured data, and the site gets a sitemap and a robots.txt. Site-wide settings are in code; each page's own settings are in the page, and change through change sets like the rest of it.

## The site

```ts
export const enid = createEnidApp({
  conventions,
  seo: {
    siteName: "Acme Roofing",
    titleTemplate: "%s | Acme Roofing",
    defaultDescription: "Roof repair and replacement in Austin.",
    logo: "/_enid/assets/9f2c….png",
    organization: {
      type: "LocalBusiness",
      name: "Acme Roofing LLC",
      telephone: "+1 512 555 0100",
      address: { streetAddress: "1 Main St", addressLocality: "Austin", addressRegion: "TX", postalCode: "78701", addressCountry: "US" },
      sameAs: ["https://www.facebook.com/acme"],
    },
  },
});
```

- `titleTemplate` must contain `%s`, where the page's title goes. Every page's title goes through it.
- `organization.type` is `Organization` or `LocalBusiness`.
- Canonical URLs and the sitemap use the deployment's public address (`resource`, or `ENID_RESOURCE`). Set it in production.
- A setting that is not valid stops the app with what to fix.

## A page

```json
{
  "title": "Roofing",
  "description": "Roof repair in Austin.",
  "seo": {
    "title": "Roof repair",
    "description": "Same-day roof repair in Austin, TX.",
    "canonical": "/roof-repair",
    "image": "/_enid/assets/9f2c….webp",
    "imageAlt": "A repaired roof",
    "structured": { "type": "service", "name": "Roof repair", "areaServed": ["Austin, TX"] }
  }
}
```

- `seo.title` (at most 70 characters) and `seo.description` (at most 200) replace the page's own for search and link previews. Without them, the page's `title` and `description` are used, then the site's `defaultDescription`.
- `seo.canonical` names another page of this site that this one copies or belongs to. Without it, a page is canonical to itself. A canonical must be a page in the version, and removing a page that others name as canonical is refused.
- `seo.image` is the link-preview image: an uploaded file, or `https:` on one of the site's image hosts. Without it, the site's `image` is used.
- `"noindex": true` (on the page itself) keeps it out of search engines and the sitemap.

## Structured data

Enid writes the JSON-LD itself, from typed fields, so it is always valid and can never carry script. Every page has `WebPage` and, below the home page, a `BreadcrumbList` built from the pages above it. With site settings, every page also has `WebSite` and the `Organization` or `LocalBusiness`. A page may add one of these under `seo.structured`:

| `type` | Fields |
|---|---|
| `article` | `datePublished` (YYYY-MM-DD, required), `author` (required), `headline`, `dateModified` |
| `faq` | `questions`: 1 to 30 of `{question, answer}` |
| `service` | `name` (required), `description`, `serviceType`, `areaServed` (a list) |
| `product` | `name` (required), `description`, `image`, `offers`: `{price, currency, availability}` (`in_stock`, `out_of_stock`, `preorder`) |

There is no free-form JSON-LD: other fields or types are refused, with what is allowed.

## Sitemap and robots.txt

`enid init` adds `app/sitemap.ts` and `app/robots.ts` (unless the app has its own):

```ts
import { enid } from "../enid/site";

export default enid.sitemap;
```

- The sitemap lists every published page that is indexed and canonical to itself. Redirects, `noindex` pages, and pages canonical to another are left out.
- robots.txt allows everything but `/_enid/`, and points at the sitemap.
