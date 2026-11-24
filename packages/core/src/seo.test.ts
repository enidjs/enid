/**
 * SEO basics (BUILD_PLAN M3-7): metadata, canonical URLs, structured data and its escaping, and
 * the sitemap's rules.
 * Run: tsx src/seo.test.ts
 */
import assert from "node:assert/strict";
import { inSitemap, jsonLdText, pageMetadata, PageSeo, seoFindings, SiteSeo, structuredData } from "./seo";

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const UNSAFE = new RegExp(`[<>&${LS}${PS}]`);

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const BASE = "https://example.com";
const site = SiteSeo.parse({
  siteName: "Acme Roofing",
  titleTemplate: "%s | Acme Roofing",
  defaultDescription: "Roofs, done right.",
  organization: { type: "LocalBusiness", name: "Acme Roofing LLC", address: { addressLocality: "Austin" } },
});

test("metadata: the title template, defaults, an absolute canonical, and only allowed share images", () => {
  const m = pageMetadata(site, { title: "Roof repair" }, { baseUrl: BASE, path: "/roof-repair" });
  assert.deepEqual(
    [m.title, m.description, m.canonical, m.image],
    ["Roof repair | Acme Roofing", "Roofs, done right.", "https://example.com/roof-repair", null],
  );
  const own = pageMetadata(site, { seo: { title: "Fast repair", canonical: "/repair", image: "/i.webp" } }, { baseUrl: BASE, path: "/x" });
  assert.deepEqual(
    [own.title, own.canonical, own.image?.url],
    ["Fast repair | Acme Roofing", "https://example.com/repair", "https://example.com/i.webp"],
  );
  assert.equal(pageMetadata(site, { seo: { image: "https://evil.example/x.png" } }, { baseUrl: BASE, path: "/" }).image, null);
});

test("schemas are strict: a closed set of structured types, same-site canonicals, a template with %s", () => {
  assert.equal(PageSeo.safeParse({ canonical: "//evil.example" }).success, false);
  assert.equal(PageSeo.safeParse({ jsonLd: {} }).success, false);
  assert.equal(PageSeo.safeParse({ structured: { type: "recipe" } }).success, false);
  assert.equal(SiteSeo.safeParse({ siteName: "A", titleTemplate: "Acme" }).success, false);
});

test("structured data: the site, the page, breadcrumbs, and the page's own type", () => {
  const ld = structuredData(
    site,
    { title: "Roof repair", seo: { structured: { type: "service", name: "Roof repair" } } },
    {
      baseUrl: BASE,
      path: "/services/roof-repair",
      crumbs: [{ path: "/", title: "Home" }],
    },
  );
  assert.deepEqual(
    ld.map((x) => x["@type"]),
    ["WebSite", "LocalBusiness", "WebPage", "BreadcrumbList", "Service"],
  );
});

test("JSON-LD text cannot end its script block, and parses as the same JSON", () => {
  for (const s of ["</script><script>alert(1)</script>", "<!-- x", "& &lt;", `a${LS}b${PS}c`, '"q" \\ b']) {
    for (const item of structuredData(
      site,
      { title: s, seo: { structured: { type: "faq", questions: [{ question: s, answer: s }] } } },
      { baseUrl: BASE, path: "/x", crumbs: [] },
    )) {
      const text = jsonLdText(item);
      assert.doesNotMatch(text, UNSAFE, JSON.stringify(s));
      assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(item)));
    }
  }
});

test("a canonical must be a page of the version; the sitemap keeps indexed, self-canonical pages", () => {
  const routes = new Set(["/", "/repair"]);
  assert.deepEqual(seoFindings("p", { seo: { canonical: "/repair" } }, routes), []);
  assert.deepEqual(
    seoFindings("p", { seo: { canonical: "/nope" } }, routes).map((f) => f.code),
    ["seo.canonical"],
  );
  assert.deepEqual(
    [inSitemap({}, "/a"), inSitemap({ noindex: true }, "/a"), inSitemap({ seo: { canonical: "/b" } }, "/a")],
    [true, false, false],
  );
});

console.log(`\n${passed} tests passed`);
