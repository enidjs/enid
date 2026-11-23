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
import { Id, type Instance, type StorageAdapter, type VersionId } from "@enidjs/core";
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
  return { version, path, routeId: routeId(path), pageId: r.data.page, page: p.data };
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
