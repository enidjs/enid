/**
 * SEO basics (BUILD_PLAN M3-7; SPEC §15): page metadata, canonical URLs, structured data, and the
 * sitemap's rules.
 *
 * Site-wide settings come from code (createEnidApp({ seo })): the site's name, a title template,
 * a logo, and the organization or local business behind it. Per-page settings live in the page,
 * under "seo", and change through change sets like the rest of the page:
 *
 *   "seo": {
 *     "title": "Roof repair in Austin",          // the <title>, through the template
 *     "description": "Same-day roof repair…",
 *     "canonical": "/roof-repair",               // another page of this site; default: the page itself
 *     "image": "/_enid/assets/<sha>.webp",       // the share image
 *     "structured": { "type": "service", "name": "Roof repair", "areaServed": ["Austin, TX"] }
 *   }
 *
 * Structured data is a closed set of types, built by Enid from typed fields, never JSON written in
 * the graph: WebSite and the Organization (or LocalBusiness) for the site, WebPage and
 * BreadcrumbList for every page, and an Article, FAQPage, Service, or Product when a page says so.
 * It is serialized with every character that could end a script block escaped (jsonLdText).
 */
import { z } from "zod";
import { ImageUrl, PlainText, SafeUrl } from "./components";
import type { Finding, Id } from "./contracts";
import { isSitePath } from "./redirects";

const Text = (max: number) => PlainText(max).min(1);
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Write dates as YYYY-MM-DD.");
const Currency = z.string().regex(/^[A-Z]{3}$/, "A currency is an ISO 4217 code, e.g. USD.");
const SitePathSchema = z.string().refine(isSitePath, "Name a path on this site, like /pricing.");

export const StructuredData = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("article"),
      headline: Text(110).optional(),
      datePublished: IsoDate,
      dateModified: IsoDate.optional(),
      author: Text(120),
    })
    .strict(),
  z
    .object({
      type: z.literal("faq"),
      questions: z
        .array(z.object({ question: Text(300), answer: Text(2000) }).strict())
        .min(1)
        .max(30),
    })
    .strict(),
  z
    .object({
      type: z.literal("service"),
      name: Text(120),
      description: Text(500).optional(),
      serviceType: Text(120).optional(),
      areaServed: z.array(Text(120)).max(20).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("product"),
      name: Text(120),
      description: Text(500).optional(),
      image: ImageUrl.optional(),
      offers: z
        .object({
          price: z.number().nonnegative().finite(),
          currency: Currency,
          availability: z.enum(["in_stock", "out_of_stock", "preorder"]).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);
export type StructuredData = z.infer<typeof StructuredData>;

export const PageSeo = z
  .object({
    /** The page's <title>, through the site's template. Default: the page's title. */
    title: Text(70).optional(),
    /** The meta description. Default: the page's description. */
    description: Text(200).optional(),
    /** The page this one is a copy or a part of; default: itself. A path of this site. */
    canonical: SitePathSchema.optional(),
    /** The share image (Open Graph): a same-site path, or https: on one of the site's image hosts. */
    image: ImageUrl.optional(),
    imageAlt: Text(300).optional(),
    structured: StructuredData.optional(),
  })
  .strict();
export type PageSeo = z.infer<typeof PageSeo>;

const PostalAddress = z
  .object({
    streetAddress: Text(200).optional(),
    addressLocality: Text(120).optional(),
    addressRegion: Text(120).optional(),
    postalCode: Text(20).optional(),
    addressCountry: Text(60).optional(),
  })
  .strict();

/** Site-wide SEO settings, from code. */
export const SiteSeo = z
  .object({
    siteName: Text(100),
    /** Applied to every page title, with %s for the page's title, e.g. "%s | Acme Roofing". */
    titleTemplate: z
      .string()
      .max(100)
      .refine((t) => t.includes("%s"), "The title template must contain %s, where the page's title goes.")
      .optional(),
    /** For pages without a description. */
    defaultDescription: Text(200).optional(),
    /** A same-site path or an https: address. */
    logo: ImageUrl.optional(),
    /** The default share image. */
    image: ImageUrl.optional(),
    organization: z
      .object({
        type: z.enum(["Organization", "LocalBusiness"]),
        name: Text(120),
        telephone: Text(40).optional(),
        email: z.string().email().max(200).optional(),
        address: PostalAddress.optional(),
        /** Profiles elsewhere: https: only. */
        sameAs: z.array(SafeUrl).max(10).optional(),
        priceRange: Text(10).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type SiteSeo = z.infer<typeof SiteSeo>;

/* ------------------------------------------------------------------------------------------ */
/* Metadata                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface PageForSeo {
  title?: string;
  description?: string;
  noindex?: boolean;
  seo?: unknown;
}

export interface SeoMetadata {
  title: string | null;
  description: string | null;
  /** Absolute. */
  canonical: string;
  image: { url: string; alt?: string } | null;
  noindex: boolean;
  siteName: string | null;
}

/** The page's own seo settings, or nothing when they are not valid (validation refuses them earlier). */
export function seoOf(page: PageForSeo): PageSeo {
  const p = PageSeo.safeParse(page.seo ?? {});
  return p.success ? p.data : {};
}

const absolute = (baseUrl: string, pathOrUrl: string) =>
  pathOrUrl.startsWith("/") ? `${baseUrl}${pathOrUrl === "/" ? "/" : pathOrUrl}` : pathOrUrl;

/**
 * What a page tells search engines and link previews. baseUrl is the site's public origin, like
 * https://example.com (no trailing slash). allowedImage says whether an https: image's host is
 * one of the site's image hosts; an image that is not allowed is left out.
 */
export function pageMetadata(
  site: SiteSeo | undefined,
  page: PageForSeo,
  where: { baseUrl: string; path: string },
  allowedImage: (url: string) => boolean = (u) => u.startsWith("/"),
): SeoMetadata {
  const seo = seoOf(page);
  const raw = seo.title ?? page.title ?? null;
  const title = raw === null ? (site?.siteName ?? null) : site?.titleTemplate ? site.titleTemplate.replace("%s", raw) : raw;
  const imageUrl = seo.image ?? site?.image;
  const image =
    imageUrl && allowedImage(imageUrl) ? { url: absolute(where.baseUrl, imageUrl), ...(seo.imageAlt ? { alt: seo.imageAlt } : {}) } : null;
  return {
    title,
    description: seo.description ?? page.description ?? site?.defaultDescription ?? null,
    canonical: absolute(where.baseUrl, seo.canonical ?? where.path),
    image,
    noindex: page.noindex === true,
    siteName: site?.siteName ?? null,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Structured data                                                                            */
/* ------------------------------------------------------------------------------------------ */

const AVAILABILITY = { in_stock: "InStock", out_of_stock: "OutOfStock", preorder: "PreOrder" } as const;

/**
 * The page's JSON-LD: the site, the page, its breadcrumbs, and its own type. `crumbs` are the
 * pages above it, from the home page down, each with its path and title.
 */
export function structuredData(
  site: SiteSeo | undefined,
  page: PageForSeo,
  where: { baseUrl: string; path: string; crumbs: readonly { path: string; title: string }[] },
  allowedImage: (url: string) => boolean = (u) => u.startsWith("/"),
): Record<string, unknown>[] {
  const meta = pageMetadata(site, page, where, allowedImage);
  const seo = seoOf(page);
  const url = absolute(where.baseUrl, where.path);
  const out: Record<string, unknown>[] = [];
  const orgId = `${where.baseUrl}/#organization`;
  if (site) {
    out.push({
      "@context": "https://schema.org",
      "@type": "WebSite",
      "@id": `${where.baseUrl}/#website`,
      name: site.siteName,
      url: `${where.baseUrl}/`,
    });
    const o = site.organization;
    if (o) {
      const logo = site.logo && allowedImage(site.logo) ? absolute(where.baseUrl, site.logo) : null;
      out.push({
        "@context": "https://schema.org",
        "@type": o.type,
        "@id": orgId,
        name: o.name,
        url: `${where.baseUrl}/`,
        ...(logo ? { logo } : {}),
        ...(o.telephone ? { telephone: o.telephone } : {}),
        ...(o.email ? { email: o.email } : {}),
        ...(o.priceRange ? { priceRange: o.priceRange } : {}),
        ...(o.address ? { address: { "@type": "PostalAddress", ...o.address } } : {}),
        ...(o.sameAs?.length ? { sameAs: o.sameAs.filter((u) => u.startsWith("https:")) } : {}),
      });
    }
  }
  out.push({
    "@context": "https://schema.org",
    "@type": "WebPage",
    "@id": `${url}#webpage`,
    url,
    ...(meta.title ? { name: meta.title } : {}),
    ...(meta.description ? { description: meta.description } : {}),
    ...(site ? { isPartOf: { "@id": `${where.baseUrl}/#website` } } : {}),
  });
  if (where.crumbs.length) {
    out.push({
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [...where.crumbs, { path: where.path, title: seo.title ?? page.title ?? where.path }].map((c, i) => ({
        "@type": "ListItem",
        position: i + 1,
        name: c.title,
        item: absolute(where.baseUrl, c.path),
      })),
    });
  }
  const s = seo.structured;
  const publisher = site?.organization ? { publisher: { "@id": orgId } } : {};
  if (s?.type === "article")
    out.push({
      "@context": "https://schema.org",
      "@type": "Article",
      headline: s.headline ?? seo.title ?? page.title ?? "",
      datePublished: s.datePublished,
      ...(s.dateModified ? { dateModified: s.dateModified } : {}),
      author: { "@type": "Person", name: s.author },
      mainEntityOfPage: url,
      ...(meta.image ? { image: meta.image.url } : {}),
      ...publisher,
    });
  else if (s?.type === "faq")
    out.push({
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: s.questions.map((q) => ({
        "@type": "Question",
        name: q.question,
        acceptedAnswer: { "@type": "Answer", text: q.answer },
      })),
    });
  else if (s?.type === "service")
    out.push({
      "@context": "https://schema.org",
      "@type": "Service",
      name: s.name,
      url,
      ...(s.description ? { description: s.description } : {}),
      ...(s.serviceType ? { serviceType: s.serviceType } : {}),
      ...(s.areaServed?.length ? { areaServed: s.areaServed } : {}),
      ...(site?.organization ? { provider: { "@id": orgId } } : {}),
    });
  else if (s?.type === "product") {
    const img = s.image && allowedImage(s.image) ? absolute(where.baseUrl, s.image) : meta.image?.url;
    out.push({
      "@context": "https://schema.org",
      "@type": "Product",
      name: s.name,
      url,
      ...(s.description ? { description: s.description } : {}),
      ...(img ? { image: img } : {}),
      ...(s.offers
        ? {
            offers: {
              "@type": "Offer",
              price: s.offers.price,
              priceCurrency: s.offers.currency,
              ...(s.offers.availability ? { availability: `https://schema.org/${AVAILABILITY[s.offers.availability]}` } : {}),
              url,
            },
          }
        : {}),
    });
  }
  return out;
}

/**
 * JSON for a <script type="application/ld+json"> block: every character that could end the block
 * or start markup is escaped (< > & and the two line separators), so no text from the graph can
 * close the script element or open another. The result parses as the same JSON.
 */
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);
export function jsonLdText(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .split(LINE_SEPARATOR)
    .join("\\u2028")
    .split(PARAGRAPH_SEPARATOR)
    .join("\\u2029");
}

/* ------------------------------------------------------------------------------------------ */
/* Validation and the sitemap                                                                 */
/* ------------------------------------------------------------------------------------------ */

/** A page's seo settings must be valid, and a canonical must be a page of this version. */
export function seoFindings(nodeId: Id, data: Record<string, unknown>, routePaths: ReadonlySet<string>): Finding[] {
  if (data.seo === undefined) return [];
  const p = PageSeo.safeParse(data.seo);
  if (!p.success)
    return p.error.issues.slice(0, 5).map((i) => ({
      level: "error" as const,
      step: "structural" as const,
      code: "seo.invalid",
      nodeId,
      message: `Page "${nodeId}" seo.${i.path.join(".") || "(seo)"}: ${i.message}`,
    }));
  const c = p.data.canonical;
  if (c && !routePaths.has(c))
    return [
      {
        level: "error",
        step: "structural",
        code: "seo.canonical",
        nodeId,
        message: `Page "${nodeId}" names ${c} as its canonical page, but no page is at ${c} in this version. Point it at an existing page, or remove it.`,
      },
    ];
  return [];
}

/**
 * Whether a published page belongs in the sitemap: indexed, and canonical to itself.
 */
export function inSitemap(page: PageForSeo, path: string): boolean {
  if (page.noindex === true) return false;
  const c = seoOf(page).canonical;
  return c === undefined || c === path;
}
