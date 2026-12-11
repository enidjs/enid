/**
 * Pages that show and change data (Track A, A2; SPEC §5.6, §7).
 *
 * Param routes. A route node may name a path with parameters: "route:/todos/:id" matches
 * /todos/<value>. An exact route always wins; among param routes, the one with more fixed segments
 * wins, then the lower id, so matching never depends on storage order. A parameter's value is
 * 1 to 64 characters of A-Z, a-z, 0-9, "_" and "-", so it can never carry a path, a dot segment,
 * or markup. Param routes are not pages of their own: they are left out of the sitemap, the
 * front door, and breadcrumbs.
 *
 * Bindings. A hosted component names what it shows with plain objects its strict schema checks,
 * never code: { "$param": "id" } is the route's parameter, { "$field": "title" } a field of the
 * record being shown. The host resolves them; the graph never supplies an expression.
 */
import { z } from "zod";
import { FieldNameSchema } from "./forms";

export const LIST_COMPONENT = "list@1";
export const RECORD_COMPONENT = "record@1";

const PARAM_NAME = /^[a-z][a-zA-Z0-9]{0,31}$/;
/** What a parameter's value may be: an id or a slug, never a path. */
export const PARAM_VALUE = /^[A-Za-z0-9_-]{1,64}$/;

/** { "$param": "id" }: the value of the route's parameter named id. */
export const ParamBinding = z
  .object({ $param: z.string().regex(PARAM_NAME, "A parameter name: a lowercase letter, then letters and digits (at most 32).") })
  .strict();
export type ParamBinding = z.infer<typeof ParamBinding>;

/** { "$field": "title" }: the value of a field of the record being shown. */
export const FieldBinding = z.object({ $field: FieldNameSchema }).strict();
export type FieldBinding = z.infer<typeof FieldBinding>;

/** A path's segments, "/todos/:id" -> ["todos", ":id"]; "/" -> []. */
const segments = (path: string) => path.split("/").filter(Boolean);

/** Whether a segment is a parameter (":id"). */
export const isParamSegment = (s: string) => s.startsWith(":") && PARAM_NAME.test(s.slice(1));

/** Whether a route path has a parameter, like "/todos/:id". */
export const isParamRoute = (path: string) => segments(path).some(isParamSegment);

/**
 * Why a param route's path cannot be used, or null. Each parameter is a whole segment with a valid
 * name, and no name appears twice.
 */
export function paramRouteProblem(path: string): string | null {
  const names = new Set<string>();
  for (const s of segments(path)) {
    if (!s.includes(":")) continue;
    if (!isParamSegment(s))
      return `"${s.slice(0, 40)}" is not a parameter. Write a whole segment as ":name", the name a lowercase letter then letters and digits.`;
    if (names.has(s)) return `The parameter ${s} appears twice in ${path}. Give each its own name.`;
    names.add(s);
  }
  return null;
}

/** The parameters a path gives a param route, or null when it does not match. */
export function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const want = segments(pattern);
  const got = segments(path);
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i] as string;
    const g = got[i] as string;
    if (isParamSegment(w)) {
      if (!PARAM_VALUE.test(g)) return null;
      params[w.slice(1)] = g;
    } else if (w !== g) return null;
  }
  return params;
}

/**
 * Param route paths in the order they are tried: more fixed segments first, then by path. Paths
 * that are not valid param routes are left out.
 */
export function orderParamRoutes(paths: readonly string[]): string[] {
  const fixed = (p: string) => segments(p).filter((s) => !isParamSegment(s)).length;
  return paths
    .filter((p) => isParamRoute(p) && paramRouteProblem(p) === null)
    .sort((a, b) => fixed(b) - fixed(a) || (a < b ? -1 : a > b ? 1 : 0));
}

/** A link pattern's path for one record: "/todos/:id" with id -> "/todos/<id>". Null if it names another parameter. */
export function fillLink(pattern: string, values: Readonly<Record<string, string>>): string | null {
  const out: string[] = [];
  for (const s of segments(pattern)) {
    if (!isParamSegment(s)) {
      out.push(s);
      continue;
    }
    const v = values[s.slice(1)];
    if (v === undefined || !PARAM_VALUE.test(v)) return null;
    out.push(v);
  }
  return `/${out.join("/")}`;
}

/** A same-site path pattern a record links to, with ":id" for the record's id: "/todos/:id". */
export const RecordLink = z
  .string()
  .max(200)
  .regex(/^\/(?!\/)[A-Za-z0-9._~\-/:]*$/, "A same-site path starting with /, like /todos/:id.")
  .refine((p) => paramRouteProblem(p) === null, "Write each parameter as a whole segment, like /todos/:id.")
  .refine((p) => segments(p).every((s) => !isParamSegment(s) || s === ":id"), "A record link names one parameter, :id.");

/** Where a form or a button goes after it changes a record: a same-site path, possibly with ":id". */
export const RecordReturn = RecordLink;
