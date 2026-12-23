/**
 * The built-in agents (BUILD_PLAN M4-3; design E15): `enid.site-manager` and `enid.seo-manager`.
 * createEnidApp registers them beside the app's own agents; none is installed by default.
 * Installing one is a security-class change set that a person approves, as for any agent.
 */
import { defineAgent, type AgentDef } from "@enidjs/core";

/**
 * The Site Manager: an owner's requests ("add a page for gutter repairs", "make the hero say...")
 * become proposals. It reads the graph and proposes; it has no publish tool, so it publishes only
 * where decide() allows after validation. Manual trigger only (events come later, M4-15).
 */
export const SITE_MANAGER: AgentDef = defineAgent({
  id: "enid.site-manager",
  version: "1.0.0",
  description:
    "Turns the owner's requests into proposed changes to the site's pages: reads the published pages, proposes edits through change sets, and explains what it changed. It cannot publish.",
  triggers: [{ type: "manual" }],
  capabilities: ["graph.read", "pages.write"],
  autonomy: { start: "L1", max: "L3" },
  limits: { maxTurns: 20, maxToolCalls: 60, maxSeconds: 600, maxConcurrency: 1 },
  egress: [],
});

/**
 * The SEO Manager as it was before R2-1. It is still provided, because an install names an exact
 * version: a site that installed it goes on as it was, and this version can never publish.
 */
export const SEO_MANAGER_1_0: AgentDef = defineAgent({
  id: "enid.seo-manager",
  version: "1.0.0",
  description:
    "Turns the SEO scanner's findings into low-risk proposals: broken internal links, missing or poor titles and descriptions, and empty alt text, written from the page's own text.",
  triggers: [{ type: "manual" }],
  capabilities: ["graph.read", "pages.write"],
  autonomy: { start: "L1", max: "L2" },
  limits: { maxTurns: 10, maxToolCalls: 40, maxSeconds: 300, maxConcurrency: 1 },
  egress: [],
});

/**
 * The SEO Manager: the daily scanner's findings become proposals, cheapest first: a broken
 * internal link with no model at all; titles, descriptions, and alt text written from the page's
 * own text. Each finding is proposed at most once.
 *
 * It asks for `publish` (R2-1), so an owner may let it put its search fixes live by itself
 * (search-fixes.ts). Asking grants nothing: an install without `publish`, or below L2, only
 * proposes. It starts at L2 so that an owner who turns this on has turned it on; a rollback puts
 * it at L1, where it asks again.
 */
export const SEO_MANAGER: AgentDef = defineAgent({
  id: "enid.seo-manager",
  version: "1.1.0",
  description:
    "Turns the SEO scanner's findings into small fixes for search: broken internal links, missing or poor titles and descriptions, and empty alt text, written from the page's own text. It publishes them by itself only if the owner allows it.",
  triggers: [{ type: "manual" }],
  capabilities: ["graph.read", "pages.write", "publish"],
  autonomy: { start: "L2", max: "L2" },
  limits: { maxTurns: 10, maxToolCalls: 40, maxSeconds: 300, maxConcurrency: 1 },
  egress: [],
});

/**
 * The API Maintenance agent (M4-13): a regression the deterministic monitoring found becomes a
 * failing regression test and a proposed fix (a change set for data, a pull request's contents
 * for code), or a case for a person. It never changes money, consent, personal data, or a claim,
 * never weakens a check, and never publishes, merges, or deploys by itself. Its pull requests
 * need modules.write, which decide() gives an agent only with a person's approval.
 */
export const API_MAINTENANCE: AgentDef = defineAgent({
  id: "enid.api-maintenance",
  version: "1.0.0",
  description:
    "Turns regressions the monitoring found into failing regression tests and proposed fixes: restores what a change broke on pages, routes, redirects, forms, and calculators, and prepares pull requests for actions' code. Money, consent, and personal data are left to a person.",
  triggers: [{ type: "manual" }],
  capabilities: ["graph.read", "analytics.read", "pages.write", "data.write", "components.write", "modules.write"],
  autonomy: { start: "L1", max: "L2" },
  limits: { maxTurns: 10, maxToolCalls: 60, maxSeconds: 600, maxConcurrency: 1 },
  egress: [],
});

export { siteManagerAsk, AskError, type SiteManagerAsk, type DryRunProposal } from "./ask";

/** Every built-in agent. */
export const BUILTIN_AGENTS: readonly AgentDef[] = [SITE_MANAGER, SEO_MANAGER_1_0, SEO_MANAGER, API_MAINTENANCE];
/** An install of the SEO Manager, at either version this deployment provides. */
export const SEO_MANAGER_REFS: ReadonlySet<string> = new Set([SEO_MANAGER_1_0, SEO_MANAGER].map((a) => `${a.id}@${a.version}`));
export { seoManager, seoProblems, closestPath, type SeoManager, type SeoFinding } from "./seo-manager";
export {
  apiMaintenance,
  type ApiMaintenance,
  type ApiMaintenanceDeps,
  type ApiMaintenanceResult,
  type MaintainedAction,
  type MaintenanceOutcome,
} from "./api-maintenance";
