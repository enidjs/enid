/**
 * Resolving a request path to a page in one version (SPEC §5.6; BUILD_PLAN M1-6, A1.7).
 *
 * A page is reachable at a path through a route node whose id is "route:" + the path, e.g.
 * "route:/" and "route:/pricing", with data { page: "<page node id>" }. Resolution is one lookup by
 * id, so no route table is loaded.
 *
 * resolvePublished reads the environment's published version once, at the start, and every later
 * read uses that version id, so one response never mixes two versions.
 */
import { z } from "zod";
import { Id, matchRoute, orderParamRoutes, type GraphScanner, type Instance, type StorageAdapter, type VersionId } from "@enidjs/core";
import type { Environment } from "./changesets";

export const ROUTE_PREFIX = "route:";

/** Data of a route node. */
export const RouteData = z.object({ page: Id }).strict();

/** The page node data the renderer needs. Other fields (SEO and the like) are allowed. */
export const PageData = z
  .object({
    title: z.string().max(200).optional(),
    description: z.string().max(500).optional(),
    slots: z.record(z.string(), z.array(z.custom<Instance>())).optional(),
    /** Not for search engines: robots noindex (a thin combination page must set it, M3-5). */
    noindex: z.boolean().optional(),
  })
  .loose();
export type PageData = z.infer<typeof PageData>;

export interface ResolvedPage {
  version: VersionId;
  path: string;
  routeId: string;
  pageId: string;
  page: PageData;
  /** A param route's values ("route:/todos/:id" at /todos/abc: { id: "abc" }); empty for an exact route. */
  params: Readonly<Record<string, string>>;
}

/** "/pricing/" -> "/pricing"; null if the path cannot be a route (it would not be a valid node id). */
export function normalizePath(raw: string): string | null {
  if (!raw.startsWith("/") || raw.length > 120) return null;
  const path = raw.length > 1 ? raw.replace(/\/+$/, "") || "/" : raw;
  if (path.includes("//") || /(^|\/)\.\.?(\/|$)/.test(path)) return null;
  return Id.safeParse(ROUTE_PREFIX + path).success ? path : null;
}

/** The route node id for a path, e.g. "route:/pricing". */
export const routeId = (path: string) => `${ROUTE_PREFIX}${path}`;

/** Resolves a path in one given version. Null when no page is reachable at that path. */
export async function resolveInVersion(
  storage: StorageAdapter,
  projectId: Id,
  version: VersionId,
  rawPath: string,
): Promise<ResolvedPage | null> {
  const path = normalizePath(rawPath);
  if (!path) return null;
  const route = await storage.readNode(projectId, version, routeId(path));
  if (!route || route.type !== "route") return null;
  const r = RouteData.safeParse(route.data);
  if (!r.success) return null;
  const page = await storage.readNode(projectId, version, r.data.page);
  if (!page || page.type !== "page") return null;
  const p = PageData.safeParse(page.data);
  if (!p.success) return null;
  return { version, path, routeId: routeId(path), pageId: r.data.page, page: p.data, params: {} };
}

/** A version's param route paths, in the order they are tried. Versions never change, so they are cached. */
const patternCache = new WeakMap<object, Map<string, readonly string[]>>();
async function paramRoutes(storage: StorageAdapter & GraphScanner, projectId: Id, version: VersionId): Promise<readonly string[]> {
  let byVersion = patternCache.get(storage);
  if (!byVersion) patternCache.set(storage, (byVersion = new Map()));
  const key = `${projectId}:${version}`;
  const cached = byVersion.get(key);
  if (cached) return cached;
  const routes = await storage.listNodes(projectId, version, ["route"]);
  const paths = orderParamRoutes(routes.filter((r) => r.id.startsWith(ROUTE_PREFIX)).map((r) => r.id.slice(ROUTE_PREFIX.length)));
  if (byVersion.size >= 500) byVersion.delete(byVersion.keys().next().value as string);
  byVersion.set(key, paths);
  return paths;
}

/**
 * Resolves a path in one version, exact routes first, then param routes (Track A2): the first
 * pattern that matches, in orderParamRoutes's order, with its parameters in `params`.
 */
export async function resolveRoute(
  storage: StorageAdapter & GraphScanner,
  projectId: Id,
  version: VersionId,
  rawPath: string,
): Promise<ResolvedPage | null> {
  const exact = await resolveInVersion(storage, projectId, version, rawPath);
  if (exact) return exact;
  const path = normalizePath(rawPath);
  if (!path) return null;
  for (const pattern of await paramRoutes(storage, projectId, version)) {
    const params = matchRoute(pattern, path);
    if (!params) continue;
    const route = await storage.readNode(projectId, version, routeId(pattern));
    const r = route?.type === "route" ? RouteData.safeParse(route.data) : null;
    if (!r?.success) continue;
    const page = await storage.readNode(projectId, version, r.data.page);
    if (!page || page.type !== "page") continue;
    const p = PageData.safeParse(page.data);
    if (!p.success) continue;
    return { version, path, routeId: routeId(pattern), pageId: r.data.page, page: p.data, params };
  }
  return null;
}

/** Reads the published version once, then resolves the path in it. */
export async function resolvePublished(
  storage: StorageAdapter,
  projectId: Id,
  env: Environment,
  rawPath: string,
): Promise<ResolvedPage | null> {
  const version = await storage.getPublishedVersion(projectId, env);
  if (!version) return null;
  return resolveInVersion(storage, projectId, version, rawPath);
}
