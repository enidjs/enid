/**
 * The API Monitor and the SEO scanner (BUILD_PLAN M3-11; SPEC §19.2, §19.3). Deterministic: they
 * call no model and spend no tokens. Each run checks the published version and records a
 * MonitorRun whose failed results say what to fix.
 *
 * The API Monitor:
 * - every component tree, calculator (its test vectors), collection, and form against this
 *   deployment (checkAgainstHost, as `enid check`), and every route against its page;
 * - every form by a dry run (FormService.dryRun): no record, no delivery, no draft. The same dry
 *   run, of every published form and nothing else, is GET /_enid/api/checks/forms (dryRunForms):
 *   a host's check after it updates a site (a rollout) asks it, and it records nothing at all;
 * - every page rendered in process, when the host gives a page probe;
 * - every action: its contract tests (generated from its input schema), a call with its monitor
 *   input when it declares one, and its objectives against the last 24 hours of telemetry.
 *
 * The SEO scanner: each indexed page's title and description (present, of a sensible length,
 * not shared with another page), its seo data (canonical, structured data), internal links that
 * lead nowhere, and images with no alt text.
 */
import {
  checkAgainstHost,
  contractProblems,
  decide,
  DRIFT_TYPES,
  objectiveProblems,
  seoFindings,
  seoOf,
  summarize,
  type ActionDef,
  type ActionMetricsStore,
  type ActorRef,
  type AuditEvent,
  type Classification,
  type GraphScanner,
  type HostProvides,
  type Id,
  type JsonObject,
  type MonitorKind,
  type MonitorResult,
  type MonitorRun,
  type MonitorStore,
  type NodeType,
  type PolicyContextProvider,
  type Registry,
  type StorageAdapter,
  redirectTarget,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import type { FormService } from "./forms";
import { tokenGuard } from "./policy";

type ScannedNode = { id: Id; type: NodeType; data: JsonObject };

export interface MonitorDeps {
  projectId: Id;
  storage: Pick<StorageAdapter, "getPublishedVersion"> & GraphScanner;
  registry: Registry;
  provides?: HostProvides;
  forms?: Pick<FormService, "dryRun">;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
  actions?: readonly ActionDef<any, any>[];
  metrics?: ActionMetricsStore;
  /** Renders each page in process; one result per page. Given by the host (it has the renderer). */
  pages?: (version: string, nodes: readonly ScannedNode[]) => Promise<MonitorResult[]>;
  runs: MonitorStore;
  now?: () => Date;
}

const SCANNED: readonly NodeType[] = [...new Set<NodeType>([...DRIFT_TYPES, "route", "page", "redirect"])];
const KIND_OF: Partial<Record<NodeType, MonitorKind>> = {
  tool: "calculator",
  form: "form",
  collection: "form",
  page: "page",
  route: "page",
};
const MONITOR_ACTOR = { type: "system" as const, id: "system:monitor" };

const record = (kind: MonitorKind, target: string, problems: string[], ms = 0): MonitorResult => ({
  kind,
  target,
  ok: problems.length === 0,
  problems,
  ms,
});
const routePath = (routeId: string) => routeId.slice("route:".length) || "/";

/**
 * Why a redirect does not land: it leads to a route or redirect this version has, or off the site
 * (checked when proposed). Null when it lands. The monitor and the watch check it the same way.
 */
function redirectProblem(node: ScannedNode, has: (id: string) => boolean): string | null {
  const path = node.id.slice("redirect:".length);
  const to = String((node.data as { to?: unknown }).to ?? "");
  const internal = to.startsWith("/") && !to.startsWith("//");
  // The path as a request is redirected to it (a trailing slash dropped), so "/about/" lands on /about.
  const read = internal ? redirectTarget(to, []) : null;
  const target = read === null ? null : read.ok ? read.path : (to.split(/[?#]/)[0] as string);
  const lands = target === null || has(`route:${target}`) || (target === "/" && has("route:")) || has(`redirect:${target}`);
  return lands ? null : `The redirect from ${path} leads to ${to}, which this version has no page for.`;
}

async function finish(
  deps: { projectId: Id; runs: MonitorStore; now?: () => Date },
  source: MonitorRun["source"],
  version: string | null,
  results: MonitorResult[],
) {
  const run: MonitorRun = {
    id: globalThis.crypto.randomUUID(),
    source,
    at: (deps.now ?? (() => new Date()))().toISOString(),
    version,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
  await deps.runs.saveMonitorRun(deps.projectId, run);
  return run;
}

export function apiMonitor(deps: MonitorDeps) {
  async function actionResults(): Promise<MonitorResult[]> {
    const out: MonitorResult[] = [];
    const summaries = deps.metrics ? summarize(await deps.metrics.actionMetrics(deps.projectId, 24)) : [];
    for (const def of deps.actions ?? []) {
      out.push(record("contract", `action:${def.id}`, contractProblems(def)));
      if (def.monitor) {
        const started = Date.now();
        const problems: string[] = [];
        try {
          const input = def.input.parse(def.monitor.input);
          const output = await def.run({
            input,
            ctx: {
              actor: MONITOR_ACTOR,
              principal: MONITOR_ACTOR,
              projectId: deps.projectId,
              idempotencyKey: `monitor-${globalThis.crypto.randomUUID()}`,
              tainted: false,
            },
          });
          if (def.output && !def.output.safeParse(output).success)
            problems.push(`Action "${def.id}" returned output that does not match its output schema. Fix the action or its schema.`);
        } catch (e) {
          problems.push(
            `Action "${def.id}" failed when called with its monitor input: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`,
          );
        }
        const ms = Date.now() - started;
        if (def.objectives && ms > def.objectives.p95Ms * 10)
          problems.push(
            `Action "${def.id}" took ${ms} ms on the monitor's call, ten times its p95 objective of ${def.objectives.p95Ms} ms.`,
          );
        out.push(record("action", `action:${def.id}`, problems, ms));
      }
      if (def.objectives)
        out.push(
          record(
            "objective",
            `action:${def.id}`,
            objectiveProblems(
              def,
              summaries.find((s) => s.action === def.id),
            ),
          ),
        );
    }
    return out;
  }

  return {
    /**
     * Every published form, by the monitor's dry run, and nothing else: no record, delivery,
     * draft, email, or model call, and no MonitorRun either. Problems say what to fix; a form
     * with none works.
     */
    async dryRunForms(): Promise<FormsDryRun> {
      const version = await deps.storage.getPublishedVersion(deps.projectId, "production");
      if (!version || !deps.forms) return { version, forms: [] };
      // At most FORMS_DRY_RUN_LIMIT, so one request stays small; a site with more is told so.
      const forms = (await deps.storage.listNodes(deps.projectId, version, ["form"])) as ScannedNode[];
      const out: FormsDryRun["forms"] = [];
      for (const f of forms.slice(0, FORMS_DRY_RUN_LIMIT))
        out.push({ id: f.id, problems: await deps.forms.dryRun(deps.projectId, f.id, version) });
      return { version, forms: out, ...(forms.length > FORMS_DRY_RUN_LIMIT ? { truncated: forms.length } : {}) };
    },
    async run(): Promise<MonitorRun> {
      const version = await deps.storage.getPublishedVersion(deps.projectId, "production");
      const results: MonitorResult[] = [];
      if (version) {
        const nodes = (await deps.storage.listNodes(deps.projectId, version, SCANNED)) as ScannedNode[];
        const ids = new Set(nodes.map((n) => n.id));
        // The deployment's own check, grouped by node: one result per page, calculator, and form.
        const findings = checkAgainstHost(deps.registry, nodes, deps.provides ?? {});
        const byNode = new Map<string, string[]>();
        for (const f of findings) {
          if (f.level !== "error") continue;
          const key = f.nodeId ?? "(version)";
          byNode.set(key, [...(byNode.get(key) ?? []), f.message]);
        }
        for (const n of nodes) {
          const kind = KIND_OF[n.type];
          if (!kind || n.type === "route") continue;
          results.push(record(kind, `${n.type}:${n.id}`, byNode.get(n.id) ?? []));
          byNode.delete(n.id);
        }
        // Every redirect, every run, named as the watch names it ("redirect:<path>", which is also
        // its id): one that passed and then fails is a regression, as a route is. The host's own
        // check names no redirect today; if it ever does, regressionProbe must run it as well, or
        // such a regression is not reproduced (and goes to no one but the case list).
        for (const n of nodes.filter((x) => x.type === "redirect")) {
          const lands = redirectProblem(n, (id) => ids.has(id));
          results.push(record("page", n.id, [...(lands ? [lands] : []), ...(byNode.get(n.id) ?? [])]));
          byNode.delete(n.id);
        }
        for (const [key, messages] of byNode) results.push(record("page", key, messages));
        for (const r of nodes.filter((n) => n.type === "route")) {
          const page = (r.data as { page?: unknown }).page;
          results.push(
            record(
              "page",
              `route:${routePath(r.id)}`,
              typeof page === "string" && ids.has(page)
                ? []
                : [
                    `The route ${routePath(r.id)} points at page "${String(page)}", which this version does not have. Point it at a page or remove it.`,
                  ],
            ),
          );
        }
        if (deps.forms)
          for (const f of nodes.filter((n) => n.type === "form")) {
            const started = Date.now();
            results.push(record("form", `form:${f.id}`, await deps.forms.dryRun(deps.projectId, f.id, version), Date.now() - started));
          }
        if (deps.pages) results.push(...(await deps.pages(version, nodes)));
      }
      results.push(...(await actionResults()));
      return finish(deps, "monitor", version, results);
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* The watch's probes (M4-6)                                                                  */
/* ------------------------------------------------------------------------------------------ */

const MAX_TARGETS = 100;

/**
 * The probes a change needs (design E9): each page it touched, the pages on a route it touched or
 * that show a form or an asset it touched, each form it touched or that such a page shows, every
 * route pointing at a page it touched (so a deleted page's route is checked), and each redirect it
 * touched. Read from both versions, so a page the change removed is still covered. A change to a
 * component or a theme reaches every page. Targets are named as the monitor names its results:
 * "render:<page>", "form:<form>", "route:<path>", "redirect:<path>". At most 100: routes,
 * redirects, and forms first, then pages.
 */
export function watchTargets(versions: readonly (readonly ScannedNode[])[], touched: readonly string[]): string[] {
  const ids = new Set(touched.map((k) => k.split("#")[0] as string));
  const out = new Set<string>();
  for (const nodes of versions) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const pages = nodes.filter((n) => n.type === "page");
    const forms = new Set(nodes.filter((n) => n.type === "form").map((n) => n.id));
    const everyPage = [...ids].some((id) => {
      const t = byId.get(id)?.type;
      return t === "component" || t === "theme";
    });
    const probedPages = new Set(pages.filter((p) => everyPage || ids.has(p.id)).map((p) => p.id));
    for (const r of nodes.filter((n) => n.type === "route")) {
      const page = (r.data as { page?: unknown }).page;
      // A route it touched, or one pointing at a page it touched (or deleted).
      if (!ids.has(r.id) && !(typeof page === "string" && ids.has(page))) continue;
      out.add(`route:${routePath(r.id)}`);
      if (typeof page === "string" && byId.get(page)?.type === "page") probedPages.add(page);
    }
    for (const r of nodes.filter((n) => n.type === "redirect" && ids.has(n.id))) out.add(`redirect:${r.id.slice("redirect:".length)}`);
    // A page that shows an asset it touched (by the asset's id in a prop).
    const assets = new Set([...ids].filter((id) => byId.get(id)?.type === "asset"));
    if (assets.size)
      for (const p of pages)
        walk(p.data, (o) => {
          for (const v of Object.values(o)) if (typeof v === "string" && assets.has(v)) probedPages.add(p.id);
        });
    for (const f of forms)
      if (ids.has(f) || ids.has(String((byId.get(f)?.data as { collection?: unknown })?.collection ?? ""))) out.add(`form:${f}`);
    // A page shows a form by naming its id in a prop.
    for (const p of pages) {
      const named = new Set<string>();
      walk(p.data, (o) => {
        for (const v of Object.values(o)) if (typeof v === "string" && forms.has(v)) named.add(v);
      });
      if ([...named].some((f) => out.has(`form:${f}`))) probedPages.add(p.id);
      if (probedPages.has(p.id)) for (const f of named) out.add(`form:${f}`);
    }
    for (const id of probedPages) out.add(`render:${id}`);
  }
  const rank = (t: string) => (t.startsWith("render:") ? 1 : 0);
  return [...out].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_TARGETS);
}

/**
 * Runs the named probes against one version, with no model and no side effect: the page probe for
 * "render:" targets, form dry runs for "form:" targets, route checks for "route:" targets. A target
 * the version does not have gives no result (its absence is what the route check reports).
 */
export function watchProbe(deps: Pick<MonitorDeps, "projectId" | "storage" | "forms" | "pages">) {
  return async (version: string, targets: readonly string[]): Promise<MonitorResult[]> => {
    const nodes = (await deps.storage.listNodes(deps.projectId, version, SCANNED)) as ScannedNode[];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const want = new Set(targets);
    const results: MonitorResult[] = [];
    for (const t of targets.filter((x) => x.startsWith("route:"))) {
      const path = t.slice("route:".length);
      const route = byId.get(path === "/" ? "route:" : `route:${path}`) ?? byId.get(`route:${path}`);
      if (!route) continue;
      const page = (route.data as { page?: unknown }).page;
      results.push(
        record(
          "page",
          t,
          typeof page === "string" && byId.get(page)?.type === "page"
            ? []
            : [`The route ${path} points at page "${String(page)}", which this version does not have.`],
        ),
      );
    }
    for (const t of targets.filter((x) => x.startsWith("redirect:"))) {
      const node = byId.get(t);
      if (!node) continue;
      const lands = redirectProblem(node, (id) => byId.has(id));
      results.push(record("page", t, lands ? [lands] : []));
    }
    if (deps.forms)
      for (const t of targets.filter((x) => x.startsWith("form:"))) {
        const id = t.slice("form:".length);
        if (byId.get(id)?.type !== "form") continue;
        const started = Date.now();
        results.push(record("form", t, await deps.forms.dryRun(deps.projectId, id, version), Date.now() - started));
      }
    if (deps.pages) {
      const pages = nodes.filter((n) => n.type === "page" && want.has(`render:${n.id}`));
      if (pages.length) {
        // The page probe renders the pages it is given, with the version's own components.
        const rendered = await deps.pages(version, [...nodes.filter((n) => n.type !== "page"), ...pages]);
        results.push(...rendered.filter((r) => want.has(r.target)));
      }
    }
    return results;
  };
}

const PROBED_BY_WATCH = /^(route|redirect|render|form):/;
/** The types the monitor names "<type>:<id>" (KIND_OF, less routes); it names any other node by its bare id. */
const NAMED = /^(tool|page|form|collection):([\s\S]+)$/;

/**
 * The API Maintenance agent's reproduction (M4-13): a monitor result's target, run against one
 * version, as the monitor runs it, with no model and no side effect. So a regression's failing
 * test is the monitor's own check, on synthetic input: it fails on the version that broke it and
 * passes on the last good one.
 * - "route:", "redirect:", "render:", and "form:" as watchProbe runs them (a form by its dry run);
 * - "tool:", "page:", "form:", "collection:", a bare node id (a component, a theme), and
 *   "(version)" by the deployment's own check (checkAgainstHost) of that version's nodes, as the
 *   monitor names its results. A target the version does not have gives no result, as in watchProbe.
 *   (The monitor writes a bare-id or "(version)" result only when it fails, so no earlier pass
 *   exists for one and findRegressions never reports it: a broken component is found by the page
 *   renders that use it. Those names are read here so a probe never misreads one.)
 */
export function regressionProbe(deps: Pick<MonitorDeps, "projectId" | "storage" | "forms" | "pages" | "registry" | "provides">) {
  const watched = watchProbe(deps);
  return async (version: string, targets: readonly string[]): Promise<MonitorResult[]> => {
    const results = await watched(
      version,
      targets.filter((t) => PROBED_BY_WATCH.test(t)),
    );
    const checked = targets.filter((t) => !/^(route|redirect|render|action):/.test(t));
    if (!checked.length) return results;
    const nodes = (await deps.storage.listNodes(deps.projectId, version, SCANNED)) as ScannedNode[];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const errors = new Map<string, string[]>();
    for (const f of checkAgainstHost(deps.registry, nodes, deps.provides ?? {}))
      if (f.level === "error") {
        const key = f.nodeId ?? "(version)";
        errors.set(key, [...(errors.get(key) ?? []), f.message]);
      }
    for (const t of checked) {
      // As the monitor names its results: "<type>:<id>" for a node of a named type, the bare id
      // for any other node (so "component:hero" may be a component's own id), and "(version)".
      const named = NAMED.exec(t);
      const asNamed = named ? byId.get(named[2] as string) : undefined;
      if (named && asNamed && asNamed.type === named[1]) {
        results.push(record(KIND_OF[asNamed.type] ?? "page", t, errors.get(asNamed.id) ?? []));
        continue;
      }
      const bare = byId.get(t);
      if ((bare && !(bare.type in KIND_OF)) || t === "(version)") results.push(record("page", t, errors.get(t) ?? []));
    }
    return results;
  };
}

/* ------------------------------------------------------------------------------------------ */
/* SEO                                                                                        */
/* ------------------------------------------------------------------------------------------ */

/** Visits every object in a JSON value. */
function walk(value: unknown, visit: (o: Record<string, unknown>) => void, depth = 0): void {
  if (depth > 40 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit, depth + 1);
    return;
  }
  const o = value as Record<string, unknown>;
  visit(o);
  for (const v of Object.values(o)) walk(v, visit, depth + 1);
}

export function seoScanner(deps: Pick<MonitorDeps, "projectId" | "storage" | "runs" | "now">) {
  return {
    async run(): Promise<MonitorRun> {
      const version = await deps.storage.getPublishedVersion(deps.projectId, "production");
      const results: MonitorResult[] = [];
      if (version) {
        const nodes = (await deps.storage.listNodes(deps.projectId, version, ["route", "page", "redirect"])) as ScannedNode[];
        const pages = new Map(nodes.filter((n) => n.type === "page").map((n) => [n.id, n.data as Record<string, unknown>]));
        const routes = nodes.filter((n) => n.type === "route");
        const paths = new Set([
          ...routes.map((r) => routePath(r.id)),
          ...nodes.filter((n) => n.type === "redirect").map((n) => n.id.slice("redirect:".length)),
        ]);
        const titles = new Map<string, string[]>();
        const descriptions = new Map<string, string[]>();
        const perPath = new Map<string, string[]>();
        for (const r of routes) {
          const path = routePath(r.id);
          const page = pages.get((r.data as { page?: string }).page ?? "");
          if (!page || page.noindex === true) continue;
          const problems: string[] = [];
          const seo = seoOf(page as never);
          const title = (seo.title ?? (typeof page.title === "string" ? page.title : "")).trim();
          const description = (seo.description ?? "").trim();
          if (!title) problems.push(`${path} has no title. Give the page a title (seo.title), 10 to 60 characters.`);
          else if (title.length < 10 || title.length > 60)
            problems.push(`${path}'s title is ${title.length} characters; 10 to 60 show well in search results.`);
          if (!description)
            problems.push(`${path} has no description. Add seo.description, 50 to 160 characters, saying what the page offers.`);
          else if (description.length < 50 || description.length > 160)
            problems.push(`${path}'s description is ${description.length} characters; 50 to 160 show well in search results.`);
          if (title) titles.set(title, [...(titles.get(title) ?? []), path]);
          if (description) descriptions.set(description, [...(descriptions.get(description) ?? []), path]);
          for (const f of seoFindings(r.id, page, paths)) if (f.level === "error") problems.push(f.message);
          walk(page, (o) => {
            const href = o.href;
            if (typeof href === "string" && href.startsWith("/") && !href.startsWith("//")) {
              const target = href.split(/[?#]/)[0] as string;
              if (!paths.has(target) && !paths.has(target.replace(/\/$/, "") || "/"))
                problems.push(
                  `${path} links to ${target}, which is not a page or a redirect on this site. Fix the link or add a redirect.`,
                );
            }
            if (typeof o.src === "string" && "alt" in o && (typeof o.alt !== "string" || o.alt.trim() === ""))
              problems.push(
                `${path} has an image (${String(o.src).slice(0, 60)}) with no alt text. Describe it in alt, or mark it decorative.`,
              );
          });
          perPath.set(path, problems);
        }
        for (const [title, where] of titles)
          if (where.length > 1)
            for (const p of where)
              perPath
                .get(p)
                ?.push(`${p} shares its title "${title}" with ${where.filter((w) => w !== p).join(", ")}. Give each page its own.`);
        for (const [, where] of descriptions)
          if (where.length > 1)
            for (const p of where)
              perPath.get(p)?.push(`${p} shares its description with ${where.filter((w) => w !== p).join(", ")}. Give each page its own.`);
        for (const [path, problems] of perPath) results.push(record("seo", `page:${path}`, [...new Set(problems)]));
      }
      return finish(deps, "seo", version, results);
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* For operators                                                                              */
/* ------------------------------------------------------------------------------------------ */

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

/** The most forms one dry-run request checks. */
export const FORMS_DRY_RUN_LIMIT = 200;

/** Every published form's dry run: the version checked, and each form's problems (none: it works). */
export interface FormsDryRun {
  version: string | null;
  forms: { id: string; problems: string[] }[];
  /** Set when the site has more forms than FORMS_DRY_RUN_LIMIT: how many it has (the first ones were checked). */
  truncated?: number;
}

export interface MonitorServiceDeps {
  monitor: { run(): Promise<MonitorRun>; dryRunForms?(): Promise<FormsDryRun> };
  seo: { run(): Promise<MonitorRun> };
  runs: MonitorStore;
  metrics?: ActionMetricsStore;
  policy: PolicyContextProvider;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => Date;
}

/**
 * GET /_enid/api/checks (recent runs), POST /_enid/api/checks/run (run both now), and
 * GET /_enid/api/actions/metrics (per-action calls, errors, p95, and cost). Reading needs
 * analytics.read; running needs data.write and is audited (it calls monitored actions).
 */
export function monitorService(deps: MonitorServiceDeps) {
  const policy = tokenGuard(deps.policy);
  const now = deps.now ?? (() => new Date());
  async function allowed(projectId: Id, by: ActorRef, capability: "analytics.read" | "data.write") {
    const ctx = await policy.policyContext(projectId, by, READ);
    const d = ctx ? decide({ ...ctx, capability, classification: READ }) : { decision: "deny" as const, reason: "unknown_actor" };
    return { ctx, d };
  }
  return {
    async list(projectId: Id, by: ActorRef, query: { source?: string; limit?: number } = {}): Promise<{ runs: MonitorRun[] }> {
      const { d } = await allowed(projectId, by, "analytics.read");
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      const source = query.source === "monitor" || query.source === "seo" ? query.source : undefined;
      const limit = Math.min(Math.max(Number.isInteger(query.limit) ? (query.limit as number) : 20, 1), 200);
      return { runs: await deps.runs.listMonitorRuns(projectId, limit, source) };
    },
    /**
     * GET /_enid/api/checks/forms: every published form's dry run (analytics.read, audited).
     * It stores nothing: no record, no delivery, no draft, no MonitorRun, and it spends nothing.
     */
    async formsDryRun(projectId: Id, by: ActorRef): Promise<FormsDryRun> {
      const { ctx, d } = await allowed(projectId, by, "analytics.read");
      await deps.audit({
        at: now().toISOString(),
        projectId,
        actor: ctx?.actor ?? { type: by.type, id: by.id },
        action: "monitor.forms_dry_run",
        decision: d.decision === "allow" ? "allow" : "deny",
        reason: d.reason,
      });
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      return deps.monitor.dryRunForms ? deps.monitor.dryRunForms() : { version: null, forms: [] };
    },
    async runNow(projectId: Id, by: ActorRef): Promise<{ runs: MonitorRun[] }> {
      const { ctx, d } = await allowed(projectId, by, "data.write");
      const actor = ctx?.actor ?? { type: by.type, id: by.id };
      const audit = (decision: "allow" | "deny", reason: string) =>
        deps.audit({ at: now().toISOString(), projectId, actor, action: "monitor.run", decision, reason });
      if (d.decision !== "allow") {
        await audit("deny", d.reason);
        throw new PolicyDeniedError(d.reason);
      }
      await audit("allow", d.reason);
      return { runs: [await deps.monitor.run(), await deps.seo.run()] };
    },
    async metrics(projectId: Id, by: ActorRef, hours = 24) {
      const { d } = await allowed(projectId, by, "analytics.read");
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      const h = Math.min(Math.max(Number.isInteger(hours) ? hours : 24, 1), 24 * 31);
      return { hours: h, actions: summarize(deps.metrics ? await deps.metrics.actionMetrics(projectId, h) : []) };
    },
  };
}

export type MonitorService = ReturnType<typeof monitorService>;
