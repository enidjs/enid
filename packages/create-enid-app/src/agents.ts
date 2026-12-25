/**
 * The built-in agents' installs: each at L1 (it proposes; a person publishes), with only the
 * capabilities its work needs. packages/next/test/website-starter.test.ts checks each grant is one
 * its manifest asks for, on a running app.
 */
export const BUILTIN_INSTALLS = [
  {
    node: "agent:site-manager",
    agent: "enid.site-manager@1.0.0",
    grants: ["graph.read", "pages.write"],
    why: "Turns your requests into proposed page changes. It reads the pages and proposes edits to them; it cannot publish.",
  },
  {
    node: "agent:seo-manager",
    agent: "enid.seo-manager@1.0.0",
    grants: ["graph.read", "pages.write"],
    why: "Turns the daily SEO scan's findings into proposed fixes: broken internal links with no model; titles, descriptions, and alt text with one.",
  },
  {
    node: "agent:api-maintenance",
    agent: "enid.api-maintenance@1.0.0",
    grants: ["graph.read", "analytics.read", "pages.write", "data.write"],
    why: "Turns regressions the API Monitor finds into a failing test and a proposed restore. No components.write or modules.write: code fixes stay with you.",
  },
] as const;

/** One install as a line of enid/agents.ts, with why it has the grants it has. */
export const installEntry = (a: (typeof BUILTIN_INSTALLS)[number]): string =>
  `  // ${a.why}
  ${JSON.stringify(a.node)}: { type: "agent", data: { agent: ${JSON.stringify(a.agent)}, grants: ${JSON.stringify(a.grants)}, autonomy: "L1" } },`;
