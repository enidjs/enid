/**
 * createEnidSite: the catch-all page, its metadata, the /_enid handlers, preview, and purge
 * (BUILD_PLAN M1-6; SPEC §5.6).
 *
 * Rendering. Each request reads one version id at its start (the published one, or the preview
 * version) and resolves everything else from that id, so a response never mixes versions (A1.7).
 * Pages are rendered per request: a nonce-based CSP requires dynamic rendering (Next.js
 * guides/content-security-policy.md). The compiled render plan is cached in memory per
 * version and page; versions never change, so it never needs purging.
 *
 * Preview. GET /_enid/preview?version=<id>&path=/x turns on draft mode for an authorized request
 * and remembers the version in a cookie; pages then render that version, uncached and noindex.
 * Deny by default: without authorizePreview or auth, every preview request is refused; with auth,
 * a signed-in owner, admin, or editor may preview.
 *
 * Preview refuses a version that does not validate against this deployment's registry (drift,
 * BUILD_PLAN M2-6), so a missing component is reported at validation, not as a failed render.
 *
 * History, check, and rollback. GET /_enid/versions, GET /_enid/check[?version=<id>], and
 * POST /_enid/rollback {"version", "env"} for signed-in callers, through the version service
 * (decide() for graph.read and rollback). Rollback refuses a version that fails the check.
 *
 * Actions. POST /_enid/actions/<id> runs an action through the shared runner (validation, decide(),
 * idempotency, audit); see @enid/server actions.ts.
 *
 * Freeze. GET /_enid/freeze reads the kill switch; POST /_enid/freeze {"frozen": true | false}
 * flips it through the freeze service (decide() for policy.manage; unfreezing needs step-up).
 *
 * Session security (BUILD_PLAN M2-5; threats T-06, T-18). Every POST under /_enid passes the
 * cross-site check first (@enid/server csrf.ts: Sec-Fetch-Site, Origin, and the per-session token
 * the proxy issues), so a new mutation route is covered without opting in. A refusal for
 * "step_up_required" carries the AuthAdapter's stepUpUrl, so the caller can re-authenticate.
 *
 * Purge. purge(nodeIds) expires the Enid cache tags of the nodes a publish touched, for app data
 * cached with those tags, and warms the configured paths after the response.
 */
import { Fragment, type ReactNode } from "react";
import { cookies, draftMode } from "next/headers";
import { notFound } from "next/navigation";
import { after, connection } from "next/server";
import { revalidateTag } from "next/cache";
import {
  checkAgainstHost,
  TREE_TYPES,
  VersionId,
  type AuthAdapter,
  type GraphScanner,
  type Registry,
  type StorageAdapter,
} from "@enid/core";
import { compileTree, renderPlan, type Plan, type SitePolicy } from "@enid/react";
import {
  actionRouter,
  ChangeSetError,
  checkCrossSite,
  normalizePath,
  PolicyDeniedError,
  resolveInVersion,
  type ActionRouterDeps,
  type ActionRunner,
  type Environment,
  type FreezeService,
  type VersionService,
} from "@enid/server";

export const PREVIEW_COOKIE = "enid_preview_version";
const SLOT_ORDER = ["header", "main", "footer"];
const PLAN_CACHE_LIMIT = 500;

/** Storage the site reads: versions and nodes, and whole versions for the drift check. */
export type SiteStorage = StorageAdapter & GraphScanner;

export interface EnidSiteConfig {
  projectId: string;
  /** The project's storage, or a function returning it (for lazy connection). */
  storage: SiteStorage | (() => SiteStorage | Promise<SiteStorage>);
  registry: Registry;
  policy: SitePolicy;
  /** The environment this deployment serves. Default "production". */
  env?: Environment;
  /** Whether this request may preview unpublished versions. Without it, preview is refused. */
  authorizePreview?: (request: Request) => boolean | Promise<boolean>;
  /** Paths requested after a purge, so the first visitor after a publish does not wait. */
  warmPaths?: readonly string[];
  /** Maps the host's session to an actor (SPEC §12). Used by actions and, by default, preview. */
  auth?: AuthAdapter;
  /** Version history (GET /_enid/versions) and rollback (POST /_enid/rollback), for signed-in callers. */
  versions?: VersionService;
  /** Actions served at POST /_enid/actions/<id>. The caller comes from `auth` unless authenticate is given. */
  actions?: Omit<ActionRouterDeps, "authenticate"> & Partial<Pick<ActionRouterDeps, "authenticate">> & { runner: ActionRunner };
  /** The kill switch at GET and POST /_enid/freeze, for signed-in callers. */
  freeze?: FreezeService;
  /** Other origins whose pages may call the mutation routes from a browser. Default: this site only. */
  allowedOrigins?: readonly string[];
}

/** The cache tag for one node. Tags are at most 256 characters (Next.js cacheTag). */
export const nodeTag = (projectId: string, nodeId: string) => `enid:${projectId}:${nodeId}`.slice(0, 256);

export function createEnidSite(config: EnidSiteConfig) {
  const env = config.env ?? "production";
  const getStorage = async () => (typeof config.storage === "function" ? await config.storage() : config.storage);
  const plans = new Map<string, Plan>();

  function planFor(version: string, pageId: string, slots: Parameters<typeof compileTree>[1]): Plan {
    const key = `${version}:${pageId}`;
    const cached = plans.get(key);
    if (cached) return cached;
    const compiled = compileTree(config.registry, slots, config.policy, pageId);
    if (!compiled.ok) {
      // Validation at proposal should make this unreachable; refuse rather than render part of a page.
      throw new Error(`Page ${pageId} in version ${version} did not validate: ${compiled.findings[0]?.message ?? "unknown"}`);
    }
    if (plans.size >= PLAN_CACHE_LIMIT) plans.delete(plans.keys().next().value as string);
    plans.set(key, compiled.plan);
    return compiled.plan;
  }

  /** One version for the whole request: the preview version in draft mode, else the published one. */
  async function load(slug: string[] | undefined) {
    await connection();
    const storage = await getStorage();
    const path = `/${(slug ?? []).join("/")}`;
    const draft = await draftMode();
    const preview = draft.isEnabled ? (await cookies()).get(PREVIEW_COOKIE)?.value || null : null;
    const version = preview ?? (await storage.getPublishedVersion(config.projectId, env));
    if (!version) return null;
    const page = await resolveInVersion(storage, config.projectId, version, path);
    return page ? { ...page, preview: preview !== null } : null;
  }

  async function Page({ params }: { params: Promise<{ slug?: string[] }> }) {
    const page = await load((await params).slug);
    if (!page) notFound();
    const slots = renderPlan(planFor(page.version, page.pageId, page.page.slots));
    const names = [
      ...SLOT_ORDER.filter((s) => s in slots),
      ...Object.keys(slots)
        .filter((s) => !SLOT_ORDER.includes(s))
        .sort(),
    ];
    return (
      <>
        {names.map((name) => (
          <Fragment key={name}>{slots[name] as ReactNode}</Fragment>
        ))}
      </>
    );
  }

  async function generateMetadata({ params }: { params: Promise<{ slug?: string[] }> }) {
    const page = await load((await params).slug);
    if (!page) return {};
    return {
      ...(page.page.title ? { title: page.page.title } : {}),
      ...(page.page.description ? { description: page.page.description } : {}),
      ...(page.preview ? { robots: { index: false, follow: false } } : {}),
    };
  }

  const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  /** A policy refusal; one that needs a recent sign-in says where to get it. */
  const denied = (e: PolicyDeniedError, request: Request) => {
    const stepUp = e.reason === "step_up_required" ? (config.auth?.stepUpUrl?.(request) ?? null) : null;
    return json(403, { error: e.message, reason: e.reason, ...(stepUp ? { stepUp } : {}) });
  };
  /** A JSON object body with exactly the allowed keys, or null. */
  const strictBody = async (request: Request, keys: readonly string[]): Promise<Record<string, unknown> | null> => {
    const body: unknown = await request.json().catch(() => null);
    if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
    return Object.keys(body).every((k) => keys.includes(k)) ? (body as Record<string, unknown>) : null;
  };

  /** Handlers mounted under /_enid (app/%5Fenid/[...path]/route.ts). */
  async function GET(request: Request, context: { params: Promise<{ path?: string[] }> }): Promise<Response> {
    const route = ((await context.params).path ?? []).join("/");
    const url = new URL(request.url);
    const secure = url.protocol === "https:";

    if (route === "health") return json(200, { ok: true });

    if (route === "versions") {
      const session = config.versions ? await config.auth?.authenticate(request) : null;
      if (!config.versions || !session)
        return json(session === null && config.versions ? 401 : 404, { error: "Sign in to see the version history." });
      try {
        return json(200, { versions: await config.versions.history(config.projectId, session.actor) });
      } catch (e) {
        if (e instanceof PolicyDeniedError) return denied(e, request);
        throw e;
      }
    }

    if (route === "check") {
      const session = config.versions ? await config.auth?.authenticate(request) : null;
      if (!config.versions || !session)
        return json(session === null && config.versions ? 401 : 404, { error: "Sign in to check a version." });
      const asked = url.searchParams.get("version");
      const version = asked === null ? null : VersionId.safeParse(asked);
      if (version && !version.success)
        return json(400, { error: "Pass ?version=<version id>, or nothing to check the published version." });
      try {
        return json(200, await config.versions.check(config.projectId, version ? { version: version.data } : { env }, session.actor));
      } catch (e) {
        if (e instanceof PolicyDeniedError) return denied(e, request);
        if (e instanceof ChangeSetError) return json(404, { error: e.message });
        throw e;
      }
    }

    if (route === "freeze") {
      const session = config.freeze ? await config.auth?.authenticate(request) : null;
      if (!config.freeze || !session)
        return json(session === null && config.freeze ? 401 : 404, { error: "Sign in to see whether the project is frozen." });
      try {
        return json(200, await config.freeze.status(config.projectId, session.actor));
      } catch (e) {
        if (e instanceof PolicyDeniedError) return denied(e, request);
        throw e;
      }
    }

    if (route === "preview") {
      if (!mayPreview || !(await mayPreview(request))) {
        return json(403, { error: "Preview needs an authorized session. Sign in with a role that may preview, then open the link again." });
      }
      const version = VersionId.safeParse(url.searchParams.get("version"));
      const target = normalizePath(url.searchParams.get("path") ?? "/");
      if (!version.success || !target) return json(400, { error: "Pass ?version=<version id>&path=/<page path>." });
      let nodes;
      try {
        nodes = await (await getStorage()).listNodes(config.projectId, version.data, [...TREE_TYPES]);
      } catch {
        return json(404, { error: `Version ${version.data} is not in this project.` });
      }
      const findings = checkAgainstHost(config.registry, nodes);
      if (findings.length) {
        return json(409, {
          error: `Version ${version.data} does not validate against this deployment. Deploy a host that provides its components, or preview another version.`,
          findings,
        });
      }
      (await draftMode()).enable();
      // Through Next's cookie store: it rewrites raw Set-Cookie headers on Route Handler responses.
      (await cookies()).set(PREVIEW_COOKIE, version.data, { path: "/", httpOnly: true, sameSite: "lax", secure });
      // A normalized same-site path, never another site.
      return new Response(null, { status: 307, headers: { Location: target, "Cache-Control": "no-store" } });
    }

    if (route === "preview/exit") {
      (await draftMode()).disable();
      (await cookies()).delete(PREVIEW_COOKIE);
      return new Response(null, { status: 307, headers: { Location: "/", "Cache-Control": "no-store" } });
    }

    return json(404, { error: `No Enid handler at /_enid/${route}.` });
  }

  const authenticate =
    config.actions?.authenticate ?? (async (request: Request) => (await config.auth?.authenticate(request))?.actor ?? null);
  const stepUpUrl = config.actions?.stepUpUrl ?? ((request: Request) => config.auth?.stepUpUrl?.(request) ?? null);
  const handleAction = config.actions ? actionRouter(config.actions.runner, { ...config.actions, authenticate, stepUpUrl }) : null;
  /** Preview, by default: a signed-in owner, admin, or editor. */
  const mayPreview =
    config.authorizePreview ??
    (config.auth
      ? async (request: Request) => ["owner", "admin", "editor"].includes((await config.auth?.authenticate(request))?.actor.role ?? "")
      : undefined);

  /** POST handlers under /_enid. Every one passes the cross-site check first. */
  async function POST(request: Request, context: { params: Promise<{ path?: string[] }> }): Promise<Response> {
    const crossSite = checkCrossSite(request, { allowedOrigins: config.allowedOrigins ?? [] });
    if (!crossSite.ok) return json(403, { error: crossSite.message, reason: crossSite.reason });
    const [first, id, ...rest] = (await context.params).path ?? [];
    if (first === "actions" && id && rest.length === 0 && handleAction) return handleAction(request, id);
    if (first === "rollback" && !id && config.versions) {
      const session = await config.auth?.authenticate(request);
      if (!session) return json(401, { error: "Sign in to roll back." });
      const body = await strictBody(request, ["version", "env"]);
      const env = body?.env ?? "production";
      if (typeof body?.version !== "string" || (env !== "production" && env !== "staging")) {
        return json(400, { error: 'Send {"version": "<version id>", "env": "production" | "staging"}.' });
      }
      try {
        return json(200, await config.versions.rollback(config.projectId, env, body.version, session.actor));
      } catch (e) {
        if (e instanceof PolicyDeniedError) return denied(e, request);
        if (e instanceof ChangeSetError)
          return json(e.code === "rollback.busy" || e.code === "version.drift" ? 409 : 400, { error: e.message, code: e.code });
        throw e;
      }
    }
    if (first === "freeze" && !id && config.freeze) {
      const session = await config.auth?.authenticate(request);
      if (!session) return json(401, { error: "Sign in to freeze or unfreeze the project." });
      const body = await strictBody(request, ["frozen"]);
      if (typeof body?.frozen !== "boolean")
        return json(400, { error: 'Send {"frozen": true} to freeze the project, or {"frozen": false} to unfreeze it.' });
      try {
        return json(200, await config.freeze.set(config.projectId, body.frozen, session.actor));
      } catch (e) {
        if (e instanceof PolicyDeniedError) return denied(e, request);
        throw e;
      }
    }
    return json(404, { error: "No Enid handler here. Actions are at POST /_enid/actions/<action id>." });
  }

  /**
   * After a publish: expire the tags of the nodes it touched (call from a Route Handler or Server
   * Function), then request the warm paths once the response is sent.
   */
  function purge(nodeIds: readonly string[], origin: string) {
    for (const id of nodeIds) revalidateTag(nodeTag(config.projectId, id), { expire: 0 });
    const paths = config.warmPaths ?? [];
    if (paths.length) {
      after(async () => {
        await Promise.allSettled(paths.map((p) => fetch(new URL(p, origin), { cache: "no-store" })));
      });
    }
  }

  return { Page, generateMetadata, GET, POST, purge };
}
